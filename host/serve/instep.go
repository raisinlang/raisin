// A group with one backup (--backups=1, or two servers; EXTENSIONS.md,
// "Backups"; design/failover.md, "With one backup").
//
// The copy that leads is then the only one with a vote, so it needs nobody to go
// on, and the backup can't lead by itself: it couldn't tell whether this one is gone
// or only can't be reached. So that nothing is lost if somebody has the backup lead
// (failover.go), this copy waits, before an event is answered, until the backup
// has it on disk too. The backup says how far it is as soon as its log is written,
// so that takes no longer than having it vote would.
//
// If the backup is away, this copy goes on alone, but asks first: the list of the servers
// (cluster.go) is to say that the backup is behind, as then something may be lost. It
// asks again all the time, and takes no events while there is no answer: it may have been
// replaced. (With two servers there may be nobody to ask: its server allows it then.)
// Once the backup has caught up, events wait for it again, and the list says so.
package main

import (
	"bufio"
	"encoding/binary"
	"net"
	"sync"
	"time"

	"github.com/hashicorp/raft"
	raftboltdb "github.com/hashicorp/raft-boltdb/v2"
)

const (
	// waitsFor is how long events wait for a backup that doesn't come on
	waitsFor = 2 * time.Second
	// permitted is how long a server may go on alone, after it asked
	permitted = 3 * time.Second
	// refusing is how long after waitsFor events are refused that would have to wait
	refusing = time.Second
	// ackAtLeast is how often a backup says how far it is when nothing is new
	ackAtLeast = 500 * time.Millisecond
	// saysGoodbye is how long a backup that is stopped is still there, for the copy that leads
	// to go on without it
	saysGoodbye = 300 * time.Millisecond
)

// ackStore is the copies' log, which tells the copy that leads how far it is on disk here.
type ackStore struct {
	*raftboltdb.BoltStore
	mu          sync.Mutex
	index, term uint64
	more        chan struct{} // closed when there is more
}

func newAckStore(s *raftboltdb.BoltStore) (*ackStore, error) {
	a := &ackStore{BoltStore: s, more: make(chan struct{})}
	last, err := s.LastIndex()
	if err != nil || last == 0 {
		return a, err
	}
	var l raft.Log
	if err := s.GetLog(last, &l); err != nil {
		return nil, err
	}
	a.index, a.term = l.Index, l.Term
	return a, nil
}

func (a *ackStore) StoreLog(l *raft.Log) error { return a.StoreLogs([]*raft.Log{l}) }

func (a *ackStore) StoreLogs(ls []*raft.Log) error {
	err := a.BoltStore.StoreLogs(ls)
	if err == nil && len(ls) > 0 {
		last := ls[len(ls)-1]
		a.mu.Lock()
		a.index, a.term = last.Index, last.Term
		close(a.more)
		a.more = make(chan struct{})
		a.mu.Unlock()
	}
	return err
}

func (a *ackStore) now() (index, term uint64, more chan struct{}) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.index, a.term, a.more
}

// acking tells another copy, over conn, how far this one's log is on disk.
func (c *copies) acking(conn net.Conn) {
	if !c.joins.Load() {
		return
	}
	goes := c.goes
	for {
		index, term, more := c.store.now()
		conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
		if _, err := conn.Write(binary.AppendUvarint(binary.AppendUvarint(nil, index), term)); err != nil {
			return
		}
		select {
		case <-more:
		case <-time.After(ackAtLeast):
		case <-goes:
			// (0, 1: it is about to stop)
			if _, err := conn.Write([]byte{0, 1}); err != nil {
				return
			}
			goes = nil
		}
	}
}

// inStep is what the copy that leads knows of the one backup.
type inStep struct {
	mu    sync.Mutex
	conns map[string]net.Conn // to the other copies, which say how far they are
	acks  map[string]uint64   // how far each is
	acked uint64              // how far one of them is (one that is to go counts until the other has as much)
	heard time.Time           // when one said something last
	came  time.Time           // when acked grew last, or was all that there is
	may   time.Time           // until when this copy may go on alone
	asked time.Time           // when it asked for that last
	goes  bool                // the backup said that it is about to stop
	since time.Time           // since when the backup is away or behind, or zero
	// alone: events don't wait. From: once acked is that far, the backup is in step
	alone   bool
	from    uint64
	changed chan struct{} // closed when acked, alone, or whether this copy leads, is another
}

func newInStep() *inStep {
	return &inStep{conns: map[string]net.Conn{}, acks: map[string]uint64{}, changed: make(chan struct{})}
}

// say: something changed. Under mu.
func (s *inStep) change() {
	close(s.changed)
	s.changed = make(chan struct{})
}

// oneBackup says whether a place has one backup, which has no vote.
func (p *place) oneBackup() bool { return len(p.Copies) == 2 }

func (c *copies) oneBackup() bool {
	to := c.moves.now()
	return to.oneBackup()
}

// waitBackup waits until the backup has the log's entries up to index on disk, if
// there is one backup, or this copy may go on alone. It returns false if
// this copy is to stop first.
func (c *copies) waitBackup(index uint64) bool {
	for {
		if to := c.moves.now(); !to.oneBackup() {
			return true
		}
		s := c.step
		s.mu.Lock()
		if s.acked >= index || s.alone {
			s.mu.Unlock()
			return true
		}
		changed, late := s.changed, s.refuses()
		s.mu.Unlock()
		if !c.leading.Load() || late && c.stopping.Load() {
			return false
		}
		select {
		case <-changed:
		case <-time.After(100 * time.Millisecond):
		}
	}
}

// refuses says whether events would wait for long. Under mu.
func (s *inStep) refuses() bool {
	return !s.alone && !s.since.IsZero() && time.Since(s.since) > refusing
}

