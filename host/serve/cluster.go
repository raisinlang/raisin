// Several servers that share the groups of a split program (groups.go), and
// that others can join, and leave (--independent-by with --join; EXTENSIONS.md,
// "Groups on several servers"; design/load.md).
//
// The servers agree on one short list with Raft: who they are, and which of
// them has which copies of each group (clusterState). The one that leads there
// (it needn't lead any group) changes it as servers come and go, a few groups
// at a time (placing.go). Each server starts and stops copies as the list says
// (groups.go), and the copies of a group see to it themselves that none is
// taken out before those that come have all there is (groupcopies.go).
//
// A server has one address, for all that the others say to it (copynet.go).
// Each asks the others, a few times a second, which groups they lead, so that
// it can pass on a request for a group to a server that leads it.
package main

import (
	"bufio"
	"cmp"
	"context"
	"crypto/tls"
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
	"sync/atomic"
	"time"

	"github.com/hashicorp/go-hclog"
	"github.com/hashicorp/raft"
	raftboltdb "github.com/hashicorp/raft-boltdb/v2"
)

const (
	// askEvery is how often a server asks each other one if it is there
	askEvery = 300 * time.Millisecond
	// away is how long one hasn't answered that counts as gone
	away = 2 * time.Second
	// alone is how long the first server waits to hear from a cluster that
	// it may be in, before it begins one
	alone = 2 * time.Second
	// gathering is how long nobody came or went before groups are moved
	gathering = time.Second
	// atOnce is how many groups are moved at a time
	atOnce = 2
)

// clusterState is what the servers agree on.
type clusterState struct {
	ID      string   `json:"id"`
	Split   string   `json:"split"` // keys.go's text; "": there is one group, which has all events
	Version int      `json:"version"`
	Servers []member `json:"servers"`
	Groups  []place  `json:"groups"`
	// Backups is --backups: of each group, if there are as many servers; nil: defaultBackups
	Backups *int `json:"backups,omitempty"`
	// Replace is --replace-after, in seconds, or 0: off; nil: defaultReplace
	Replace *int `json:"replace,omitempty"`
	// Balance is --balance: "off", or "": on
	Balance string `json:"balance,omitempty"`
	// Evening: the servers came or went, so each is to get its share of the copies (placing.go)
	Evening bool `json:"evening,omitempty"`
	// Divisions are those of groups, in order (divide.go): the last of Groups are the new ones
	Divisions []division `json:"divisions,omitempty"`
	Undivided string     `json:"undivided,omitempty"` // why the last one that was called off was
	// Moves is the last changes that were made for the load, or for room (balance.go)
	Moves []move `json:"moves,omitempty"`
}

// defaultReplace is how long a server is away before others get what it had: a restart, or a
// new version of the machine's system, mostly takes less.
const defaultReplace = 5 * 60

func (s *clusterState) replaceAfter() time.Duration {
	if s.Replace == nil {
		return defaultReplace * time.Second
	}
	return time.Duration(*s.Replace) * time.Second
}

// defaultBackups is how many others have a group, if there are as many: then one of them can lead by itself.
const defaultBackups = 2

func (s *clusterState) backups() int {
	if s.Backups == nil {
		return defaultBackups
	}
	return *s.Backups
}

// copies is how many servers are to have each group.
func (s *clusterState) copies() int { return max(1, min(len(s.stay()), s.backups()+1)) }

type member struct {
	Address string `json:"address"`
	Leaving bool   `json:"leaving,omitempty"`
	// Rests is the run (hello.Run) for which it leads nothing, as --failover said
	Rests string `json:"rests,omitempty"`
	// Cores is how many it has, or 0: it hasn't said
	Cores int `json:"cores,omitempty"`
	// Lost: it was away for so long that others got what it had, and hasn't been back since
	Lost bool `json:"lost,omitempty"`
}

func (s *clusterState) member(address string) *member {
	if i := slices.IndexFunc(s.Servers, func(m member) bool { return m.Address == address }); i >= 0 {
		return &s.Servers[i]
	}
	return nil
}

// stay is the servers that aren't leaving.
func (s *clusterState) stay() []string {
	var out []string
	for _, m := range s.Servers {
		if !m.Leaving {
			out = append(out, m.Address)
		}
	}
	return out
}

func (s *clusterState) clone() *clusterState {
	c := *s
	c.Servers, c.Groups, c.Moves, c.Divisions = slices.Clone(s.Servers), slices.Clone(s.Groups), slices.Clone(s.Moves), slices.Clone(s.Divisions)
	for i, g := range c.Groups {
		c.Groups[i].Copies, c.Groups[i].Old = slices.Clone(g.Copies), slices.Clone(g.Old)
	}
	return &c
}

// cluster is what a server knows of the others.
type cluster struct {
	name    string // this one's address
	run     string // unlike any other start's
	dir     string // FILE.cluster
	net     *copyNet
	silence time.Duration
	raft    *raft.Raft // (list)
	store   *raftboltdb.BoltStore
	die     func(error)
	group   func(k int) *group // this server's
	keeping sync.Mutex         // held while the state is taken in

	proposing sync.Mutex // held while the servers agree on a change
	term      uint64     // the one in which this server, leading, has all of the log (under proposing)
	leapt     bool       // the next version is to be far from the last (failover.go; under proposing)

	mu         sync.Mutex
	state      *clusterState // never changed: another takes its place; nil: in no cluster yet
	changed    chan struct{} // closed when it is another
	others     map[string]*other
	leads      map[int]bool // the groups whose leader is here
	runs       map[int]bool // those whose program is up here
	stopping   bool
	heardOf    []string          // servers of a cluster that asked this one for a hello, before it is in one
	moved      time.Time         // when a server came or went last (as far as the one that leads knows)
	complained time.Time         // (rarely)
	noted      func() []loadLine // what this server noted (load.go)
	room       *room             // this server's; nil at first
	ledSince   time.Time         // since when this server keeps the list
	granted    map[int]time.Time // when a group's copy was last let go on without its backup
}

