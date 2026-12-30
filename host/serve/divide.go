// Dividing a group of a cluster while it takes events (raisinserve
// --divide=K; EXTENSIONS.md, "Dividing a group"; design/balance.md).
//
// Group K's program has one group's rows, and one core's worth of events. To
// divide it, another group begins as a copy of it, with its journal so far, and
// follows it (pulls): it proposes to its own copies each line that K's have agreed
// on. It takes no requests, and gives its program no line of its own. Once it is
// level, and its copies are there, K's copies agree on one more line of
// their journal, `\0divide {...}` (split). At that line K's program drops the rows that go to the
// new group; and the new one, which gets the line as its own half's, drops those that stay, and leads
// from then on. As it is a line of the journal, every copy, and every replay,
// does the same at the same event (compiler/ext/reactive.ray, "whose row it
// is", which has the rows of each).
//
// The servers' list (clusterState.Divisions) says that the new group is there,
// and, once it leads, that the division is done: from then on, a request's group is found
// by one more bit of its key (layout.of). A server in front that doesn't know that yet
// says so with each request (its epoch: the newest division of the group that it knows), and the
// group doesn't take it: it is sent again once that server knows.
package main

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
)

// split says how a group is divided: it is the text of the journal's line. The keys
// (an independent key's value; with several such keys, after its field and "=") go to
// the new group, or stay, by a bit of their hash, but for those named.
type split struct {
	New   int      `json:"new"` // the new group's number (first: divideLine)
	Goes  []string `json:"goes"`
	Stays []string `json:"stays"`
	// Only: only what has this value of the related key goes (--spread), or ""
	Only  string `json:"only"`
	Named int    `json:"named"` // 1: there are several independent keys
	Mine  int    `json:"mine"`  // 1: the group whose journal has it is the new one
	// Calls are the calls to other systems that had no reply (callKey): the other half makes none again
	Calls []string `json:"calls,omitempty"`
}

// division is one that the servers agreed on.
type division struct {
	Of int `json:"of"`
	At int `json:"at"` // clusterState.Version, when it began
	split
	// Going: group Of may be told to divide, or was
	Going bool `json:"going,omitempty"`
	// Done: requests go to the new group
	Done bool `json:"done,omitempty"`
	// When it was done, in seconds since 1970, and What it is for, for people
	When int64  `json:"when,omitempty"`
	What string `json:"-"`
}

const divideLine, ownsLine = "\x00divide ", "\x00owns "

// line is the journal's line.
func (s split) line(mine int) string {
	s.Mine = mine
	if s.Goes == nil {
		s.Goes = []string{}
	}
	if s.Stays == nil {
		s.Stays = []string{}
	}
	return divideLine + plainJSON(s)
}

// plainJSON is v in JSON, with no more escapes than there have to be (the program reads it).
func plainJSON(v any) string {
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false)
	enc.Encode(v)
	return strings.TrimSuffix(out.String(), "\n")
}

func splitOf(line string) *split {
	text, ok := strings.CutPrefix(line, divideLine)
	s := &split{}
	if !ok || json.Unmarshal([]byte(text), s) != nil {
		return nil
	}
	return s
}

// half says whether an event goes to the new group (compiler/ext/reactive.ray's _r_half
// says the same of a row): v is its value of the i-th independent key, field, and a
// that of the related key.
func (s *split) half(i int, field, v, a string) bool {
	if s.Only != "" && (a != s.Only || i != 0) {
		return false
	}
	key := v
	if s.Named == 1 {
		key = field + "=" + v
	}
	if slices.Contains(s.Goes, key) {
		return true
	}
	if slices.Contains(s.Stays, key) {
		return false
	}
	return hashBit(v, s.New)
}

// hashBit is a bit of v's hash, another for each group n (that there was one is no
// reason for the next to be the same).
func hashBit(v string, n int) bool {
	h := hashOf(v)
	h ^= uint32(n) * 0x1e3779b1
	h ^= h >> 15
	h *= 0x2c1b3c6d
	h ^= h >> 12
	h *= 0x297a2d39
	return h>>15&1 == 1
}

// base is how many groups there were before any was divided: a key's hash is of these.
func (s *clusterState) base() int { return len(s.Groups) - len(s.Divisions) }

// done is the divisions that requests go by.
func (s *clusterState) done() []division {
	return slices.DeleteFunc(slices.Clone(s.Divisions), func(d division) bool { return !d.Done })
}

// pending is the division that isn't done yet, or nil: there is one at a time.
func (s *clusterState) pending() *division {
	if n := len(s.Divisions); n > 0 && !s.Divisions[n-1].Done {
		return &s.Divisions[n-1]
	}
	return nil
}

// epochOf is the newest of the divisions that group k is a half of: the new group's number, or 0.
func epochOf(k int, divs []division) int {
	for _, d := range slices.Backward(divs) {
		if d.Of == k || d.New == k {
			return d.New
		}
	}
	return 0
}

// keysFor is which keys group k gives new members after these divisions: at, at + n, at + 2n...
func keysFor(k, base int, divs []division) (at, n int) {
	at, n = k, base
	from := 0
	if k > base {
		i := slices.IndexFunc(divs, func(d division) bool { return d.New == k })
		if i < 0 {
			return at, n
		}
		at, n = keysFor(divs[i].Of, base, divs[:i])
		at, n, from = at+n, 2*n, i+1
	}
	for _, d := range divs[from:] {
		if d.Of == k {
			n *= 2
		}
	}
	return at, n
}

