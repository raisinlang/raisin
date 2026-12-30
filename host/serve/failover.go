// Failing over by hand (raisinserve --failover; EXTENSIONS.md, "Failing over
// by hand"; design/balance.md, "Manual failover"): a group's backup leads though the others
// can't agree to it, as there is only one, or most are lost.
//
// The servers' list says it (place.Force): the server of the copy that is to lead starts
// that again, which first notes in its log that it alone has a vote. That note is of a
// much later term than any other copy can be in, so what others say in
// their old one counts no more. A copy that wasn't there then is one of those that
// must begin anew: what it had is put aside, and what only it had, in
// FILE.unconfirmed.
//
// The list may have been lost with the others: then the server that has the latest one goes
// on with it alone in the same way (takeover), and the others join that one again.
package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/hashicorp/raft"
	raftboltdb "github.com/hashicorp/raft-boltdb/v2"
)

// leap is by how much terms, and the versions of a list, go up then.
const leap = 1 << 20

// maxBackups: then each event is on five disks.
const maxBackups = 4

// loneVoter notes in a log of Raft's, which isn't running, that the server id at
// address alone has a vote. snapped: the last entry that a snapshot has, and its term.
func loneVoter(store *raftboltdb.BoltStore, snapped, snappedTerm uint64, id, address string) error {
	last, term := snapped, snappedTerm
	if n, err := store.LastIndex(); err != nil {
		return err
	} else if n > last {
		var l raft.Log
		if err := store.GetLog(n, &l); err != nil {
			return err
		}
		last, term = n, l.Term
	}
	if t, err := store.GetUint64([]byte("CurrentTerm")); err == nil {
		term = max(term, t)
	}
	term += leap
	conf := raft.Configuration{Servers: []raft.Server{{Suffrage: raft.Voter, ID: raft.ServerID(id), Address: raft.ServerAddress(address)}}}
	if err := store.SetUint64([]byte("CurrentTerm"), term); err != nil {
		return err
	}
	return store.StoreLog(&raft.Log{Index: last + 1, Term: term, Type: raft.LogConfiguration, Data: raft.EncodeConfiguration(conf), AppendedAt: time.Now()})
}

// forced has this copy lead without the others, if the list says so and it hasn't yet.
// Before Raft runs.
func (c *copies) forced(store *raftboltdb.BoltStore) error {
	to := c.moves.now()
	if to.Force <= c.state.Forced {
		return nil
	}
	if to.forces(c.name) {
		var index, term uint64
		if n, err := c.snaps.latest(); err != nil {
			return err
		} else if n != nil {
			index, term = n.Index, n.Term
		}
		if err := loneVoter(store, index, term, c.id, c.name); err != nil {
			return err
		}
		say("copies: %s leads from now on, as --failover said", c.name)
	}
	st := *c.state
	st.Forced = to.Force
	return c.save(&st)
}

// unconfirmed puts the events that only this server had, when another was made
// to lead in its place, in FILE.unconfirmed: those of the journal put aside
// (clustergroups.go's files) that aren't in the one that this copy was given.
func (c *copies) unconfirmed() error {
	had := filepath.Join(c.journal+givenUp, filepath.Base(c.journal))
	if _, err := os.Stat(had); os.IsNotExist(err) {
		return nil
	}
	old, err := wholeJournal(had)
	if err != nil {
		return err
	}
	defer old.Close()
	now, err := wholeJournal(c.journal)
	if err != nil {
		return err
	}
	defer now.Close()
	a, b := bufio.NewReader(old), bufio.NewReader(now)
	var out *os.File
	n := 0
	for {
		line, err := a.ReadString('\n')
		if err == io.EOF {
			break // (a line that was cut short isn't an event)
		} else if err != nil {
			return err
		}
		if n == 0 {
			if other, err := b.ReadString('\n'); err == nil && other == line {
				continue
			}
			path := c.journal + ".unconfirmed"
			if out, err = os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644); err != nil {
				return err
			}
			defer out.Close()
		}
		n++
		if _, err := out.WriteString(line); err != nil {
			return err
		}
	}
	if n > 0 {
		say("copies: %d events that only this server had, when --failover had another lead, are now in %s.unconfirmed, and nowhere else: look at them, and enter again what is missing", n, c.journal)
		return out.Sync()
	}
	return nil
}

// givenUp ends the name of the directory with what a server had of a group that others
// went on with, and that it has no more.
const givenUp = ".given-up"

