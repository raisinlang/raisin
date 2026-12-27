// Several gRPC requests under way at once (--shards=N; EXTENSIONS.md,
// "Several cores").
//
// Without it, the server does one thing at a time, from a request's coming to
// its answer, under one lock. Here the program is given the lines of many
// requests without waiting for what it says of those before, so that its
// shards run at once, and each answer is found in what the program printed
// for its line by one of several processes (the finders: serve/grpc.ray's
// quick(), which knows nothing of the server's state). The server's own state
// takes in what was printed later, in order (take).
//
// Everything else (a page, a form, a reply to a call, a request that isn't
// answered at once or is refused) goes on as without it: it holds the lock,
// which waits until no request is under way, and until the state has all
// that was printed (programLock).
package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
)

const (
	// takeAt is how many events the state may be behind before it takes them
	takeAt = 64
	// maxUntaken is how many it may be behind before requests wait for it
	maxUntaken = 5000
)

// programLock is held by what uses the program and the server's state, one
// at a time. When it is had, no request is under way, and the state is up to
// date.
type programLock struct {
	mu sync.Mutex
	p  *pipeline // or nil
	// mend (optional) puts right what is wrong with the program, before it is
	// used (copies.mend)
	mend func()
}

func (l *programLock) Lock() {
	l.lockAsIs()
	if l.mend != nil {
		l.mend()
	}
}

// lockAsIs is Lock, for who is about to stop the program.
func (l *programLock) lockAsIs() {
	l.mu.Lock()
	if l.p != nil {
		l.p.gate.Lock()
		l.p.drain()
	}
}

func (l *programLock) Unlock() {
	if l.p != nil {
		l.p.gate.Unlock()
	}
	l.mu.Unlock()
}

// event is a line given to the program, and what it printed for it.
type event struct {
	entry   *entry        // what the copies agreed on, if there are several
	sync    string        // the line that ends what is printed
	text    string        // what was printed before it
	err     error         // the program ended before that
	printed chan struct{} // closed when text, or err, is there
	kept    bool          // the state has to take text in
	// known (under pipeline.umu): its answer was found, or settled is set
	known   bool
	settled *unsettled
}

// unsettled is a request whose answer isn't plain from what was printed for
// it: the server's state says what it is.
type unsettled struct {
	m  *method
	id any // the request's key; once it is settled, that of the one it repeats
	ch chan answer
}

type pipeline struct {
	g       *grpcHost
	prog    *child
	lock    *programLock
	finders chan *serveRay // those that are free

	// gate is held (RLock) by each request under way, and by whoever holds the
	// program's lock (Lock)
	gate sync.RWMutex

	wmu  sync.Mutex // the order of what is written to the program
	n    int
	sent chan *event // written, in order
	kept *event      // the last of them whose text is kept

	umu     sync.Mutex
	untaken []*event // printed, in order, and not in the server's state

	calls bool // the program calls other servers (under gate)

	imu   sync.Mutex
	quick map[string]string // the methods whose requests may go this way: the answer's field that names its request (under gate)
	last  map[string]int64  // the last key given to a request, by method
	stale map[string]bool   // the state may know of a later one

	smu       sync.Mutex
	recording *sending   // the answers that the next `.sent` line tells of
	rmu       sync.Mutex // held while one is written
	taking    atomic.Bool
	asked     atomic.Bool // now() will take in what is printed
}

// sending is a `.sent` line: values that are about to be sent to clients
// (serve.ray's sending()).
type sending struct {
	values map[string][]string
	done   chan struct{} // closed when it is on disk, or err is set
	err    error
}