// rootOf is the group that k came of, by divisions: one of the first ones.
func rootOf(k, base int, divs []division) int {
	for k > base {
		i := slices.IndexFunc(divs, func(d division) bool { return d.New == k })
		if i < 0 {
			break
		}
		k = divs[i].Of
	}
	return k
}

// ---- the server in front: which groups there are

// layout is the groups that this server knows. It is never changed: another takes its place.
type layout struct {
	all  []*group   // each that there is: group k at k-1
	base int        // how many there were first
	divs []division // those that are done
	// changed is closed when another layout takes its place
	changed chan struct{}
}

func (g *groups) every() []*group {
	if l := g.at.Load(); l != nil {
		return l.all
	}
	return nil // (it only begins)
}

// live are the groups that take requests, in order.
func (l *layout) live() []*group {
	out := slices.Clone(l.all[:l.base])
	for _, d := range l.divs {
		out = append(out, l.all[d.New-1])
	}
	return out
}

func (g *groups) live() []*group { return g.at.Load().live() }

// among is these groups, of the first ones, and the ones that were made of them that have the data of
// a, a value of the related key.
func (l *layout) among(some []*group, a string) []*group {
	out := slices.Clone(some)
	for _, d := range l.divs {
		if (d.Only == "" || d.Only == a) && slices.Contains(out, l.all[d.Of-1]) {
			out = append(out, l.all[d.New-1])
		}
	}
	return out
}

// half is which half of gr, one of the first groups, an event is for (split.half).
func (l *layout) half(gr *group, i int, field, v, a string) *group {
	for _, d := range l.divs {
		if d.Of == gr.number && d.half(i, field, v, a) {
			gr = l.all[d.New-1]
		}
	}
	return gr
}

func (l *layout) epoch(gr *group) int { return epochOf(gr.number, l.divs) }

// lays has the groups be as the servers' list says; follow runs a group's copies here.
func (g *groups) lays(s *clusterState, follow func(gr *group)) {
	was := g.at.Load()
	divs := s.done()
	if was != nil && len(was.all) >= len(s.Groups) && len(was.divs) == len(divs) {
		return
	}
	now := &layout{base: s.base(), divs: divs, changed: make(chan struct{})}
	var fresh []*group
	if was != nil {
		now.all = slices.Clone(was.all)
	}
	// (one that isn't there after all, as the division was called off, stays: another may come in its place)
	for k := len(now.all) + 1; k <= len(s.Groups); k++ {
		gr := g.newGroup(k)
		gr.known = now.epoch(gr)
		now.all = append(now.all, gr)
		fresh = append(fresh, gr)
	}
	// (what every group takes that is on its way to one that was divided: related.go)
	g.relating.Lock()
	if was != nil {
		for _, d := range divs[min(len(was.divs), len(divs)):] {
			now.all[d.Of-1].shares(now.all[d.New-1], d.Only)
		}
	}
	g.at.Store(now)
	g.relating.Unlock()
	if was != nil {
		close(was.changed)
	}
	for _, gr := range fresh {
		follow(gr)
	}
}

// newGroup is group k, as this server is to reach it.
func (g *groups) newGroup(k int) *group {
	gr := &group{g: g, number: k, proxied: g.proxy, conns: map[string]*grpc.ClientConn{}}
	gr.reach()
	return gr
}

// notes keeps with the journal how the events are split; n: the first groups.
func (g *groups) notes(split string, n int) error {
	is := groupsOf{Split: split, Groups: n}
	if s := g.state(); s != nil {
		for _, d := range s.Divisions {
			if d.Going {
				is.Divided++
			}
		}
	}
	return noteSplit(g.journal, is)
}

// watches takes in the groups that come, until this server leaves.
func (g *groups) watches(follow func(gr *group)) {
	for {
		s, changed := g.cluster.now()
		if s.member(g.cluster.name) == nil {
			return
		}
		if len(s.Divisions) > 0 {
			if err := g.notes(g.routes.Load().split, s.base()); err != nil {
				say("%v", err)
			}
		}
		g.lays(s, follow)
		select {
		case <-g.closing:
			return
		case <-changed:
		}
	}
}

const (
	// staleMark marks an answer (a gRPC trailer, a header) of a group that was divided, and took nothing, as
	// whoever asked doesn't know that yet
	staleMark = "raisin-divided"
	// epochMark is what the server in front knows of the group (a number), and keyMark whose the
	// request is (keyText), with a request
	epochMark = "raisin-epoch"
	keyMark   = "raisin-key-bin"
	// dividing is how long a request waits until its server knows where it goes
	dividing = 20 * time.Second
)

// keyOf is a request's keys, for the group that may be divided while it waits.
type keyOf struct {
	I     int    `json:"i"`
	Field string `json:"field"`
	V     string `json:"v"`
	A     string `json:"a"`
}

// waits is a request that has no answer yet, of those that the group took.
type waits struct {
	key  *keyOf
	name string // the method's
	id   any
}

