// Several copies of the server that keep the same journal, so that one can
// fail (--copies; EXTENSIONS.md, "Several copies"; design/failover.md).
//
// The journal's lines are agreed on with Raft (github.com/hashicorp/raft):
// one copy, the leader, proposes each line that its program is to be given
// (propose, called by child.converse), and gives it only once most of the
// copies have it on disk. The others give the same lines to theirs (follow),
// so that each is ready to lead. Each copy's program keeps its own journal
// file, as a server that is alone does.
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/hashicorp/go-hclog"
	"github.com/hashicorp/raft"
	raftboltdb "github.com/hashicorp/raft-boltdb/v2"
	"google.golang.org/grpc"
)

// errNotLeading is why a line isn't taken: this copy doesn't lead (any
// more). Whether a line it had proposed is taken all the same, by the next
// leader, isn't known.
var errNotLeading = errors.New("this copy of the server doesn't lead")

// entry is what the copies agree on, one after another.
type entry struct {
	// Line is the journal's next line; without it, the entry only says Over
	// or Begin
	Line *string `json:"line,omitempty"`
	// Over is the key (callKey) of a call that is replied to, or failed
	Over string `json:"over,omitempty"`
	// Begin says that every copy was there with the same journal: from now
	// on, one without a log has lost it
	Begin bool `json:"begin,omitempty"`
	// Secret, with Begin, is the key that signs session cookies: the same for
	// each copy, so that who logged in stays so when another leads
	Secret string `json:"secret,omitempty"`
	// Check compares the copies' states
	Check *check `json:"check,omitempty"`
	// Sent is what the journal is to record as sent to other systems from the
	// program's values, before the line (`.sent`, a JSON object each)
	Sent []string `json:"sent,omitempty"`
	// Adopt has the copies go on from what a rollback, or an upgrade, made
	Adopt *adoption `json:"adopt,omitempty"`
	// By tells the leader its own proposal
	By string `json:"by,omitempty"`
}

// check says what the program's updates came to, from one multiple of
// c.every lines of the log to the next.
type check struct {
	At  int64  `json:"at"`  // the lines that there were by then
	Sum string `json:"sum"` // the hash of what the change feed said
	Of  string `json:"of"`  // the program, and what its feed is of: others can differ
}

// raftConns is how many connections to each other copy Raft keeps for later.
const raftConns = 3

// copyState is FILE.copies/state.json: what the journal held when the
// copies' log began.
type copyState struct {
	At    int64  `json:"at"`    // its size: the log's lines are what comes after
	Base  string `json:"base"`  // the hash of what it held
	Begun bool   `json:"begun"` // (entry.Begin)
	// After a rollback, or an upgrade (copyback.go), the journal is another: Before is how many
	// of the log's lines came before it, and Through the entry that said so
	Before  int64  `json:"before,omitempty"`
	Through uint64 `json:"through,omitempty"`
	// Adopting is one that was agreed on, until it is done
	Adopting *adoption `json:"adopting,omitempty"`
}

// proposal is an entry that the leader waits for.
type proposal struct {
	by   string
	then func()    // done when it is agreed on, before the next entry is (optional)
	came chan bool // true: it is agreed on; false: this copy leads no more
}

type copies struct {
	names   []string // the addresses, as --copies gives them
	name    string   // this one's
	id      string   // what Raft knows it by: its name, unless it joined later (copysnap.go)
	snaps   *snapStore
	keep    uint64 // about how many of the log's entries are kept (--copies_log)
	silence time.Duration
	journal string
	dir     string
	lock    *os.File // held while the server, or its program, runs
	net     *copyNet
	raft    *raft.Raft
	reads   *reads // the pages that this copy answers while another leads
	notify  chan bool
	first   string      // the copy that is to lead when it can, or "" (--copies_first)
	keeps   string      // the copy that only keeps the journal, or "" (--copies_keeps; keeper.go)
	quiet   func() bool // whether every request that this copy took has its answer
	moves   *moves      // the copies change, as those of a cluster's groups (groupcopies.go); or nil
	gives   sync.Mutex  // held while this copy has the first one lead (giveFirst)
	kept    time.Time   // when that would have taken too long, last (under gives)
	since   time.Time   // when this copy began to lead, or last tried to have first lead (watch's)

	mu     sync.Locker // that of the program (main's)
	follow func(e entry) error
	// followLines is follow for several that have a line and no more than that,
	// `sent` and `over` (nil: they come one at a time)
	followLines func(es []entry) error
	// followMany does follow's work without waiting for the program, or
	// returns false: it can't for this entry (pipeline.go; nil: never)
	followMany func(e entry) bool
	apart      func() bool  // whether the program is a process of its own
	lead       func() error // takes the lead (under mu)
	yield      func()       // no longer leads (under mu)
	die        func(error)

	noteOver func(key string, told bool) // a call is over, as is agreed on (under mu)

	had      int64   // how many of the log's lines the program has had, that count (under mu)
	ahead    bool    // it has had others too (under mu)
	latest   float64 // the latest time that a line gave (under mu)
	leading  atomic.Bool
	stopping atomic.Bool
	joins    atomic.Bool // raft is there
	handing  atomic.Bool // this copy is about to hand the lead over: it takes no request
	run      string      // unlike any other start's: entry.By
	seq      int
	over     string // what the next line proposed says is over (under mu)

	// the checks (under cmu)
	cmu   sync.Mutex
	every int64     // how many lines a check is for (--copies_check)
	fed   int64     // how many of the log's lines the program has had
	new   bool      // it had one since it was last heard
	sum   hash.Hash // of what the change feed said since the last multiple of every
	whole bool      // ... all of it
	past  bool      // a multiple of every has gone by with a line after it before the program was heard
	last  check     // the last one (Sum "": it wasn't whole)
	of    string    // check.Of
	// reload stops the program, calls change, and runs it again (rollback:
	// after one, so that this copy's own calls and requests go on)
	reload func(rollback bool, change func() error) error
	again  func() error // stops the program, and runs it again from its journal
	sentMu sync.Mutex
	sent   []string   // entry.Sent of the next one (under sentMu)
	order  sync.Mutex // that of the proposals (held while one is made)

	pmu     sync.Mutex
	waiting []*proposal // in the order that they were made

	lmu     sync.Mutex
	leads   string        // the copy that leads, as far as this one knows, or ""
	gone    chan struct{} // closed when it doesn't any more
	seen    time.Time     // when there was one last
	could   time.Time     // since when, after that, another could have led (keeper.go)
	reached func()        // whether one leads has changed

	secret    func() string      // the key that signs session cookies, if it isn't given
	setSecret func(string) error // (under mu)

	smu   sync.Mutex
	state *copyState // nil: there is no log yet
	skip  int64      // the log's next lines that the journal has already
	count int64      // how many of the log's lines there have been
}