func newPipeline(g *grpcHost, prog *child, lock *programLock, root string, n int) (*pipeline, error) {
	p := &pipeline{g: g, prog: prog, lock: lock, finders: make(chan *serveRay, n), sent: make(chan *event, 1<<16),
		quick: map[string]string{}, last: map[string]int64{}, stale: map[string]bool{}}
	type started struct {
		sv  *serveRay
		err error
	}
	all := make(chan started, n)
	for range n {
		go func() {
			sv, err := startServeRay(root, false, false, nil, func(q, _ string) (*string, error) {
				return nil, fmt.Errorf("a finder of answers asked %s", q)
			})
			all <- started{sv, err}
		}()
	}
	for range n {
		s := <-all
		if s.err != nil {
			return nil, s.err
		}
		p.finders <- s.sv
	}
	go p.listen()
	return p, nil
}

// serves says which methods the program serves (serve/grpc.ray's plan), once
// it runs. Under the lock.
func (p *pipeline) serves(plan map[string]any) {
	p.imu.Lock()
	defer p.imu.Unlock()
	keys, _ := plan["keys"].(map[string]any)
	p.calls = len(listOf(plan["called"])) > 0
	p.quick = map[string]string{}
	for _, m := range listOf(plan["quick"]) {
		name := fmt.Sprint(m)
		p.quick[name], _ = keys[name].(string)
		p.stale[name] = true
	}
}

// untimed says that the program has no time to be told (some requests may go
// this way): what looks for alarms would only hold them up.
func (p *pipeline) untimed() bool {
	if p == nil {
		return false
	}
	p.imu.Lock()
	defer p.imu.Unlock()
	return len(p.quick) > 0
}

// said notes that the program is given a line by whoever holds the lock: it
// may give a request a key.
func (p *pipeline) said(line string) {
	p.imu.Lock()
	defer p.imu.Unlock()
	for name, key := range p.quick {
		if key == "id" || strings.Contains(line, name+"_request") {
			p.stale[name] = true
		}
	}
}

// key gives a request for method name its key; false: the state must be
// asked first (askKey).
func (p *pipeline) key(name string) (int64, bool) {
	p.imu.Lock()
	defer p.imu.Unlock()
	if p.stale[name] {
		return 0, false
	}
	p.last[name]++
	return p.last[name], true
}

func (p *pipeline) askKey(name string) error {
	p.lock.Lock()
	defer p.lock.Unlock()
	return p.keyed(name)
}

// keyed has the state know the keys given here, and this know the state's.
// Under the lock.
func (p *pipeline) keyed(name string) error {
	p.imu.Lock()
	defer p.imu.Unlock()
	if _, ok := p.quick[name]; !ok {
		return nil
	}
	v, err := p.g.call("top", name, p.last[name])
	if err != nil {
		return err
	}
	if p.last[name], err = strconv.ParseInt(fmt.Sprint(v), 10, 64); err != nil {
		return err // (a key too large to count from)
	}
	p.stale[name] = false
	return nil
}

// ---- the program

// write gives the program lines, which end what it had printed before.
func (p *pipeline) write(e *event, lines string) {
	p.wmu.Lock()
	defer p.wmu.Unlock()
	p.n++
	e.sync = "%serve sync many." + strconv.Itoa(p.n)
	p.sent <- e
	if e.kept {
		p.kept = e
	}
	// (if it can't be written, the program has ended: listen finds that)
	io.WriteString(p.prog.in, lines+"\n.echo "+e.sync+"\n")
}

// printed waits until the program has printed what it says of the lines that it
// was given until now.
func (p *pipeline) printed() {
	p.wmu.Lock()
	e := p.kept
	p.wmu.Unlock()
	if e != nil {
		<-e.printed
	}
}

// give has the program take line, and returns what it prints for it. err: it
// was not given it (another copy of the server leads), or has ended.
func (p *pipeline) give(line string) (*event, error) {
	e := &event{printed: make(chan struct{}), kept: true}
	if c := p.g.copies; c != nil {
		if err := c.proposeThen(entry{Line: &line}, func(agreed entry) {
			e.entry = &agreed
			p.write(e, line)
		}); err != nil {
			return nil, err
		}
	} else {
		p.write(e, line)
	}
	<-e.printed
	return e, e.err
}

