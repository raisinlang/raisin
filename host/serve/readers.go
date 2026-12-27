// Pages answered on several cores (--readers=N; EXTENSIONS.md, "Several
// cores"; design/load.md, "Pages on every core").
//
// Without it, the server answers a page under the program's lock, between two
// events. Here N more processes (serve/serve.ray's, as the server's own) keep
// the server's state too: each is given what the program printed, in order,
// when it is next asked for a page. So a page holds up no event, and no other
// page, and shows all that was printed when it was asked for.
//
// A component that a page asks (`orders_of("ann")`) is answered by the
// program, whose state may be further than the page's. Then the page is
// made again, by the server itself (errMoved), as is all that isn't only read.
package main

import (
	"errors"
	"fmt"
	"os"
	"strings"
	"sync"
	"sync/atomic"
)

const (
	// hearAt is how many events a reader may be behind before it takes them
	// though no page is asked for
	hearAt = 1000
	// hearMost is how many it is given at a time
	hearMost = 256
)

// errMoved: a reader can't answer a page as it is.
var errMoved = errors.New("the program is further than this page")

type readers struct {
	sv   *serveRay // the server's own
	lock *programLock
	free chan *reader // those that answer no page

	mu    sync.Mutex
	run   int      // which of the program's runs (a rollback begins another)
	ready bool     // it has started
	conf  any      // what it was started with (serve.ray's start())
	began []string // what it printed as it started
	heard []string // what it printed since, but for what every reader has
	at    int64    // how much that was, in all
	all   []*reader
}

// reader is one of the processes.
type reader struct {
	rs      *readers
	sv      *serveRay
	run     int         // readers.run, of the state that it has
	at      int64       // how much it has heard (under readers.mu)
	starts  []string    // while it starts: what the program printed then, and it wasn't given yet
	behind  atomic.Bool // it is told to catch up
	stopped bool
}

// newReaders starts n readers. answers: what the server's own process is
// answered (ray.go).
func newReaders(root string, n int, sv *serveRay, lock *programLock, answers func(q, arg string) (*string, error)) (*readers, error) {
	rs := &readers{sv: sv, lock: lock, free: make(chan *reader, n)}
	type started struct {
		r   *reader
		err error
	}
	came := make(chan started, n)
	for range n {
		go func() {
			r := &reader{rs: rs}
			var err error
			r.sv, err = startServeRay(root, false, false, nil, func(q, arg string) (*string, error) {
				switch q {
				case "spawn":
					none := ""
					return &none, nil // (the program runs)
				case "converse":
					return r.converse(arg)
				}
				return answers(q, arg)
			})
			if err == nil {
				r.sv.quiet = true // (the server's own prints it)
				yieldTo(r.sv.cmd.Process.Pid)
			}
			came <- started{r, err}
		}()
	}
	for range n {
		s := <-came
		if s.err != nil {
			return nil, s.err
		}
		rs.all = append(rs.all, s.r)
		rs.free <- s.r
	}
	return rs, nil
}

// converse is asked by a reader's start(), which is given what the program
// printed when the server's own did, and by a page that asks a component.
func (r *reader) converse(arg string) (*string, error) {
	until, line, _ := strings.Cut(arg, "\n")
	if r.starts != nil {
		if len(r.starts) == 0 {
			return nil, nil
		}
		s := r.starts[0]
		r.starts = r.starts[1:]
		return &s, nil
	}
	line, _, _ = strings.Cut(line, "\n") // (and .echo until)
	if !asks(line) {
		return nil, errMoved
	}
	r.rs.lock.Lock()
	defer r.rs.lock.Unlock()
	r.rs.sv.waitTold()
	r.rs.mu.Lock()
	same := r.rs.ready && r.run == r.rs.run && r.at == r.rs.at
	r.rs.mu.Unlock()
	if !same {
		return nil, errMoved
	}
	_, said, err := r.rs.sv.call("said", line)
	text := string(said) + until
	return &text, err
}

// asks says whether lines only ask a component.
func asks(lines string) bool { return strings.HasPrefix(lines, ".ask ") }

// starting: the program is about to be started. Under the program's lock.
func (rs *readers) starting() {
	if rs == nil {
		return
	}
	rs.mu.Lock()
	defer rs.mu.Unlock()
	rs.run++
	rs.ready, rs.began, rs.heard, rs.at = false, []string{}, nil, 0
}

// started: it was, with conf. The readers follow, while the server answers.
func (rs *readers) started(conf any) {
	if rs == nil {
		return
	}
	rs.mu.Lock()
	rs.ready, rs.conf = true, conf
	rs.mu.Unlock()
	for _, r := range rs.all {
		r.catchUp()
	}
}