// newer waits until this server knows of another division of gr than known (or for a while).
func (g *groups) newer(ctx context.Context, gr *group, known int) bool {
	limit := time.After(dividing)
	for {
		now := g.at.Load()
		if now.epoch(gr) > known {
			return true
		}
		select {
		case <-now.changed:
		case <-ctx.Done():
			return false
		case <-g.closing:
			return false
		case <-limit:
			return false
		}
	}
}

// ---- the program's part in it, in the process of a group's copy

// halfOf is what a copy is told (place.Half) while a division of its group, or that made its group,
// isn't done yet.
type halfOf struct {
	division
	Servers []string `json:"servers"` // where the copies of group Of are
}

// halves is what a copy knows of the divisions of its group.
type halves struct {
	mu    sync.Mutex
	last  *split // the last that is in the journal, or nil
	fresh bool   // the journal began with a snapshot: what was before is told only (place.Epoch)
	owned string // the last ownsLine in the journal
	busy  bool   // the program is being divided
	slow  time.Time
}

func (c *copies) own() int { return c.net.group }

// scan looks for the last division in the journal: each time that the program starts.
func (c *copies) scan() error {
	h := &c.halves
	h.mu.Lock()
	defer h.mu.Unlock()
	h.last, h.owned, h.fresh = nil, "", false
	if _, err := os.Stat(c.journal + ".snapshot"); err == nil {
		h.fresh = true
	}
	f, err := os.Open(c.journal)
	if os.IsNotExist(err) {
		return nil
	} else if err != nil {
		return err
	}
	defer f.Close()
	r := bufio.NewReaderSize(f, 1<<20)
	for start := true; ; {
		piece, err := r.ReadSlice('\n')
		if start && len(piece) > 0 && piece[0] == 0 {
			line := string(piece)
			for err == bufio.ErrBufferFull {
				piece, err = r.ReadSlice('\n')
				line += string(piece)
			}
			line = strings.TrimSuffix(line, "\n")
			if s := splitOf(line); s != nil {
				h.last = s
			} else if strings.HasPrefix(line, ownsLine) {
				h.owned = line
			}
		}
		start = err == nil
		if err == io.EOF {
			return nil
		} else if err != nil && err != bufio.ErrBufferFull {
			return err
		}
	}
}

// epoch is the newest division of the group that the group has had.
func (c *copies) epoch() int {
	n := c.moves.now().Epoch
	c.halves.mu.Lock()
	defer c.halves.mu.Unlock()
	if c.halves.last != nil {
		n = max(n, c.halves.last.New)
	}
	return n
}

// hasHad is the newest that this copy's program has had: one that follows may be behind. false: it is
// having one.
func (c *copies) hasHad() (int, bool) {
	told := c.moves.now().Epoch
	h := &c.halves
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	if h.last != nil {
		n = h.last.New
	}
	if h.fresh {
		n = max(n, told)
	}
	return n, h.busy
}

// shadows says whether this group only follows the one that it is to have half of.
func (c *copies) shadows() bool {
	h := c.moves.now().Half
	return h != nil && h.New == c.own() && c.epoch() < h.New
}

// leadsNow says whether this copy's group gets its events from here.
func (c *copies) leadsNow() bool { return c.leading.Load() && !c.shadows() }

// numbers is which keys the program gives new members ("K/N"; "": all), and whether the group was divided.
func (c *copies) numbers() (string, bool) {
	to := c.moves.now()
	c.halves.mu.Lock()
	defer c.halves.mu.Unlock()
	s := c.halves.last
	if to.Keys == "" || s == nil || s.New <= to.Epoch {
		return to.Keys, to.Epoch > 0
	}
	at, n := 0, 1
	fmt.Sscanf(to.Keys, "%d/%d", &at, &n)
	if s.Mine == 1 {
		at += n
	}
	return fmt.Sprintf("%d/%d", at, 2*n), true
}

// halving is before the program is given these lines, and halved after it was: one may be
// that it is divided. Under mu.
func (c *copies) halving(lines []string) {
	if slices.ContainsFunc(lines, func(l string) bool { return strings.HasPrefix(l, divideLine) }) {
		c.halves.mu.Lock()
		c.halves.busy = true
		c.halves.mu.Unlock()
	}
}

func (c *copies) halved(lines []string) error {
	for _, line := range lines {
		if !strings.HasPrefix(line, "\x00") {
			continue
		}
		s := splitOf(line)
		c.halves.mu.Lock()
		if strings.HasPrefix(line, ownsLine) {
			c.halves.owned = line
		}
		if s != nil {
			c.halves.last, c.halves.busy = s, false
		}
		c.halves.mu.Unlock()
		if s != nil && c.apart != nil {
			if err := c.apart(s); err != nil {
				return err
			}
		}
	}
	return nil
}

// apart sees to the requests and calls that were the other half's. Under the lock.
func (g *grpcHost) apart(s *split) error {
	for ch, w := range g.whose {
		if s.Mine == 0 && s.half(w.key.I, w.key.Field, w.key.V, w.key.A) {
			ch <- answer{err: g.notLeading()} // (the other group won't answer it: as at a failover)
			g.drop(w.name, w.id, ch)
		}
	}
	if !g.callsOthers() {
		return nil
	}
	res, err := g.call("calls")
	if err != nil {
		return err
	}
	has := map[string]bool{}
	for _, c := range listOf(res) {
		t := listOf(c) // (method, id, value)
		name, _ := t[0].(string)
		has[callKey(name, t[1], t[2])] = true
	}
	for _, c := range g.calls.cut() {
		if k := callKey(c.name, c.id, c.v); !has[k] || s.Mine == 1 && !slices.Contains(s.Calls, k) {
			g.calls.over(k, false)
		}
	}
	return nil
}