// other is another server.
type other struct {
	seen  time.Time // when it answered last
	hello hello
	bad   map[int]time.Time // the groups for which it couldn't be reached, until when it isn't tried
	conns map[net.Conn]bool // those to it
	stop  chan struct{}
}

func newCluster(name, journal string, conf *tls.Config, silence time.Duration) (*cluster, error) {
	c := &cluster{name: name, dir: journal + ".cluster", silence: silence, changed: make(chan struct{}), others: map[string]*other{}, leads: map[int]bool{}, runs: map[int]bool{}, granted: map[int]time.Time{}}
	var err error
	if c.run, err = randomID(8); err != nil {
		return nil, err
	}
	if c.net, err = newServerNet(name, conf); err != nil {
		return nil, err
	}
	c.net.greeted, c.net.asked = c.greeted, c.asked
	return c, nil
}

func (c *cluster) statePath() string { return filepath.Join(c.dir, "state.json") }

func readState(path string) (*clusterState, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	s := &clusterState{}
	if err := json.Unmarshal(data, s); err != nil {
		return nil, fmt.Errorf("%s: %v", path, err)
	}
	return s, nil
}

func (c *cluster) now() (*clusterState, chan struct{}) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.state, c.changed
}

// take takes in what the servers agreed on. Under keeping.
func (c *cluster) take(s *clusterState) error {
	was, _ := c.now()
	if was != nil && s.Version <= was.Version {
		return nil // (the log is read again at a start)
	}
	data, err := json.Marshal(s)
	if err != nil {
		return err
	}
	if err := writeSynced(c.statePath(), append(data, '\n')); err != nil {
		return err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.state = s
	close(c.changed)
	c.changed = make(chan struct{})
	if was == nil || len(was.Servers) != len(s.Servers) {
		c.moved = time.Now()
	}
	for _, m := range s.Servers {
		if m.Address != c.name && c.others[m.Address] == nil {
			o := &other{seen: time.Now(), conns: map[net.Conn]bool{}, bad: map[int]time.Time{}, stop: make(chan struct{})}
			c.others[m.Address] = o
			go c.watch(m.Address, o)
		}
	}
	for name, o := range c.others {
		if s.member(name) == nil {
			close(o.stop)
			delete(c.others, name)
		}
	}
	return nil
}

// ---- Raft's part

// clusterFSM is a cluster as Raft's state (raft.FSM). An entry is the state whole.
type clusterFSM struct{ c *cluster }

func (f clusterFSM) Apply(l *raft.Log) any {
	s := &clusterState{}
	if err := json.Unmarshal(l.Data, s); err != nil {
		f.c.die(fmt.Errorf("entry %d of the servers' log: %v", l.Index, err))
		return nil
	}
	f.c.keeping.Lock()
	defer f.c.keeping.Unlock()
	if err := f.c.take(s); err != nil {
		f.c.die(err)
	}
	return nil
}

type clusterSnapshot []byte

func (f clusterFSM) Snapshot() (raft.FSMSnapshot, error) {
	s, _ := f.c.now()
	data, err := json.Marshal(s)
	return clusterSnapshot(data), err
}

func (f clusterFSM) Restore(r io.ReadCloser) error {
	defer r.Close()
	data, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	f.Apply(&raft.Log{Data: data})
	return nil
}

func (s clusterSnapshot) Persist(sink raft.SnapshotSink) error {
	if _, err := sink.Write(s); err != nil {
		sink.Cancel()
		return err
	}
	return sink.Close()
}

func (clusterSnapshot) Release() {}

// start takes part. founds: this server is the first.
func (c *cluster) start(id string, founds bool) error {
	if err := c.runList(id, founds); err != nil {
		return err
	}
	go c.govern()
	go c.balances()
	go c.outside()
	return nil
}

func (c *cluster) list() *raft.Raft {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.raft
}

// runList runs Raft for the list of the servers.
func (c *cluster) runList(id string, founds bool) error {
	conf := raft.DefaultConfig()
	conf.LocalID = raft.ServerID(id)
	conf.HeartbeatTimeout, conf.ElectionTimeout, conf.LeaderLeaseTimeout = c.silence, c.silence, c.silence/2
	conf.SnapshotThreshold, conf.TrailingLogs = 500, 100
	conf.ShutdownOnRemove = false
	quiet := &copies{moves: &moves{}} // (for its seldom alone)
	conf.Logger = hclog.New(&hclog.LoggerOptions{Name: "raisinserve: servers", Level: hclog.Error, Output: os.Stderr, DisableTime: true, Exclude: quiet.seldom()})
	store, err := raftboltdb.NewBoltStore(filepath.Join(c.dir, "log"))
	if err != nil {
		return err
	}
	snapshots, err := raft.NewFileSnapshotStoreWithLogger(c.dir, 1, conf.Logger)
	if err != nil {
		return err
	}
	transport := insistent{raft.NewNetworkTransportWithLogger(c.net.raftLayer(), raftConns, 10*time.Second, conf.Logger), new(atomic.Pointer[raft.Raft])}
	if had, err := raft.HasExistingState(store, store, snapshots); err != nil {
		return err
	} else if founds && !had {
		if err := raft.BootstrapCluster(conf, store, store, snapshots, transport, raft.Configuration{Servers: []raft.Server{{ID: conf.LocalID, Address: raft.ServerAddress(c.name)}}}); err != nil {
			return err
		}
	}
	r, err := raft.NewRaft(conf, clusterFSM{c}, store, store, snapshots, transport)
	if err != nil {
		return err
	}
	transport.raft.Store(r)
	c.mu.Lock()
	c.raft, c.store = r, store
	c.mu.Unlock()
	return nil
}

// leader is the address of the server that leads the servers, or "".
func (c *cluster) leader() string {
	c.mu.Lock()
	r := c.raft
	c.mu.Unlock()
	if r == nil {
		return ""
	}
	addr, _ := r.LeaderWithID()
	return string(addr)
}

// change has the servers agree on what `how` makes of the state. how says
// whether there is anything to change. Only the one that leads can.
func (c *cluster) change(how func(s *clusterState) (bool, error)) error {
	c.proposing.Lock()
	defer c.proposing.Unlock()
	if c.leader() != c.name {
		return errNotLeading
	}
	if term := c.list().CurrentTerm(); term != c.term {
		if err := c.list().Barrier(5 * time.Second).Error(); err != nil {
			return err
		}
		c.term = term
		c.mu.Lock()
		c.ledSince = time.Now()
		c.mu.Unlock()
	}
	was, _ := c.now()
	s := was.clone()
	s.Version++
	if c.leapt {
		s.Version += leap
	}
	if ok, err := how(s); !ok || err != nil {
		return err
	}
	data, err := json.Marshal(s)
	if err != nil {
		return err
	}
	err = c.list().Apply(data, 5*time.Second).Error()
	c.leapt = c.leapt && err != nil
	return err
}

// ---- who is there

// greeted answers another server's hello.
func (c *cluster) greeted(asked hello) hello {
	c.mu.Lock()
	defer c.mu.Unlock()
	h := hello{Server: c.name, Run: c.run, Cores: coresHere(), Room: c.room.says()}
	if c.state == nil {
		if asked.Cluster != "" && asked.Server != "" && !slices.Contains(c.heardOf, asked.Server) {
			c.heardOf = append(c.heardOf, asked.Server)
		}
		return h
	}
	h.Cluster, h.Version = c.state.ID, c.state.Version
	if !c.stopping { // (or else: ask another)
		for k := range c.leads {
			h.Leads = append(h.Leads, k)
		}
		for k := range c.runs {
			h.Runs = append(h.Runs, k)
		}
	}
	return h
}

func (c *cluster) own() hello {
	h := hello{Server: c.name}
	if s, _ := c.now(); s != nil {
		h.Cluster = s.ID
	}
	return h
}

// watch asks another server, now and again, if it is there. When it isn't,
// what waits for its answers is told so.
func (c *cluster) watch(name string, o *other) {
	said := ""
	there := true
	for {
		h, err := c.net.greet(name, c.own())
		if errors.Is(err, errOtherSecret) {
			err = fmt.Errorf("%s: %w", name, errOtherSecret)
		} else if s, _ := c.now(); err == nil && h.Cluster != s.ID {
			err = nil
			if h.Cluster != "" {
				err = fmt.Errorf("%s is in another cluster", name)
			}
			h = hello{}
		} else if err == nil && h.Version-s.Version > leap/2 {
			c.die(fmt.Errorf("--failover had others lead while this server was cut off from them: start it again, and it is a backup (see OPERATIONS_DETAILS.md, \"Failing over by hand\")"))
			return
		} else if err != nil {
			err = errNotThere
		}
		if err != nil && err != errNotThere && err.Error() != said {
			said = err.Error()
			say("servers: %s", said)
		}
		c.mu.Lock()
		if err == nil {
			if o.seen, o.hello = time.Now(), h; !there {
				say("servers: %s is back", name)
			}
			there = true
		} else if time.Since(o.seen) > c.silence+askEvery {
			if there && time.Since(o.seen) > away && !c.stopping {
				say("servers: %s is away", name)
				there = false
			}
			o.hello.Leads, o.hello.Runs = nil, nil
			for conn := range o.conns {
				conn.Close()
				delete(o.conns, conn)
			}
		}
		c.mu.Unlock()
		select {
		case <-o.stop:
			c.mu.Lock()
			for conn := range o.conns {
				conn.Close()
			}
			c.mu.Unlock()
			return
		case <-time.After(askEvery):
		}
	}
}

// alive is the servers that are there.
func (c *cluster) alive() map[string]bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	is := map[string]bool{c.name: true}
	for name, o := range c.others {
		if time.Since(o.seen) < away {
			is[name] = true
		}
	}
	return is
}

