// The copies (copies.go) of one group of a cluster (cluster.go), which move
// from server to server while the group takes events.
//
// The server that has a copy tells it, on its standard input, on which
// servers the group's copies are to be. The one that leads brings that about:
// a copy that comes gets the journal from it, follows, and has a vote once it
// has caught up; when all are there, it hands the lead over if it is to go, and
// the ones that are to go are taken out. Then it says "settled", and the servers of
// those stop them.
package main

import (
	"bufio"
	"crypto/tls"
	"encoding/json"
	"io"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/hashicorp/raft"
)

// copyAt is a copy of a group.
type copyAt struct {
	Server string `json:"server"`
	Keeps  bool   `json:"keeps,omitempty"` // it only keeps the journal (keeper.go)
	// Since tells it from an earlier one there: clusterState.Version, then
	Since int `json:"since"`
}

// place is where a group's copies are.
type place struct {
	At      int      `json:"at"`            // which place this is: clusterState.Version, then
	Copies  []copyAt `json:"copies"`        // the first is to lead
	Old     []copyAt `json:"old,omitempty"` // those that go once the others are there
	Settled bool     `json:"settled"`       // Copies have all that there is, and no other has a vote
	Founded bool     `json:"founded"`       // it was settled once, so it may have events
}

func servedBy(copies []copyAt, server string) *copyAt {
	if i := slices.IndexFunc(copies, func(c copyAt) bool { return c.Server == server }); i >= 0 {
		return &copies[i]
	}
	return nil
}

// moves is what a group's copy knows of where the copies are to be.
type moves struct {
	founds bool // it is the group's first, if it has no files
	keeps  bool // it only keeps the journal
	// slows: another copy's program has yet to catch up with this one, which
	// leads and so gives it time (slower)
	slows atomic.Bool

	mu     sync.Mutex
	to     place
	told   chan struct{} // closed once `to` is there
	orphan chan struct{} // closed: the server that started this copy is gone
}

// newGroupCopies is newCopies for a copy of group `group` (K/N), which is at the
// Unix socket given.
func newGroupCopies(name, socket, group, journal string, founds, keeps bool, conf *tls.Config, silence time.Duration, keep, every int) (*copies, error) {
	c, err := someCopies(name, journal, silence, keep, every)
	if err != nil {
		return nil, err
	}
	c.names = []string{name}
	c.moves = &moves{founds: founds, keeps: keeps, told: make(chan struct{}), orphan: make(chan struct{})}
	go c.moves.listen(os.Stdin)
	select {
	case <-c.moves.told:
	case <-c.moves.orphan:
		os.Exit(1)
	}
	k, _, _ := strings.Cut(group, "/")
	number, err := strconv.Atoi(k)
	if err != nil {
		return nil, err
	}
	c.smu.Lock() // (hello, which may be asked at once, uses c.net)
	defer c.smu.Unlock()
	c.net, err = newGroupNet(name, socket, number, conf, c.hello, c.joined)
	if err == nil {
		c.net.staging, c.net.reading = c.staging, c.reads.answer
	}
	return c, err
}

// listen reads what the server says: a place, on a line, each time that it
// is another.
func (m *moves) listen(from io.Reader) {
	in := bufio.NewReader(from)
	for {
		line, err := in.ReadBytes('\n')
		if err != nil {
			close(m.orphan)
			return
		}
		var to place
		if json.Unmarshal(line, &to) != nil {
			continue
		}
		m.mu.Lock()
		first := m.to.At == 0
		m.to = to
		m.mu.Unlock()
		if first {
			close(m.told)
		}
	}
}

// orphaned returns when the server that started this copy is gone.
func (m *moves) orphaned() { <-m.orphan }

func (m *moves) now() place {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.to
}