// ownsNow tells the program which keys the groups go by, if it wasn't told so by this copy. While it leads, under mu.
func (c *copies) ownsNow(sv *serveRay) error {
	to := c.moves.now().Owns
	c.halves.mu.Lock()
	had := c.halves.owned
	c.halves.mu.Unlock()
	if to == "" || ownsLine+to == had || c.shadows() {
		return nil
	}
	if _, _, err := sv.call("line", ownsLine+to); err != nil {
		return err
	}
	return c.halved([]string{ownsLine + to})
}

// heeds keeps to what this copy is told of keys and divisions.
func (c *copies) heeds(sv *serveRay) {
	for ; !c.stopping.Load(); time.Sleep(200 * time.Millisecond) {
		if !c.leading.Load() {
			continue
		}
		to := c.moves.now()
		c.halves.mu.Lock()
		same := to.Owns == "" || ownsLine+to.Owns == c.halves.owned
		c.halves.mu.Unlock()
		if !same && !c.shadows() {
			c.mu.Lock()
			if c.takes() {
				if err := c.ownsNow(sv); err != nil {
					say("%v", err)
				}
			}
			c.mu.Unlock()
		}
	}
}

// ---- what the new group asks of the other's copy that leads

type pullAsk struct {
	// Try: only say whether the group can be divided so
	Try *split `json:"try,omitempty"`

	At      int64  `json:"at"`     // how much of the journal it has
	Sent    int64  `json:"sent"`   // ... and of what was sent (host/run.mjs, "Releases")
	Release string `json:"of"`     // which release the journal is of
	Divide  *split `json:"divide"` // the group is to be divided now, if it isn't, and At is near
}

type pullAnswer struct {
	Error string `json:"error,omitempty"`
	Final bool   `json:"final,omitempty"` // it isn't divided, and won't be
	Said  string `json:"said,omitempty"`  // to Try: what each half would lose
	// Size is how many bytes of the journal follow, whole lines, and Left how many there are after those
	Size int64      `json:"size"`
	Left int64      `json:"left"`
	Sent []sentLine `json:"sent,omitempty"`
}

// sentLine is what was noted as sent, once the journal had that many bytes.
type sentLine struct {
	Offset int64           `json:"offset"`
	Sent   json.RawMessage `json:"sent"`
}

const (
	// pullMost is about how much one answer holds, and pullLines how many lines
	pullMost, pullLines = 1 << 20, 400
	// nearly is how far behind the new group may be when the other is divided
	nearly = 64 << 10
)

// sentPath is where a journal's current release notes what was sent.
func sentPath(journal string) string {
	n, err := os.ReadFile(filepath.Join(journal+".releases", "current"))
	if err != nil {
		return ""
	}
	return filepath.Join(journal+".releases", strings.TrimSpace(string(n)), "sent")
}

func sizeOf(path string) int64 {
	st, err := os.Stat(path)
	if err != nil {
		return 0
	}
	return st.Size()
}

// pulled answers those questions, on conn.
func (c *copies) pulled(conn net.Conn) {
	in := json.NewDecoder(conn)
	for {
		var ask pullAsk
		if in.Decode(&ask) != nil {
			return
		}
		a, data := c.pulledOnce(&ask)
		conn.SetWriteDeadline(time.Now().Add(20 * time.Second))
		if json.NewEncoder(conn).Encode(a) != nil {
			return
		}
		if _, err := conn.Write(data); err != nil {
			return
		}
	}
}

func (c *copies) pulledOnce(ask *pullAsk) (a *pullAnswer, data []byte) {
	fail := func(err error, final bool) (*pullAnswer, []byte) {
		return &pullAnswer{Error: err.Error(), Final: final}, nil
	}
	if ask.Try == nil {
		// (for a while, until there is more)
		for end := time.Now().Add(100 * time.Millisecond); ask.Divide == nil && time.Now().Before(end) && sizeOf(c.journal) <= ask.At; {
			time.Sleep(2 * time.Millisecond)
		}
	}
	c.mu.Lock()
	if !c.takes() || c.tries == nil {
		c.mu.Unlock()
		return fail(errNotLeading, false)
	}
	if ask.Try != nil {
		defer c.mu.Unlock()
		said, err := c.tries(ask.Try)
		if err != nil {
			return fail(err, true)
		}
		return &pullAnswer{Said: said}, nil
	}
	if releaseNow(c.journal) != ask.Release {
		defer c.mu.Unlock()
		return fail(errors.New("the program went over to another release meanwhile"), ask.Divide != nil && c.epoch() < ask.Divide.New)
	}
	size, err := validSize(c.journal)
	if err == nil && ask.Divide != nil && c.epoch() < ask.Divide.New && size-ask.At <= nearly {
		began := time.Now()
		if _, err := c.tries(ask.Divide); err != nil {
			defer c.mu.Unlock()
			return fail(err, true)
		}
		if err := c.divides(ask.Divide); err != nil {
			defer c.mu.Unlock()
			return fail(err, false)
		}
		c.at("divided") // (the group has its half, and the new one doesn't know)
		say("group %d has half of it from now on (it took %.2f s to drop that)", ask.Divide.New, time.Since(began).Seconds())
		size, err = validSize(c.journal)
	}
	var sent []sentLine
	if err == nil {
		sent, err = sentAfter(sentPath(c.journal), ask.Sent)
	}
	c.mu.Unlock()
	if err != nil {
		return fail(err, false)
	}
	if size < ask.At {
		return fail(errors.New("it has another journal"), false)
	}
	if data, err = linesFrom(c.journal, ask.At, size); err != nil {
		return fail(err, false)
	}
	a = &pullAnswer{Size: int64(len(data)), Left: size - ask.At - int64(len(data)), Sent: sent}
	if a.Left > nearly {
		c.halves.mu.Lock()
		c.halves.slow = time.Now().Add(time.Second)
		c.halves.mu.Unlock()
	}
	return a, data
}