// ---- where a request for a group goes

// target is the server that a request for group k goes to: "" is none. read:
// any copy will do, so rather this one's.
func (c *cluster) target(k int, read bool) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if k > len(c.state.Groups) { // (its division was called off)
		return ""
	}
	to := c.state.Groups[k-1].Copies
	stays := servedBy(to, c.name) != nil
	if c.runs[k] && (c.leads[k] || read && stays) {
		return c.name
	}
	best, rank := "", 9
	if c.runs[k] && stays {
		best, rank = c.name, 1
	}
	for name, o := range c.others {
		at := 9
		switch {
		case !slices.Contains(o.hello.Runs, k):
		case time.Now().Before(o.bad[k]):
			at = 4
		case slices.Contains(o.hello.Leads, k):
			at = 0
		case servedBy(to, name) != nil:
			at = 2
		default:
			at = 3
		}
		if at < rank || at == rank && at < 9 && name < best {
			best, rank = name, at
		}
	}
	return best
}

// ledBy is the server whose copy of group k leads, as far as this one knows, or "".
func (c *cluster) ledBy(k int) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.leads[k] {
		return c.name
	}
	for name, o := range c.others {
		if slices.Contains(o.hello.Leads, k) {
			return name
		}
	}
	return ""
}

// unreachable notes that the server named couldn't be reached for group k.
func (c *cluster) unreachable(name string, k int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if o := c.others[name]; o != nil {
		o.bad[k] = time.Now().Add(500 * time.Millisecond)
	}
}

