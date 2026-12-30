// Rolling back and upgrading the program of several copies of the server
// (EXTENSIONS.md, "Rolling back", "Upgrading a server", "Backups"). The
// one that leads works it out while it is served, as a server that runs alone
// does (rollback.go), but makes the switch in a copy of its files
// (FILE.copies/next). It sends what came of that to the others, and once most
// have it on disk, proposes that all go on from it: so they do at the same
// event, or none does. The release that begins has the program itself, so the
// others needn't have the new one.
package main

import (
	"bufio"
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/hashicorp/raft"
)

// adoption is an entry of the log that puts other files in the journal's
// place: those staged as ID.
type adoption struct {
	ID string `json:"id"`
	// Lines is how many of the log's lines there were by then, and Index the
	// entry's own (in state.json, not in the entry)
	Lines int64  `json:"lines,omitempty"`
	Index uint64 `json:"index,omitempty"`
}

// stageAsk is what one copy asks another about staged files: to keep those
// that follow, or (Want) to send them.
type stageAsk struct {
	ID   string `json:"id"`
	Size int64  `json:"size"`
	Want bool   `json:"want,omitempty"`
}

type stageAnswer struct {
	Error string `json:"error,omitempty"`
	Size  int64  `json:"size,omitempty"`
}

// stagedKept is how many are kept, for copies that are away
const stagedKept = 3

func (c *copies) stagedPath(id string) string {
	return filepath.Join(c.dir, "staged", filepath.Base(id))
}

// nextJournal is the journal's copy that the switch is made in.
func (c *copies) nextJournal() string {
	return filepath.Join(c.dir, "next", filepath.Base(c.journal))
}

// kept says whether a file of FILE.releases (its path there) stays a copy's
// own: what tells that it runs, and the events before earlier rollbacks.
func kept(rel string) bool {
	return rel == "running" || rel == "server" || strings.HasPrefix(rel, "events-")
}

// releaseFiles is what is in the journal's FILE.releases, by what comes after
// the journal's name; all: also the events from before rollbacks.
func releaseFiles(journal string, all bool) ([]string, error) {
	root := journal + ".releases"
	var out []string
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if os.IsNotExist(err) {
				return nil
			}
			return err
		}
		rel, _ := filepath.Rel(root, p)
		if kept(rel) && !(all && strings.HasPrefix(rel, "events-")) {
			if d.IsDir() {
				return fs.SkipDir
			}
			return nil
		}
		if d.Type().IsRegular() {
			out = append(out, ".releases/"+filepath.ToSlash(rel))
		}
		return nil
	})
	return out, err
}

// copyNext puts a copy of the journal, and of what is beside it, in
// FILE.copies/next. (Links will do: what makes the switch replaces files, and
// changes none.) Under the program's lock.
func (c *copies) copyNext() error {
	next := c.nextJournal()
	if err := os.RemoveAll(filepath.Dir(next)); err != nil {
		return err
	}
	exts, err := baseFiles(c.journal)
	if err != nil {
		return err
	}
	more, err := releaseFiles(c.journal, false)
	if err != nil {
		return err
	}
	if _, err := os.Stat(c.journal + ".times"); err == nil {
		more = append(more, ".times")
	}
	for _, ext := range slices.Concat(exts, more, []string{""}) {
		if err := os.MkdirAll(filepath.Dir(next+ext), 0o700); err != nil {
			return err
		}
		if os.Link(c.journal+ext, next+ext) != nil {
			if err := copyFile(c.journal+ext, next+ext); err != nil {
				return err
			}
		}
	}
	return nil
}