// at is for tests/groups_divide.mjs, which kills a server at each point of a division: while the file named says
// that point, whoever comes to it says so in FILE.now, and stays there.
func (c *copies) at(point string) {
	if divideAt == "" {
		return
	}
	if said, err := os.ReadFile(divideAt); err != nil || strings.TrimSpace(string(said)) != point {
		return
	}
	if os.Rename(divideAt, divideAt+".was") != nil {
		return // (another was first)
	}
	writeSynced(divideAt+".now", []byte(c.name))
	time.Sleep(20 * time.Second)
}

var divideAt = os.Getenv("RAISINSERVE_DIVIDE_AT")

// slowed says whether events are to be taken slower, as the new group can't keep up else.
func (c *copies) slowed() bool {
	c.halves.mu.Lock()
	defer c.halves.mu.Unlock()
	return time.Now().Before(c.halves.slow)
}

// linesFrom is whole lines of a journal, from byte at on, up to size.
func linesFrom(journal string, at, size int64) ([]byte, error) {
	if size <= at {
		return nil, nil
	}
	f, err := os.Open(journal)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	for most := int64(pullMost); ; most *= 4 {
		data := make([]byte, min(most, size-at))
		if _, err := f.ReadAt(data, at); err != nil {
			return nil, err
		}
		end := 0
		for range pullLines {
			i := bytes.IndexByte(data[end:], '\n')
			if i < 0 {
				break
			}
			end += i + 1
		}
		if end > 0 || int64(len(data)) == size-at {
			return data[:end], nil
		}
	}
}

// sentAfter is what the file says after its first `from` bytes.
func sentAfter(path string, from int64) ([]sentLine, error) {
	f, err := os.Open(path)
	if os.IsNotExist(err) || path == "" {
		return nil, nil
	} else if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.NewSectionReader(f, from, 4*pullMost))
	if err != nil {
		return nil, err
	}
	var out []sentLine
	for line := range bytes.Lines(data) {
		var s sentLine
		if !bytes.HasSuffix(line, []byte("\n")) || json.Unmarshal(line, &s) != nil {
			break
		}
		out = append(out, s)
	}
	return out, nil
}

// divided is for serve: how the program is asked whether it can be, and is.
func (c *copies) dividesWith(sv *serveRay, g *grpcHost) {
	c.tries = func(s *split) (string, error) {
		_, body, err := sv.call("said", ".divides "+strings.TrimPrefix(s.line(0), divideLine))
		if err != nil {
			return "", err
		}
		for line := range strings.Lines(string(body)) {
			if why, ok := strings.CutPrefix(line, "%undivided "); ok {
				return "", errors.New(strings.TrimSpace(why))
			}
			if n, ok := strings.CutPrefix(line, "%divides"); ok {
				return strings.TrimSpace(n), nil
			}
		}
		return "", fmt.Errorf("the program can't say whether it can be divided (it was compiled by an older raisin): %s", bytes.TrimSpace(body))
	}
	c.divides = func(s *split) error {
		its := *s
		if g != nil {
			for _, m := range g.calls.cut() {
				its.Calls = append(its.Calls, callKey(m.name, m.id, m.v))
			}
		}
		line := []string{its.line(0)}
		c.halving(line)
		if _, _, err := sv.call("line", line[0]); err != nil {
			return err
		}
		if g != nil {
			g.after()
		}
		return c.halved(line)
	}
	if g != nil {
		c.apart = g.apart
	}
}

// ---- the new group

// halve gets the journal of the group that this one is to have half of.
func (c *copies) halve() error {
	said, began := "", time.Now()
	for ; ; time.Sleep(300 * time.Millisecond) {
		select {
		case <-c.moves.orphan:
			os.Exit(1)
		default:
		}
		h := c.moves.now().Half
		if h == nil {
			return errors.New("the group that this one was to be half of isn't divided after all")
		}
		var why []string
		for _, name := range h.Servers {
			err := c.halveFrom(name, h)
			if err == nil {
				return nil
			}
			why = append(why, fmt.Sprintf("%s: %v", name, err))
		}
		if text := strings.Join(why, "; "); text != said && time.Since(began) > 2*time.Second {
			say("copies: group %d can't get what group %d has yet: %s", h.New, h.Of, text)
			said = text
		}
	}
}

