// Pages that a copy of the server which doesn't lead answers itself
// (EXTENSIONS.md, "Several copies"; design/failover.md, "Pages from every
// copy"). It has the state, but may not have heard yet of the last events, so
// it asks the one that leads how far it is, and waits until it is as far: a
// page never lacks what was answered before it was asked for. If that takes
// too long, or can't be known, the request is passed on, as others are
// (forward.go).
package main

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	// readWait is how long a page waits for this copy to be as far as the one
	// that leads, and for that one to say how far that is
	readWait = 250 * time.Millisecond
	// nudgeAfter is how long the one that leads waits for an event to follow,
	// before it tells the others without one that the last is agreed on
	nudgeAfter = 2 * time.Millisecond
)

// progress is what a copy says of itself to another, a JSON object a line:
// one that doesn't lead asks, the one that leads answers.
type progress struct {
	// At is the last entry of the log that it has applied
	At uint64 `json:"at"`
	// Of is the program, and its pages: during an upgrade others can differ
	Of    string `json:"of,omitempty"`
	Leads bool   `json:"leads,omitempty"`
}

type reads struct {
	c *copies

	mu      sync.Mutex
	at      uint64 // the last entry of the log that this copy has applied
	of      string // progress.Of
	waiters map[chan struct{}]uint64
	late    uint64  // this copy didn't get as far as that in time: until it has, pages are passed on
	next    *asking // the question that is asked next (nil: none)
	busy    bool    // questions are being asked
	nudging bool

	// the connection to the one that leads (used by one question at a time)
	conn net.Conn
	r    *bufio.Reader
	to   string
}

// asking is a question that several pages wait for: it is asked after each of
// them came.
type asking struct {
	done   chan struct{}
	answer progress
	err    error
}

// passed notes that this copy has applied the log's entries up to at.
func (r *reads) passed(at uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.at = max(r.at, at)
	for ch, want := range r.waiters {
		if want <= r.at {
			delete(r.waiters, ch)
			close(ch)
		}
	}
}

// wait waits until this copy has applied the entries up to at, and says
// whether it has.
func (r *reads) wait(at uint64) bool {
	r.mu.Lock()
	if at <= r.at {
		r.mu.Unlock()
		return true
	}
	ch := make(chan struct{})
	r.waiters[ch] = at
	r.mu.Unlock()
	select {
	case <-ch:
		return true
	case <-time.After(readWait):
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.waiters, ch)
	if at <= r.at {
		return true
	}
	r.late = at
	return false
}

// serves notes which program, with which pages, this copy serves (the
// journal's current release).
func (r *reads) serves(journal string) {
	var rec struct{ Files [][]*string }
	currentRelease(journal, &rec)
	files := []string{} // (by name: each copy may have them elsewhere)
	for _, f := range rec.Files {
		if len(f) == 2 && f[0] != nil && f[1] != nil {
			files = append(files, filepath.Base(*f[0])+" "+*f[1])
		}
	}
	slices.Sort(files)
	of := ""
	if len(files) > 0 {
		sum := sha256.Sum256([]byte(strings.Join(files, "\n")))
		of = hex.EncodeToString(sum[:])[:32]
	}
	r.mu.Lock()
	r.of = of
	r.mu.Unlock()
}

func (r *reads) now() progress {
	r.mu.Lock()
	defer r.mu.Unlock()
	return progress{At: r.at, Of: r.of}
}

// has is the last entry of the log that this copy has applied.
func (r *reads) has() uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.at
}

// readable says whether r only asks for what every copy has. (The admin's
// pages show the history of the changes made at one copy.)
func readable(r *http.Request) bool {
	return r.URL.Path == inGroups+"state" || (r.Method == http.MethodGet || r.Method == http.MethodHead) && r.URL.Path != "/admin" && !strings.HasPrefix(r.URL.Path, "/admin/")
}

// current says whether this copy, which doesn't lead, may answer a page that
// was asked for before current was called: its state has all that was answered
// by then.
func (r *reads) current() bool {
	r.mu.Lock()
	if r.at < r.late || r.of == "" {
		r.mu.Unlock()
		return false
	}
	if r.next == nil {
		r.next = &asking{done: make(chan struct{})}
	}
	a := r.next
	if !r.busy {
		r.busy = true
		go r.asks()
	}
	r.mu.Unlock()
	<-a.done
	return a.err == nil && a.answer.Of == r.now().Of && r.wait(a.answer.At)
}

// asks asks the questions that there are, one at a time.
func (r *reads) asks() {
	for {
		r.mu.Lock()
		a := r.next
		r.next = nil
		if a == nil {
			r.busy = false
			r.mu.Unlock()
			return
		}
		r.mu.Unlock()
		a.answer, a.err = r.ask()
		close(a.done)
	}
}

// ask asks the copy that leads how far it is.
func (r *reads) ask() (progress, error) {
	to, _ := r.c.leader()
	if to == "" || to == r.c.name {
		return progress{}, errNotLeading
	}
	if r.conn != nil && r.to == to {
		p, err := r.exchange()
		var slow net.Error
		if err == nil || err == errNotLeading || errors.As(err, &slow) && slow.Timeout() {
			return p, err
		}
		// (it may have been started again since)
	}
	r.hangUp()
	conn, err := r.c.net.dial(to, forRead, readWait)
	if err != nil {
		return progress{}, err
	}
	r.conn, r.r, r.to = conn, bufio.NewReader(conn), to
	return r.exchange()
}

func (r *reads) hangUp() {
	if r.conn != nil {
		r.conn.Close()
		r.conn = nil
	}
}

func (r *reads) exchange() (p progress, err error) {
	defer func() {
		if err != nil {
			r.hangUp() // (an answer may still come)
		}
	}()
	r.conn.SetDeadline(time.Now().Add(readWait))
	if err := json.NewEncoder(r.conn).Encode(progress{At: r.now().At}); err != nil {
		return p, err
	}
	line, err := r.r.ReadBytes('\n')
	if err != nil {
		return p, err
	}
	if err := json.Unmarshal(line, &p); err != nil {
		return p, err
	}
	if !p.Leads {
		return p, errNotLeading
	}
	return p, nil
}

// answer answers another copy's questions, on a connection of its own.
func (r *reads) answer(conn net.Conn) {
	in, out := bufio.NewReader(conn), json.NewEncoder(conn)
	for {
		var asked progress
		line, err := in.ReadBytes('\n')
		if err != nil || json.Unmarshal(line, &asked) != nil {
			return
		}
		if err := out.Encode(r.lead(asked.At)); err != nil {
			return
		}
	}
}

// lead says how far this copy is, if it leads: what it has applied, and only
// then whether the others still follow it, as another that led meanwhile may
// have answered more. at: how far the one that asks is.
func (r *reads) lead(at uint64) progress {
	if !r.c.leading.Load() {
		return progress{}
	}
	p := r.now()
	if r.c.raft.VerifyLeader().Error() != nil {
		return progress{}
	}
	p.Leads = true
	if at < p.At {
		r.nudge()
	}
	return p
}

// nudge has the others hear soon that the last entry is agreed on. The next
// one tells them; if none comes, Raft tells them only after 50 to 100 ms, and
// so one is made that does nothing.
func (r *reads) nudge() {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.nudging {
		return
	}
	r.nudging = true
	last := r.c.raft.LastIndex()
	go func() {
		time.Sleep(nudgeAfter)
		if r.c.takes() && r.c.raft.LastIndex() == last {
			r.c.raft.Barrier(time.Second).Error()
		}
		r.mu.Lock()
		r.nudging = false
		r.mu.Unlock()
	}()
}