// said notes what the program printed (sent: for these lines, if it is a
// process of its own).
func (rs *readers) said(sent, text string) {
	if rs == nil || asks(sent) {
		return
	}
	rs.mu.Lock()
	if !rs.ready {
		rs.began = append(rs.began, text)
		rs.mu.Unlock()
		return
	}
	if text == "" || strings.HasPrefix(text, "%serve sync ") && !strings.Contains(text, "\n") {
		rs.mu.Unlock()
		return // (nothing but its end)
	}
	rs.heard = append(rs.heard, text)
	rs.at++
	var late []*reader
	for _, r := range rs.all {
		if rs.at-r.at >= hearAt && !r.behind.Load() {
			late = append(late, r)
		}
	}
	rs.mu.Unlock()
	for _, r := range late {
		r.catchUp()
	}
}

// catchUp has r take in what was printed, once it is free.
func (r *reader) catchUp() {
	if !r.behind.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer r.behind.Store(false)
		// (whichever is free: those that answer pages catch up as they do)
		f := <-r.rs.free
		defer func() { r.rs.free <- f }()
		if err := f.hear(); err != nil {
			f.failed(err)
		}
	}()
}

// hear has r take in all that the program printed until now. r isn't free.
func (r *reader) hear() error {
	rs := r.rs
	rs.sv.waitTold()
	rs.mu.Lock()
	if !rs.ready || r.stopped {
		rs.mu.Unlock()
		return errMoved
	}
	upTo := rs.at
	if r.run != rs.run {
		run, conf := rs.run, rs.conf
		r.starts = append([]string{}, rs.began...)
		r.at = 0
		rs.mu.Unlock()
		_, _, err := r.sv.call("start", conf)
		r.starts = nil
		if err != nil {
			return err
		}
		rs.mu.Lock()
		if run != rs.run {
			rs.mu.Unlock()
			return errMoved
		}
		r.run = run
		rs.forget()
	}
	for r.at < upTo {
		if r.run != rs.run {
			rs.mu.Unlock()
			return errMoved
		}
		from := len(rs.heard) - int(rs.at-r.at)
		texts := rs.heard[from:min(from+hearMost, len(rs.heard))]
		rs.mu.Unlock()
		if _, _, err := r.sv.call("hear", texts); err != nil {
			return err
		}
		rs.mu.Lock()
		if r.run == rs.run {
			r.at += int64(len(texts))
			rs.forget()
		}
	}
	rs.mu.Unlock()
	return nil
}

// forget drops what every reader has heard. Under mu.
func (rs *readers) forget() {
	least := rs.at
	for _, r := range rs.all {
		if r.stopped {
			continue
		}
		if r.run != rs.run {
			return
		}
		least = min(least, r.at)
	}
	rs.began = nil
	// (a slice that hear() has given on isn't written to: it is only cut)
	rs.heard = rs.heard[len(rs.heard)-int(rs.at-least):]
}

// failed: r answers no page any more.
func (r *reader) failed(err error) {
	if err == errMoved {
		return
	}
	fmt.Fprintln(os.Stderr, "raisinserve: a reader has ended:", err)
	r.rs.mu.Lock()
	r.stopped = true
	r.rs.mu.Unlock()
	r.sv.stop()
}

// call has a reader answer a call of serve.ray's fn, which only reads. false:
// the server itself has to.
func (rs *readers) call(fn string, arg any) (res any, body []byte, ok bool) {
	res, body, _, ok = rs.callAt(fn, arg)
	return res, body, ok
}

// callAt is call, and also returns at which moment the reader's state was
// (readers.at).
func (rs *readers) callAt(fn string, args ...any) (res any, body []byte, at int64, ok bool) {
	if rs == nil {
		return nil, nil, 0, false
	}
	rs.mu.Lock()
	run, able := rs.run, false
	for _, r := range rs.all {
		able = able || !r.stopped && r.run == run
	}
	rs.mu.Unlock()
	if !able {
		return nil, nil, 0, false // (none has started yet)
	}
	if p := rs.lock.p; p != nil {
		p.printed()
	}
	r := <-rs.free
	defer func() { rs.free <- r }()
	if r.run != run || r.stopped {
		return nil, nil, 0, false
	}
	if err := r.hear(); err != nil {
		r.failed(err)
		return nil, nil, 0, false
	}
	res, body, err := r.sv.call(fn, args...)
	if err != nil {
		return nil, nil, 0, false // (the server itself says why)
	}
	return res, body, r.at, true
}

func (rs *readers) stop() {
	if rs == nil {
		return
	}
	for _, r := range rs.all {
		r.sv.in.Close()
	}
}
