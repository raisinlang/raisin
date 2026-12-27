// A copy that only keeps the journal (--copies_keeps; the third copy of a
// group on several servers; EXTENSIONS.md, "Groups on several servers";
// design/failover.md, "The third copy only keeps the journal").
//
// It takes part in agreeing on each line, as the other copies do (copies.go),
// and writes the lines to its journal itself: it runs no program. So it costs
// a fraction of the others, and holds all that was answered when one of them
// fails. It can't lead: it asks for the lead only when the other copies lack
// lines that it has, and then gives them those and has one of them lead.
//
// What is beside the journal (FILE.releases, FILE.calls) the other copies'
// programs make. This one gets it from the copy that leads, each time that one
// begins to, and adds what the entries say from then on: so its files are
// what another copy needs that lost its own.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/hashicorp/raft"
)

// keeper is what such a copy has in place of a program. Its fields are under
// mu, which is the copies' too.
type keeper struct {
	c  *copies
	mu sync.Mutex

	f       *os.File // the journal
	size    int64    // of its lines
	segment int      // how many files came before it (journal/times.ray)
	times   *os.File // FILE.times; nil: it can't be written
	second  int64    // that of its last line

	getting bool       // what is beside the journal is on its way
	since   []besideAt // what came meanwhile, or before there was anything, to be added to that
}

// besideAt is an entry that came when the journal had size bytes.
type besideAt struct {
	e    entry
	size int64
}

// runKeeper is main() for such a copy. It doesn't return.
func runKeeper(c *copies) {
	k := &keeper{c: c, getting: true}
	die := func(err error) {
		say("%v", err)
		os.Exit(1)
	}
	c.mu, c.die = &k.mu, die
	c.follow, c.reload = k.follow, k.reload
	c.lead = func() error { return errNotLeading } // (it is never asked: hold)
	c.yield, c.reached = func() {}, func() {}
	c.noteOver = func(string, bool) {}
	c.secret, c.setSecret = func() string { return "" }, func(string) error { return nil } // (groups are given --secret)
	if err := c.open(); err != nil {
		die(err)
	}
	if err := k.open(); err != nil {
		die(err)
	}
	if err := c.start(); err != nil {
		die(err)
	}
	go k.follows()

	signals := make(chan os.Signal, 2)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	if c.moves != nil {
		go func() {
			c.moves.orphaned()
			signals <- syscall.SIGTERM // (that server is gone)
		}()
	}
	<-signals
	c.stop()
	k.mu.Lock() // (not in the middle of a line)
	os.Exit(0)
}

// ---- the journal

// open opens the journal, to go on after its last line.
func (k *keeper) open() error {
	var err error
	if k.size, err = validSize(k.c.journal); err != nil {
		return err
	}
	if k.f, err = os.OpenFile(k.c.journal, os.O_CREATE|os.O_RDWR, 0o644); err != nil {
		return err
	}
	if err := errors.Join(k.f.Truncate(k.size), k.f.Sync()); err != nil { // (a line that was cut short)
		return err
	}
	syncDir(k.c.journal)
	if k.segment, err = segmentsBefore(k.c.journal); err != nil {
		return err
	}
	k.openTimes()
	return nil
}

// reload has change put other files in the journal's place (copies.reload).
func (k *keeper) reload(_ bool, change func() error) error {
	k.f.Close()
	if k.times != nil {
		k.times.Close()
	}
	if err := change(); err != nil {
		return err
	}
	if k.c.moves != nil {
		sayRelease(k.c.journal)
	}
	return k.open()
}

// follow does what an entry says. Under mu.
func (k *keeper) follow(e entry) error {
	if e.Adopt != nil {
		return k.c.adopt()
	}
	if e.Over != "" || len(e.Sent) > 0 {
		if k.getting {
			k.since = append(k.since, besideAt{e, k.size})
		}
		k.beside(e, k.size)
	}
	if e.Line == nil {
		return nil
	}
	k.note(time.Now().Unix())
	data := append([]byte(*e.Line), '\n')
	if _, err := k.f.WriteAt(data, k.size); err != nil {
		return err
	}
	k.size += int64(len(data)) // (the copies' log has it on disk: goOn)
	return nil
}

