// How a server does, minute by minute (raisinserve --load; EXTENSIONS.md, "How
// busy a server is"; design/balance.md, "Measuring").
//
// The process that runs a group's program counts what it does (meter), and tells the server that has
// it once a minute, on a line (or that is the same process). The server adds what it sees itself: how
// long clients waited, which values of the keys they named, and what the machine has left. All that
// goes into its ledger: the last hour's in JOURNAL.load.now, written each minute, and the
// hours before in JOURNAL.load, one line for each group and hour, for nine days. None of it is
// part of the state, and no event waits for it.
//
// Several lines may be about the same hour and group (of a server that was started again,
// or of several servers): they are added up when they are read (loadtext.go).
package main

import (
	"bufio"
	"cmp"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const (
	// waitSteps is how many lengths of a client's wait are told apart, from 0.1 ms to 100 s:
	// step i is up to 0.1 ms * 10^(i * 6/40)
	waitSteps = 40
	// busiest is how many values of a key are counted
	busiest = 32
	// keptLoad is how long the hours are kept: a week, and the days that a change is compared with (balance.go)
	keptLoad = 9 * 24 * time.Hour
	// longKey: a longer value is counted by its beginning
	longKey = 80
)

// ---- in the process that runs the program

// meter counts what the program does.
type meter struct {
	events, busy, related, reads atomic.Int64 // (the last three in ns)
	all                          atomic.Int64 // busy, but never taken
}

// did notes a call of serve.ray's function fn that took d. (A nil meter: no.)
func (m *meter) did(fn string, args []any, res any, d time.Duration) {
	if m == nil {
		return
	}
	n := 0
	switch fn {
	case "grpc.request", "grpc.now", "grpc.reply", "answered":
		n = 1
	case "grpc.many":
		if len(args) > 0 {
			if texts, ok := args[0].([][2]string); ok {
				n = len(texts)
			}
		}
	case "follow":
		if len(args) > 0 {
			if lines, ok := args[0].([]string); ok {
				for _, l := range lines {
					if !strings.HasPrefix(l, ".sent ") {
						n++
					}
				}
			}
		}
	case "tick":
		if res != true {
			return
		}
		n = 1
	case "handle":
		if len(args) > 0 {
			if req, ok := args[0].(map[string]any); ok && req["method"] != "GET" && req["method"] != "HEAD" {
				n = 1
				break
			}
		}
		m.reads.Add(int64(d))
		return
	case "part":
		m.reads.Add(int64(d))
		return
	default:
		return
	}
	m.events.Add(int64(n))
	m.busy.Add(int64(d))
	m.all.Add(int64(d))
}

// took is how long the program worked for events so far, in ns.
func (m *meter) took() int64 {
	if m == nil {
		return 0
	}
	return m.all.Load()
}

// metered is what a meter counted in a minute.
type metered struct {
	Events  int `json:"events"`
	Busy    int `json:"busy"` // ms, as the others
	Related int `json:"related,omitempty"`
	Reads   int `json:"reads,omitempty"`
}

// take is what it counted since the last time.
func (m *meter) take() metered {
	ms := func(n *atomic.Int64) int {
		v := n.Load() / 1e6
		n.Add(-v * 1e6) // (what is less than one goes to the next)
		return int(v)
	}
	return metered{int(m.events.Swap(0)), ms(&m.busy), ms(&m.related), ms(&m.reads)}
}

// tellsLoad begins the line with which a group's process says that to its server.
const tellsLoad = "raisinserve: load "

// tells says it each minute.
func (m *meter) tells() {
	for {
		time.Sleep(time.Until(time.Now().Truncate(time.Minute).Add(time.Minute - 2*time.Second)))
		if t := m.take(); t != (metered{}) {
			data, _ := json.Marshal(t)
			fmt.Fprintf(os.Stderr, "%s%s\n", tellsLoad, data)
		}
		time.Sleep(3 * time.Second)
	}
}

// ---- in the server

// loadLine is an hour of a group at a server, or (Group 0) of the server.
type loadLine struct {
	T     int64  `json:"t"` // the hour's beginning, in seconds since 1970
	Group int    `json:"group,omitempty"`
	As    string `json:"as,omitempty"` // what it is here: "leads" or "backs"; or "asked": of its clients' requests

	// by minute; busy, ... in ms
	Events  []int `json:"events,omitempty"`
	Busy    []int `json:"busy,omitempty"`
	Related []int `json:"related,omitempty"`
	Reads   []int `json:"reads,omitempty"`
	Longest []int `json:"longest,omitempty"`

	Waits  []int      `json:"waits,omitempty"`  // how many clients waited so long, by step
	Keys   []keyCount `json:"keys,omitempty"`   // the busiest values of the independent keys
	Data   []keyCount `json:"data,omitempty"`   // ... of the related key
	Of     int        `json:"of,omitempty"`     // how many requests named an independent key
	OfData int        `json:"ofdata,omitempty"` // ... the related one

	Memory int64 `json:"memory,omitempty"` // MB: the most of its processes in the hour
	Disk   int64 `json:"disk,omitempty"`   // MB: its journal, and the files beside it

	// of a server
	Cores     int     `json:"cores,omitempty"`
	Own       []int   `json:"own,omitempty"`   // thousandths of a core that its processes took, by minute
	Other     []int   `json:"other,omitempty"` // ... that everything else on the machine took
	Free      []int64 `json:"free,omitempty"`  // MB of memory, the least
	MemoryAll int64   `json:"memory_all,omitempty"`
	DiskFree  int64   `json:"disk_free,omitempty"` // MB, the least in the hour
	DiskAll   int64   `json:"disk_all,omitempty"`
}

// keyCount is about how many events a value had, and in its busiest minute.
type keyCount struct {
	Value string `json:"v"`
	N     int    `json:"n"`
	Burst int    `json:"b"`
}

// sketch counts the busiest of any number of values: the one that has the fewest gives
// its place, and its count, to a new one (so a count may be too high, by at most that).
type sketch struct {
	at    map[string]*valueCount
	total int
}

type valueCount struct{ n, before, burst int } // before: n at the minute's beginning

func (s *sketch) add(v string) {
	if len(v) > longKey {
		v = strings.ToValidUTF8(v[:longKey], "") + "..."
	}
	s.total++
	if c := s.at[v]; c != nil {
		c.n++
		return
	}
	if s.at == nil {
		s.at = map[string]*valueCount{}
	}
	if len(s.at) < busiest {
		s.at[v] = &valueCount{n: 1}
		return
	}
	least := ""
	for k, c := range s.at {
		if least == "" || c.n < s.at[least].n {
			least = k
		}
	}
	n := s.at[least].n
	delete(s.at, least)
	s.at[v] = &valueCount{n: n + 1, before: n}
}

func (s *sketch) minute() {
	for _, c := range s.at {
		c.burst, c.before = max(c.burst, c.n-c.before), c.n
	}
}

func (s *sketch) counts() []keyCount {
	var out []keyCount
	for v, c := range s.at {
		out = append(out, keyCount{v, c.n, max(c.burst, c.n-c.before)})
	}
	slices.SortFunc(out, func(a, b keyCount) int { return cmp.Or(b.N-a.N, strings.Compare(a.Value, b.Value)) })
	return out
}

// ledger is what a server noted.
type ledger struct {
	path string // JOURNAL.load
	room *room
	// groups is what runs here, by number: whether it leads, its process, and its journal
	groups func() map[int]groupHere
	own    *meter // of the program that this process runs itself, as group 1; or nil

	mu    sync.Mutex
	hour  time.Time // that the rest is of
	lines map[string]*loadLine
	keys  map[int]*[2]sketch // by group: of the independent keys, and the related one
	cpu   map[int]int64      // ticks of each process, when it was looked at last
	busy  int64              // ... of the machine
	stop  chan struct{}
}

type groupHere struct {
	leads   bool
	pid     int
	journal string
}

// newLedger goes on with what is noted beside the journal.
func newLedger(journal string, r *room, own *meter, groups func() map[int]groupHere) *ledger {
	l := &ledger{path: journal + ".load", room: r, own: own, groups: groups, stop: make(chan struct{})}
	l.begin(time.Now())
	if data, err := os.ReadFile(l.path + ".now"); err == nil {
		l.append(data)
		os.Remove(l.path + ".now")
	}
	l.forget(time.Now())
	l.look(time.Now())
	go func() {
		for {
			next := time.Now().Truncate(time.Minute).Add(time.Minute)
			select {
			case <-l.stop:
				return
			case <-time.After(time.Until(next)):
			}
			l.minute(next.Add(-time.Minute), next)
		}
	}()
	return l
}

func (l *ledger) begin(now time.Time) {
	l.hour, l.lines, l.keys = now.Truncate(time.Hour), map[string]*loadLine{}, map[int]*[2]sketch{}
}

// line is the hour's, of group k as that. Under mu.
func (l *ledger) line(k int, as string) *loadLine {
	key := fmt.Sprint(k, " ", as)
	n := l.lines[key]
	if n == nil {
		n = &loadLine{T: l.hour.Unix(), Group: k, As: as}
		l.lines[key] = n
	}
	return n
}

func put[T int | int64](mins *[]T, at time.Time, v T, how func(was, v T) T) {
	i := at.Minute()
	for len(*mins) <= i {
		*mins = append(*mins, 0)
	}
	(*mins)[i] = how((*mins)[i], v)
}

// coresHere is how many cores this server has. RAISINSERVE_CORES=N has it say another number, for tests.
func coresHere() int {
	if n, err := strconv.Atoi(os.Getenv("RAISINSERVE_CORES")); err == nil && n > 0 {
		return n
	}
	return runtime.NumCPU()
}

func sum(a, b int) int { return a + b }

// waitStep is which step a wait is of.
func waitStep(d time.Duration) int {
	if d <= 100*time.Microsecond {
		return 0
	}
	return min(waitSteps, int(math.Ceil(math.Log10(float64(d)/1e5)*waitSteps/6-1e-9)))
}

// stepWait is the longest wait of a step.
func stepWait(i int) time.Duration {
	return time.Duration(1e5 * math.Pow(10, float64(i)*6/waitSteps))
}

// waited notes that a client waited for d for the answer to a request for group k.
func (l *ledger) waited(k int, d time.Duration) {
	if l == nil {
		return
	}
	now := time.Now()
	l.mu.Lock()
	defer l.mu.Unlock()
	n := l.line(k, "asked")
	if n.Waits == nil {
		n.Waits = make([]int, waitSteps+1)
	}
	n.Waits[waitStep(d)]++
	put(&n.Longest, now, int(d.Milliseconds()), func(a, b int) int { return max(a, b) })
}

// named notes that a request for group k named the value v, of the related key or else of an
// independent one.
func (l *ledger) named(k int, related bool, v string) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	s := l.keys[k]
	if s == nil {
		s = &[2]sketch{}
		l.keys[k] = s
	}
	if related {
		s[1].add(v)
	} else {
		s[0].add(v)
	}
}

