// Raft's snapshots, for the copies of a server (copies.go), and what a copy
// that lost its files, or was away for long, is given in place of the log.
//
// The state that the log's entries lead to is the journal, which each copy
// has on disk anyway. So a snapshot is only a note, that the journal's first
// Lines lines are those of the log up to its index; the log before it can go.
// What another copy is sent is those lines, and what is beside the journal.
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
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/hashicorp/raft"
)

// snapNote is a snapshot: snapshots/<ID>.json in FILE.copies.
type snapNote struct {
	raft.SnapshotMeta
	Lines int64 `json:"lines"` // how many of the log's lines the journal had
	// Body says that another copy sent it, whole (<ID>.body), and it isn't in
	// the journal yet
	Body bool `json:"body"`
}

// sentHeader is the first line of what another copy is sent; then come the
// files, one after another.
type sentHeader struct {
	Lines int64  `json:"lines"`
	At    int64  `json:"at"` // copyState's
	Base  string `json:"base"`
	// copyState's
	Before  int64      `json:"before,omitempty"`
	Through uint64     `json:"through,omitempty"`
	Files   []sentFile `json:"files"`
}

type sentFile struct {
	Ext  string `json:"ext"` // what comes after the journal's name
	Size int64  `json:"size"`
}

// snapStore is Raft's raft.SnapshotStore. It keeps the last snapshot.
type snapStore struct {
	c   *copies
	dir string
	mu  sync.Mutex // the notes
	fmu sync.Mutex // held while the journal's files are replaced, or opened
	// how much of the journal its first n log lines are (offsetOf)
	omu    sync.Mutex
	n, off int64
}

func openSnapStore(c *copies) (*snapStore, error) {
	s := &snapStore{c: c, dir: filepath.Join(c.dir, "snapshots")}
	return s, os.MkdirAll(s.dir, 0o700)
}

// latest is the last snapshot, or nil.
func (s *snapStore) latest() (*snapNote, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	notes, err := s.notes()
	if len(notes) == 0 {
		return nil, err
	}
	return notes[0], err
}

func (s *snapStore) notes() ([]*snapNote, error) {
	files, err := filepath.Glob(globQuote(s.dir) + "/*.json")
	if err != nil {
		return nil, err
	}
	var out []*snapNote
	for _, f := range files {
		data, err := os.ReadFile(f)
		if err != nil {
			return nil, err
		}
		n := new(snapNote)
		if err := json.Unmarshal(data, n); err != nil {
			return nil, fmt.Errorf("%s: %v", f, err)
		}
		out = append(out, n)
	}
	slices.SortFunc(out, func(a, b *snapNote) int { return int(int64(b.Index) - int64(a.Index)) })
	return out, nil
}

// keep records n, in place of those before it.
func (s *snapStore) keep(n *snapNote) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	data, err := json.Marshal(n)
	if err != nil {
		return err
	}
	if err := writeSynced(filepath.Join(s.dir, n.ID+".json"), append(data, '\n')); err != nil {
		return err
	}
	old, err := s.notes()
	if err != nil {
		return err
	}
	for _, o := range old {
		if o.ID != n.ID && o.Index <= n.Index {
			os.Remove(filepath.Join(s.dir, o.ID+".json"))
			os.Remove(filepath.Join(s.dir, o.ID+".body"))
		}
	}
	return nil
}

func (s *snapStore) List() ([]*raft.SnapshotMeta, error) {
	n, err := s.latest()
	if n == nil {
		return nil, err
	}
	return []*raft.SnapshotMeta{&n.SnapshotMeta}, err
}

func (s *snapStore) Open(id string) (*raft.SnapshotMeta, io.ReadCloser, error) {
	n, err := s.latest()
	if err != nil {
		return nil, nil, err
	}
	if n == nil || n.ID != id {
		return nil, nil, fmt.Errorf("snapshot %s is gone", id)
	}
	if n.Body {
		f, err := os.Open(filepath.Join(s.dir, id+".body"))
		if err != nil {
			return nil, nil, err
		}
		st, err := f.Stat()
		if err != nil {
			f.Close()
			return nil, nil, err
		}
		n.Size = st.Size()
		return &n.SnapshotMeta, f, nil
	}
	r, size, err := s.contents(n.Lines)
	n.Size = size
	return &n.SnapshotMeta, r, err
}