// dial connects to the copy of group k that the server named runs.
func (c *cluster) dial(name string, k int, kind byte) (net.Conn, error) {
	conn, err := c.net.dialGroup(name, k, kind, time.Second)
	if err != nil {
		c.unreachable(name, k)
		return nil, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	o := c.others[name]
	if o == nil {
		conn.Close()
		return nil, errNotThere
	}
	n := &known{Conn: conn}
	n.closed = func() {
		c.mu.Lock()
		delete(o.conns, n)
		c.mu.Unlock()
	}
	o.conns[n] = true
	return n, nil
}

// known is a connection to another server, in its conns until it is closed.
type known struct {
	net.Conn
	once   sync.Once
	closed func()
}

func (n *known) Close() error {
	n.once.Do(func() { go n.closed() }) // (watch, which holds the lock, may close it)
	return n.Conn.Close()
}

// heard takes in a line of the log of group k's copy, which says who leads
// (copies.go's watch) and whether it is settled. It returns false for what
// is only for the servers.
func (c *cluster) heard(k int, line string) bool {
	what, ok := strings.CutPrefix(strings.TrimSpace(line), "raisinserve: copies: ")
	if !ok {
		return true
	}
	if at, ok := strings.CutPrefix(what, "settled "); ok {
		if n, err := strconv.Atoi(at); err == nil {
			go c.answer(request{Op: "settled", Group: k, At: n}) // (it is said again)
		}
		return false
	}
	if c.divideFrom(k, what) {
		return false
	}
	if at, ok := strings.CutPrefix(what, "alone "); ok {
		if n, err := strconv.Atoi(at); err == nil {
			go func() {
				if c.allows(k, n) {
					c.goOn(k)
				}
			}()
		}
		return false
	}
	if at, ok := strings.CutPrefix(what, "in step "); ok {
		if n, err := strconv.Atoi(at); err == nil {
			go c.answer(request{Op: "in step", Group: k, At: n})
		}
		return false
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	switch what {
	case c.name + " leads":
		c.leads[k] = true
	case c.name + " doesn't lead any more":
		delete(c.leads, k)
	}
	return true
}

// up notes whether the program of group k runs here.
func (c *cluster) up(k int, is bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if is {
		c.runs[k] = true
	} else {
		delete(c.runs, k)
		delete(c.leads, k)
	}
}

// ---- what a server, or `raisinserve --servers`, asks of the others

type request struct {
	Op      string `json:"op"` // join, settled, remove, keys, backups, alone, in step, failover, divide, level, divided, undivided, state; peek, takeover
	Address string `json:"address,omitempty"`
	// join:
	ID     string `json:"id,omitempty"` // what Raft is to know it by
	Run    string `json:"run,omitempty"`
	Split  string `json:"split,omitempty"`
	Groups int    `json:"groups,omitempty"`
	// settled:
	Group int `json:"group,omitempty"`
	At    int `json:"at,omitempty"`

	// keys (Split: with those that are added):
	Was string `json:"was,omitempty"`

	Backups int    `json:"backups,omitempty"` // backups:
	Replace int    `json:"replace,omitempty"` // replace after: clusterState.Replace
	Balance string `json:"balance,omitempty"` // balance: on, off or now
	Accept  bool   `json:"accept,omitempty"`  // failover (of Address): though events may be lost

	Halves *split `json:"halves,omitempty"` // divide (Group): how; nil: by a bit of each key
	Why    string `json:"why,omitempty"`    // undivided

	Passed bool `json:"passed,omitempty"` // another server passed it on
}

type response struct {
	Error string        `json:"error,omitempty"`
	Final bool          `json:"final,omitempty"` // asking again won't help
	State *clusterState `json:"state,omitempty"`
	Away  []string      `json:"away,omitempty"`  // the servers that aren't there
	Leads []string      `json:"leads,omitempty"` // which server leads each group now, or ""
	// Since is when those were heard last, in seconds
	Since map[string]int64 `json:"since,omitempty"`
	// Load is what this server noted (load.go)
	Load []loadLine `json:"load,omitempty"`
	// Room is what it has left
	Room *roomSaid `json:"room,omitempty"`
	// failover:
	Said []string `json:"said,omitempty"`
	Done bool     `json:"done,omitempty"`
	// peek: which server keeps the list, as this one knows, and the last entry of the list's log here
	Leader string `json:"leader,omitempty"`
	Last   uint64 `json:"last,omitempty"`
	Term   uint64 `json:"term,omitempty"`
}

// final is an error that stays one.
type final struct{ error }

func askOther(n *copyNet, name string, q request) (*response, error) {
	conn, err := n.dial(name, forCluster, time.Second)
	if err != nil {
		if errors.Is(err, errOtherSecret) {
			err = final{fmt.Errorf("%s: %w", name, err)}
		}
		return nil, err
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(20 * time.Second))
	if err := json.NewEncoder(conn).Encode(q); err != nil {
		return nil, err
	}
	a := &response{}
	if err := json.NewDecoder(conn).Decode(a); err != nil {
		return nil, err
	}
	if a.Error != "" {
		err := errors.New(a.Error)
		if a.Final {
			err = final{err}
		}
		return nil, err
	}
	return a, nil
}

// asked answers a request.
func (c *cluster) asked(conn net.Conn) {
	var q request
	line, err := bufio.NewReader(conn).ReadBytes('\n')
	if err != nil || json.Unmarshal(line, &q) != nil {
		return
	}
	conn.SetDeadline(time.Now().Add(20 * time.Second))
	a, err := c.answer(q)
	if err != nil {
		var last final
		a = &response{Error: err.Error(), Final: errors.As(err, &last)}
	}
	json.NewEncoder(conn).Encode(a)
}

// answer has the server that leads answer q.
func (c *cluster) answer(q request) (*response, error) {
	if s, _ := c.now(); s == nil {
		return nil, fmt.Errorf("%s isn't in a cluster yet", c.name)
	}
	switch q.Op { // (of this server itself)
	case "peek":
		return c.peek(), nil
	case "takeover":
		return &response{}, c.takeover()
	case "load":
		return &response{Load: c.noted(), Room: c.rooms()[c.name]}, nil
	}
	to := c.leader()
	switch {
	case to == "" || q.Passed && to != c.name:
		return nil, errors.New("most of the servers that keep the list of servers are away")
	case to != c.name:
		q.Passed = true
		return askOther(c.net, to, q)
	}
	var err error
	a := &response{Since: c.seenLast()}
	switch q.Op {
	case "join":
		err = c.admit(q)
	case "settled":
		err = c.change(func(s *clusterState) (bool, error) {
			if q.Group < 1 || q.Group > len(s.Groups) {
				return false, errors.New("there is no such group")
			}
			p := &s.Groups[q.Group-1]
			if p.At != q.At || p.Settled {
				return false, nil
			}
			p.Settled, p.Founded, p.Old = true, true, nil
			return true, nil
		})
	case "remove":
		err = c.remove(q.Address)
	case "alone":
		err = c.alone(q)
	case "in step":
		err = c.steps(q)
	case "divide":
		var said string
		said, err = c.divide(q)
		a.Said = []string{said}
	case "level", "divided", "undivided":
		err = c.division(q)
	case "failover":
		a.Said, a.Done, err = c.failover(q.Address, q.Accept)
	case "backups":
		err = c.change(func(s *clusterState) (bool, error) {
			if s.backups() == q.Backups {
				return false, nil
			}
			say("servers: --backups=%d from now on, where it was %d", q.Backups, s.backups())
			s.Backups, s.Evening = &q.Backups, true
			return true, nil
		})
	case "replace after":
		err = c.change(func(s *clusterState) (bool, error) {
			was := s.replaceAfter()
			s.Replace = &q.Replace
			if s.replaceAfter() == was {
				return false, nil
			}
			say("servers: --replace-after=%s from now on, where it was %s", replaceText(s.replaceAfter()), replaceText(was))
			return true, nil
		})
	case "balance":
		if q.Balance == "now" {
			var said string
			if said, err = c.balanceNow(); err == nil {
				a.Said, a.Done = []string{said}, true
			}
			break
		}
		err = c.change(func(s *clusterState) (bool, error) {
			to := strings.TrimPrefix(q.Balance, "on")
			if s.Balance == to {
				return false, nil
			}
			s.Balance = to
			say("servers: --balance=%s from now on", q.Balance)
			return true, nil
		})
	case "keys":
		err = c.change(func(s *clusterState) (bool, error) {
			if s.Split == q.Split {
				return false, nil
			}
			if keysText(s.Split) != q.Was {
				return false, final{fmt.Errorf("the servers have %s by now", keysOptions(s.Split))}
			}
			s.Split = q.Split
			return true, nil
		})
	}
	if err != nil {
		return nil, err
	}
	a.State, _ = c.now()
	alive := c.alive()
	for _, m := range a.State.Servers {
		if !alive[m.Address] {
			a.Away = append(a.Away, m.Address)
		}
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for k := 1; k <= len(a.State.Groups); k++ {
		at := ""
		if c.leads[k] {
			at = c.name
		}
		for name, o := range c.others {
			if slices.Contains(o.hello.Leads, k) {
				at = name
			}
		}
		a.Leads = append(a.Leads, at)
	}
	return a, nil
}

// admit takes in a server that asks to join, or that did and has lost its files.
func (c *cluster) admit(q request) error {
	s, _ := c.now()
	if q.Split != "" && s.Split == "" {
		return final{fmt.Errorf("the servers there have no --independent-by, and that can't be changed (yet)")}
	}
	if q.Split != "" && keysText(q.Split) != keysText(s.Split) {
		return final{fmt.Errorf("the servers there have %s, not %s: leave that out (a key is added by starting one that is there already with it)", keysOptions(s.Split), keysOptions(q.Split))}
	}
	if q.Groups != 0 && q.Groups != s.base() {
		return final{fmt.Errorf("the servers there have --groups=%d, not %d, and that can't be changed (leave it out)", s.base(), q.Groups)}
	}
	h, err := c.net.greet(q.Address, c.own())
	if err != nil || h.Run != q.Run {
		return final{fmt.Errorf("the other servers can't reach this one at %s: say where they can, with --address=HOST:PORT", q.Address)}
	}
	if m := s.member(q.Address); m != nil && m.Leaving {
		return fmt.Errorf("%s is being removed", q.Address)
	}
	f := c.list().GetConfiguration()
	if err := f.Error(); err != nil {
		return err
	}
	there := false
	for _, r := range f.Configuration().Servers {
		if string(r.Address) != q.Address {
			continue
		}
		if there = string(r.ID) == q.ID; !there {
			if err := c.list().RemoveServer(r.ID, 0, 5*time.Second).Error(); err != nil {
				return err
			}
		}
	}
	if err := c.change(func(s *clusterState) (bool, error) {
		if s.member(q.Address) != nil {
			return false, nil
		}
		s.Servers = append(s.Servers, member{Address: q.Address, Cores: h.Cores})
		s.Evening = true
		return true, nil
	}); err != nil {
		return err
	}
	if !there {
		if err := c.list().AddNonvoter(raft.ServerID(q.ID), raft.ServerAddress(q.Address), 0, 5*time.Second).Error(); err != nil {
			return err
		}
		say("servers: %s joins", q.Address)
	}
	return nil
}

// remove has the others take over what the server at address has.
func (c *cluster) remove(address string) error {
	alive := c.alive()
	return c.change(func(s *clusterState) (bool, error) {
		m := s.member(address)
		if m == nil {
			return false, nil // (it is gone)
		}
		if m.Leaving {
			return false, nil
		}
		if len(s.stay()) == 1 {
			return false, final{fmt.Errorf("%s is the only server: stop it instead", address)}
		}
		if !alive[address] {
			var only, led []string
			for i, p := range s.Groups {
				if p.oneBackup() && p.Copies[0].Server == address && c.ledBy(i+1) == "" {
					led = append(led, strconv.Itoa(i+1))
				}
				if !slices.ContainsFunc(slices.Concat(p.Copies, p.Old), func(c copyAt) bool { return c.Server != address }) {
					only = append(only, strconv.Itoa(i+1))
				}
			}
			if len(only) > 0 {
				return false, final{fmt.Errorf("%s is away, and nobody else has the events of group %s: start it again first", address, strings.Join(only, ", "))}
			}
			if len(led) > 0 {
				return false, final{fmt.Errorf("%s is away, and leads group %s: have the backup lead first, with --failover", address, strings.Join(led, ", "))}
			}
		}
		m.Leaving, s.Evening = true, true
		return true, nil
	})
}

// ---- the server that leads the others

// govern sees to it, while this server leads the others, that the groups are
// where they should be, and that enough servers keep the list.
func (c *cluster) govern() {
	for ; ; time.Sleep(200 * time.Millisecond) {
		if c.list().State() != raft.Leader {
			continue
		}
		alive := c.alive()
		c.mu.Lock()
		gathered := time.Since(c.moved) > gathering
		c.mu.Unlock()
		err := c.change(func(s *clusterState) (bool, error) {
			lost := c.lost(s, alive)
			if c.awake(s, alive) || c.knows(s, alive) || s.cutShort(alive) {
				return true, nil
			}
			servers, copies := s.without(lost)
			p := &places{all: s.Groups, servers: servers, alive: aliveOf(alive, servers), copies: copies, at: s.Version, rests: map[string]bool{}, lost: lost, evens: s.Evening, cores: map[string]int{}, low: map[string]bool{}}
			rooms := c.rooms()
			for _, m := range s.Servers {
				p.rests[m.Address], p.cores[m.Address], p.low[m.Address] = m.Rests != "", m.Cores, rooms[m.Address].low()
			}
			if len(servers) == 0 {
				return false, nil
			}
			if k, to, ok := p.next(free(s.Groups, alive, atOnce)); ok && gathered {
				for _, a := range s.Groups[k].Copies {
					if lost[a.Server] && servedBy(to, a.Server) == nil {
						s.member(a.Server).Lost = true
						say("servers: %s has been away for %s: another gets the copy of group %d that it had", a.Server, replaceText(s.replaceAfter()), k+1)
					}
				}
				p.place(k, to)
				return true, nil
			}
			if s.Evening && gathered && len(p.alive) == len(servers) && !slices.ContainsFunc(s.Groups, func(p place) bool { return !p.Settled }) {
				s.Evening = false // (each has its share: from now on the groups move by what they do: balance.go)
				return true, nil
			}
			// one that leaves is gone once nobody needs its files any more
			for i, m := range s.Servers {
				if m.Leaving && !slices.ContainsFunc(s.Groups, func(p place) bool {
					return servedBy(p.Copies, m.Address) != nil || servedBy(p.Old, m.Address) != nil
				}) {
					s.Servers = slices.Delete(s.Servers, i, i+1)
					say("servers: %s leaves", m.Address)
					return true, nil
				}
			}
			return false, nil
		})
		if err == nil {
			err = c.electorate(alive)
		}
		if err != nil && err != errNotLeading && c.list().State() == raft.Leader {
			c.rarely("servers: %v", err)
		}
	}
}

func (c *cluster) rarely(format string, args ...any) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if time.Since(c.complained) > 10*time.Second {
		c.complained = time.Now()
		say(format, args...)
	}
}

// electorate gives a vote on the list to one server, or to three (five) if
// there are as many: rather to those that have one, and are there.
func (c *cluster) electorate(alive map[string]bool) error {
	s, _ := c.now()
	f := c.list().GetConfiguration()
	if err := f.Error(); err != nil {
		return err
	}
	there := map[string]raft.Server{}
	for _, r := range f.Configuration().Servers {
		there[string(r.Address)] = r
	}
	stay := s.stay()
	want := 1
	if len(stay) >= 5 {
		want = 5
	} else if len(stay) >= 3 {
		want = 3
	}
	rank := func(name string) int {
		r, ok := there[name]
		switch {
		case !ok:
			return 5
		case s.member(name).Rests != "" && alive[name]:
			return 3
		case name == c.name:
			return 0
		case r.Suffrage == raft.Voter && alive[name]:
			return 1
		case alive[name]:
			return 2
		}
		return 4
	}
	slices.SortStableFunc(stay, func(a, b string) int { return rank(a) - rank(b) })
	voters := stay[:want]
	for _, name := range voters {
		r, ok := there[name]
		if !ok {
			return nil // (it is about to be added: admit)
		}
		if r.Suffrage == raft.Voter {
			continue
		}
		if !alive[name] {
			return nil
		}
		if err := c.list().AddVoter(r.ID, r.Address, 0, 5*time.Second).Error(); err != nil {
			return err
		}
	}
	// (first those that aren't there: without the others' votes this server might
	// have no majority with which to take them out)
	var gone, others []string
	for name, r := range there {
		if slices.Contains(voters, name) || r.Suffrage != raft.Voter && s.member(name) != nil {
			continue
		}
		if _, err := c.net.greet(name, c.own()); err != nil && name != c.name {
			gone = append(gone, name)
		} else {
			others = append(others, name)
		}
	}
	for _, name := range append(gone, others...) {
		r := there[name]
		if name == c.name {
			return c.list().LeadershipTransfer().Error() // (the next one takes this one's vote)
		}
		if s.member(name) != nil {
			if err := c.list().DemoteVoter(r.ID, 0, 5*time.Second).Error(); err != nil {
				return err
			}
			continue
		}
		if err := c.list().RemoveServer(r.ID, 0, 5*time.Second).Error(); err != nil {
			return err
		}
	}
	return nil
}

// outside has a server that hears of none that leads ask the others for the
// list: it may have been removed while it was away.
func (c *cluster) outside() {
	for since := time.Now(); ; time.Sleep(500 * time.Millisecond) {
		if c.leader() != "" {
			since = time.Now()
		}
		if time.Since(since) < away {
			continue
		}
		s, _ := c.now()
		for _, m := range s.Servers {
			if m.Address == c.name {
				continue
			}
			if a, err := askOther(c.net, m.Address, request{Op: "state"}); err == nil && a.State.ID == s.ID && a.State.member(c.name) == nil {
				c.keeping.Lock()
				err := c.take(a.State)
				c.keeping.Unlock()
				if err != nil {
					c.die(err)
				}
				return
			}
		}
	}
}

// ---- a server that is lost

// knows notes how many cores each server has, and that one is back whose copies others got.
func (c *cluster) knows(s *clusterState, alive map[string]bool) bool {
	some := false
	for i := range s.Servers {
		m := &s.Servers[i]
		cores := coresHere()
		if m.Address != c.name {
			cores = 0
			c.mu.Lock()
			if o := c.others[m.Address]; o != nil && alive[m.Address] {
				cores = o.hello.Cores
			}
			c.mu.Unlock()
		}
		if cores > 0 && cores != m.Cores {
			m.Cores, some = cores, true
		}
		if m.Lost && alive[m.Address] {
			m.Lost, s.Evening, some = false, true, true // (it gets its share again)
		}
	}
	return some
}

// lost is the servers that have been away for as long as --replace-after says.
func (c *cluster) lost(s *clusterState, alive map[string]bool) map[string]bool {
	after := s.replaceAfter()
	is := map[string]bool{}
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, name := range s.stay() {
		if o := c.others[name]; after > 0 && o != nil && !alive[name] && time.Since(o.seen) > after {
			is[name] = true
		}
	}
	return is
}

// without is which servers the groups are to be on, and how many copies each is to have, now that
// some are lost. Those count as long as there are too few others to take their place: a
// group that lost one of its three copies goes on with two, and has the third again
// when that server is back, or another joins.
func (s *clusterState) without(lost map[string]bool) ([]string, int) {
	stay := s.stay()
	left := slices.DeleteFunc(slices.Clone(stay), func(name string) bool { return lost[name] })
	n := max(1, min(len(left), s.backups()+1))
	if len(left) < len(stay) && slices.ContainsFunc(s.Groups, func(g place) bool { return len(g.Copies) > n }) {
		return stay, s.copies()
	}
	return left, n
}

// replaceText is a --replace-after, as it is given.
func replaceText(d time.Duration) string {
	if d <= 0 {
		return "off"
	}
	text := d.String()
	for _, zero := range []string{"m0s", "h0m"} {
		if strings.HasSuffix(text, zero) {
			text = text[:len(text)-2]
		}
	}
	return text
}

// replaces has the servers wait for so long before they replace a lost one's copies (--replace-after).
func (c *cluster) replaces(seconds int) error {
	for limit := time.Now().Add(20 * time.Second); ; time.Sleep(200 * time.Millisecond) {
		if s, _ := c.now(); s.replaceAfter() == time.Duration(seconds)*time.Second {
			return nil
		}
		if _, err := c.answer(request{Op: "replace after", Replace: seconds}); err != nil && time.Now().After(limit) {
			return fmt.Errorf("--replace-after: %v", err)
		}
	}
}

// balanceIs has the servers move work by themselves, or not (--balance).
func (c *cluster) balanceIs(to string) error {
	for limit := time.Now().Add(20 * time.Second); ; time.Sleep(200 * time.Millisecond) {
		if s, _ := c.now(); cmp.Or(s.Balance, "on") == to {
			return nil
		}
		if _, err := c.answer(request{Op: "balance", Balance: to}); err != nil && time.Now().After(limit) {
			return fmt.Errorf("--balance: %v", err)
		}
	}
}

// ---- beginning

// enter has this server be in a cluster: the one that it was in; the one
// that a server at one of the seeds is in; or a new one, if this server is
// the first of the seeds.
func (c *cluster) enter(journal string, seeds []string, split string, groups int, backups *int) error {
	lost := false // the others went on without this server's list
	if s, err := readState(c.statePath()); err == nil {
		for _, m := range addresses(s) {
			if m == c.name {
				continue
			}
			if a, err := askOther(c.net, m, request{Op: "peek"}); err == nil && overtaken(s, a.State) {
				lost = true
				for _, m := range addresses(a.State) {
					if !slices.Contains(seeds, m) {
						seeds = append(seeds, m)
					}
				}
			}
		}
	}
	if s, err := readState(c.statePath()); err == nil && !lost {
		id, err := os.ReadFile(filepath.Join(c.dir, "id"))
		if err != nil {
			return err
		}
		own, _, _ := strings.Cut(string(id), "#")
		if own != c.name {
			return fmt.Errorf("this server was at %s, and is now at %s: start it with --address=%s, or, to have it join as a new one, --remove=%s and remove %s", own, c.name, own, own, c.dir)
		}
		if split != "" && s.Split == "" {
			return errors.New("the servers have no --independent-by, and that can't be changed (yet)")
		}
		if groups != 0 && groups != s.base() {
			return fmt.Errorf("the servers have --groups=%d, which can't be changed (yet)", s.base())
		}
		c.keeping.Lock()
		err = c.take(s)
		c.keeping.Unlock()
		if err != nil {
			return err
		}
		// (version 1 is the first server's own: it may have ended before Raft began)
		return c.start(strings.TrimSpace(string(id)), s.Version == 1)
	} else if err != nil && !os.IsNotExist(err) {
		return err
	}
	if lost { // (what notes which files of the groups are here stays)
		say("servers: --failover had others lead while %s was away: it joins them again", c.name)
		for _, f := range []string{"log", "snapshots", "id", "state.json"} {
			if err := os.RemoveAll(filepath.Join(c.dir, f)); err != nil {
				return err
			}
		}
	} else if err := os.RemoveAll(c.dir); err != nil { // (a beginning that was cut short)
		return err
	}
	if err := os.MkdirAll(c.dir, 0o700); err != nil {
		return err
	}
	id, err := randomID(4)
	if err != nil {
		return err
	}
	id = c.name + "#" + id
	if err := writeSynced(filepath.Join(c.dir, "id"), []byte(id+"\n")); err != nil {
		return err
	}
	first := seeds[0] == c.name
	// (one that was removed knows the others, though it is the first)
	removed := lost
	if s, err := readState(filepath.Join(c.dir+".left", "state.json")); err == nil {
		for _, m := range s.Servers {
			if !slices.Contains(seeds, m.Address) {
				seeds = append(seeds, m.Address)
			}
		}
		removed = lost || len(s.Servers) > 0
	}
	said := ""
	for began := time.Now(); ; time.Sleep(200 * time.Millisecond) {
		c.mu.Lock()
		at := slices.Concat(seeds, c.heardOf)
		c.mu.Unlock()
		var why []string
		for _, name := range at {
			if name == c.name {
				continue
			}
			a, err := askOther(c.net, name, request{Op: "join", Address: c.name, ID: id, Run: c.run, Split: split, Groups: groups})
			var last final
			if errors.As(err, &last) {
				return err
			}
			if err != nil {
				if h, err := c.net.greet(name, c.own()); err == nil && h.Run == c.run {
					first = first || name == seeds[0] // (another address of this one's)
					continue
				}
				why = append(why, fmt.Sprintf("%s: %v", name, err))
				continue
			}
			c.keeping.Lock()
			err = c.take(a.State)
			c.keeping.Unlock()
			if err != nil {
				return err
			}
			say("servers: %s has joined %s", c.name, strings.Join(slices.DeleteFunc(a.State.stay(), func(n string) bool { return n == c.name }), ", "))
			return c.start(id, false)
		}
		if first && !removed && time.Since(began) > alone {
			break
		}
		if text := strings.Join(why, "; "); text != said && time.Since(began) > time.Second {
			say("servers: %s can't join yet: %s", c.name, text)
			said = text
		}
	}
	if split == "" {
		if groups > 1 {
			return errors.New("--groups=N needs --independent-by=FIELD")
		}
		groups = 1
		if _, err := os.Stat(journal + ".copies"); err == nil {
			return fmt.Errorf("%s was one of several copies, of servers that this one doesn't know. To begin with it: stop them all, take the one whose journal is the longest, and remove its %s.copies", journal, journal)
		}
		say("servers: one of them takes all events, and another takes its place if it fails (--independent-by=FIELD would have them share the events)")
	} else if groups == 0 {
		groups = max(defaultGroups, bestGroups()) // (more servers may come)
	}
	s := &clusterState{Split: split, Version: 1, Backups: backups, Servers: []member{{Address: c.name, Cores: coresHere()}}}
	if s.ID, err = randomID(8); err != nil {
		return err
	}
	for range groups {
		s.Groups = append(s.Groups, place{At: 1, Copies: []copyAt{{Server: c.name, Since: 1}}})
	}
	c.keeping.Lock()
	err = c.take(s)
	c.keeping.Unlock()
	if err != nil {
		return err
	}
	return c.start(id, true)
}

// left puts aside what a server that was removed knew of the others.
func (c *cluster) left(journal string) error {
	if err := os.RemoveAll(c.dir + ".left"); err != nil {
		return err
	}
	if err := os.Remove(journal + ".groups"); err != nil && !os.IsNotExist(err) {
		return err
	}
	return os.Rename(c.dir, c.dir+".left")
}

// leave is for a server that stops: the others ask it for nothing more.
func (c *cluster) leave() {
	c.mu.Lock()
	c.stopping = true
	c.mu.Unlock()
}

// ---- addresses

// ownAddress is where the others reach this server: at the seed's port, at
// the address from which it reaches the seed; or it is the seed.
func ownAddress(seeds []string) (string, error) {
	seed := seeds[0]
	for _, s := range seeds {
		if isHere(s) {
			return s, nil
		}
	}
	_, port, _ := net.SplitHostPort(seed)
	conn, err := net.Dial("udp", seed) // (which sends nothing)
	if err != nil {
		return "", fmt.Errorf("--join=%s: %v", seed, err)
	}
	defer conn.Close()
	host, _, err := net.SplitHostPort(conn.LocalAddr().String())
	return net.JoinHostPort(host, port), err
}

// isHere says whether an address is one of this machine's.
func isHere(address string) bool {
	host, _, _ := net.SplitHostPort(address)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return false
	}
	own, _ := net.InterfaceAddrs()
	for _, ip := range ips {
		if ip.IP.IsLoopback() || slices.ContainsFunc(own, func(a net.Addr) bool {
			n, ok := a.(*net.IPNet)
			return ok && n.IP.Equal(ip.IP)
		}) {
			return true
		}
	}
	return false
}