func newCopies(list, name, journal, cert, key, ca string, silence time.Duration, keep, every int) (*copies, error) {
	c, err := someCopies(name, journal, silence, keep, every)
	if err != nil {
		return nil, err
	}
	c.names = strings.Split(list, ",")
	if journal == "" {
		return nil, fmt.Errorf("--copies needs a journal")
	}
	if len(c.names) != 3 && len(c.names) != 5 {
		return nil, fmt.Errorf("--copies: want 3 (or 5) addresses, HOST:PORT,...: with fewer, or an even number, no more can fail")
	}
	for i, n := range c.names {
		if _, _, err := net.SplitHostPort(n); err != nil {
			return nil, fmt.Errorf("--copies: %v", err)
		}
		if slices.Contains(c.names[:i], n) {
			return nil, fmt.Errorf("--copies: %s is there twice", n)
		}
	}
	if !slices.Contains(c.names, name) {
		return nil, fmt.Errorf("--copy: want this copy's address, one of --copies': %s", list)
	}
	c.smu.Lock() // (hello, which may be asked at once, uses c.net)
	c.net, err = newCopyNet(c.names, name, cert, key, ca, c.hello, c.joined)
	c.smu.Unlock()
	if err == nil {
		c.net.staging, c.net.reading = c.staging, c.reads.answer
	}
	return c, err
}

func someCopies(name, journal string, silence time.Duration, keep, every int) (*copies, error) {
	c := &copies{name: name, silence: silence, journal: journal, dir: journal + ".copies", notify: make(chan bool, 64), gone: make(chan struct{}), sum: sha256.New(), keep: uint64(keep), every: int64(every)}
	c.reads = &reads{c: c, waiters: map[chan struct{}]uint64{}}
	id, err := randomID(8)
	c.run = id
	return c, err
}

// randomID is n random bytes, as text.
func randomID(n int) (string, error) {
	id := make([]byte, n)
	_, err := rand.Read(id)
	return hex.EncodeToString(id), err
}

// others is the addresses of the other copies.
func (c *copies) others() []string {
	names := c.names
	if c.moves != nil {
		names = c.moves.names(c)
	}
	return slices.DeleteFunc(slices.Clone(names), func(n string) bool { return n == c.name })
}

// onlyKeeps says whether this copy only keeps the journal (keeper.go).
func (c *copies) onlyKeeps() bool {
	return c.keeps == c.name || c.moves != nil && c.moves.keeps
}

// toLead is the copy that is to lead when it can, or "".
func (c *copies) toLead() string {
	if c.moves != nil {
		return c.moves.first()
	}
	return c.first
}

func say(format string, args ...any) {
	fmt.Fprintf(os.Stderr, "raisinserve: "+format+"\n", args...)
}

// ---- the log and the journal

func (c *copies) statePath() string { return filepath.Join(c.dir, "state.json") }

// lockDir has this server, and the processes given c.lock, be the only one with
// this copy's files.
func (c *copies) lockDir() error {
	if c.lock != nil {
		return nil
	}
	if err := os.MkdirAll(c.dir, 0o700); err != nil {
		return err
	}
	var err error
	c.lock, err = lockFile(filepath.Join(c.dir, "lock"))
	return err
}

// open reads what this copy has, before its program starts. A copy that has
// no log yet begins one when all the others are there, with the same journal.
func (c *copies) open() error {
	if err := c.lockDir(); err != nil {
		return err
	}
	var err error
	c.id = c.name
	if id, err := os.ReadFile(filepath.Join(c.dir, "id")); err == nil {
		c.id = strings.TrimSpace(string(id))
	} else if !os.IsNotExist(err) {
		return err
	}
	if c.snaps, err = openSnapStore(c); err != nil {
		return err
	}
	if err := c.unfinished(); err != nil {
		return err
	}
	data, err := os.ReadFile(c.statePath())
	if err == nil {
		st := new(copyState)
		if err := json.Unmarshal(data, st); err != nil {
			return fmt.Errorf("%s: %v", c.statePath(), err)
		}
		if st.Adopting != nil {
			c.smu.Lock()
			c.state = st
			c.smu.Unlock()
			if err := c.adopted(); err != nil {
				return err
			}
			st = c.state
		}
		return c.goOn(st)
	}
	if !os.IsNotExist(err) {
		return err
	}
	st := &copyState{}
	if st.At, _, err = linesAfter(c.journal, 0); err != nil {
		return err
	}
	if st.Base, err = journalHash(c.journal, st.At); err != nil {
		return err
	}
	c.net.setBase(st.Base)
	begun := c.moves != nil && !c.moves.founds
	if c.moves == nil {
		begun, err = c.meet(st)
	}
	if err != nil {
		return err
	}
	if begun {
		if err := c.join(); err != nil {
			return err
		}
		return c.goOn(c.state)
	}
	return c.save(st)
}