// files is several, read one after another.
type files struct {
	io.Reader
	open []*os.File
}

func (f files) Close() error {
	for _, o := range f.open {
		o.Close()
	}
	return nil
}

// contents is what another copy is sent for a snapshot of that many lines.
// (Not under the program's lock: an update may wait for the one that asks.)
func (s *snapStore) contents(lines int64) (io.ReadCloser, int64, error) {
	c := s.c
	s.fmu.Lock()
	defer s.fmu.Unlock()
	c.smu.Lock()
	st := *c.state
	c.smu.Unlock()
	end, err := s.offsetOf(lines, &st)
	if err != nil {
		return nil, 0, err
	}
	exts, err := baseFiles(c.journal)
	if err != nil {
		return nil, 0, err
	}
	more, beside, err := s.besides()
	if err != nil {
		return nil, 0, err
	}
	if times := timesTo(c.journal, end); times != nil {
		beside = append(beside, besideFile{".times", times})
	}
	// (a saved state spares the other a replay. It says of which lines it is:
	// if it isn't of those that are sent, it isn't used)
	if _, err := os.Stat(c.journal + ".state"); err == nil {
		more = append(more, ".state")
	}
	return pack(c.journal, append(exts, more...), end, beside,
		sentHeader{Lines: lines, At: st.At, Base: st.Base, Before: st.Before, Through: st.Through})
}

// besides is what the server and its program keep beside the journal: files
// that are to be sent (by what comes after its name), and their contents.
func (s *snapStore) besides() ([]string, []besideFile, error) {
	c := s.c
	more, err := releaseFiles(c.journal, false)
	if err != nil {
		return nil, nil, err
	}
	// (the calls as they are by now: the lines after these say again what
	// became of them)
	var beside []besideFile
	if calls, err := os.ReadFile(c.journal + ".calls"); err == nil {
		beside = append(beside, besideFile{".calls", calls[:bytes.LastIndexByte(calls, '\n')+1]})
	}
	return more, beside, nil
}

// beside is what a copy that only keeps the journal is sent (keeper.go).
func (s *snapStore) beside() (io.ReadCloser, int64, error) {
	s.fmu.Lock()
	defer s.fmu.Unlock()
	more, beside, err := s.besides()
	if err != nil {
		return nil, 0, err
	}
	return pack(s.c.journal, more, 0, beside, sentHeader{})
}

// timesTo is the journal's times (journal/times.ray) of the events in its first
// end bytes; nil if there are none.
func timesTo(journal string, end int64) []byte {
	data, err := os.ReadFile(journal + ".times")
	if err != nil {
		return nil
	}
	var out []byte
	for i, line := range bytes.SplitAfter(data, []byte("\n")) {
		at, _, _ := bytes.Cut(line, []byte(" "))
		n, err := strconv.ParseInt(string(at), 10, 64)
		if i > 0 && (err != nil || n >= end) || !bytes.HasSuffix(line, []byte("\n")) {
			break
		}
		out = append(out, line...)
	}
	return out
}

// baseFiles is what the journal goes on from, by what comes after its name: a
// snapshot, and segments (host/run.mjs, "Snapshots").
func baseFiles(journal string) ([]string, error) {
	all, err := filepath.Glob(globQuote(journal) + ".*")
	if err != nil {
		return nil, err
	}
	var out []string
	for _, f := range all {
		ext := strings.TrimPrefix(f, journal)
		if _, err := strconv.Atoi(ext[1:]); err == nil || ext == ".snapshot" {
			out = append(out, ext)
		}
	}
	slices.Sort(out)
	return out, nil
}