// segmentsBefore is the number of the last file before the journal's own, as
// host/run.mjs counts them.
func segmentsBefore(journal string) (int, error) {
	last := 0
	exts, err := baseFiles(journal)
	if err != nil {
		return 0, err
	}
	for _, ext := range exts {
		n, err := strconv.Atoi(ext[1:])
		if err != nil { // (the snapshot: its first line ends with how many it holds, or that and the shards)
			f, err := os.Open(journal + ext)
			if err != nil {
				return 0, err
			}
			line, _ := bufio.NewReader(f).ReadString('\n')
			f.Close()
			_, rest, _ := strings.Cut(line, "snapshot 1 ")
			fmt.Sscan(rest, &n)
		}
		last = max(last, n)
	}
	return last, nil
}

// ---- when the events came (journal/times.ray, which says how the file is laid out)

func (k *keeper) openTimes() {
	k.times, k.second = nil, 0
	path := k.c.journal + ".times"
	head := fmt.Sprintf("raisin times 1 %d\n", k.segment)
	data, _ := os.ReadFile(path)
	data = data[:bytes.LastIndexByte(data, '\n')+1]
	if rest, ok := bytes.CutPrefix(data, []byte(head)); !ok {
		data = []byte(head)
	} else if marks := bytes.Fields(rest); len(marks) > 1 {
		// (one that ends after the journal does is another journal's)
		if at, err := strconv.ParseInt(string(marks[len(marks)-2]), 10, 64); err != nil || at > k.size {
			data = []byte(head)
		}
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0o644)
	if err != nil {
		return // (a time that is missing is no reason to stop)
	}
	if _, err := f.WriteAt(data, 0); err != nil || f.Truncate(int64(len(data))) != nil {
		f.Close()
		return
	}
	f.Seek(0, io.SeekEnd)
	k.times = f
}

// note notes that the next line came in that second.
func (k *keeper) note(second int64) {
	if k.times != nil && second != k.second {
		fmt.Fprintf(k.times, "%d %d\n", k.size, second)
		k.second = second
	}
}

// ---- what is beside the journal

// beside adds what e says of calls and of what was sent, when the journal had
// size bytes, as the program's server (calls.go) and host/release.mjs's sentLog
// do. Under mu.
func (k *keeper) beside(e entry, size int64) {
	add := func(path string, recs ...any) {
		if err := appendRecords(path, recs...); err != nil {
			say("copies: %v", err)
		}
	}
	for _, sent := range e.Sent {
		n, err := os.ReadFile(filepath.Join(k.c.journal+".releases", "current"))
		if err != nil {
			break // (it comes, with this, from the copy that leads)
		}
		add(filepath.Join(k.c.journal+".releases", string(bytes.TrimSpace(n)), "sent"),
			sentRecord{k.segment, size, json.RawMessage(sent)})
	}
	if e.Over != "" {
		at := int64(0)
		if e.Line != nil {
			at = size + 1
		}
		// (this copy may not have heard of the call before)
		add(k.c.journal+".calls", callRecord{Known: e.Over, At: at}, callRecord{Done: e.Over, At: at})
	}
}

// sentRecord is a line of a release's `sent` (host/release.mjs).
type sentRecord struct {
	Segment int             `json:"segment"`
	Offset  int64           `json:"offset"`
	Sent    json.RawMessage `json:"sent"`
}