// stuck says whether this copy, which leads, takes no events, as its backup is away and
// it may not go on alone.
func (c *copies) stuck() bool {
	if to := c.moves.now(); !to.oneBackup() {
		return false
	}
	c.step.mu.Lock()
	defer c.step.mu.Unlock()
	return c.step.refuses()
}

// mayGoOn notes that this copy may go on alone for a while (its server says so).
func (c *copies) mayGoOn() {
	c.step.mu.Lock()
	defer c.step.mu.Unlock()
	if !c.step.asked.IsZero() {
		c.step.may = c.step.asked.Add(permitted)
	}
}

// inStepNow says whether events wait for the backup, which has all that there is, or nearly, and
// as much as any other that is to go.
func (c *copies) inStepNow() bool {
	to := c.moves.now()
	c.step.mu.Lock()
	defer c.step.mu.Unlock()
	for _, a := range to.Copies {
		if a.Server != c.name && c.step.acks[a.Server] < c.step.acked {
			return false
		}
	}
	return !c.step.alone && c.step.since.IsZero() && c.step.acked >= c.step.from
}

// heedBackup follows the backup, while this copy leads and has one.
func (c *copies) heedBackup() {
	s := c.step
	led := false
	for ; !c.stopping.Load() || c.leading.Load(); time.Sleep(50 * time.Millisecond) {
		to := c.moves.now()
		leads := c.leading.Load() && to.oneBackup()
		s.mu.Lock()
		if leads != led {
			led = leads
			s.acked, s.alone, s.from, s.may, s.asked, s.since = 0, false, 0, time.Time{}, time.Time{}, time.Time{}
			s.heard, s.came, s.goes = time.Now(), time.Now(), false
			clear(s.acks)
			s.change()
		}
		if !leads {
			for name, conn := range s.conns {
				conn.Close()
				delete(s.conns, name)
			}
			s.mu.Unlock()
			continue
		}
		for _, name := range c.others() {
			if s.conns[name] == nil {
				s.conns[name] = noConn{}
				go c.heed(name)
			}
		}
		last := c.raft.LastIndex()
		now := time.Now()
		if s.acked >= last {
			s.came = now
		}
		there := !s.goes && now.Sub(s.heard) < waitsFor && now.Sub(s.came) < waitsFor
		if to.Behind && s.acked == 0 {
			there = false // (as when this copy was started again: it needn't wait first)
		}
		ask, step := false, false
		switch {
		case s.alone && there && s.acked+behind >= last:
			// (from now on events wait for it, which has nearly all)
			s.alone, s.from, s.since, s.may, s.asked = false, last, time.Time{}, time.Time{}, time.Time{}
			s.change()
		case s.alone || !there:
			if s.since.IsZero() {
				s.since = now
			}
			if now.Sub(s.asked) > permitted/3 {
				s.asked, ask = now, true
			}
			if may := now.Before(s.may); may != s.alone {
				s.alone = may
				s.change()
			}
		default:
			s.since = time.Time{}
			if to.Behind && s.acked >= s.from && now.Sub(s.asked) > time.Second {
				s.asked, step = now, true
			}
		}
		s.mu.Unlock()
		if ask {
			say("copies: alone %d", to.At) // (cluster.heard reads these two)
		} else if step {
			say("copies: in step %d", to.At)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, conn := range s.conns {
		conn.Close()
	}
	s.change()
}

// noConn is where one is on its way.
type noConn struct{ net.Conn }

func (noConn) Close() error { return nil }

// heed takes in what the copy named says of how far it is.
func (c *copies) heed(name string) {
	s := c.step
	conn, err := c.net.dial(name, forAcks, time.Second)
	if err != nil {
		time.Sleep(200 * time.Millisecond)
	} else {
		s.mu.Lock()
		if s.conns[name] == nil { // (this copy leads no more)
			conn.Close()
		} else {
			s.conns[name] = conn
			// (it may have lost its disk)
			delete(s.acks, name)
			s.acked = 0
			for _, n := range s.acks {
				s.acked = max(s.acked, n)
			}
			if c.moves.wants(name) {
				s.goes = false
			}
		}
		s.mu.Unlock()
		in := bufio.NewReader(conn)
		for {
			conn.SetReadDeadline(time.Now().Add(waitsFor))
			index, err := binary.ReadUvarint(in)
			if err != nil {
				break
			}
			term, err := binary.ReadUvarint(in)
			if err != nil {
				break
			}
			if index == 0 && term == 1 {
				if c.moves.wants(name) { // (not one that others took the place of)
					s.mu.Lock()
					s.goes = true
					s.mu.Unlock()
				}
				continue
			}
			if !c.isOurs(index, term) {
				continue // (what it has is another's: it is about to be replaced)
			}
			s.mu.Lock()
			s.heard = time.Now()
			s.acks[name] = max(s.acks[name], index)
			if index > s.acked {
				s.acked, s.came = index, s.heard
				s.change()
			}
			s.mu.Unlock()
		}
		conn.Close()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.conns[name] == conn || s.conns[name] == (noConn{}) {
		delete(s.conns, name)
	}
}

// isOurs says whether this copy's log has that entry: then the other's is as this
// one's up to there.
func (c *copies) isOurs(index, term uint64) bool {
	last, of, _ := c.store.now()
	if index > last || term > of {
		return false
	}
	if term == of && term == c.raft.CurrentTerm() {
		return true // (only the copy that leads makes entries of its term)
	}
	var l raft.Log
	if c.store.GetLog(index, &l) != nil {
		// (it is older than what is kept: Raft sends the other all, if need be)
		return false
	}
	return l.Term == term
}