func (c *copies) halveFrom(name string, h *halfOf) error {
	path := filepath.Join(c.dir, "half")
	f, err := os.OpenFile(path, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer os.Remove(path)
	defer f.Close()
	conn, err := c.net.dialGroup(name, h.Of, forJoin, time.Second)
	if err != nil {
		return err
	}
	if _, err := downloadOn(conn, joinAsk{Name: c.name, Half: h.New}, func(*snapNote) io.Writer { return f }); err != nil {
		return err
	}
	if err := errors.Join(f.Sync(), f.Close()); err != nil {
		return err
	}
	// (its own copies' log begins with what the other group had)
	return c.snaps.put(path, func(head *sentHeader) (*copyState, error) {
		st := &copyState{}
		for _, one := range head.Files {
			if one.Ext == "" {
				st.At = one.Size
			}
		}
		var err error
		st.Base, err = journalHash(c.journal, st.At)
		return st, err
	})
}

// pulls has this group follow the one that it is to have half of, while this copy leads and that isn't divided;
// then it says that it was.
func (c *copies) pulls() {
	var conn net.Conn
	var in *bufio.Reader
	drop := func() {
		if conn != nil {
			conn.Close()
			conn = nil
		}
	}
	defer drop()
	said, when := "", time.Time{}
	tell := func(text string) { // (group.listen reads it)
		if text != said || time.Since(when) > time.Second {
			say("copies: %s", text)
			said, when = text, time.Now()
		}
	}
	at := 0 // of the servers
	for ; !c.stopping.Load(); time.Sleep(time.Millisecond) {
		h := c.moves.now().Half
		if h == nil || h.New != c.own() || !c.leading.Load() {
			drop()
			time.Sleep(50 * time.Millisecond)
			continue
		}
		if !c.shadows() {
			drop()
			tell(fmt.Sprintf("divided %d", h.At))
			time.Sleep(50 * time.Millisecond)
			continue
		}
		if conn == nil {
			var err error
			at++
			if conn, err = c.net.dialGroup(h.Servers[at%len(h.Servers)], h.Of, forPull, time.Second); err != nil {
				conn = nil
				time.Sleep(50 * time.Millisecond)
				continue
			}
			in = bufio.NewReaderSize(conn, 1<<16)
		}
		left, err := c.pull(conn, in, h)
		var last final
		if errors.As(err, &last) {
			tell(fmt.Sprintf("undivided %d ", h.At) + strings.ReplaceAll(err.Error(), "\n", " "))
			time.Sleep(200 * time.Millisecond)
		} else if err != nil {
			drop()
			time.Sleep(50 * time.Millisecond)
		} else if left <= nearly && !h.Going {
			tell(fmt.Sprintf("level %d", h.At))
		}
	}
}

// pull gets the next lines, and has this group's copies agree on them. It returns how much is left.
func (c *copies) pull(conn net.Conn, in *bufio.Reader, h *halfOf) (int64, error) {
	size, err := validSize(c.journal)
	if err != nil {
		return 0, err
	}
	ask := pullAsk{At: size, Sent: sizeOf(sentPath(c.journal)), Release: releaseNow(c.journal)}
	if h.Going {
		c.at("going")
		ask.Divide = &h.split
	} else if size > 0 {
		c.at("follows")
	}
	conn.SetDeadline(time.Now().Add(60 * time.Second)) // (the other may be large)
	if err := json.NewEncoder(conn).Encode(ask); err != nil {
		return 0, err
	}
	head, err := in.ReadBytes('\n')
	if err != nil {
		return 0, err
	}
	var a pullAnswer
	if err := json.Unmarshal(head, &a); err != nil {
		return 0, err
	}
	if a.Error != "" {
		if a.Final {
			return 0, final{errors.New(a.Error)}
		}
		return 0, errors.New(a.Error)
	}
	data := make([]byte, a.Size)
	if _, err := io.ReadFull(in, data); err != nil {
		return 0, err
	}
	var es []entry
	sent := a.Sent
	for text := range strings.Lines(string(data)) {
		line := strings.TrimSuffix(text, "\n")
		e := entry{Line: &line}
		for len(sent) > 0 && sent[0].Offset <= size {
			e.Sent = append(e.Sent, string(sent[0].Sent))
			sent = sent[1:]
		}
		size += int64(len(text))
		if s := splitOf(line); s != nil && s.New == h.New {
			line = s.line(1)
			es = append(es, e)
			c.at("told") // (... knows, but its copies don't)
			break        // (what follows is the other's)
		}
		es = append(es, e)
	}
	if len(es) == 0 {
		return a.Left, nil
	}
	return a.Left, c.follows(es)
}

// follows has the copies agree on lines that another group's did, and gives them to the program.
func (c *copies) follows(es []entry) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	var waits []func() error
	for i := range es {
		c.sentMu.Lock()
		c.sent = append(c.sent, es[i].Sent...)
		c.sentMu.Unlock()
		wait, err := c.proposed(entry{Line: es[i].Line})
		if err != nil {
			break
		}
		waits = append(waits, wait)
	}
	n := 0
	for n < len(waits) && waits[n]() == nil {
		n++
	}
	if n > 0 {
		if err := c.followLines(es[:n]); err != nil {
			c.die(fmt.Errorf("copies: %v", err))
			return err
		}
	}
	if n < len(es) {
		return errNotLeading
	}
	if !c.shadows() {
		c.at("agreed") // (its copies have it, and nobody asks it yet)
		c.waitBackup(c.reads.has())
		return c.lead()
	}
	return nil
}