// told notes what the process that runs group k says of a minute.
func (l *ledger) told(k int, m metered, at time.Time) {
	if l == nil {
		return
	}
	as := "backs"
	if l.groups()[k].leads {
		as = "leads"
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	n := l.line(k, as)
	put(&n.Events, at, m.Events, sum)
	put(&n.Busy, at, m.Busy, sum)
	if m.Related > 0 {
		put(&n.Related, at, m.Related, sum)
	}
	if m.Reads > 0 {
		put(&n.Reads, at, m.Reads, sum)
	}
}

// heard takes a line that a group's process says, if it is of its meter.
func (l *ledger) heard(k int, line string) bool {
	data, ok := strings.CutPrefix(line, tellsLoad)
	if !ok {
		return false
	}
	var m metered
	if json.Unmarshal([]byte(data), &m) == nil {
		l.told(k, m, time.Now())
	}
	return true
}

// minute ends one: it writes the hour so far, and the hour if it is over.
func (l *ledger) minute(of, now time.Time) {
	l.look(of)
	l.mu.Lock()
	for _, s := range l.keys {
		s[0].minute()
		s[1].minute()
	}
	data := l.text()
	over := !now.Truncate(time.Hour).Equal(l.hour)
	if over {
		l.begin(now)
	}
	l.mu.Unlock()
	if l.room.diskCritical() {
		return // (the last that the disk is for)
	}
	if !over {
		os.WriteFile(l.path+".now", data, 0o644) // (as a whole or not: a line cut short is left out)
		return
	}
	l.append(data)
	os.Remove(l.path + ".now")
	if now.Hour() == 0 {
		l.forget(now)
	}
}

// look notes what the server's processes took, and what the machine has left.
func (l *ledger) look(of time.Time) {
	here := l.groups()
	if l.own != nil {
		l.told(1, l.own.take(), of)
	}
	own, sizes := processes(os.Getpid())
	busy := machineBusy()
	disk := map[int]int64{}
	for k, g := range here {
		if g.journal != "" {
			disk[k] = (&room{dir: dirOf(g.journal), name: baseOf(g.journal)}).used() >> 20
		}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if !of.Truncate(time.Hour).Equal(l.hour) {
		return
	}
	s := l.line(0, "")
	s.Cores = coresHere()
	if l.cpu != nil {
		var ticks int64
		for pid, n := range own {
			ticks += max(0, n-l.cpu[pid])
		}
		milli := func(ticks int64) int { return int(ticks * 10 / 60) } // (ticks are hundredths of a second)
		put(&s.Own, of, milli(ticks), sum)
		if busy >= 0 {
			put(&s.Other, of, milli(max(0, busy-l.busy-ticks)), sum)
		}
	}
	l.cpu, l.busy = own, busy
	if l.room != nil {
		if v := l.room.memoryFree.Load(); v >= 0 {
			put(&s.Free, of, v>>20, func(_, v int64) int64 { return v })
			s.MemoryAll = l.room.memoryAll.Load() >> 20
		}
		if v := l.room.diskFree.Load(); v >= 0 && l.room.dir != "" {
			if v >>= 20; s.DiskFree == 0 || v < s.DiskFree {
				s.DiskFree = max(v, 1)
			}
			s.DiskAll = l.room.diskTotal.Load() >> 20
		}
	}
	for k, g := range here {
		as := "backs"
		if g.leads {
			as = "leads"
		}
		n := l.line(k, as)
		n.Memory = max(n.Memory, sizes(g.pid)>>20)
		n.Disk = disk[k]
	}
}

// text is the hour's lines so far. Under mu.
func (l *ledger) text() []byte {
	for k, s := range l.keys {
		if n := l.line(k, "asked"); true {
			n.Keys, n.Data, n.Of, n.OfData = s[0].counts(), s[1].counts(), s[0].total, s[1].total
		}
	}
	var out []byte
	names := make([]string, 0, len(l.lines))
	for name := range l.lines {
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		if data, err := json.Marshal(l.lines[name]); err == nil {
			out = append(append(out, data...), '\n')
		}
	}
	return out
}

func (l *ledger) append(data []byte) {
	f, err := os.OpenFile(l.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
	if err == nil {
		f.Write(data)
		f.Close()
	}
}

// forget leaves out of the file what is older than a week.
func (l *ledger) forget(now time.Time) {
	lines := readLoad(l.path, now)
	st, err := os.Stat(l.path)
	if err != nil {
		return
	}
	var out []byte
	for _, n := range lines {
		if data, err := json.Marshal(n); err == nil {
			out = append(append(out, data...), '\n')
		}
	}
	if int64(len(out)) < st.Size() {
		if os.WriteFile(l.path+".new", out, 0o644) == nil {
			os.Rename(l.path+".new", l.path)
		}
	}
}

// all is what is noted, this hour's too.
func (l *ledger) all() []loadLine {
	if l == nil {
		return nil
	}
	l.look(time.Now())
	l.mu.Lock()
	data := l.text()
	l.mu.Unlock()
	return append(readLoad(l.path, time.Now()), parseLoad(bufio.NewReader(strings.NewReader(string(data))), time.Now())...)
}

// close writes what there is.
func (l *ledger) close() {
	if l == nil {
		return
	}
	close(l.stop)
	l.minute(time.Now(), time.Now())
}

// readLoad is a file's lines that are of the last week.
func readLoad(path string, now time.Time) []loadLine {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	return parseLoad(bufio.NewReader(f), now)
}

func parseLoad(in *bufio.Reader, now time.Time) []loadLine {
	var out []loadLine
	for {
		line, err := in.ReadBytes('\n')
		var n loadLine
		if err == nil && json.Unmarshal(line, &n) == nil && now.Sub(time.Unix(n.T, 0)) < keptLoad {
			out = append(out, n)
		}
		if err != nil {
			return out
		}
	}
}

// ---- what processes take (Linux; elsewhere nothing is known)

// processes is the ticks that each of pid and the processes that it started, and so on, took so
// far; and sizes, the memory that one of them has, with those that it started.
func processes(pid int) (ticks map[int]int64, sizes func(pid int) int64) {
	children, all := map[int][]int{}, map[int]int64{}
	stats, _ := filepath.Glob("/proc/[0-9]*/stat")
	for _, f := range stats {
		data, err := os.ReadFile(f)
		if err != nil {
			continue
		}
		text := string(data)
		rest := strings.Fields(text[strings.LastIndexByte(text, ')')+1:])
		id, _ := strconv.Atoi(strings.Split(f, "/")[2])
		if len(rest) < 13 {
			continue
		}
		parent, _ := strconv.Atoi(rest[1])
		user, _ := strconv.ParseInt(rest[11], 10, 64)
		system, _ := strconv.ParseInt(rest[12], 10, 64)
		children[parent] = append(children[parent], id)
		all[id] = user + system
	}
	tree := func(pid int) []int {
		of := []int{pid}
		for i := 0; i < len(of); i++ {
			of = append(of, children[of[i]]...)
		}
		return of
	}
	ticks = map[int]int64{}
	for _, id := range tree(pid) {
		if n, ok := all[id]; ok {
			ticks[id] = n
		}
	}
	return ticks, func(pid int) (n int64) {
		if pid == 0 {
			return 0
		}
		for _, id := range tree(pid) {
			if data, err := os.ReadFile(fmt.Sprintf("/proc/%d/statm", id)); err == nil {
				if f := strings.Fields(string(data)); len(f) > 1 {
					pages, _ := strconv.ParseInt(f[1], 10, 64)
					n += pages * int64(os.Getpagesize())
				}
			}
		}
		return n
	}
}

// machineBusy is the ticks that the machine's cores worked so far, or -1.
func machineBusy() int64 {
	data, err := os.ReadFile("/proc/stat")
	if err != nil {
		return -1
	}
	line, _, _ := strings.Cut(string(data), "\n")
	f := strings.Fields(line)
	if len(f) < 9 || f[0] != "cpu" {
		return -1
	}
	var n int64
	for i, v := range f[1:9] { // (user nice system idle iowait irq softirq steal)
		if i != 3 && i != 4 {
			t, _ := strconv.ParseInt(v, 10, 64)
			n += t
		}
	}
	return n
}