// wholeJournal reads a journal with the files that came before it.
func wholeJournal(journal string) (io.ReadCloser, error) {
	exts, err := baseFiles(journal)
	if err != nil {
		return nil, err
	}
	fs := files{}
	var rs []io.Reader
	for _, ext := range append(exts, "") {
		f, err := os.Open(journal + ext)
		if errors.Is(err, os.ErrNotExist) {
			continue
		} else if err != nil {
			fs.Close()
			return nil, err
		}
		fs.open, rs = append(fs.open, f), append(rs, f)
	}
	fs.Reader = io.MultiReader(rs...)
	return fs, nil
}

// ---- the servers' list

// askGroup asks the copy of group k that a server has what it has.
func (c *cluster) askGroup(server string, k int) (hello, error) {
	return (&copyNet{conf: c.net.conf, group: k}).askHello(server)
}

// seenLast is when each server that isn't there was last heard.
func (c *cluster) seenLast() map[string]int64 {
	alive := c.alive()
	c.mu.Lock()
	defer c.mu.Unlock()
	out := map[string]int64{}
	for name, o := range c.others {
		if !alive[name] {
			out[name] = o.seen.Unix()
		}
	}
	return out
}

// alone lets the copy of group k that leads go on without its one backup, once the list says that
// that is behind (instep.go).
func (c *cluster) alone(q request) error {
	if err := c.raft.VerifyLeader().Error(); err != nil {
		return err
	}
	return c.change(func(s *clusterState) (bool, error) {
		if q.Group < 1 || q.Group > len(s.Groups) || s.Groups[q.Group-1].At != q.At {
			return false, final{errors.New("the group's copies are elsewhere by now")}
		}
		p := &s.Groups[q.Group-1]
		c.mu.Lock()
		c.granted[q.Group] = time.Now()
		c.mu.Unlock()
		if p.Behind || !p.oneBackup() {
			return false, nil
		}
		p.Behind = true
		say("servers: the backup of group %d is away or behind: %s goes on without", q.Group, q.Address)
		return true, nil
	})
}

// steps notes that the group's backup has all again.
func (c *cluster) steps(q request) error {
	return c.change(func(s *clusterState) (bool, error) {
		if q.Group < 1 || q.Group > len(s.Groups) {
			return false, nil
		}
		p := &s.Groups[q.Group-1]
		if p.At != q.At || !p.Behind {
			return false, nil
		}
		p.Behind = false
		return true, nil
	})
}

// allows says whether the copy of group k here that asked may go on alone: the
// list says so; or this is one of two servers, and nobody can be asked.
func (c *cluster) allows(k, at int) bool {
	_, err := c.answer(request{Op: "alone", Group: k, At: at, Address: c.name})
	if err == nil {
		return true
	}
	if errors.As(err, new(final)) {
		return false
	}
	s, _ := c.now()
	return len(s.stay()) <= 2 && s.Groups[k-1].At == at
}