// follow gives the program what the copy of the server that leads gave its
// own. The state takes in what comes of it later, but if it has to know of
// calls, which the other makes: then follow does nothing, and returns false.
func (p *pipeline) follow(agreed entry) bool {
	if agreed.Line == nil || agreed.Over != "" || agreed.Check != nil || agreed.Adopt != nil {
		return false
	}
	p.gate.RLock()
	if p.calls {
		p.gate.RUnlock()
		return false
	}
	for _, sent := range agreed.Sent {
		p.write(&event{printed: make(chan struct{})}, ".sent "+sent)
	}
	p.said(*agreed.Line)
	e := &event{entry: &agreed, printed: make(chan struct{}), kept: true, known: true}
	p.write(e, *agreed.Line)
	go func() {
		<-e.printed
		p.gate.RUnlock()
		p.behind()
	}()
	return true
}

// listen reads what the program prints for the lines written.
func (p *pipeline) listen() {
	for e := range p.sent {
		var text strings.Builder
		for {
			line, err := p.prog.out.ReadString('\n')
			if err != nil {
				e.err = errors.New("the program has stopped")
				break
			}
			line = strings.TrimRight(line, "\r\n")
			if line == e.sync {
				break
			}
			if text.Len() > 0 {
				text.WriteByte('\n')
			}
			text.WriteString(line)
		}
		e.text = text.String()
		if e.kept && e.err == nil {
			if e.entry != nil {
				p.g.copies.heardEntry(*e.entry, e.text)
			}
			p.prog.readers.said("", e.text)
			p.umu.Lock()
			p.untaken = append(p.untaken, e)
			p.umu.Unlock()
		}
		close(e.printed)
	}
}

// record notes on disk that a value of variable name is about to be sent
// (text: as the program wrote it).
func (p *pipeline) record(name, text string) error {
	if p.g.calls == nil { // (no journal)
		return nil
	}
	p.smu.Lock()
	s := p.recording
	first := s == nil
	if first {
		s = &sending{values: map[string][]string{}, done: make(chan struct{})}
		p.recording = s
	}
	s.values[name] = append(s.values[name], text)
	p.smu.Unlock()
	if !first {
		<-s.done
		return s.err
	}
	// (those that come while another line is written go with this one)
	p.rmu.Lock()
	defer p.rmu.Unlock()
	p.smu.Lock()
	p.recording = nil
	p.smu.Unlock()
	data, err := json.Marshal(s.values)
	if err == nil {
		if p.g.copies != nil {
			p.g.copies.sends(string(data))
		}
		e := &event{printed: make(chan struct{})}
		p.write(e, ".sent "+string(data))
		<-e.printed
		err = e.err
	}
	s.err = err
	close(s.done)
	return err
}

// ---- the server's state

// drain has the state take in all that was printed, and settles what wasn't
// answered. Under the lock.
func (p *pipeline) drain() {
	p.umu.Lock()
	events := p.untaken
	p.untaken = nil
	p.umu.Unlock()
	if len(events) == 0 {
		return
	}
	fail := func(err error) { fmt.Fprintln(os.Stderr, "raisinserve: grpc:", err) }
	var texts []string
	flush := func() {
		if len(texts) > 0 {
			if _, err := p.g.call("take", texts); err != nil {
				fail(err)
			}
			texts = nil
		}
	}
	for _, e := range events {
		if e.settled == nil {
			texts = append(texts, e.text)
			continue
		}
		flush()
		p.g.settle(e)
	}
	flush()
	p.g.after()
}