// offsetOf is the size of the journal up to the log's first n lines (st: this
// copy's state). They are on disk when it returns; the last may be about to
// be written. Under fmu.
func (s *snapStore) offsetOf(n int64, st *copyState) (int64, error) {
	if st.Adopting != nil || n < st.Before {
		return 0, errors.New("those lines are from before a rollback")
	}
	n, at := n-st.Before, st.At
	s.omu.Lock()
	defer s.omu.Unlock()
	if n < s.n || s.off < at {
		s.n, s.off = 0, at
	}
	f, err := os.Open(s.c.journal)
	if err != nil {
		return 0, err
	}
	defer f.Close()
	buf := make([]byte, 1<<16)
	for limit := time.Now().Add(10 * time.Second); s.n < n; {
		k, err := f.ReadAt(buf, s.off)
		if err != nil && err != io.EOF {
			return 0, err
		}
		// (whole lines only: s.off is the start of one)
		from := 0
		for s.n < n {
			i := bytes.IndexByte(buf[from:k], '\n')
			if i < 0 {
				break
			}
			from += i + 1
			s.n++
		}
		s.off += int64(from)
		if from > 0 || s.n == n {
			continue
		}
		if k == len(buf) {
			buf = make([]byte, 2*len(buf)) // (a long line)
			continue
		}
		if time.Now().After(limit) {
			return 0, fmt.Errorf("%s has fewer lines than were agreed on", s.c.journal)
		}
		time.Sleep(5 * time.Millisecond)
	}
	return s.off, f.Sync()
}

// ---- made here, or sent by another copy

func (s *snapStore) Create(version raft.SnapshotVersion, index, term uint64, conf raft.Configuration, confIndex uint64, _ raft.Transport) (raft.SnapshotSink, error) {
	id := make([]byte, 4)
	if _, err := rand.Read(id); err != nil {
		return nil, err
	}
	n := &snapNote{SnapshotMeta: raft.SnapshotMeta{
		Version: version, ID: fmt.Sprintf("%d-%d-%s", term, index, hex.EncodeToString(id)), Index: index, Term: term,
		Configuration: conf, ConfigurationIndex: confIndex,
	}}
	return &snapSink{s: s, note: n}, nil
}

// snapSink is a snapshot being made: linesOf's Persist says that it is of
// this copy's journal, or another copy's contents are written to it.
type snapSink struct {
	s     *snapStore
	note  *snapNote
	f     *os.File
	local bool
}

func (k *snapSink) ID() string { return k.note.ID }

func (k *snapSink) path() string { return filepath.Join(k.s.dir, k.note.ID+".body") }

