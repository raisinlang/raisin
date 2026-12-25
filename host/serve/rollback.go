// Rolling back the program while it is served (EXTENSIONS.md, "Rolling
// back"): `raisinserve --journal=FILE --rollback`, run beside the server,
// asks it to, over a Unix socket; and so does `--upgrade PROGRAM`, for another
// program in its place (host/upgrade.mjs). The work is host/rollback.mjs's: a
// process that this one starts, which works out the rollback while the
// program goes on, then asks for it to be paused, and stopped, and makes
// the switch. This process then serves the release that is current.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// serverFile names the socket of the server that runs the journal's program.
func serverFile(journal string) string { return filepath.Join(journal+".releases", "server") }

type rollbacks struct {
	runMjs, journal string
	mu              sync.Locker  // held while the program takes an update
	stop            func()       // ends the program
	relaunch        func() error // serves the journal's current release
	die             func(error)
	copies          *copies // the server is one of them, or nil
	busy            sync.Mutex
	dir             string // the socket's
	// upgrade gets a program ready: the arguments of host/run.mjs that switch
	// to it, once it is checked (messages go to out); switched is called once
	// it is the journal's release
	upgrade func(ask upgradeAsk, out io.Writer) (argv []string, switched func(), err error)
	// named takes the names of those files out of it that this server was
	// started with, or upgraded to
	named func(ask *upgradeAsk)
}

// listen takes requests, until the server ends (close).
func (r *rollbacks) listen() error {
	// (in a directory of its own: a socket's path is short, and only this
	// user may use it)
	dir, err := os.MkdirTemp("", "raisinserve")
	if err != nil {
		return err
	}
	r.dir = dir
	path := filepath.Join(dir, "rollback")
	l, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	if err := os.WriteFile(serverFile(r.journal), []byte(path+"\n"), 0600); err != nil {
		return err
	}
	go func() {
		for {
			conn, err := l.Accept()
			if err != nil {
				return
			}
			go r.answer(conn)
		}
	}()
	return nil
}

// answer answers one request, on conn: the report, a NUL and the status.
func (r *rollbacks) answer(conn net.Conn) {
	defer conn.Close()
	in := bufio.NewReader(conn)
	line, err := in.ReadString('\n')
	if r.copies != nil && err == nil {
		if line, err = r.toPass(line); err != nil {
			fmt.Fprintf(conn, "raisinserve: %v\nNot upgraded: the copies of the server go on as before.\n\x001\n", err)
			return
		}
		if passed, err := r.copies.passBack(conn, line); passed {
			if err != nil {
				fmt.Fprintf(conn, "raisinserve: the copy of the server that leads can't be asked: %v\n\x001\n", err)
			}
			return
		}
	}
	fmt.Fprintf(conn, "\x00%d\n", r.serve(conn, in, line, err))
}

func (r *rollbacks) close() {
	if r.dir != "" {
		os.Remove(serverFile(r.journal))
		os.RemoveAll(r.dir)
	}
}

// deaf is a writer that goes on when nobody reads any more: a rollback must
// not end halfway because of that.
type deaf struct{ w io.Writer }

func (d deaf) Write(p []byte) (int, error) {
	d.w.Write(p)
	return len(p), nil
}

var rollbackOption = regexp.MustCompile(`^--rollback(=accept:[0-9a-f]+)?$`)

// serve answers one request, a line, the option as given (err: it couldn't
// be read); in is the rest of conn. What it writes is the report. Returns the
// exit status.
func (r *rollbacks) serve(conn net.Conn, in *bufio.Reader, line string, err error) int {
	option := strings.TrimSuffix(line, "\n")
	var up upgradeAsk
	upgrading := false
	if text, ok := strings.CutPrefix(option, "--upgrade "); ok && err == nil {
		err = json.Unmarshal([]byte(text), &up)
		upgrading = err == nil
	}
	if err != nil || !upgrading && !rollbackOption.MatchString(option) {
		fmt.Fprintln(conn, "raisinserve: the server doesn't know what is asked: is it of another version?")
		return 2
	}
	if !r.busy.TryLock() {
		fmt.Fprintln(conn, "raisinserve: the program is being rolled back or upgraded already")
		return 1
	}
	defer r.busy.Unlock()
	out := deaf{conn}
	fail := func(err error) int {
		fmt.Fprintln(out, "raisinserve:", err)
		return 1
	}
	argv := []string{r.runMjs, "--journal=" + r.journal, option, "--live"}
	switched := func() {}
	if upgrading {
		if argv, switched, err = r.upgrade(up, out); err != nil {
			fail(err)
			fmt.Fprintln(out, "Not upgraded: the server goes on as before.")
			return 1
		}
	}
	asks, asksW, err := os.Pipe()
	if err != nil {
		return fail(err)
	}
	defer asks.Close()
	if r.copies != nil {
		more := []string{"--copy", "--into=" + r.copies.nextJournal()}
		if up.Key != "" {
			expect, _ := json.Marshal(map[string]string{"key": up.Key, "asked": up.Asked, "leads": r.copies.name})
			more = append(more, "--expect="+string(expect))
		}
		argv = slices.Insert(argv, 1, more...) // (an upgrade's end with the program)
	}
	cmd := exec.Command("node", argv...)
	cmd.Stdout, cmd.Stderr = out, out
	cmd.ExtraFiles = []*os.File{asksW}
	answers, err := cmd.StdinPipe()
	if err != nil {
		asksW.Close()
		return fail(err)
	}
	err = cmd.Start()
	asksW.Close()
	if err != nil {
		return fail(err)
	}
	// whoever asked may give up (Ctrl-C), until the program is stopped
	var phase sync.Mutex
	stopped := false
	go func() {
		in.ReadByte()
		phase.Lock()
		defer phase.Unlock()
		if !stopped {
			cmd.Process.Kill()
		}
	}()
	paused := false
	var since time.Time
	for lines := bufio.NewReader(asks); ; {
		ask, err := lines.ReadString('\n')
		if err != nil {
			break
		}
		switch strings.TrimSuffix(ask, "\n") {
		case "pause":
			if !paused {
				r.mu.Lock()
				paused, since = true, time.Now()
			}
		case "stop":
			phase.Lock()
			stopped = true
			phase.Unlock()
			if r.copies == nil {
				r.stop()
			} else if err := r.copies.copyNext(); err != nil {
				fail(err)
				cmd.Process.Kill()
			}
		}
		fmt.Fprintln(answers)
	}
	err = cmd.Wait()
	phase.Lock()
	ended := stopped
	stopped = true // (the process is gone: nothing to kill)
	phase.Unlock()
	if ended && r.copies != nil {
		if err == nil {
			if err = r.copies.adoptNext(); err != nil && r.copies.state.Adopting != nil {
				r.die(err) // (agreed on, but not done here)
			}
		}
		if err == nil {
			switched()
			fmt.Fprintln(out, "The copies of the server go on from there.")
		}
	} else if ended {
		if err == nil {
			switched()
		}
		if err := r.relaunch(); err != nil {
			fmt.Fprintln(out, "raisinserve:", err)
			r.die(err)
		}
	}
	if paused {
		r.mu.Unlock()
		fmt.Fprintf(out, "The server goes on; it was paused for %.1f s.\n", time.Since(since).Seconds())
	}
	if err != nil {
		if e, ok := err.(*exec.ExitError); ok && e.ExitCode() > 0 {
			return e.ExitCode()
		}
		return fail(err)
	}
	return 0
}