// behind has the state take in what was printed, if there is much, while
// other requests are under way.
func (p *pipeline) behind() {
	p.umu.Lock()
	n := len(p.untaken)
	p.umu.Unlock()
	if n < takeAt || !p.taking.CompareAndSwap(false, true) {
		return
	}
	go func() {
		defer p.taking.Store(false)
		p.lock.mu.Lock() // (not the gate)
		defer p.lock.mu.Unlock()
		for {
			var texts []string
			p.umu.Lock()
			for _, e := range p.untaken {
				if !e.known || e.settled != nil || len(texts) == takeAt {
					break
				}
				texts = append(texts, e.text)
			}
			p.untaken = p.untaken[len(texts):]
			p.umu.Unlock()
			if len(texts) == 0 {
				return
			}
			if _, err := p.g.call("take", texts); err != nil {
				fmt.Fprintln(os.Stderr, "raisinserve: grpc:", err)
				return
			}
			if len(texts) < takeAt/2 {
				return
			}
		}
	}()
}

// now has the state take in what was printed, and does what it asks for: a
// call, the answer to a request that waited.
func (p *pipeline) now() {
	if p.asked.CompareAndSwap(false, true) {
		go func() {
			p.lock.mu.Lock()
			p.asked.Store(false) // (what comes from here on may ask again)
			p.gate.Lock()
			p.drain()
			p.lock.Unlock()
		}()
	}
}

// request sends a request for m, whose answer goes to ch: it is there when
// this returns, or waits is what waits for it. taken is false if the request
// can't be sent this way, or this copy of the server takes none any more:
// nothing was done.
func (p *pipeline) request(m *method, fields [][2]string, ch chan answer) (waits *unsettled, taken bool) {
	for _, f := range fields {
		if f[0] == "id" {
			return nil, false
		}
	}
	var id int64
	var key string
	for {
		p.gate.RLock()
		var quick, had bool
		if key, quick = p.quick[m.name]; !quick || p.g.copies != nil && !p.g.copies.takes() || p.g.served[m.path] != m {
			p.gate.RUnlock()
			return nil, false
		}
		if id, had = p.key(m.name); had {
			break
		}
		p.gate.RUnlock()
		if err := p.askKey(m.name); err != nil {
			return nil, false
		}
	}
	var line strings.Builder
	line.WriteString(m.name + "_request : struct(")
	for _, f := range fields {
		line.WriteString(f[0] + " = " + f[1] + ", ")
	}
	line.WriteString("id = " + strconv.FormatInt(id, 10) + ")")
	e, err := p.give(line.String())
	if err != nil {
		p.gate.RUnlock()
		if errors.Is(err, errNotLeading) {
			ch <- answer{err: p.g.notLeading()}
		} else {
			ch <- answer{err: internal(err)}
		}
		return nil, true
	}
	found := p.find(m, key, id, e.text)
	p.umu.Lock()
	e.known = true
	if found == nil {
		waits = &unsettled{m, id, ch}
		e.settled = waits
	}
	late := len(p.untaken) > maxUntaken
	p.umu.Unlock()
	if found == nil {
		p.gate.RUnlock()
		p.lock.Lock() // (which settles it)
		p.lock.Unlock()
		return waits, true
	}
	a := p.g.encoded(m, found["value"])
	text, _ := found["text"].(string)
	if err := p.record(m.name+"_response", text); err != nil {
		a = answer{err: internal(err)}
	}
	p.gate.RUnlock()
	if found["more"] == true || late {
		p.now()
	} else {
		p.behind()
	}
	ch <- a
	return nil, true
}

// find has a free finder look for the answer in what was printed: nil if it
// isn't plain.
func (p *pipeline) find(m *method, key string, id int64, text string) map[string]any {
	sv := <-p.finders
	defer func() { p.finders <- sv }()
	v, _, err := sv.call("grpc.quick", m.name, key, id, text)
	if err != nil {
		fmt.Fprintln(os.Stderr, "raisinserve: grpc:", err)
	}
	found, _ := v.(map[string]any)
	return found
}

func (p *pipeline) stop() {
	for range cap(p.finders) {
		select {
		case sv := <-p.finders:
			sv.stop()
		default:
		}
	}
}