// names is every server that has a copy, or is to.
func (m *moves) names(c *copies) []string {
	var names []string
	add := func(n string) {
		if !slices.Contains(names, n) {
			names = append(names, n)
		}
	}
	to := m.now()
	for _, a := range slices.Concat(to.Copies, to.Old) {
		add(a.Server)
	}
	if c.joins.Load() {
		if f := c.raft.GetConfiguration(); f.Error() == nil {
			for _, s := range f.Configuration().Servers {
				add(string(s.Address))
			}
		}
	}
	return names
}

func (m *moves) first() string { return m.now().Copies[0].Server }

func (m *moves) wants(server string) bool { return servedBy(m.now().Copies, server) != nil }

const (
	// arranging is how often the copy that leads looks at who is there
	arranging = 100 * time.Millisecond
	// lingers is how long a copy that led still follows: the servers may not
	// have heard yet that another does
	lingers = time.Second
	// slower is how much later each event is taken while another copy has to
	// catch up: a program that has all it can do is hardly faster in a copy that
	// follows than in the one that leads
	slower = 7 * time.Millisecond
)

// arrange has the copies be where they are to be, while this one leads.
func (c *copies) arrange() {
	said, when := 0, time.Time{}
	led := time.Time{} // since when it leads
	for !c.stopping.Load() {
		time.Sleep(arranging)
		to := c.moves.now()
		if to.Settled { // (a copy that lost its files may still come)
			time.Sleep(time.Second)
		}
		if c.raft.State() != raft.Leader || !c.leading.Load() {
			led = time.Time{}
			c.moves.slows.Store(false)
			continue
		}
		if led.IsZero() {
			led = time.Now()
		}
		if c.arranged(&to, time.Since(led) > lingers) && !to.Settled && (said != to.At || time.Since(when) > 2*time.Second) {
			say("copies: settled %d", to.At) // (group.listen reads it)
			said, when = to.At, time.Now()
		}
	}
}

// arranged takes the next step, and says whether there is none. mayDrop: the
// others may be taken out.
func (c *copies) arranged(to *place, mayDrop bool) bool {
	f := c.raft.GetConfiguration()
	if f.Error() != nil {
		return false
	}
	there := map[string]raft.Server{}
	for _, s := range f.Configuration().Servers {
		there[string(s.Address)] = s
	}
	whole, late := true, false
	defer func() { c.moves.slows.Store(late) }()
	for _, a := range to.Copies {
		s, ok := there[a.Server]
		if !ok { // (it asks to join: copysnap.go)
			whole = false
			continue
		}
		if a.Server == c.name {
			whole = whole && a.Keeps == c.moves.keeps
			continue
		}
		h, err := c.net.askHello(a.Server, "")
		last := c.raft.LastIndex()
		caught := err == nil && h.Ready && h.Keeps == a.Keeps && h.Last+behind >= last
		if caught && !h.Keeps && h.Has+near < c.reads.has() {
			caught, late = false, true
		}
		if caught && s.Suffrage != raft.Voter {
			if caught = c.raft.AddVoter(s.ID, s.Address, 0, 5*time.Second).Error() == nil; caught {
				say("copies: %s has caught up, and has a vote", a.Server)
			}
		}
		whole = whole && caught
	}
	if !whole {
		return false
	}
	if servedBy(to.Copies, c.name) == nil {
		c.giveFirst() // (that one takes this one out)
		return false
	}
	for name := range there {
		if servedBy(to.Copies, name) != nil {
			delete(there, name)
		}
	}
	if len(there) > 0 && !mayDrop {
		return false
	}
	// (first those that aren't there: without the others' votes this copy
	// might have no majority with which to take them out)
	for _, answers := range []bool{false, true} {
		for name, s := range there {
			if _, err := c.net.askHello(name, ""); (err == nil) != answers {
				continue
			}
			if c.raft.RemoveServer(s.ID, 0, 5*time.Second).Error() != nil {
				return false
			}
			delete(there, name)
		}
	}
	return len(there) == 0
}