func copyFile(from, to string) error {
	in, err := os.Open(from)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(to, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = io.Copy(out, in)
	return errors.Join(err, out.Close())
}

// adoptNext has the copies go on from what is in FILE.copies/next. Under the
// program's lock, by the copy that leads.
func (c *copies) adoptNext() error {
	id := make([]byte, 8)
	if _, err := rand.Read(id); err != nil {
		return err
	}
	a := &adoption{ID: hex.EncodeToString(id)}
	next := c.nextJournal()
	exts, err := baseFiles(next)
	if err != nil {
		return err
	}
	more, err := releaseFiles(next, true)
	if err != nil {
		return err
	}
	c.smu.Lock()
	st := *c.state
	c.smu.Unlock()
	r, size, err := pack(next, slices.Concat(exts, more), -1, nil, sentHeader{Base: st.Base})
	if err != nil {
		return err
	}
	err = c.keepStaged(a.ID, r, size)
	r.Close()
	if err != nil {
		return err
	}
	os.RemoveAll(filepath.Dir(next))
	f := c.raft.GetConfiguration()
	if err := f.Error(); err != nil {
		return err
	}
	// (most of those with a vote, this one among them; one that has none yet
	// gets it too)
	type answer struct {
		votes bool
		err   error
	}
	others := slices.DeleteFunc(slices.Clone(f.Configuration().Servers), func(s raft.Server) bool { return string(s.Address) == c.name })
	have := make(chan answer, len(others))
	voters := 1
	for _, s := range others {
		votes := s.Suffrage == raft.Voter
		if votes {
			voters++
		}
		go func() {
			err := c.stageAt(string(s.Address), a.ID, size)
			if err != nil {
				err = fmt.Errorf("%s: %v", s.Address, err)
			}
			have <- answer{votes, err}
		}()
	}
	need := voters / 2
	var why []error
	for range others {
		if need == 0 {
			break
		}
		if one := <-have; one.err != nil {
			why = append(why, one.err)
		} else if one.votes {
			need--
		}
	}
	if need > 0 {
		return fmt.Errorf("too few copies have it, so nothing was changed: %v", errors.Join(why...))
	}
	if h := c.moves.now().Half; h != nil { // (the other half follows this one's journal: divide.go)
		return fmt.Errorf("group %d is being divided: ask again once it is", h.Of)
	}
	if err := c.propose(entry{Adopt: a}); err != nil {
		return fmt.Errorf("this copy lost the lead: the next one's page says which version runs")
	}
	return c.adopt()
}

// adopt puts the staged files that state.json names in the journal's
// place, and runs the program again from there. Under the program's lock.
func (c *copies) adopt() error {
	err := c.reload(true, func() error {
		err := c.adopted()
		c.counts(c.state.Before, false)
		return err
	})
	if err != nil {
		return err
	}
	go c.renote()
	return nil
}

// counts has the checks go on from the log's first n lines (whole: copies.whole).
// The program isn't running. Under mu, once it was.
func (c *copies) counts(n int64, whole bool) {
	c.cmu.Lock()
	defer c.cmu.Unlock()
	c.had, c.fed, c.whole, c.new, c.past = n, n, whole, false, false
	c.sum.Reset()
}

// adopted is adopt's change of the files; done again if it was cut short.
func (c *copies) adopted() error {
	c.smu.Lock()
	st := *c.state
	c.smu.Unlock()
	a := st.Adopting
	if a == nil {
		return nil
	}
	for said := false; ; time.Sleep(500 * time.Millisecond) {
		if _, err := os.Stat(c.stagedPath(a.ID)); err == nil {
			break
		}
		gone, others := 0, c.others()
		for _, n := range others {
			err := c.unstage(n, a.ID)
			if err == nil {
				break
			}
			if err == errNotStaged {
				gone++
			}
		}
		if gone == len(others) {
			return fmt.Errorf("the copies went over to another release while %s was away, and none still has what it needs to follow: remove its %s and %s, and it gets the others'", c.name, c.journal, c.dir)
		}
		if !said {
			say("copies: %s gets the release that the others run from one of them", c.name)
			said = true
		}
	}
	return c.snaps.put(c.stagedPath(a.ID), func(h *sentHeader) (*copyState, error) {
		return &copyState{At: h.At, Base: st.Base, Before: a.Lines, Through: a.Index, Forced: st.Forced}, nil
	})
}

// renote takes a snapshot (copysnap.go) after an adoption: the last one is of
// a journal that is gone.
func (c *copies) renote() {
	for !c.stopping.Load() {
		c.smu.Lock()
		through := c.state.Through
		c.smu.Unlock()
		if n, err := c.snaps.latest(); err == nil && (through == 0 || n != nil && n.Index >= through) {
			return
		}
		c.raft.Snapshot().Error()
		time.Sleep(200 * time.Millisecond)
	}
}

// ---- what is staged, here and at the others

func (c *copies) keepStaged(id string, r io.Reader, size int64) error {
	to := c.stagedPath(id)
	if err := os.MkdirAll(filepath.Dir(to), 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(filepath.Dir(to), ".new-*")
	if err != nil {
		return err
	}
	_, err = io.CopyN(f, r, size)
	if err = errors.Join(err, f.Sync(), f.Close()); err == nil {
		err = os.Rename(f.Name(), to)
	}
	if err != nil {
		os.Remove(f.Name())
		return err
	}
	syncDir(to)
	// (the oldest go)
	all, _ := os.ReadDir(filepath.Dir(to))
	type old struct {
		name string
		at   time.Time
	}
	var olds []old
	for _, e := range all {
		if i, err := e.Info(); err == nil {
			olds = append(olds, old{e.Name(), i.ModTime()})
		}
	}
	slices.SortFunc(olds, func(a, b old) int { return b.at.Compare(a.at) })
	for _, o := range olds[min(stagedKept, len(olds)):] {
		os.Remove(filepath.Join(filepath.Dir(to), o.name))
	}
	return nil
}

// stageAt sends what is staged here to another copy.
func (c *copies) stageAt(to, id string, size int64) error {
	f, err := os.Open(c.stagedPath(id))
	if err != nil {
		return err
	}
	defer f.Close()
	conn, err := c.net.dial(to, forStage, time.Second)
	if err != nil {
		return err
	}
	defer conn.Close()
	if err := json.NewEncoder(patient{conn}).Encode(stageAsk{ID: id, Size: size}); err != nil {
		return err
	}
	if _, err := io.Copy(patient{conn}, f); err != nil {
		return err
	}
	conn.SetReadDeadline(time.Now().Add(20 * time.Second))
	var a stageAnswer
	if err := json.NewDecoder(conn).Decode(&a); err != nil {
		return err
	}
	if a.Error != "" {
		return errors.New(a.Error)
	}
	return nil
}

var errNotStaged = errors.New("it isn't there")

// unstage gets what is staged at another copy.
func (c *copies) unstage(from, id string) error {
	conn, err := c.net.dial(from, forStage, time.Second)
	if err != nil {
		return err
	}
	defer conn.Close()
	if err := json.NewEncoder(patient{conn}).Encode(stageAsk{ID: id, Want: true}); err != nil {
		return err
	}
	r := bufio.NewReaderSize(slow{conn}, 1<<16)
	line, err := r.ReadBytes('\n')
	if err != nil {
		return err
	}
	var a stageAnswer
	if err := json.Unmarshal(line, &a); err != nil {
		return err
	}
	if a.Error != "" {
		return errNotStaged
	}
	return c.keepStaged(id, r, a.Size)
}

// staging answers a stageAsk.
func (c *copies) staging(ask stageAsk, r io.Reader, w io.Writer) {
	enc := json.NewEncoder(w)
	if !ask.Want {
		var a stageAnswer
		if err := c.keepStaged(ask.ID, r, ask.Size); err != nil {
			a.Error = err.Error()
		}
		enc.Encode(a)
		return
	}
	f, err := os.Open(c.stagedPath(ask.ID))
	if err != nil {
		enc.Encode(stageAnswer{Error: errNotStaged.Error()})
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return
	}
	enc.Encode(stageAnswer{Size: st.Size()})
	io.Copy(w, f)
}

// slow is a connection whose reads may take long together, but not each.
type slow struct{ net.Conn }

func (s slow) Read(p []byte) (int, error) {
	s.SetReadDeadline(time.Now().Add(20 * time.Second))
	return s.Conn.Read(p)
}

// ---- who is asked for a rollback, or an upgrade

// passBack has the copy that leads answer such a request (a line) made to this
// one. It says whether it did.
func (c *copies) passBack(conn net.Conn, line string) (bool, error) {
	if rollbackOption.MatchString(strings.TrimSuffix(line, "\n")) {
		return true, errors.New("one group isn't rolled back by itself: give --rollback the server's own --journal")
	}
	to, _ := c.leader()
	if to == c.name && c.leading.Load() {
		return false, nil
	}
	if to == "" || to == c.name {
		return true, errNotLeading
	}
	there, err := c.net.dial(to, forBack, time.Second)
	if err != nil {
		return true, err
	}
	defer there.Close()
	if _, err := io.WriteString(there, line); err != nil {
		return true, err
	}
	go func() {
		io.Copy(io.Discard, conn) // (whoever asked gives up)
		there.Close()
	}()
	_, err = io.Copy(conn, there)
	return true, err
}

// ---- what was sent to other systems

// tellSent has the others record what the program's values were sent for, as
// this one's journal does (serve.ray's sending()): a rollback needs it, and
// another may lead by then. It goes with the next entry, or by itself soon.
func (c *copies) tellSent() {
	for !c.stopping.Load() {
		time.Sleep(100 * time.Millisecond)
		if !c.unsaid() {
			continue
		}
		c.mu.Lock()
		c.flushSent()
		c.mu.Unlock()
	}
}

// flushSent does so now. Under the program's lock.
func (c *copies) flushSent() {
	if c.unsaid() && c.leading.Load() {
		c.propose(entry{})
	}
}

// unsaid says whether there is something to tell them.
func (c *copies) unsaid() bool {
	c.sentMu.Lock()
	defer c.sentMu.Unlock()
	return len(c.sent) > 0
}

// besideFile is a file beside the journal, by what comes after its name, as
// it is to be sent.
type besideFile struct {
	ext  string
	data []byte
}

// pack is what another copy is sent of journal: the files exts, and its first
// end bytes (-1: all), then those of beside. head is completed.
func pack(journal string, exts []string, end int64, beside []besideFile, head sentHeader) (io.ReadCloser, int64, error) {
	var out files
	var parts []io.Reader
	for _, ext := range append(slices.Clone(exts), "") {
		f, err := os.Open(journal + ext)
		if err != nil {
			out.Close()
			return nil, 0, err
		}
		out.open = append(out.open, f)
		st, err := f.Stat()
		if err != nil {
			out.Close()
			return nil, 0, err
		}
		size := st.Size()
		if ext == "" && end >= 0 {
			size = end
		}
		head.Files = append(head.Files, sentFile{ext, size})
		parts = append(parts, io.NewSectionReader(f, 0, size))
	}
	for _, b := range beside {
		head.Files = append(head.Files, sentFile{b.ext, int64(len(b.data))})
		parts = append(parts, bytes.NewReader(b.data))
	}
	first, err := json.Marshal(head)
	if err != nil {
		out.Close()
		return nil, 0, err
	}
	first = append(first, '\n')
	size := int64(len(first))
	for _, f := range head.Files {
		size += f.Size
	}
	out.Reader = io.MultiReader(append([]io.Reader{bytes.NewReader(first)}, parts...)...)
	return out, size, nil
}