func (k *snapSink) Write(p []byte) (int, error) {
	if k.f == nil {
		f, err := os.OpenFile(k.path(), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
		if err != nil {
			return 0, err
		}
		k.f = f
	}
	return k.f.Write(p)
}

func (k *snapSink) Cancel() error {
	if k.f != nil {
		k.f.Close()
		os.Remove(k.path())
	}
	return nil
}

func (k *snapSink) Close() error {
	if !k.local {
		if k.f == nil {
			return errors.New("an empty snapshot")
		}
		if err := errors.Join(k.f.Sync(), k.f.Close()); err != nil {
			return err
		}
		f, err := os.Open(k.path())
		if err != nil {
			return err
		}
		defer f.Close()
		head, _, err := readHeader(f)
		if err != nil {
			return err
		}
		k.note.Lines, k.note.Body = head.Lines, true
	}
	return k.s.keep(k.note)
}

func readHeader(r io.Reader) (*sentHeader, *bufio.Reader, error) {
	b := bufio.NewReaderSize(r, 1<<16)
	line, err := b.ReadBytes('\n')
	if err != nil {
		return nil, nil, err
	}
	h := new(sentHeader)
	return h, b, json.Unmarshal(line, h)
}

// linesOf is a snapshot of the journal's first lines (raft.FSMSnapshot).
type linesOf struct {
	c *copies
	n int64
}

func (l linesOf) Persist(sink raft.SnapshotSink) error {
	k := sink.(*snapSink)
	l.c.snaps.fmu.Lock()
	defer l.c.snaps.fmu.Unlock()
	l.c.smu.Lock()
	st := *l.c.state
	l.c.smu.Unlock()
	if _, err := l.c.snaps.offsetOf(l.n, &st); err != nil {
		k.Cancel()
		return err
	}
	k.local, k.note.Lines = true, l.n
	return k.Close()
}

func (linesOf) Release() {}

// install puts what another copy sent (note n) in place of this one's
// journal, whose program isn't running. Cut short, it is done again (open).
func (s *snapStore) install(n *snapNote) error {
	body := filepath.Join(s.dir, n.ID+".body")
	if err := s.put(body, func(h *sentHeader) (*copyState, error) {
		return &copyState{At: h.At, Base: h.Base, Before: h.Before, Through: h.Through}, nil
	}); err != nil {
		return err
	}
	n.Body = false
	if err := s.keep(n); err != nil {
		return err
	}
	return os.Remove(body)
}

// put puts the files in body (contents, or pack) in place of the journal and
// what is beside it, and then saves the state that they are of. Each step
// can be done again.
func (s *snapStore) put(body string, state func(*sentHeader) (*copyState, error)) error {
	c := s.c
	s.fmu.Lock()
	defer s.fmu.Unlock()
	f, err := os.Open(body)
	if err != nil {
		return err
	}
	defer f.Close()
	head, r, err := readHeader(f)
	if err != nil {
		return err
	}
	// (what was here and isn't there goes)
	mine, err := baseFiles(c.journal)
	if err != nil {
		return err
	}
	more, err := releaseFiles(c.journal, false)
	if err != nil {
		return err
	}
	if err := s.unpack(head, r, slices.Concat(mine, more, []string{".state", ".times"}), nil); err != nil {
		return err
	}
	st, err := state(head)
	if err == nil {
		err = c.save(st)
	}
	if err != nil {
		return err
	}
	s.omu.Lock()
	s.n, s.off = 0, 0
	s.omu.Unlock()
	return nil
}

// unpack puts the files that r holds (head.Files) in place of the journal and
// what is beside it, but for those that skip says. Of mine, those that aren't
// among them are removed. Under fmu.
func (s *snapStore) unpack(head *sentHeader, r io.Reader, mine []string, skip func(ext string) bool) error {
	c := s.c
	theirs := map[string]bool{}
	for _, one := range head.Files {
		if skip != nil && skip(one.Ext) {
			if _, err := io.CopyN(io.Discard, r, one.Size); err != nil {
				return err
			}
			continue
		}
		rel, release := strings.CutPrefix(one.Ext, ".releases/")
		if _, err := strconv.Atoi(strings.TrimPrefix(one.Ext, ".")); err != nil &&
			!slices.Contains([]string{"", ".snapshot", ".calls", ".times", ".state"}, one.Ext) && !(release && filepath.IsLocal(rel)) {
			return fmt.Errorf("another copy sent a file %q", one.Ext)
		}
		theirs[one.Ext] = true
		to := c.journal + one.Ext
		if err := os.MkdirAll(filepath.Dir(to), 0o755); err != nil {
			return err
		}
		tmp, err := os.OpenFile(filepath.Join(c.dir, "incoming"), os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
		if err != nil {
			return err
		}
		_, err = io.CopyN(tmp, r, one.Size)
		if err := errors.Join(err, tmp.Sync(), tmp.Close()); err != nil {
			return err
		}
		if err := os.Rename(tmp.Name(), to); err != nil {
			return err
		}
		if release {
			syncDir(to)
		}
	}
	for _, ext := range mine {
		if !theirs[ext] {
			if err := os.Remove(c.journal + ext); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
	}
	syncDir(c.journal)
	return nil
}

// ---- a copy in place of one that lost its files

// joinAsk is what such a copy asks of the one that leads.
type joinAsk struct {
	Name string `json:"name"`
	// ID is what Raft knows it by, unlike the one's whose place it takes (what
	// that one agreed to, this one doesn't know); "": it wants the journal
	ID string `json:"id"`
	// Since is its copyAt.Since: one that is about to be replaced isn't to take part
	Since int `json:"since,omitempty"`
	// Beside: it wants only what is beside the journal (keeper.go)
	Beside bool `json:"beside,omitempty"`
	// Half: it is the first of the group with that number, which gets half of this one (divide.go)
	Half int `json:"half,omitempty"`
}

type joinAnswer struct {
	Error string    `json:"error,omitempty"`
	Note  *snapNote `json:"note,omitempty"` // the contents follow
}

// join begins as a copy in place of the one that was at this address: it
// has the others' journal, and a name of its own. Its files, if it has any,
// are put aside.
func (c *copies) join() error {
	aside := fmt.Sprintf("%s.aside-%s", c.journal, time.Now().UTC().Format("20060102T150405"))
	names, err := filepath.Glob(globQuote(c.journal) + ".*")
	if err != nil {
		return err
	}
	for _, f := range append(names, c.journal) {
		ext := strings.TrimPrefix(f, c.journal)
		if ext == ".copies" || stays(ext) {
			continue
		}
		if _, err := os.Lstat(f); err != nil {
			continue
		}
		if err := os.MkdirAll(aside, 0o700); err != nil {
			return err
		}
		if err := os.Rename(f, filepath.Join(aside, filepath.Base(f))); err != nil {
			return err
		}
	}
	id, err := randomID(4)
	if err != nil {
		return err
	}
	c.id = c.name + "#" + id
	if err := writeSynced(filepath.Join(c.dir, "id"), []byte(c.id+"\n")); err != nil {
		return err
	}
	if _, err := os.Stat(aside); err == nil {
		say("copies: what was in %s is now in %s", c.journal, aside)
	}
	said, began := "", time.Now()
	for {
		select {
		case <-c.moves.orphan:
			os.Exit(1)
		default:
		}
		var why []string
		for _, n := range c.others() {
			err := c.fetch(n)
			if err == nil {
				return nil
			}
			why = append(why, fmt.Sprintf("%s: %v", n, err))
		}
		if text := strings.Join(why, "; "); text != said && time.Since(began) > time.Second {
			say("copies: %s can't join yet: %s", c.name, text)
			said = text
		}
		time.Sleep(500 * time.Millisecond)
	}
}

// fetch gets the journal from the copy named, if it leads.
func (c *copies) fetch(from string) error {
	var k *snapSink
	note, err := c.download(from, joinAsk{Name: c.name}, func(n *snapNote) io.Writer {
		k = &snapSink{s: c.snaps, note: n}
		return k
	})
	if err != nil {
		if k != nil {
			k.Cancel()
		}
		return err
	}
	if err := k.Close(); err != nil {
		return err
	}
	return c.snaps.install(note)
}

// download gets what is asked for from the copy named, if it leads, and
// writes it to what to gives.
func (c *copies) download(from string, ask joinAsk, to func(*snapNote) io.Writer) (*snapNote, error) {
	conn, err := c.net.dial(from, forJoin, time.Second)
	if err != nil {
		return nil, err
	}
	return downloadOn(conn, ask, to)
}

func downloadOn(conn net.Conn, ask joinAsk, to func(*snapNote) io.Writer) (*snapNote, error) {
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(20 * time.Second))
	if err := json.NewEncoder(conn).Encode(ask); err != nil {
		return nil, err
	}
	r := bufio.NewReaderSize(conn, 1<<16)
	line, err := r.ReadBytes('\n')
	if err != nil {
		return nil, err
	}
	var a joinAnswer
	if err := json.Unmarshal(line, &a); err != nil {
		return nil, err
	}
	if a.Error != "" || a.Note == nil {
		return nil, errors.New(a.Error)
	}
	w := to(a.Note)
	buf := make([]byte, 1<<16)
	for left := a.Note.Size; left > 0; {
		conn.SetDeadline(time.Now().Add(20 * time.Second))
		n, err := r.Read(buf[:min(left, int64(len(buf)))])
		if err == nil {
			_, err = w.Write(buf[:n])
		}
		if err != nil {
			return nil, err
		}
		left -= int64(n)
	}
	return a.Note, nil
}

// joining asks the one that leads to have this copy take part, until it does.
func (c *copies) joining() {
	for ; !c.stopping.Load(); time.Sleep(500 * time.Millisecond) {
		in := false
		if f := c.raft.GetConfiguration(); f.Error() == nil {
			in = slices.ContainsFunc(f.Configuration().Servers, func(s raft.Server) bool { return string(s.ID) == c.id })
		}
		if to, _ := c.leader(); in && to != "" || !c.moves.wants(c.name) {
			continue
		}
		// (it may have been taken out, and then be wanted after all: it isn't
		// told of the first)
		for _, n := range c.others() {
			c.askJoin(n)
		}
	}
}

func (c *copies) askJoin(to string) error {
	conn, err := c.net.dial(to, forJoin, time.Second)
	if err != nil {
		return err
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(20 * time.Second))
	if err := json.NewEncoder(conn).Encode(joinAsk{Name: c.name, ID: c.id, Since: c.moves.since(c.name)}); err != nil {
		return err
	}
	var a joinAnswer
	if err := json.NewDecoder(conn).Decode(&a); err != nil {
		return err
	}
	if a.Error != "" {
		return errors.New(a.Error)
	}
	return nil
}

// joined answers a joinAsk.
func (c *copies) joined(ask joinAsk, w io.Writer) error {
	enc := json.NewEncoder(w)
	refuse := func(err error) error { return enc.Encode(joinAnswer{Error: err.Error()}) }
	if !c.leading.Load() { // (nor is there a c.raft, at first)
		return refuse(errNotLeading)
	}
	if ask.Half != 0 && c.epoch() >= ask.Half {
		return refuse(fmt.Errorf("group %d has its half already", ask.Half))
	}
	if ask.Half == 0 && !slices.Contains(c.others(), ask.Name) {
		return refuse(fmt.Errorf("%s isn't one of the other copies", ask.Name))
	}
	if is := servedBy(c.moves.now().Copies, ask.Name); ask.ID != "" && is != nil && is.Since != ask.Since {
		return refuse(fmt.Errorf("another copy is to take the place of this one at %s", ask.Name))
	}
	if ask.ID != "" {
		if err := c.replace(ask); err != nil {
			return refuse(err)
		}
		return enc.Encode(joinAnswer{})
	}
	if ask.Beside {
		r, size, err := c.snaps.beside()
		if err != nil {
			return refuse(err)
		}
		defer r.Close()
		if err := enc.Encode(joinAnswer{Note: &snapNote{SnapshotMeta: raft.SnapshotMeta{Size: size}}}); err != nil {
			return err
		}
		_, err = io.Copy(w, r)
		return err
	}
	// (Raft takes no snapshot until there is an entry after the last change of
	// the copies: this one does nothing)
	if err := c.propose(entry{}); err != nil {
		return refuse(err)
	}
	if err := c.raft.Snapshot().Error(); err != nil && err != raft.ErrNothingNewToSnapshot {
		return refuse(err)
	}
	n, err := c.snaps.latest()
	if err != nil || n == nil || n.Body {
		return refuse(fmt.Errorf("no snapshot (%v)", err))
	}
	r, size, err := c.snaps.contents(n.Lines)
	if err != nil {
		return refuse(err)
	}
	defer r.Close()
	n.Size = size
	if err := enc.Encode(joinAnswer{Note: n}); err != nil {
		return err
	}
	_, err = io.Copy(w, r)
	return err
}

// replace has the copy that asks take the place of the one that was at its
// address.
func (c *copies) replace(ask joinAsk) error {
	f := c.raft.GetConfiguration()
	if err := f.Error(); err != nil {
		return err
	}
	for _, s := range f.Configuration().Servers {
		if string(s.Address) != ask.Name {
			continue
		}
		if string(s.ID) == ask.ID {
			return nil
		}
		if !c.moves.wants(ask.Name) {
			return fmt.Errorf("%s isn't to have a copy", ask.Name)
		}
		if err := c.raft.RemoveServer(s.ID, 0, 5*time.Second).Error(); err != nil {
			return err
		}
	}
	// (it has a vote once it has what the others have: arrange)
	if !c.moves.wants(ask.Name) {
		return fmt.Errorf("%s isn't to have a copy", ask.Name)
	}
	return c.raft.AddNonvoter(raft.ServerID(ask.ID), raft.ServerAddress(ask.Name), 0, 5*time.Second).Error()
}