func appendRecords(path string, recs ...any) error {
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	for _, r := range recs {
		if err := enc.Encode(r); err != nil {
			return err
		}
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR|os.O_APPEND, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()
	// (after the last whole line: one that was cut short says nothing)
	size, err := validSize(path)
	if err != nil {
		return err
	}
	if err := f.Truncate(size); err != nil {
		return err
	}
	_, err = f.Write(out.Bytes())
	return errors.Join(err, f.Sync())
}

// follows gets what is beside the journal from each copy that begins to lead.
func (k *keeper) follows() {
	c := k.c
	for !c.stopping.Load() {
		to, gone := c.leader()
		if to == "" || to == c.name {
			time.Sleep(50 * time.Millisecond)
			continue
		}
		if k.get(to) != nil { // (it doesn't lead yet, or it has failed)
			time.Sleep(200 * time.Millisecond)
			continue
		}
		<-gone
	}
}

// get gets it from the copy named, if that one leads.
func (k *keeper) get(from string) error {
	c := k.c
	k.mu.Lock()
	if !k.getting {
		k.getting, k.since = true, nil
	}
	k.mu.Unlock()
	path := filepath.Join(c.dir, "beside")
	f, err := os.Create(path)
	if err != nil {
		return err
	}
	defer os.Remove(path)
	defer f.Close()
	if _, err := c.download(from, joinAsk{Name: c.name, Beside: true}, func(*snapNote) io.Writer { return f }); err != nil {
		return err
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return err
	}
	head, r, err := readHeader(f)
	if err != nil {
		return err
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	c.snaps.fmu.Lock()
	defer c.snaps.fmu.Unlock()
	more, err := releaseFiles(c.journal, false)
	if err != nil {
		return err
	}
	if err := c.snaps.unpack(head, r, append(more, ".calls"), func(ext string) bool { return slices.Contains([]string{"", ".times"}, ext) }); err != nil {
		return err
	}
	// (some of these may be in it already: they say the same again)
	for _, b := range k.since {
		k.beside(b.e, b.size)
	}
	k.getting, k.since = false, nil
	return nil
}

// ---- it doesn't lead

// holdBack is Raft's connections, for a copy that is to ask for the lead only
// if the others can't have it.
type holdBack struct {
	*raft.NetworkTransport
	c *copies
}

// RequestPreVote is what Raft begins with once it hears of no copy that
// leads (raft.WithPreVote): the answer is no, which another copy never hears of.
func (h holdBack) RequestPreVote(id raft.ServerID, target raft.ServerAddress, args *raft.RequestPreVoteRequest, resp *raft.RequestPreVoteResponse) error {
	if !h.c.needed(args.LastLogTerm, args.LastLogIndex) {
		resp.Term = args.Term
		return nil
	}
	return h.NetworkTransport.RequestPreVote(id, target, args, resp)
}

// full is the other copies that run the program (or may: their hello says
// whether they only keep the journal).
func (c *copies) full() []string {
	return slices.DeleteFunc(c.others(), func(n string) bool { return n == c.keeps })
}

// needed says whether this copy, which only keeps the journal up to that
// entry, has to lead for a moment: each of the others that is there lacks
// some of it (or one that doesn't could have led for long, and hasn't).
func (c *copies) needed(term, last uint64) bool {
	full := c.full()
	said := make(chan *hello, len(full))
	for _, n := range full {
		go func() {
			if h, err := c.net.askHello(n, ""); err == nil && h.Last > 0 && !h.Keeps { // (0: it isn't ready to lead)
				said <- &h
			} else {
				said <- nil
			}
		}()
	}
	there := 0
	limit := time.After(c.silence / 2) // (one whose machine is gone may not answer at all)
tally:
	for range full {
		select {
		case h := <-said:
			if h == nil {
				continue
			}
			there++
			if h.Term > term || h.Term == term && h.Last >= last {
				c.lmu.Lock()
				defer c.lmu.Unlock()
				if !c.could.After(c.seen) {
					c.could = time.Now()
				}
				return time.Since(c.could) > 10*c.silence
			}
		case <-limit:
			break tally
		}
	}
	return there > 0
}

// hold is watch for such a copy: when Raft says that it leads, it has another
// one lead, once that one has all the lines.
func (c *copies) hold() {
	for !c.stopping.Load() {
		select {
		case <-c.notify:
		case <-time.After(time.Second):
		}
		for said := false; c.raft.State() == raft.Leader && !c.stopping.Load(); time.Sleep(20 * time.Millisecond) {
			if !said {
				say("copies: %s, which only keeps the journal, has lines that the others lack: it gives them those", c.name)
				said = true
			}
			c.giveOver()
		}
	}
}

// giveOver has the copy lead that runs the program and has most of the log.
// (Raft sends it the rest first.)
func (c *copies) giveOver() error {
	conf := c.raft.GetConfiguration()
	if err := conf.Error(); err != nil {
		return err
	}
	full := c.full()
	var to *raft.Server
	most := uint64(0)
	for _, s := range conf.Configuration().Servers {
		if s.Suffrage != raft.Voter || !slices.Contains(full, string(s.Address)) {
			continue
		}
		if h, err := c.net.askHello(string(s.Address), ""); err == nil && !h.Keeps && (to == nil || h.Last > most) {
			to, most = &s, h.Last
		}
	}
	if to == nil {
		return errNotLeading
	}
	return c.raft.LeadershipTransferToServer(to.ID, to.Address).Error()
}