// toPass is a request (a line) that is made to this copy of the server, as it
// is passed on to the one that leads, if that is another: an upgrade says what
// the program is that this machine has, which that one's must be, and names its
// files only where they aren't those that this copy was started with.
func (r *rollbacks) toPass(line string) (string, error) {
	text, ok := strings.CutPrefix(strings.TrimSuffix(line, "\n"), "--upgrade ")
	to, _ := r.copies.leader()
	if !ok || to == "" || to == r.copies.name {
		return line, nil
	}
	var up upgradeAsk
	if err := json.Unmarshal([]byte(text), &up); err != nil || up.Key != "" { // (it is refused, or was passed on already)
		return line, nil
	}
	var said bytes.Buffer
	argv, _, err := r.upgrade(up, &said)
	if err != nil {
		return "", fmt.Errorf("%w\n%s", err, strings.TrimSpace(said.String()))
	}
	argv = append([]string{argv[0], "--upgrade=key", "--live", "--copy"}, argv[3:]...)
	cmd := exec.Command("node", argv...)
	cmd.Stderr = &said
	key, err := cmd.Output()
	if err != nil {
		return "", errors.New(strings.TrimSpace(said.String()))
	}
	up.Key, up.Asked = strings.TrimSpace(string(key)), r.copies.name
	r.named(&up)
	data, err := json.Marshal(up)
	return "--upgrade " + string(data) + "\n", err
}

// upgradeAsk is what `raisinserve --journal=FILE --upgrade PROGRAM` asks.
type upgradeAsk struct {
	Program    string `json:"program"`
	Templates  string `json:"templates"`
	Descriptor string `json:"descriptor"` // "": the server's
	Release    bool   `json:"release"`    // though it was rolled back
	Dir        string `json:"dir"`        // that the paths are from
	Mode       string `json:"mode"`       // --mode's, or ""
	Replay     bool   `json:"replay"`
	Check      bool   `json:"check"` // only say whether it could
	// Of several copies: the program's key (host/recording.mjs's contentsKey)
	// at the copy that was asked, if that isn't the one that leads
	Key   string `json:"key,omitempty"`
	Asked string `json:"asked,omitempty"`
}

// askServer asks the server that runs the journal's program for a rollback or
// an upgrade (its option, a line), and prints its report. Returns false if there is no server, else
// the exit status.
func askServer(journal, option string) (int, bool) {
	path, err := os.ReadFile(serverFile(journal))
	if err != nil {
		return 0, false
	}
	conn, err := net.Dial("unix", strings.TrimSpace(string(path)))
	if err != nil {
		return 0, false // (it was killed)
	}
	defer conn.Close()
	fmt.Fprintln(conn, option)
	buf := make([]byte, 1<<16)
	var end []byte // the status, after a NUL
	ending := false
	for {
		n, err := conn.Read(buf)
		data := buf[:n]
		if !ending {
			if k := bytes.IndexByte(data, 0); k >= 0 {
				ending = true
				os.Stdout.Write(data[:k])
				data = data[k+1:]
			} else {
				os.Stdout.Write(data)
			}
		}
		if ending {
			end = append(end, data...)
		}
		if err != nil {
			break
		}
	}
	status, err := strconv.Atoi(strings.TrimSpace(string(end)))
	if err != nil {
		fmt.Fprintln(os.Stderr, "raisinserve: the server ended before it said how it went (its log says why)")
		return 1, true
	}
	return status, true
}
