// serve.ray, compiled to Wasm, run by Node (host/serve_node.mjs), and the
// questions it asks of this process (serve/host.ray): the time, the keys
// (auth.go), and the reactive program as a child process, if it isn't run
// there (startServeRay's together).
package main

import (
	"bufio"
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// serveRay is serve/main.ray running in Node: call() calls one of its
// functions (FUNCTIONS), one call at a time.
type serveRay struct {
	mu  sync.Mutex
	cmd *exec.Cmd
	in  io.WriteCloser // fd 3 of node's
	out *bufio.Reader  // fd 4 of node's
	// quiet: what it prints is another's too, which prints it
	quiet bool
	ask   func(q, arg string) (*string, error)
	// gone (optional) is called once the program that runs there (together)
	// has ended by itself, as child's is
	gone func()
	how  string // child's
	// told (optional) is given what the program that runs there prints, one
	// after another, and for how many lines of its input that is; more: it isn't all
	told func(text string, lines int, more bool)
	// agree says how many of the journal's next lines count (copies.agree)
	agree func(lines []string) int
	// pause is how long the call that is made is to wait at its end (under mu)
	pause time.Duration
	// sent (optional) is given what the other copies are to know was sent
	sent     func(record string)
	stopping atomic.Bool
	ended    chan struct{} // closed when node has
	came     chan *message // what it says, but for that; closed when it ends
	why      error         // ... and why
	tmu      sync.Mutex
	telling  chan struct{} // it has more to tell than was told yet: closed when that is over; or nil
}

// message is a line from host/serve_node.mjs.
type message struct {
	Ready bool            `json:"ready"`
	Ask   *string         `json:"ask"`
	Arg   string          `json:"arg"`
	Print *string         `json:"print"`
	Value json.RawMessage `json:"value"`
	Body  *string         `json:"body"`
	Error *string         `json:"error"`
	// of the program, if it runs there
	Gone    *string `json:"gone"`
	Stopped bool    `json:"stopped"`
	// what the program printed: to others
	Told    *string  `json:"told"`
	Lines   int      `json:"lines"`
	More    bool     `json:"more"`
	Sent    *string  `json:"sent"`
	Agree   []string `json:"agree"`
	Telling bool     `json:"telling"`
	Done    bool     `json:"done"`
}

// startServeRay starts it. together: it runs the program too, if it can, in
// place of asking for a child (answers) that does. copied: that is one of
// several copies'. holds: files that it is to keep open as long as it runs.
func startServeRay(root string, together, copied bool, holds []*os.File, ask func(q, arg string) (*string, error)) (*serveRay, error) {
	toNode, inW, err := os.Pipe() // (node reads toNode, we write inW)
	if err != nil {
		return nil, err
	}
	outR, fromNode, err := os.Pipe() // (we read outR, node writes fromNode)
	if err != nil {
		return nil, err
	}
	cmd := exec.Command("node", filepath.Join(root, "host", "serve_node.mjs"))
	if together {
		cmd.Args = append(cmd.Args, "--together")
	}
	if copied {
		cmd.Args = append(cmd.Args, "--copy")
	}
	cmd.ExtraFiles = append([]*os.File{toNode, fromNode}, holds...) // (the first two are fds 3 and 4)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	toNode.Close()
	fromNode.Close()
	s := &serveRay{cmd: cmd, in: inW, out: bufio.NewReaderSize(outR, 1<<16), ask: ask, came: make(chan *message, 1)}
	go s.listen()
	m, err := s.next()
	if err != nil {
		return nil, err
	}
	if !m.Ready {
		return nil, fmt.Errorf("serve.ray: %s", errorText(m))
	}
	s.ended = make(chan struct{})
	go func() {
		s.cmd.Wait()
		if together && !s.stopping.Load() && s.gone != nil {
			s.how = s.cmd.ProcessState.String()
			s.gone() // (killed: the program with it)
		}
		close(s.ended)
	}()
	return s, nil
}

func errorText(m *message) string {
	if m.Error != nil {
		return *m.Error
	}
	return "an unexpected answer from host/serve_node.mjs"
}

// listen takes what node says, until it ends.
func (s *serveRay) listen() {
	for {
		m, err := s.read()
		switch {
		case err != nil:
			s.why = err
			s.toldAll()
			close(s.came)
			return
		case m.Told != nil:
			if s.told != nil {
				s.told(*m.Told, m.Lines, m.More)
			}
		case m.Sent != nil:
			if s.sent != nil {
				s.sent(*m.Sent)
			}
		case m.Done:
			s.toldAll()
		default:
			if m.Telling { // (before anyone hears of the answer)
				s.tmu.Lock()
				s.telling = make(chan struct{})
				s.tmu.Unlock()
			}
			s.came <- m
		}
	}
}

func (s *serveRay) toldAll() {
	s.tmu.Lock()
	defer s.tmu.Unlock()
	if s.telling != nil {
		close(s.telling)
		s.telling = nil
	}
}

// waitTold waits until told was given what the program printed for all the
// calls that have been answered.
func (s *serveRay) waitTold() {
	s.tmu.Lock()
	telling := s.telling
	s.tmu.Unlock()
	if telling != nil {
		<-telling
	}
}

func (s *serveRay) next() (*message, error) {
	m, ok := <-s.came
	if !ok {
		return nil, s.why
	}
	return m, nil
}

func (s *serveRay) read() (*message, error) {
	line, err := s.out.ReadBytes('\n')
	if err != nil {
		return nil, fmt.Errorf("serve.ray (host/serve_node.mjs) ended: %v", err)
	}
	var m message
	if err := json.Unmarshal(line, &m); err != nil {
		return nil, fmt.Errorf("host/serve_node.mjs: %v: %s", err, line)
	}
	return &m, nil
}

func (s *serveRay) write(x any) error {
	data, err := json.Marshal(x)
	if err != nil {
		return err
	}
	_, err = s.in.Write(append(data, '\n'))
	return err
}

// call calls serve/main.ray's function fn: its value (decoded from JSON,
// numbers as json.Number), and the body it gave.
func (s *serveRay) call(fn string, args ...any) (any, []byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if args == nil {
		args = []any{}
	}
	if err := s.write(map[string]any{"fn": fn, "args": args}); err != nil {
		return nil, nil, err
	}
	return s.result()
}

// result is what the function called gives, after what it asks. Under s.mu.
func (s *serveRay) result() (any, []byte, error) {
	for {
		m, err := s.next()
		if err != nil {
			return nil, nil, err
		}
		switch {
		case m.Ask != nil:
			a, err := s.ask(*m.Ask, m.Arg)
			if err != nil {
				err = s.write(map[string]any{"error": err.Error()})
			} else {
				err = s.write(map[string]any{"answer": a})
			}
			if err != nil {
				return nil, nil, err
			}
		case m.Agree != nil: // (the program works on them meanwhile)
			if err := s.write(map[string]any{"agreed": s.agree(m.Agree)}); err != nil {
				return nil, nil, err
			}
		case m.Print != nil:
			if !s.quiet {
				io.WriteString(os.Stdout, *m.Print)
			}
		case m.Gone != nil:
			if s.gone != nil {
				s.how = *m.Gone
				s.gone()
			}
		case m.Error != nil:
			return nil, nil, fmt.Errorf("%s", *m.Error)
		case m.Body != nil:
			body, err := base64.StdEncoding.DecodeString(*m.Body)
			if err != nil {
				return nil, nil, err
			}
			if s.pause > 0 {
				time.Sleep(s.pause)
				s.pause = 0
			}
			v, err := decode(m.Value)
			return v, body, err
		default:
			return nil, nil, fmt.Errorf("host/serve_node.mjs: an unexpected message")
		}
	}
}

// callText is call, of a function with two arguments, strings, that are
// given as they are (system/host.ray): the first has no tab, and neither a
// newline.
func (s *serveRay) callText(fn, a, b string) (any, []byte, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := io.WriteString(s.in, "!"+fn+"\t"+a+"\t"+b+"\n"); err != nil {
		return nil, nil, err
	}
	return s.result()
}

// decode is JSON's value, its numbers as json.Number (an int's text has
// no "." or exponent).
func decode(data []byte) (any, error) {
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	var v any
	err := d.Decode(&v)
	return v, err
}

func (s *serveRay) stop() {
	s.stopping.Store(true)
	s.in.Close()
	select {
	case <-s.ended:
	case <-time.After(5 * time.Second):
		s.cmd.Process.Kill()
	}
}

// stopProgram ends the program that runs there, if one does, as the end of its
// input would. Not in the middle of a call, but for one that never ends.
func (s *serveRay) stopProgram() {
	for wait := time.Now().Add(5 * time.Second); !s.mu.TryLock(); time.Sleep(time.Millisecond) {
		if time.Now().After(wait) {
			return // (stop() ends it, with the process)
		}
	}
	defer s.mu.Unlock()
	if s.write(map[string]any{"stop": true}) != nil {
		return
	}
	for {
		if m, err := s.next(); err != nil || m.Stopped {
			return
		}
	}
}

// child is the reactive program, as a process of its own.
type child struct {
	cmd  *exec.Cmd
	in   io.WriteCloser
	read *os.File
	out  *bufio.Reader // of read
	// ended is closed when it has; gone (optional) is called if stop didn't
	// ask it to
	ended    chan struct{}
	stopping atomic.Bool
	gone     func()
	how      string // it ended: `exit status 1`, `signal: killed`
	// line, of one of several copies, is given each line that isn't the
	// host's own (".echo", ".ask"), before the program is; an error keeps it from it
	line  func(string) error
	said  func(string)                // is given each such line, before that (optional)
	extra []*os.File                  // files that it keeps open
	sent  func(sent string)           // is given what a line `.sent` says
	heard func(text string, end bool) // is given what it prints (converse's)
	// readers are told what it prints, too, and for which lines (saying)
	readers *readers
	saying  string
}

func (c *child) spawn(words []string) error {
	if c.cmd != nil {
		return fmt.Errorf("spawn: the program is already running")
	}
	if len(words) == 0 || words[0] == "" {
		return fmt.Errorf("spawn: empty command")
	}
	cmd := exec.Command(words[0], words[1:]...)
	in, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	out, outW, err := os.Pipe() // (not StdoutPipe, which Wait closes)
	if err != nil {
		return err
	}
	cmd.ExtraFiles = c.extra
	cmd.Stdout, cmd.Stderr = outW, outW // one pipe, so that errors come in order with the output
	err = cmd.Start()
	outW.Close()
	if err != nil {
		out.Close()
		return err
	}
	ended := make(chan struct{})
	c.ended = ended
	c.stopping.Store(false)
	go func() {
		cmd.Wait()
		c.how = cmd.ProcessState.String()
		if !c.stopping.Load() && c.gone != nil {
			c.gone()
		}
		close(ended)
	}()
	c.read = out
	c.cmd, c.in, c.out = cmd, in, bufio.NewReaderSize(out, 1<<16)
	return nil
}

// maxTalk: about how much of the program's output one answer to serve.ray holds.
const maxTalk = 1 << 20

// converse writes lines to the program's input (they end with a newline, but
// for the last), and returns the lines it prints up to the one that is
// until, or fewer if they are more than maxTalk (or it ends); nil at its end.
func (c *child) converse(until, lines string) (*string, error) {
	if c.cmd == nil {
		return nil, fmt.Errorf("converse: no program is running")
	}
	if lines != "" && c.said != nil {
		c.said(lines)
	}
	if lines != "" {
		c.saying = lines
	}
	if lines != "" && c.line != nil {
		for l := range strings.SplitSeq(lines, "\n") {
			if !strings.HasPrefix(l, ".") {
				if err := c.line(l); err != nil {
					return nil, err
				}
			} else if sent, ok := strings.CutPrefix(l, ".sent "); ok && c.sent != nil {
				c.sent(sent)
			}
			if _, err := io.WriteString(c.in, l+"\n"); err != nil {
				return nil, fmt.Errorf("converse: %v", err)
			}
		}
	} else if lines != "" {
		if _, err := io.WriteString(c.in, lines+"\n"); err != nil {
			return nil, fmt.Errorf("converse: %v", err)
		}
	}
	var out strings.Builder
	for some := false; out.Len() < maxTalk; some = true {
		line, err := c.out.ReadString('\n')
		if err != nil && line == "" {
			if !some {
				return nil, nil
			}
			break
		}
		line = strings.TrimRight(line, "\r\n")
		if some {
			out.WriteByte('\n')
		}
		out.WriteString(line)
		if line == until {
			break
		}
	}
	s := out.String()
	if c.heard != nil {
		c.heard(s, s == until || strings.HasSuffix(s, "\n"+until))
	}
	c.readers.said(c.saying, s)
	return &s, nil
}

// stop ends the program by ending its input, as it ends normally.
func (c *child) stop() {
	if c.cmd == nil {
		return
	}
	c.stopping.Store(true)
	c.in.Close()
	select {
	case <-c.ended:
	case <-time.After(5 * time.Second):
		c.cmd.Process.Kill()
		<-c.ended
	}
	c.read.Close()
	c.cmd = nil // (another may be spawned: a rollback)
}

// answers is what serve/host.ray asks of this process.
func answers(prog *child, now func() float64, sig *signer) func(q, arg string) (*string, error) {
	str := func(s string) (*string, error) { return &s, nil }
	yes := func(b bool) (*string, error) {
		if b {
			return str("1")
		}
		return str("0")
	}
	return func(q, arg string) (*string, error) {
		switch q {
		case "now":
			return str(strconv.FormatFloat(now(), 'f', -1, 64))
		case "spawn":
			if err := prog.spawn(strings.Split(arg, "\n")); err != nil {
				return nil, err
			}
			return str("")
		case "converse":
			until, lines, _ := strings.Cut(arg, "\n")
			return prog.converse(until, lines)
		case "hash_password":
			h, err := hashPassword(arg)
			if err != nil {
				return nil, err
			}
			return str(h)
		case "check_password":
			encoded, pw, _ := strings.Cut(arg, "\n")
			return yes(checkPassword(pw, encoded))
		case "sign":
			return str(sig.sign(arg))
		case "unsign":
			if text, ok := sig.unsign(arg); ok {
				return str(text)
			}
			return nil, nil
		}
		return nil, fmt.Errorf("serve/host.ray asked %s, which raisinserve doesn't answer", q)
	}
}