// ---- the servers' list

// placeOf is what the copy of group k at `server` is told: where the copies are, and what divisions there are.
func (s *clusterState) placeOf(k int) place {
	if k > len(s.Groups) {
		return place{}
	}
	at := s.Groups[k-1]
	if s.Split == "" {
		return at
	}
	divs := s.done()
	n, of := keysFor(k, s.base(), divs)
	if d := s.pending(); d != nil && (d.Of == k || d.New == k) {
		if d.New == k { // (until it is done, it is as the other)
			n, of = keysFor(d.Of, s.base(), divs)
		}
		at.Half = &halfOf{division: *d}
		for _, c := range s.Groups[d.Of-1].Copies {
			if !c.Keeps {
				at.Half.Servers = append(at.Half.Servers, c.Server)
			}
		}
		for _, c := range s.Groups[d.Of-1].Old {
			at.Half.Servers = append(at.Half.Servers, c.Server)
		}
	}
	at.Keys, at.Epoch, at.Owns = fmt.Sprintf("%d/%d", n, of), epochOf(k, divs), ownsText(s.Split)
	return at
}

// ownsText is the keys as the program is told them.
func ownsText(text string) string {
	rt, err := routesFor(text, nil)
	if err != nil {
		return ""
	}
	keys := []any{}
	for _, k := range rt.keys {
		keys = append(keys, []any{k.field, k.other})
	}
	return plainJSON(map[string]any{"keys": keys, "related": rt.related})
}

// divide has the servers begin to divide group q.Group, if its program can be.
func (c *cluster) divide(q request) (string, error) {
	s, _ := c.now()
	d, err := s.mayDivide(q.Group, q.Halves)
	if err != nil {
		return "", final{err}
	}
	said, err := c.try(d)
	if err != nil {
		return "", err
	}
	alive := c.alive()
	rooms := c.rooms()
	err = c.change(func(s *clusterState) (bool, error) {
		now, err := s.mayDivide(q.Group, q.Halves)
		if err != nil {
			return false, final{err}
		}
		p := &places{all: s.Groups, servers: s.stay(), alive: aliveOf(alive, s.stay()), at: s.Version, cores: map[string]int{}, low: map[string]bool{}}
		var no []copyAt // those that lead nothing now
		for _, m := range s.Servers {
			p.cores[m.Address], p.low[m.Address] = m.Cores, rooms[m.Address].low()
			if m.Rests != "" {
				no = append(no, copyAt{Server: m.Address})
			}
		}
		at := p.least(p.count(leads), no)
		if at == "" {
			return false, errors.New("no server can have another group now")
		}
		now.At = s.Version
		s.Divisions = append(s.Divisions, *now)
		s.Groups = append(s.Groups, place{At: s.Version, Copies: []copyAt{{Server: at, Since: s.Version}}})
		s.Undivided = ""
		s.Moves = append(s.Moves, move{At: time.Now().Unix(), Group: now.Of, Kind: inHalves, What: cmp.Or(q.Why, fmt.Sprintf("group %d is divided, by hand: group %d gets half of %s", now.Of, now.New, cmp.Or(now.Only, "it")))})
		s.Moves = s.Moves[max(0, len(s.Moves)-keptMoves):]
		say("servers: group %d is to be divided: group %d follows it, at %s", now.Of, now.New, at)
		return true, nil
	})
	return said, err
}

// mayDivide is the division of group k, or why there is none.
func (s *clusterState) mayDivide(k int, how *split) (*division, error) {
	switch {
	case s.Split == "":
		return nil, errors.New("the servers have no --independent-by, so nothing says what a half would be")
	case k < 1 || k > len(s.Groups):
		return nil, fmt.Errorf("there is no group %d: the servers have %d", k, len(s.Groups))
	case s.pending() != nil:
		return nil, fmt.Errorf("group %d is being divided: one at a time", s.pending().Of)
	case len(s.Groups) >= maxGroups:
		return nil, fmt.Errorf("the servers have %d groups, the most there can be", maxGroups)
	}
	rt, err := routesFor(s.Split, nil)
	if err != nil {
		return nil, err
	}
	d := &division{Of: k}
	if how != nil {
		d.split = *how
	}
	if d.Only != "" && !rt.spreading() {
		return nil, errors.New("a value of the related key can only have more groups with --spread")
	}
	d.New, d.Mine = len(s.Groups)+1, 0
	if len(rt.keys) > 1 {
		d.Named = 1
	}
	return d, nil
}

// try asks the group's copy that leads whether it can be divided.
func (c *cluster) try(d *division) (string, error) {
	why := errNotThere
	for limit := time.Now().Add(10 * time.Second); time.Now().Before(limit); time.Sleep(100 * time.Millisecond) {
		to := c.ledBy(d.Of)
		if to == "" {
			continue
		}
		conn, err := c.net.dialGroup(to, d.Of, forPull, time.Second)
		if err != nil {
			why = err
			continue
		}
		conn.SetDeadline(time.Now().Add(60 * time.Second))
		var a pullAnswer
		if err = json.NewEncoder(conn).Encode(pullAsk{Try: &d.split}); err == nil {
			err = json.NewDecoder(conn).Decode(&a)
		}
		conn.Close()
		if err != nil {
			why = err
			continue
		}
		if a.Final {
			return "", final{fmt.Errorf("group %d can't be divided: %s", d.Of, a.Error)}
		}
		if a.Error != "" {
			why = errors.New(a.Error)
			continue
		}
		return a.Said, nil
	}
	return "", fmt.Errorf("group %d: %w", d.Of, why)
}