// unfinished puts what another copy sent in the journal's place, if this one
// ended before it had.
func (c *copies) unfinished() error {
	n, err := c.snaps.latest()
	if err != nil || n == nil || !n.Body {
		return err
	}
	return c.snaps.install(n)
}

// checkEnd cuts off what is in the journal in place of the log's lines, if
// the machine went down before the journal was on disk: only the log is synced
// for each line. What the journal then lacks, it gets from the log.
func (c *copies) checkEnd(st *copyState) error {
	path := filepath.Join(c.dir, "log")
	if _, err := os.Stat(path); err != nil {
		return nil // (there is none yet)
	}
	store, err := raftboltdb.NewBoltStore(path)
	if err != nil {
		return err
	}
	defer store.Close()
	lines, from := st.Before, st.Through
	if last, err := c.snaps.latest(); err != nil {
		return err
	} else if last != nil && last.Index > from {
		lines, from = last.Lines, last.Index
	}
	first, err := store.FirstIndex()
	if err != nil {
		return err
	}
	end, err := store.LastIndex()
	if err != nil || first == 0 {
		return err
	}
	size, err := validSize(c.journal)
	if err != nil || size <= st.At {
		return err
	}
	f, err := os.OpenFile(c.journal, os.O_RDWR, 0)
	if err != nil {
		return err
	}
	defer f.Close()
	r := bufio.NewReaderSize(io.NewSectionReader(f, st.At, size-st.At), 1<<16)
	at, n := st.At, st.Before
	next := func() ([]byte, error) {
		line, err := r.ReadBytes('\n')
		if err == io.EOF {
			return nil, nil
		}
		return line, err
	}
	for ; n < lines; n++ {
		line, err := next()
		if err != nil || line == nil {
			return err
		}
		at += int64(len(line))
	}
	for i := max(first, from+1); i <= end; i++ {
		var l raft.Log
		if err := store.GetLog(i, &l); err != nil {
			return err
		}
		var e entry
		if l.Type != raft.LogCommand || json.Unmarshal(l.Data, &e) != nil {
			continue
		}
		if e.Adopt != nil {
			return nil // (what follows is of another journal)
		}
		if e.Line == nil {
			continue
		}
		line, err := next()
		if err != nil || line == nil {
			return err
		}
		if string(line) != *e.Line+"\n" {
			say("copies: %s ends with what was never agreed on, or not all of it was on disk: it gets those lines from the copies' log", c.journal)
			return errors.Join(f.Truncate(at), f.Sync())
		}
		at += int64(len(line))
	}
	return nil
}

// goOn works out where the journal is in the log.
func (c *copies) goOn(st *copyState) error {
	if err := c.checkEnd(st); err != nil {
		return err
	}
	size, n, err := linesAfter(c.journal, st.At)
	if err != nil {
		return err
	}
	n += st.Before
	c.count = st.Before
	if last, err := c.snaps.latest(); err != nil {
		return err
	} else if last != nil {
		c.count = max(c.count, last.Lines)
		c.reads.passed(last.Index)
	}
	if size < st.At || n < c.count {
		return fmt.Errorf("%s holds less than the copies' log says: is it another journal? (Remove it and %s, and this copy gets the others')", c.journal, c.dir)
	}
	c.smu.Lock()
	c.state = st
	c.smu.Unlock()
	c.skip = n - c.count
	c.counts(n, n%c.every == 0)
	return nil
}