// failover has the backups lead for the server at address, or, if that is "", for
// every one that is away, and returns what became of each group, and whether all is done.
func (c *cluster) failover(address string, accept bool) (said []string, done bool, err error) {
	alive := c.alive()
	s, _ := c.now()
	if address != "" && s.member(address) == nil {
		return nil, false, final{fmt.Errorf("--failover=%s: the servers are %s", address, strings.Join(addresses(s), ", "))}
	}
	if address != "" && alive[address] {
		return c.handsOver(address)
	}
	if address != "" {
		if by := c.reachedBy(address, alive); by != "" && !accept {
			return []string{fmt.Sprintf("%s can't be reached from %s, which keeps the list of servers, but %s reaches it: it isn't off. Mend the network between them, or turn %s off first", address, c.name, by, address)}, false, nil
		}
	}
	since := c.seenLast()
	when := func(server string) string {
		if t := since[server]; t != 0 {
			return time.Unix(t, 0).Format("15:04:05")
		}
		return "some time"
	}
	done = true
	for i := range s.Groups {
		k, g := i+1, s.Groups[i]
		name := fmt.Sprintf("group %d", k)
		if s.Split == "" {
			name = "the program"
		}
		all := slices.Concat(g.Copies, g.Old)
		leads := c.ledBy(k)
		if leads != "" {
			if servedBy(all, address) != nil || address == "" && slices.ContainsFunc(all, func(a copyAt) bool { return !alive[a.Server] }) {
				said = append(said, fmt.Sprintf("%s: %s leads", name, leads))
			}
			continue
		}
		if address != "" && servedBy(all, address) == nil {
			continue
		}
		var gone []string
		var have []copyAt
		for _, a := range all {
			if alive[a.Server] {
				have = append(have, a)
			} else {
				gone = append(gone, a.Server)
			}
		}
		if len(gone) == 0 || !g.oneBackup() && 2*len(have) > len(all) && len(all) > 1 {
			said = append(said, fmt.Sprintf("%s: the servers that have it are choosing which one leads: ask again in a moment", name))
			done = false
			continue
		}
		// the one that has the most
		var best copyAt
		var most hello
		answered := 0
		for _, a := range have {
			h, err := c.askGroup(a.Server, k)
			if err != nil || !h.Ready {
				continue
			}
			answered++
			if best.Server == "" || h.Term > most.Term || h.Term == most.Term && (h.Last > most.Last || h.Last == most.Last && best.Keeps && !a.Keeps) {
				best, most = a, h
			}
		}
		if best.Server == "" {
			said = append(said, fmt.Sprintf("%s: no server that is there has its events: only %s. Start that one again, or, if its disk is lost, restore the last --backup", name, strings.Join(gone, ", ")))
			done = false
			continue
		}
		knows := g.oneBackup() && !g.Behind && len(gone) == 1 && gone[0] == g.Copies[0].Server && answered == len(all)-1 && len(s.stay()) > 2
		if !knows && !accept {
			why := fmt.Sprintf("%s: %s has the events up to %s, when it last heard from %s. If more were answered after that, they would be lost. Start %s again if you can. If not: --failover --accept-loss",
				name, best.Server, when(gone[0]), strings.Join(gone, ", "), gone[0])
			if g.Behind {
				why = fmt.Sprintf("%s: %s was behind when %s was last heard, at %s: what that one answered alone would be lost. Start it again if you can. If not: --failover --accept-loss", name, best.Server, gone[0], when(gone[0]))
			}
			said = append(said, why)
			done = false
			continue
		}
		// (a copy that went on alone may still do so for a while)
		c.mu.Lock()
		until := c.granted[k]
		if c.ledSince.After(until) {
			until = c.ledSince
		}
		c.mu.Unlock()
		if g.oneBackup() {
			time.Sleep(time.Until(until.Add(permitted + time.Second)))
		}
		err := c.change(func(now *clusterState) (bool, error) {
			p := &now.Groups[i]
			if p.At != g.At {
				return false, errors.New("the servers changed meanwhile: ask again")
			}
			first := best
			first.Keeps = false
			to := []copyAt{first}
			for _, a := range g.Copies {
				if a.Server == best.Server {
					continue
				}
				if !alive[a.Server] {
					a.Since = now.Version // (its files are put aside)
				}
				to = append(to, a)
			}
			// (one that was to go may have the most: then the last that is away goes instead)
			if len(to) > len(g.Copies) {
				to = to[:len(g.Copies)]
			}
			*p = place{At: now.Version, Force: now.Version, Forced: first.Server, Copies: to, Founded: true, Behind: len(to) == 2}
			now.Evening = true // (when the others are back, each gets its share again)
			return true, nil
		})
		if err != nil {
			return said, false, err
		}
		what := "It has every answered event"
		if !knows {
			what = fmt.Sprintf("It has the events up to %s", when(gone[0]))
		}
		said = append(said, fmt.Sprintf("%s: %s leads now. %s", name, best.Server, what))
	}
	if len(said) == 0 {
		said = []string{"no group waits for a server that is away"}
	}
	return said, done, nil
}

// reachedBy is a server that reaches the one at address, or "".
func (c *cluster) reachedBy(address string, alive map[string]bool) string {
	for name := range alive {
		if name == c.name {
			continue
		}
		if a, err := askOther(c.net, name, request{Op: "peek"}); err == nil && !slices.Contains(a.Away, address) {
			return name
		}
	}
	return ""
}