// division takes in what the new group says of itself: that it is level, that it was divided, or can't be.
func (c *cluster) division(q request) error {
	return c.change(func(s *clusterState) (bool, error) {
		d := s.pending()
		if d == nil || d.New != q.Group || d.At != q.At {
			return false, nil
		}
		switch q.Op {
		case "level":
			// (from here on it can't be called off: so its copies are to be there)
			_, copies := s.without(c.lost(s, c.alive()))
			if at := s.Groups[d.New-1]; d.Going || !at.Settled || len(at.Copies) < copies || !s.Groups[d.Of-1].Settled {
				return false, nil
			}
			d.Going = true
		case "divided":
			d.Done, d.When = true, time.Now().Unix()
			say("servers: group %d is divided: group %d has the other half", d.Of, d.New)
		case "undivided":
			s.undivided(q.Why)
		}
		return true, nil
	})
}

// undivided calls the division off that isn't done.
func (s *clusterState) undivided(why string) {
	s.Undivided = fmt.Sprintf("group %d isn't divided: %s", s.pending().Of, why)
	if i := len(s.Moves) - 1; i >= 0 && s.Moves[i].Kind == inHalves {
		s.Moves[i].Then = "it was called off: " + why
	}
	s.Divisions, s.Groups = s.Divisions[:len(s.Divisions)-1], s.Groups[:len(s.Groups)-1]
	say("servers: %s", s.Undivided)
}

// cutShort calls it off if the server went away that was the first to have the new group.
func (s *clusterState) cutShort(alive map[string]bool) bool {
	d := s.pending()
	if d == nil || s.Groups[d.New-1].Founded || alive[s.Groups[d.New-1].Copies[0].Server] {
		return false
	}
	s.undivided(s.Groups[d.New-1].Copies[0].Server + ", which was to have the other half first, went away")
	return true
}

// divideFrom is what a copy's log says of that (cluster.heard): false if it is something else.
func (c *cluster) divideFrom(k int, what string) bool {
	op, rest, _ := strings.Cut(what, " ")
	at, why, _ := strings.Cut(rest, " ")
	n, err := strconv.Atoi(at)
	if op != "level" && op != "divided" && op != "undivided" || err != nil {
		return false
	}
	go c.answer(request{Op: op, Group: k, At: n, Why: why}) // (it is said again)
	return true
}

// ---- raisinserve --divide=K

// divideNow has the servers divide a group (only: what has that value of the related key), and waits until it is.
func divideNow(k int, only string, ask func(request) (*response, error)) error {
	a, err := ask(request{Op: "divide", Group: k, Halves: &split{Only: only}})
	if err != nil {
		return err
	}
	n := len(a.State.Groups)
	rows := strings.Fields(strings.Join(a.Said, " "))
	if len(rows) == 2 {
		fmt.Printf("group %d is to be divided: about %s of its rows go to group %d, and %s stay\n", k, rows[0], n, rows[1])
	}
	said := ""
	for ; ; time.Sleep(200 * time.Millisecond) {
		a, err := ask(request{Op: "state"})
		if err != nil {
			return fmt.Errorf("group %d is being divided, but nobody says how far that is: %v", k, err)
		}
		if len(a.State.Groups) < n {
			return errors.New(a.State.Undivided)
		}
		d := a.State.Divisions[n-1-a.State.base()]
		if d.Done {
			fmt.Printf("group %d is divided: group %d has the other half\n", k, n)
			return nil
		}
		text := fmt.Sprintf("group %d gets what group %d has", n, k)
		if a.State.Groups[n-1].Founded {
			text = fmt.Sprintf("group %d follows group %d, and its backups come", n, k)
		}
		if text != said {
			fmt.Println(text)
			said = text
		}
	}
}

// ---- requests

// epochIn is what a request's server knows of the group's divisions, or -1.
func epochIn(ctx context.Context) int {
	if md, ok := metadata.FromIncomingContext(ctx); ok && len(md.Get(epochMark)) > 0 {
		if n, err := strconv.Atoi(md.Get(epochMark)[0]); err == nil {
			return n
		}
	}
	return -1
}

func keyIn(ctx context.Context) *keyOf {
	if md, ok := metadata.FromIncomingContext(ctx); ok && len(md.Get(keyMark)) > 0 {
		k := &keyOf{}
		if json.Unmarshal([]byte(md.Get(keyMark)[0]), k) == nil {
			return k
		}
	}
	return nil
}

// passes is the metadata that goes on with a request that another copy is to take.
func passes(ctx context.Context) context.Context {
	md, _ := metadata.FromIncomingContext(ctx)
	for _, k := range []string{epochMark, keyMark} {
		if v := md.Get(k); len(v) > 0 {
			ctx = metadata.AppendToOutgoingContext(ctx, k, v[0])
		}
	}
	return ctx
}

// errStale: the group was divided since whoever asked looked, and did nothing.
var errStale = status.Error(codes.Unavailable, "the group was divided")

func isStale(md metadata.MD) bool { return len(md.Get(staleMark)) > 0 }