// meet waits for the other copies, and says whether they have begun without
// this one.
func (c *copies) meet(st *copyState) (bool, error) {
	said := ""
	for {
		missing := []string{}
		for _, n := range c.others() {
			h, err := c.net.askHello(n, st.Base)
			switch {
			case err != nil:
				missing = append(missing, n)
			case h.Begun:
				return true, nil
			case h.Base != "" && h.Base != st.Base:
				return false, fmt.Errorf("%s and %s begin with different journals: give each copy the same %s (or none)", c.name, n, filepath.Base(c.journal))
			}
		}
		if len(missing) == 0 {
			return false, nil
		}
		if text := strings.Join(missing, ", "); text != said {
			say("copies: waiting for %s, to begin", text)
			said = text
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func (c *copies) save(st *copyState) error {
	data, err := json.Marshal(st)
	if err != nil {
		return err
	}
	if err := writeSynced(c.statePath(), append(data, '\n')); err != nil {
		return err
	}
	c.smu.Lock()
	c.state = st
	c.smu.Unlock()
	return nil
}

func (c *copies) begun() bool {
	c.smu.Lock()
	defer c.smu.Unlock()
	return c.state != nil && c.state.Begun
}

// hello answers another copy that has no log. base: its journal's hash.
func (c *copies) hello(base string) hello {
	c.smu.Lock()
	defer c.smu.Unlock()
	if c.state == nil {
		return hello{Base: c.net.base()}
	}
	h := hello{Base: c.state.Base, Begun: c.state.Begun, Ready: true, Has: c.reads.has(), Keeps: c.onlyKeeps()}
	if (c.keeps != "" || c.moves != nil) && c.joins.Load() {
		h.Last = c.raft.LastIndex()
		h.Term, _ = strconv.ParseUint(c.raft.Stats()["last_log_term"], 10, 64)
	}
	return h
}

// writeSynced writes the file at path, whole or (after a crash) not at all.
func writeSynced(path string, data []byte) error {
	tmp, err := os.OpenFile(path+".tmp", os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer tmp.Close()
	if _, err := tmp.Write(data); err != nil {
		return err
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return err
	}
	syncDir(path)
	return nil
}

// syncDir makes a change to the directory that holds path durable.
func syncDir(path string) {
	if d, err := os.Open(filepath.Dir(path)); err == nil {
		d.Sync() // (not all file systems can)
		d.Close()
	}
}

// linesAfter is the size of the journal's lines, and how many of them come
// after its first `at` bytes.
func linesAfter(journal string, at int64) (size, n int64, err error) {
	size, err = validSize(journal)
	if err != nil || size <= at {
		return size, 0, err
	}
	f, err := os.Open(journal)
	if err != nil {
		return 0, 0, err
	}
	defer f.Close()
	r := io.NewSectionReader(f, at, size-at)
	buf := make([]byte, 1<<16)
	for {
		k, err := r.Read(buf)
		n += int64(bytes.Count(buf[:k], []byte("\n")))
		if err == io.EOF {
			return size, n, nil
		} else if err != nil {
			return 0, 0, err
		}
	}
}

// journalHash tells whether two copies' journals (their first at bytes, and
// what came before: a snapshot, and segments) are the same.
func journalHash(journal string, at int64) (string, error) {
	h := sha256.New()
	exts, err := baseFiles(journal)
	if err != nil {
		return "", err
	}
	for _, ext := range append(exts, "") {
		r, err := os.Open(journal + ext)
		if os.IsNotExist(err) {
			continue
		} else if err != nil {
			return "", err
		}
		var from io.Reader = r
		if ext == "" {
			from = io.LimitReader(r, at)
		}
		one := sha256.New()
		_, err = io.Copy(one, from)
		r.Close()
		if err != nil {
			return "", err
		}
		if ext != "" || at > 0 { // (an empty journal is as none)
			fmt.Fprintf(h, "%s %x\n", ext, one.Sum(nil))
		}
	}
	return hex.EncodeToString(h.Sum(nil))[:32], nil
}

func globQuote(s string) string {
	var b strings.Builder
	for _, r := range s {
		if strings.ContainsRune(`*?[\`, r) {
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	return b.String()
}

// ---- Raft

// start takes part, once the program runs (and has replayed its journal).
func (c *copies) start() error {
	conf := raft.DefaultConfig()
	conf.LocalID = raft.ServerID(c.id)
	conf.HeartbeatTimeout, conf.ElectionTimeout, conf.LeaderLeaseTimeout = c.silence, c.silence, c.silence/2
	conf.NotifyCh = c.notify
	conf.SnapshotThreshold, conf.TrailingLogs, conf.SnapshotInterval = c.keep, c.keep, 5*time.Second
	conf.BatchApplyCh = true
	conf.NoSnapshotRestoreOnStart = true // (goOn does it)
	conf.Logger = hclog.New(&hclog.LoggerOptions{Name: "raisinserve: copies", Level: hclog.Error, Output: os.Stderr, DisableTime: true, Exclude: c.seldom()})
	store, err := raftboltdb.NewBoltStore(filepath.Join(c.dir, "log"))
	if err != nil {
		return err
	}
	var transport raft.Transport
	network := raft.NewNetworkTransportWithLogger(c.net.raftLayer(), raftConns, 10*time.Second, conf.Logger)
	if transport = network; c.onlyKeeps() {
		transport = holdBack{network, c}
	}
	snapshots := c.snaps
	had, err := raft.HasExistingState(store, store, snapshots)
	if err != nil {
		return err
	}
	if !had {
		// (before Raft runs: the others may ask for this one's vote already)
		var servers []raft.Server
		names := c.names
		if c.moves != nil {
			names = []string{c.name} // (the first copy of a group; the others join it)
		}
		for _, n := range names {
			servers = append(servers, raft.Server{ID: raft.ServerID(n), Address: raft.ServerAddress(n)})
		}
		if err := raft.BootstrapCluster(conf, store, store, snapshots, transport, raft.Configuration{Servers: servers}); err != nil {
			return err
		}
	}
	if c.raft, err = raft.NewRaft(conf, c, store, store, snapshots, transport); err != nil {
		return err
	}
	c.joins.Store(true)
	if f := c.raft.GetConfiguration(); c.moves == nil && f.Error() == nil {
		for _, s := range f.Configuration().Servers {
			if !slices.Contains(c.names, string(s.Address)) {
				return fmt.Errorf("--copies: the copies began with %s, which isn't there: their addresses can't change", s.Address)
			}
		}
	}
	if c.onlyKeeps() {
		go c.hold()
	} else {
		go c.watch()
		go c.tellSent()
	}
	go c.observe()
	go c.renote()
	if c.id != c.name || c.moves != nil {
		go c.joining()
	}
	if c.moves != nil {
		go c.arrange()
	}
	return nil
}

// seldom keeps Raft from saying the same again and again (while a copy is
// down).
func (c *copies) seldom() func(level hclog.Level, msg string, args ...any) bool {
	var mu sync.Mutex
	last := map[string]time.Time{}
	return func(_ hclog.Level, msg string, args ...any) bool {
		mu.Lock()
		defer mu.Unlock()
		if c.moves != nil && strings.HasPrefix(msg, "failed to ") { // (copies come and go: cluster.go says which servers are away)
			return true
		}
		if t, ok := last[msg]; c.stopping.Load() || ok && time.Since(t) < time.Minute {
			return true
		}
		last[msg] = time.Now()
		return false
	}
}

// observe follows which copy leads.
func (c *copies) observe() {
	changes := make(chan raft.Observation, 16)
	c.raft.RegisterObserver(raft.NewObserver(changes, false, func(o *raft.Observation) bool {
		_, ok := o.Data.(raft.LeaderObservation)
		return ok
	}))
	was := false
	for {
		addr, _ := c.raft.LeaderWithID()
		c.lmu.Lock()
		if string(addr) != c.leads {
			close(c.gone)
			c.gone = make(chan struct{})
			c.leads = string(addr)
		}
		if addr != "" {
			c.seen = time.Now()
		}
		c.lmu.Unlock()
		if is := c.reaches(); is != was {
			was = is
			c.mu.Lock()
			c.reached()
			c.mu.Unlock()
		}
		select {
		case <-changes:
		case <-time.After(250 * time.Millisecond):
		}
	}
}

// leader is the copy that leads, as far as this one knows ("": none), and
// a channel that is closed when it doesn't any more.
func (c *copies) leader() (string, chan struct{}) {
	c.lmu.Lock()
	defer c.lmu.Unlock()
	return c.leads, c.gone
}

// reaches says whether a request sent to this copy will be answered: there
// is one that leads, or there was a moment ago.
func (c *copies) reaches() bool {
	c.lmu.Lock()
	defer c.lmu.Unlock()
	return c.leads != "" || time.Since(c.seen) < holding
}

// takes says whether this copy takes requests.
func (c *copies) takes() bool { return c.leading.Load() && !c.handing.Load() }

// handOver has another copy lead, before this one stops, once what it has
// taken is answered (quiet): it holds back new requests for that, but for a
// second at a time. It gives up waiting at the time limit.
func (c *copies) handOver(quiet func() bool, limit time.Time) {
	wait := func(d time.Duration) bool {
		for end := time.Now().Add(d); time.Now().Before(end) && c.leading.Load(); time.Sleep(2 * time.Millisecond) {
			if quiet() {
				return true
			}
		}
		return !c.leading.Load()
	}
	c.stopping.Store(true)
	for {
		c.handing.Store(true)
		if wait(time.Second) || !time.Now().Before(limit) {
			break
		}
		c.handing.Store(false)
		wait(min(3*time.Second, time.Until(limit)))
	}
	if c.leading.Load() {
		c.mu.Lock()
		c.flushSent()
		c.mu.Unlock()
	}
	if c.leading.Load() && len(c.others()) > 0 {
		// (Raft keeps connections: one to a copy that was started again since
		// fails when it is used, and only then is another made)
		var err error
		for range 2 * raftConns {
			if c.keeps != "" || c.moves != nil {
				err = c.giveOver() // (not to the one that can't lead)
			} else {
				err = c.raft.LeadershipTransfer().Error()
			}
			if err == nil || !c.leading.Load() {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
		say("copies: %s couldn't hand over: %v", c.name, err)
	}
}

const (
	// settled is how long a copy leads before it has the first one lead instead
	settled = 5 * time.Second
	// behind is how many entries a copy may lack that is to have a vote
	behind = 200
	// near is how many its program may have yet to take when it is to lead, or
	// is one of those that make a group whole. The one that leads holds back
	// requests until it has them, for catchUp at most: they are refused if they wait
	// for longer than `holding`
	near    = 20
	catchUp = 800 * time.Millisecond
)

// giveFirst has the copy that is to (toLead) lead, if it is there and has nearly all.
// Meanwhile this one holds back requests, which the other then answers. If that would
// take too long, this one goes on, and tries again later.
func (c *copies) giveFirst() {
	if !c.gives.TryLock() { // (watch and arrange both ask for it)
		return
	}
	defer c.gives.Unlock()
	if time.Since(c.kept) < 2*time.Second {
		return
	}
	first := c.toLead()
	h, err := c.net.askHello(first, "")
	if err != nil || h.Has+near < c.reads.has() {
		return
	}
	conf := c.raft.GetConfiguration()
	if conf.Error() != nil {
		return
	}
	var to *raft.Server
	for _, s := range conf.Configuration().Servers {
		if string(s.Address) == first && s.Suffrage == raft.Voter {
			to = &s
		}
	}
	if to == nil {
		return
	}
	c.handing.Store(true)
	defer c.handing.Store(false)
	end := time.Now().Add(catchUp)
	for ; !c.quiet(); time.Sleep(2 * time.Millisecond) {
		if time.Now().After(end) || !c.leading.Load() || c.stopping.Load() {
			c.kept = time.Now()
			return
		}
	}
	c.mu.Lock()
	c.flushSent()
	c.mu.Unlock()
	// (Raft waits until the other has the log, but not until its program has
	// run it, which it has to before it leads)
	for {
		if h, err := c.net.askHello(first, ""); err == nil && h.Has >= c.reads.has() {
			break
		}
		if time.Now().After(end) || !c.leading.Load() || c.stopping.Load() {
			c.kept = time.Now()
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	for range 2 * raftConns { // (as handOver)
		if c.raft.LeadershipTransferToServer(to.ID, to.Address).Error() == nil || !c.leading.Load() {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	// (requests are held back until this copy knows that it doesn't lead)
	for end := time.Now().Add(time.Second); c.raft.State() != raft.Leader && len(c.notify) == 0 && time.Now().Before(end); {
		time.Sleep(time.Millisecond)
	}
	if c.raft.State() != raft.Leader {
		c.leading.Store(false)
	}
}

// watch takes and yields the lead as Raft says.
func (c *copies) watch() {
	for {
		var leads bool
		select {
		case leads = <-c.notify:
		case <-time.After(time.Second):
			// (it leads still, as when it couldn't hand over)
			if c.leading.Load() || c.stopping.Load() || c.raft.State() != raft.Leader {
				if c.leading.Load() && !c.stopping.Load() && c.toLead() != "" && c.toLead() != c.name && time.Since(c.since) > settled {
					c.since = time.Now()
					c.giveFirst()
				}
				continue
			}
			leads = true
		}
		if !leads {
			c.leading.Store(false)
			c.mu.Lock()
			c.yield()
			c.mu.Unlock()
			say("copies: %s doesn't lead any more", c.name)
			continue
		}
		for c.raft.State() == raft.Leader && len(c.notify) == 0 {
			err := c.take()
			if err == nil {
				say("copies: %s leads", c.name) // (groups.go reads it, and the one above)
				c.since = time.Now()
				break
			}
			if err != errNotLeading {
				say("copies: %s can't lead yet: %v", c.name, err)
			}
			time.Sleep(100 * time.Millisecond)
		}
	}
}

// take has this copy lead, once it has applied all that was agreed on.
func (c *copies) take() error {
	if !c.begun() {
		// every copy must have a log before the first event is taken: one
		// that has none later has lost it (the first copy of a group is alone)
		for _, n := range c.names {
			if n == c.name {
				continue
			}
			if h, err := c.net.askHello(n, ""); err != nil {
				return fmt.Errorf("%s isn't there", n)
			} else if !h.Ready {
				return fmt.Errorf("%s has not begun", n)
			}
		}
		data, err := json.Marshal(entry{Begin: true, Secret: c.secret()})
		if err != nil {
			return err
		}
		if err := c.raft.Apply(data, time.Second).Error(); err != nil {
			return err
		}
	}
	if err := c.raft.Barrier(10 * time.Second).Error(); err != nil {
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	// (nothing has been agreed on since that this copy didn't propose, or
	// Apply would find that it doesn't lead)
	c.leading.Store(true)
	if err := c.lead(); err != nil {
		c.leading.Store(false)
		return err
	}
	return nil
}

// Apply is given each entry that is agreed on, in order (raft.FSM).
func (c *copies) Apply(l *raft.Log) any {
	defer c.reads.passed(l.Index)
	var e entry
	if err := json.Unmarshal(l.Data, &e); err != nil {
		c.die(fmt.Errorf("copies: entry %d of the log: %v", l.Index, err))
		return nil
	}
	if e.Begin && !c.begun() {
		c.smu.Lock()
		st := *c.state
		c.smu.Unlock()
		st.Begun = true
		if e.Secret != "" {
			c.mu.Lock()
			err := c.setSecret(e.Secret)
			c.mu.Unlock()
			if err != nil {
				c.die(err)
			}
		}
		if err := c.save(&st); err != nil {
			c.die(err)
		}
	}
	if e.Line == nil && e.Over == "" && e.Check == nil && e.Adopt == nil && len(e.Sent) == 0 && e.By == "" {
		return nil
	}
	c.smu.Lock()
	past := l.Index <= c.state.Through
	c.smu.Unlock()
	if past { // (what it did is in the journal, or was rolled back)
		return nil
	}
	if e.Line != nil {
		c.count++
		if c.skip > 0 {
			c.skip-- // (the journal has it)
			return nil
		}
	} else if c.skip > 0 && e.Adopt == nil {
		return nil
	}
	if e.Adopt != nil {
		c.skip = 0
		c.smu.Lock()
		st := *c.state
		c.smu.Unlock()
		st.Adopting = &adoption{ID: e.Adopt.ID, Lines: c.count, Index: l.Index}
		if err := c.save(&st); err != nil {
			c.die(err)
		}
	}
	c.pmu.Lock()
	if len(c.waiting) > 0 && c.waiting[0].by == e.By {
		p := c.waiting[0]
		c.waiting = c.waiting[1:]
		c.pmu.Unlock()
		if p.then != nil {
			p.then()
		}
		c.reads.passed(l.Index) // (before anyone is answered)
		p.came <- true          // (propose's caller gives it to the program)
		return nil
	}
	c.pmu.Unlock()
	c.leadsNoMore() // (another's, or one that wasn't waited for)
	if c.followMany != nil && c.followMany(e) {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.follow(e); err != nil {
		c.die(fmt.Errorf("copies: %v", err))
	}
	return nil
}

// ApplyBatch is given entries that are agreed on, in order (raft.BatchingFSM): lines that
// other copies proposed go to the program in one call.
func (c *copies) ApplyBatch(logs []*raft.Log) []any {
	var lines []entry
	last := uint64(0)
	follow := func() {
		if len(lines) == 0 {
			return
		}
		c.leadsNoMore()
		c.mu.Lock()
		err := c.followLines(lines)
		c.mu.Unlock()
		if err != nil {
			c.die(fmt.Errorf("copies: %v", err))
		}
		c.reads.passed(last)
		lines = nil
	}
	for _, l := range logs {
		if l.Type != raft.LogCommand {
			continue
		}
		if e := c.anothersLine(l); e != nil {
			c.count++
			lines, last = append(lines, *e), l.Index
			continue
		}
		follow()
		c.Apply(l)
	}
	follow()
	return make([]any, len(logs))
}

// anothersLine is the entry of l, if all that it takes is that the program follows it
// (Apply); else nil.
func (c *copies) anothersLine(l *raft.Log) *entry {
	var e entry
	if c.followLines == nil || c.followMany != nil || c.skip > 0 || json.Unmarshal(l.Data, &e) != nil ||
		e.Line == nil || e.Begin || e.Check != nil || e.Adopt != nil {
		return nil
	}
	c.smu.Lock()
	past := l.Index <= c.state.Through
	c.smu.Unlock()
	c.pmu.Lock()
	defer c.pmu.Unlock()
	if past || len(c.waiting) > 0 && c.waiting[0].by == e.By {
		return nil
	}
	return &e
}

// Snapshot says what the log has come to: the journal (raft.FSM).
func (c *copies) Snapshot() (raft.FSMSnapshot, error) { return linesOf{c, c.count}, nil }

// Restore puts this copy, which was away for longer than the log is kept,
// where another is, whose journal it was sent (raft.FSM).
func (c *copies) Restore(r io.ReadCloser) error {
	r.Close()
	n, err := c.snaps.latest()
	if err != nil {
		return err
	}
	if n == nil || !n.Body {
		return errors.New("no snapshot was sent")
	}
	c.leadsNoMore()
	say("copies: %s was away for long: it goes on from another's journal", c.name)
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.reload(false, func() error {
		c.counts(n.Lines, n.Lines%c.every == 0)
		return c.snaps.install(n)
	}); err != nil {
		c.die(fmt.Errorf("copies: %v", err))
		return err
	}
	go c.renote()
	c.count, c.skip = n.Lines, 0
	c.reads.passed(n.Index)
	return nil
}

// propose has the copies agree on e, and returns when most have it on disk
// and it is this copy's turn to apply it. Under mu.
func (c *copies) propose(e entry) error { return c.proposeThen(e, nil) }

// proposeThen has the copies agree on e, which others may be proposed after
// before it is, and calls then, if there is one, once most have it on disk:
// in the order of the proposals, which is that of the log.
func (c *copies) proposeThen(e entry, then func(entry)) error {
	wait, err := c.proposed(e, then)
	if err != nil {
		return err
	}
	return wait()
}

// proposed is proposeThen, but doesn't wait: what it returns does.
func (c *copies) proposed(e entry, then func(entry)) (wait func() error, err error) {
	c.order.Lock()
	defer c.order.Unlock()
	c.sentMu.Lock()
	e.Sent, c.sent = c.sent, nil
	c.sentMu.Unlock()
	c.seq++
	e.By = c.run + "." + strconv.Itoa(c.seq)
	data, err := json.Marshal(e)
	if err != nil {
		return nil, err
	}
	p := &proposal{by: e.By, came: make(chan bool, 1)}
	if then != nil {
		p.then = func() { then(e) }
	}
	c.pmu.Lock()
	if !c.leading.Load() {
		c.pmu.Unlock()
		return nil, errNotLeading
	}
	c.waiting = append(c.waiting, p)
	c.pmu.Unlock()
	future := c.raft.Apply(data, 0)
	failed := make(chan error, 1)
	go func() {
		if err := future.Error(); err != nil {
			failed <- err
		}
	}()
	return func() error {
		came := false
		select {
		case came = <-p.came:
		case <-failed:
			c.pmu.Lock()
			mine := slices.Contains(c.waiting, p)
			c.pmu.Unlock()
			if mine { // (if it is agreed on after all, it is followed)
				c.leadsNoMore()
			}
			came = <-p.came
		}
		if !came {
			return errNotLeading
		}
		return nil
	}, nil
}

// leadsNoMore ends the wait for what was proposed: this copy doesn't lead.
func (c *copies) leadsNoMore() {
	c.pmu.Lock()
	c.leading.Store(false)
	waiting := c.waiting
	c.waiting = nil
	c.pmu.Unlock()
	for _, p := range waiting {
		p.came <- false
	}
}

// sends notes what the next entry is to say was sent (entry.Sent).
func (c *copies) sends(sent string) {
	c.sentMu.Lock()
	defer c.sentMu.Unlock()
	c.sent = append(c.sent, sent)
}

// line has the copies agree on the journal's next line.
func (c *copies) line(text string) error {
	e := entry{Line: &text, Over: c.over}
	c.over = ""
	if err := c.propose(e); err != nil {
		return err
	}
	c.note(e)
	return nil
}

// note takes in what an entry says, before the program is given its line.
// Under mu.
func (c *copies) note(e entry) {
	if e.Over != "" {
		c.noteOver(e.Over, e.Line != nil)
	}
	if e.Line != nil {
		c.had++
		if c.apart() { // (else its output says it: told)
			c.cmu.Lock()
			c.gets()
			c.cmu.Unlock()
		}
		if rest, ok := strings.CutPrefix(*e.Line, "time : "); ok {
			t, _, _ := strings.Cut(rest, ";")
			if v, err := strconv.ParseFloat(strings.TrimSpace(t), 64); err == nil {
				c.latest = max(c.latest, v)
			}
		}
	}
}

// gets notes that the program has another of the log's lines. Under cmu.
func (c *copies) gets() {
	c.past = c.past || c.new && c.fed%c.every == 0
	c.fed++
	c.new = true
}

// told takes in what the program said for its next lines (serveRay.told).
func (c *copies) told(text string, lines int, more bool) {
	c.cmu.Lock()
	for range lines {
		c.gets()
	}
	c.cmu.Unlock()
	c.heard(text, !more)
}

// heard takes in what the program said (its change feed, for the checks); end:
// that was all of it.
func (c *copies) heard(text string, end bool) {
	c.cmu.Lock()
	defer c.cmu.Unlock()
	if !c.new {
		return // (no line made it say that: it started, say, which other copies did at other lines)
	}
	for l := range strings.SplitSeq(text, "\n") {
		if strings.HasPrefix(l, "%") && !strings.HasPrefix(l, "%%") && !strings.HasPrefix(l, "%serve ") {
			io.WriteString(c.sum, l+"\n")
		}
	}
	if !end {
		return
	}
	c.new = false
	if c.past { // (what it said is of both sides of the multiple)
		c.past, c.whole = false, false
		c.sum.Reset()
	}
	if c.fed%c.every != 0 {
		return
	}
	c.last = check{At: c.fed, Of: c.of}
	if c.whole {
		c.last.Sum = hex.EncodeToString(c.sum.Sum(nil))[:32]
	}
	c.sum.Reset()
	c.whole = true
	if c.leading.Load() && c.last.Sum != "" {
		last := c.last
		go c.propose(entry{Check: &last}) // (if it isn't agreed on, the next one is)
	}
}

// heardEntry takes in an entry whose line the program was given among others
// (pipeline.go), and what the program said for it.
func (c *copies) heardEntry(e entry, text string) {
	c.note(e)
	c.heard(text, true)
}

// programIs notes which program the checks are of, and what its feed says.
func (c *copies) programIs(journal string, feed any, run []any) {
	var rec struct{ ID string }
	currentRelease(journal, &rec)
	shards := ""
	for _, a := range run {
		if t := fmt.Sprint(a); strings.HasPrefix(t, "--shards=") {
			shards = t
		}
	}
	c.cmu.Lock()
	c.of = fmt.Sprint(rec.ID, " ", feed, " ", shards)
	c.cmu.Unlock()
	c.reads.serves(journal)
}

// compare stops this copy if its state isn't the leader's.
func (c *copies) compare(k check) error {
	c.cmu.Lock()
	defer c.cmu.Unlock()
	if k.At != c.last.At || k.Of != c.last.Of || c.last.Sum == "" || k.Sum == c.last.Sum {
		return nil
	}
	return fmt.Errorf("the state of %s isn't that of the copy that leads, though they had the same %d lines: it takes no part any more. Remove its %s and %s, and it gets the others' (if it differs again, the program may not be the same everywhere)", c.name, k.At, c.journal, c.dir)
}

// agree has the copies agree on the journal's next lines, each an entry of the log
// (which Raft sends and syncs together, as they are proposed at once), and
// says how many of them, the first ones, they did: fewer than all if this copy
// leads no more. The program works on them meanwhile, so then it has gone too far, and
// is started again (mend). Under mu.
func (c *copies) agree(lines []string) int {
	var waits []func() error
	var es []entry
	for i := range lines {
		if c.moves != nil && c.moves.slows.Load() {
			time.Sleep(slower)
		}
		e := entry{Line: &lines[i], Over: c.over}
		c.over = ""
		wait, err := c.proposed(e, nil)
		if err != nil {
			break
		}
		waits, es = append(waits, wait), append(es, e)
	}
	n := 0
	for n < len(waits) && waits[n]() == nil {
		c.note(es[n])
		n++
	}
	if n < len(lines) {
		c.ahead = true
		go func() { // (soon, if nobody needs it before)
			c.mu.Lock()
			c.mu.Unlock()
		}()
	}
	return n
}

// mend starts the program again from its last saved state and the journal, if it
// was given lines that the copies didn't agree on. Those may still come to
// count, as the next leader has them: then they are followed, as any. Under mu.
func (c *copies) mend() {
	if !c.ahead {
		return
	}
	c.ahead = false
	began := time.Now()
	if err := c.again(); err != nil {
		c.die(fmt.Errorf("copies: %v", err))
		return
	}
	say("copies: %s lost the lead in the middle of an event: its program was started again without that, in %.1f s", c.name, time.Since(began).Seconds())
}

// serve ties this copy to the program that it serves (main's), which is given
// the lines that the copies agree on: by serve.ray, which asks them (agree), or
// prog, if it is a process of its own.
func (c *copies) serve(mu sync.Locker, sv *serveRay, g *grpcHost, prog *child, die func(error)) {
	c.mu, c.die = mu, die
	c.apart = func() bool { return prog.cmd != nil }
	sv.sent, sv.agree = c.sends, func(lines []string) int {
		if c.moves != nil && c.moves.slows.Load() { // (once the program is done too)
			sv.pause += time.Duration(len(lines)) * slower
		}
		return c.agree(lines)
	}
	following := false // (the line comes from the log)
	prog.line = func(line string) error {
		if following {
			return nil
		}
		return c.line(line)
	}
	prog.heard = c.heard
	prog.sent = func(sent string) {
		if !following {
			c.sends(sent)
		}
	}
	// a copy whose program has ended is of no use: another leads
	gone := func(how *string) func() {
		return func() {
			if g != nil {
				g.health.Shutdown()
			}
			go die(fmt.Errorf("copies: the program has ended (%s)", *how))
		}
	}
	prog.gone, sv.gone = gone(&prog.how), gone(&sv.how)
	c.noteOver = func(key string, told bool) {
		if g != nil {
			g.calls.over(key, told)
		}
	}
	c.follow = func(e entry) error {
		if e.Check != nil {
			sv.waitTold()
			if err := c.compare(*e.Check); err != nil {
				return err
			}
		}
		if e.Adopt != nil {
			say("copies: %s goes over to another release, as the others do", c.name)
			return c.adopt()
		}
		return c.followLines([]entry{e})
	}
	c.followLines = func(es []entry) error {
		if g != nil && len(es) > 1 && g.callsOthers() { // (each call is noted, also of one that is gone at once)
			for _, e := range es {
				if err := c.followLines([]entry{e}); err != nil {
					return err
				}
			}
			return nil
		}
		lines := []string{}
		for _, e := range es {
			for _, sent := range e.Sent {
				lines = append(lines, ".sent "+sent)
			}
			c.note(e)
			if e.Line != nil {
				lines = append(lines, *e.Line)
			}
		}
		if len(lines) == 0 {
			return nil
		}
		following = true
		_, _, err := sv.call("follow", lines)
		following = false
		if err == nil && g != nil {
			err = g.follow()
		}
		return err
	}
	if g != nil && g.many != nil {
		c.followMany = g.many.follow
	}
	c.lead = func() error {
		if _, _, err := sv.call("lead"); err != nil {
			return err
		}
		if g != nil {
			return g.lead()
		}
		return nil
	}
	c.reached = func() {
		if g != nil {
			g.tellHealth()
		}
	}
	c.yield = func() {
		if g != nil {
			g.yield()
		}
	}
}

// farewell ends the servers for what the other copies pass on, before this one
// stops: once they pass it on to the next that leads, and have their answers.
func (c *copies) farewell(rpcs *grpc.Server, pages *http.Server) {
	for end := time.Now().Add(time.Second); time.Now().Before(end); time.Sleep(10 * time.Millisecond) {
		if to, _ := c.leader(); to != "" && to != c.name {
			break
		}
	}
	time.Sleep(onTheWay)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if rpcs != nil {
		done := make(chan struct{})
		go func() { rpcs.GracefulStop(); close(done) }()
		select {
		case <-done:
		case <-ctx.Done():
		}
	}
	pages.Shutdown(ctx)
}

// stop leaves the others (after handOver, unless it stops at once).
func (c *copies) stop() {
	if c.raft == nil {
		return
	}
	c.stopping.Store(true)
	c.leading.Store(false)
	c.raft.Shutdown().Error()
}