// handsOver has the server at address, which is there, lead nothing until it is started again.
func (c *cluster) handsOver(address string) (said []string, done bool, err error) {
	run := c.run
	if address != c.name {
		c.mu.Lock()
		run = c.others[address].hello.Run
		c.mu.Unlock()
	}
	alive := c.alive()
	done = true
	err = c.change(func(s *clusterState) (bool, error) {
		p := &places{all: s.Groups, at: s.Version}
		s.member(address).Rests = run
		for i, g := range s.Groups {
			name := fmt.Sprintf("group %d", i+1)
			if s.Split == "" {
				name = "the program"
			}
			if len(g.Copies) == 0 || g.Copies[0].Server != address && c.ledBy(i+1) != address {
				continue
			}
			to := slices.Clone(g.Copies)
			n := slices.IndexFunc(to, func(a copyAt) bool { return a.Server != address && !a.Keeps && alive[a.Server] })
			switch {
			case len(to) == 1:
				said = append(said, fmt.Sprintf("%s: it has no backup, and stops with %s", name, address))
			case n < 0 || g.Behind:
				said = append(said, fmt.Sprintf("%s: its backup is away or behind, so it would stop with %s", name, address))
			default:
				said = append(said, fmt.Sprintf("%s: %s leads from now on", name, to[n].Server))
				if n > 0 {
					to[0], to[n] = to[n], to[0]
					p.place(i, to)
				}
				continue
			}
			done = false
		}
		return true, nil
	})
	if len(said) == 0 {
		said = []string{fmt.Sprintf("%s leads no group", address)}
	}
	return said, done, err
}

// handOff has the others lead for this server, which stops, those groups that have one
// backup (the copies of the rest see to it themselves): it waits for that until limit.
func (c *cluster) handOff(limit time.Time) {
	s, _ := c.now()
	// (one whose lead is on its way here too, and one that this server's vote is still needed for)
	mine := func() (n int) {
		c.mu.Lock()
		defer c.mu.Unlock()
		for i, g := range s.Groups {
			if g.oneBackup() && !g.Behind && (c.leads[i+1] || g.Copies[0].Server == c.name || !g.Settled && servedBy(g.Copies, c.name) != nil) {
				n++
			}
		}
		return n
	}
	if !slices.ContainsFunc(s.Groups, func(g place) bool { return g.oneBackup() && servedBy(g.Copies, c.name) != nil }) {
		return
	}
	if _, err := c.answer(request{Op: "failover", Address: c.name}); err != nil {
		return
	}
	for ; time.Now().Before(limit) && (mine() > 0 || c.leader() == c.name) && len(c.alive()) > 1; time.Sleep(20 * time.Millisecond) {
		s, _ = c.now()
	}
}

// awake notes which servers that were to lead nothing were started again. Under change.
func (c *cluster) awake(s *clusterState, alive map[string]bool) bool {
	some := false
	for i := range s.Servers {
		m := &s.Servers[i]
		if m.Rests == "" || !alive[m.Address] {
			continue
		}
		run := c.run
		if m.Address != c.name {
			c.mu.Lock()
			run = c.others[m.Address].hello.Run
			c.mu.Unlock()
		}
		if run != "" && run != m.Rests {
			m.Rests, some, s.Evening = "", true, true
		}
	}
	return some
}

// backs has the servers have as many backups of each group (--backups=N).
func (c *cluster) backs(n int) error {
	for limit := time.Now().Add(20 * time.Second); ; time.Sleep(200 * time.Millisecond) {
		if s, _ := c.now(); s.backups() == n {
			return nil
		}
		_, err := c.answer(request{Op: "backups", Backups: n})
		if err != nil && time.Now().After(limit) {
			return fmt.Errorf("--backups=%d: %v", n, err)
		}
	}
}

// ---- the list was lost with the others

// peek is what this server knows itself.
func (c *cluster) peek() *response {
	a := &response{Leader: c.leader(), Since: c.seenLast()}
	a.State, _ = c.now()
	for name := range a.Since {
		a.Away = append(a.Away, name)
	}
	r := c.list()
	if r != nil {
		a.Last = r.LastIndex()
		a.Term, _ = strconv.ParseUint(r.Stats()["last_log_term"], 10, 64)
	}
	return a
}

// takeover has this server keep the list alone.
func (c *cluster) takeover() error {
	if c.leader() != "" {
		return errors.New("there is a server that keeps the list")
	}
	c.proposing.Lock()
	unlock := sync.OnceFunc(c.proposing.Unlock)
	defer unlock()
	c.net.stays.Store(true)
	err := c.list().Shutdown().Error()
	c.net.stays.Store(false)
	if err != nil {
		return err
	}
	id, err := os.ReadFile(filepath.Join(c.dir, "id"))
	if err != nil {
		return err
	}
	c.store.Close()
	store, err := raftboltdb.NewBoltStore(filepath.Join(c.dir, "log"))
	if err != nil {
		return err
	}
	var index, term uint64
	if snaps, err := raft.NewFileSnapshotStore(c.dir, 1, io.Discard); err != nil {
		return err
	} else if metas, err := snaps.List(); err != nil {
		return err
	} else if len(metas) > 0 {
		index, term = metas[0].Index, metas[0].Term
	}
	err = loneVoter(store, index, term, strings.TrimSpace(string(id)), c.name)
	store.Close()
	if err != nil {
		return err
	}
	if err := c.runList(strings.TrimSpace(string(id)), false); err != nil {
		return err
	}
	say("servers: %s keeps the list of servers alone from now on, as --failover said", c.name)
	for end := time.Now().Add(10 * time.Second); c.leader() != c.name; time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			return errors.New("the list can't be kept alone")
		}
	}
	c.leapt = true
	unlock()
	// (those that come back see by its version that the list went on without them)
	return c.change(func(*clusterState) (bool, error) { return true, nil })
}

// overtaken says whether another server's list went on without this one (takeover).
func overtaken(own, others *clusterState) bool {
	return own != nil && others != nil && own.ID == others.ID && others.Version-own.Version > leap/2
}

// ---- raisinserve --failover

// failoverAt is main() for that: it returns the exit status.
func failoverAt(seeds []string, n *copyNet, address string, accept bool) int {
	bad := func(err error) int {
		fmt.Fprintln(os.Stderr, "raisinserve:", err)
		return 1
	}
	q := request{Op: "failover", Address: address, Accept: accept}
	var a *response
	var last error
	took := false
	for limit := time.Now().Add(8 * time.Second); a == nil; time.Sleep(300 * time.Millisecond) {
		// who is there, and what they know
		known := map[string]*response{}
		todo := slices.Clone(seeds)
		for i := 0; i < len(todo); i++ {
			p, err := askOther(n, todo[i], request{Op: "peek"})
			if err != nil {
				last = fmt.Errorf("%s: %w", todo[i], err)
				if errors.As(err, new(final)) {
					return bad(err)
				}
				continue
			}
			known[todo[i]] = p
			for _, m := range addresses(p.State) {
				if !slices.Contains(todo, m) {
					todo = append(todo, m)
				}
			}
		}
		led := false
		for name, p := range known {
			if p.Leader == "" {
				continue
			}
			led = true
			r, err := askOther(n, name, q)
			if err == nil {
				a = r
				break
			}
			if last = fmt.Errorf("%s: %w", name, err); errors.As(err, new(final)) {
				return bad(err)
			}
		}
		if a != nil || time.Now().Before(limit) && (led || len(known) == 0 || time.Until(limit) > 4*time.Second) {
			continue
		}
		if len(known) == 0 {
			return bad(fmt.Errorf("no server can be reached (%v)", last))
		}
		if led || took {
			return bad(last)
		}
		// nobody keeps the list: the server that has the latest one is to
		best := ""
		for name, p := range known {
			if b := known[best]; best == "" || p.Term > b.Term || p.Term == b.Term && (p.Last > b.Last || p.Last == b.Last && name < best) {
				best = name
			}
		}
		if !accept {
			var gone []string
			for _, name := range known[best].Away {
				gone = append(gone, fmt.Sprintf("%s (since %s)", name, time.Unix(known[best].Since[name], 0).Format("15:04:05")))
			}
			slices.Sort(gone)
			fmt.Printf("away: %s, and with them most of the servers that keep the list of servers.\n%s has the events up to then. If more were answered after that, they would be lost: start the others again if you can.\nIf not, make sure that they are off, and stay off, and then: --failover --accept-loss\n", strings.Join(gone, ", "), best)
			return 1
		}
		if _, err := askOther(n, best, request{Op: "takeover"}); err != nil {
			return bad(fmt.Errorf("%s: %v", best, err))
		}
		took, limit = true, time.Now().Add(15*time.Second)
	}
	for _, l := range a.Said {
		fmt.Println(l)
	}
	if !a.Done {
		return 1
	}
	// until they do lead
	for limit := time.Now().Add(60 * time.Second); ; time.Sleep(200 * time.Millisecond) {
		var s *response
		for _, name := range addresses(a.State) {
			if s, last = askOther(n, name, request{Op: "state"}); last == nil {
				break
			}
		}
		if last == nil && !slices.Contains(s.Leads, "") && (address == "" || !slices.Contains(s.Leads, address)) {
			return 0
		}
		if time.Now().After(limit) {
			return bad(errors.New("the groups don't all have a leader yet: look at --servers, and at the servers' logs"))
		}
	}
}
