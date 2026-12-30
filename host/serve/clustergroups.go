// The copies of the groups that a cluster's server has (cluster.go says which),
// and what `raisinserve --servers` and `--remove` do.
package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// follow starts and stops the group's copy here, as the servers' list says,
// until this server isn't among them. argv is what the copy is started with.
func (gr *group) follow(argv func(is copyAt, founds bool) []string, gone func(), fail func(error)) {
	c, k := gr.g.cluster, gr.number
	said := "" // the place that the copy knows
	for {
		s, changed := c.now()
		var at place
		if s.member(c.name) != nil && k <= len(s.Groups) {
			at = s.Groups[k-1]
		}
		is := servedBy(slices.Concat(at.Copies, at.Old), c.name)
		p := gr.here
		// (--failover has the copy here lead without the others: it notes that when it starts)
		forced := p != nil && at.Force != p.force && at.forces(c.name)
		if p != nil && (is == nil || is.Since != p.is.Since || is.Keeps != p.is.Keeps || forced) {
			if is != nil && at.Force != 0 && is.Since == at.Force && p.is.Since != is.Since {
				// (... or another in its place: it may be waiting for that one)
				p.stops.Store(true)
				p.cmd.Process.Kill()
			}
			gr.end(p)
			p = nil
		} else if p != nil {
			p.force = at.Force
		}
		if err := gr.files(is, at); err != nil {
			fail(err)
		}
		if p == nil && is != nil {
			var up chan struct{}
			var err error
			if !is.Keeps {
				gr.g.afterFirst()
			}
			if p, up, err = gr.start(argv(*is, !at.Founded), gone); err != nil {
				select {
				case <-gr.g.closing:
					return
				default:
				}
				fail(err)
			}
			p.is, p.force, said = *is, at.Force, ""
			if !is.Keeps {
				go func() {
					select {
					case <-up:
						c.up(k, true)
					case <-p.ended:
					}
					gr.g.firstIsUp() // (or it ended first: the others wait no longer)
				}()
			}
		}
		if p != nil {
			data, _ := json.Marshal(s.placeOf(k))
			if string(data) != said {
				said = string(data)
				p.alive.Write(append(data, '\n')) // (if it can't be told, it has ended)
			}
		}
		if s.member(c.name) == nil {
			return
		}
		select {
		case <-changed:
		case <-gr.g.closing:
			return
		}
	}
}

// goOn tells the copy of group k here that it may go on without its backup (instep.go).
func (c *cluster) goOn(k int) {
	gr := c.group(k)
	if gr == nil {
		return
	}
	gr.mu.Lock()
	p := gr.here
	gr.mu.Unlock()
	if p != nil {
		p.alive.Write([]byte(goOnAlone))
	}
}

// end stops the copy here. Requests go elsewhere at once.
func (gr *group) end(p *process) {
	gr.g.cluster.up(gr.number, false)
	p.stops.Store(true)
	p.cmd.Process.Signal(syscall.SIGTERM)
	<-p.ended
	gr.mu.Lock()
	if gr.here == p {
		gr.here = nil
	}
	gr.mu.Unlock()
}

// afterFirst waits for the first program here to be up, for a while: it may
// have had to compile the program, which the others then find done.
func (g *groups) afterFirst() {
	if !g.begun.CompareAndSwap(false, true) {
		select {
		case <-g.first:
		case <-g.closing:
		case <-time.After(30 * time.Second):
		}
	}
}

func (g *groups) firstIsUp() { g.up.Do(func() { close(g.first) }) }

// files puts the group's files here aside, in FILE.groupK.left, if they aren't
// those of the copy `is` (nil: there is to be none).
func (gr *group) files(is *copyAt, at place) error {
	journal := gr.g.journalOf(gr.number)
	note := filepath.Join(gr.g.cluster.dir, "group"+strconv.Itoa(gr.number))
	since, err := os.ReadFile(note)
	if err != nil && !os.IsNotExist(err) {
		return err
	}
	if is != nil && string(since) == strconv.Itoa(is.Since) {
		return nil
	}
	// (the first server may go on from a journal that it had when it was alone)
	if n, _ := strconv.Atoi(string(since)); n > 0 && n < at.Force && at.Forced != gr.g.cluster.name {
		// (another was made to lead, maybe while this server was away: failover.go's unconfirmed)
		if err := putAside(journal, givenUp); err != nil {
			return err
		}
		if is == nil {
			say("group %d: --failover had another server lead while this one may have been away: what it had is in %s%s, as some events may be nowhere else", gr.number, journal, givenUp)
		}
	} else if is == nil || at.Founded || is.Since != 1 {
		if err := putAside(journal, ".left"); err != nil {
			return err
		}
	}
	if is == nil {
		if err := os.Remove(note); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	return writeSynced(note, []byte(strconv.Itoa(is.Since)))
}

// stays says whether a file beside a journal, by what follows its name, isn't of its
// events: it is the server's, or was put aside.
func stays(ext string) bool {
	return slices.Contains([]string{".left", givenUp, ".cluster", ".cluster.left", ".lock", ".secret", ".unconfirmed", ".load", ".load.now"}, ext) || strings.HasPrefix(ext, ".aside-") || strings.HasPrefix(ext, ".play")
}

// putAside moves a journal, and what is beside it, to FILE.left (`to`), in place of
// what is there.
func putAside(journal, to string) error {
	files, err := filepath.Glob(globQuote(journal) + ".*")
	if err != nil {
		return err
	}
	files = slices.DeleteFunc(append(files, journal), func(f string) bool {
		_, err := os.Lstat(f)
		return err != nil || stays(strings.TrimPrefix(f, journal))
	})
	if len(files) == 0 {
		return nil
	}
	if err := os.RemoveAll(journal + to); err != nil {
		return err
	}
	if err := os.MkdirAll(journal+to, 0o700); err != nil {
		return err
	}
	for _, f := range files {
		if err := os.Rename(f, filepath.Join(journal+to, filepath.Base(f))); err != nil {
			return err
		}
	}
	return nil
}

// ready waits until each group can be reached: those whose programs are to run
// here, and, for a while, the others.
func (c *cluster) ready() error {
	for began := time.Now(); ; time.Sleep(50 * time.Millisecond) {
		s, _ := c.now()
		waits, any := false, false
		for i, g := range s.Groups {
			there := c.target(i+1, false) != ""
			any = any || there
			mine := servedBy(g.Copies, c.name)
			c.mu.Lock()
			// (nobody else has a group that hasn't begun: it is there once it runs here)
			begins := !g.Founded && g.Copies[0].Server == c.name
			own := mine != nil && !mine.Keeps && (g.Settled || begins) && !c.runs[i+1]
			c.mu.Unlock()
			waits = waits || own || !there && time.Since(began) < 10*time.Second
		}
		if !waits && any {
			return nil
		}
	}
}

// ---- raisinserve --servers, --remove

// aboutServers is main() for those: it returns the exit status.
func aboutServers(seeds []string, f *clusterFile, remove string, failsOver bool, failsAt string, accept, load, balance bool, divide int, only string) int {
	bad := func(err error) int {
		fmt.Fprintln(os.Stderr, "raisinserve:", err)
		return 1
	}
	if f.key == nil {
		return bad(fmt.Errorf("--servers, --load, --remove, --failover, --divide and --balance=now need the servers' %s file, with its secret: give the program that has it beside it, or --cluster=FILE", clusterFileName))
	}
	conf, err := secretTLS(f.key)
	if err != nil {
		return bad(err)
	}
	n := &copyNet{conf: conf}
	if load {
		return aboutLoad(n, seeds, "")
	} else if failsOver {
		return failoverAt(seeds, n, failsAt, accept)
	}
	ask := func(q request) (*response, error) {
		var last error
		for limit := time.Now().Add(5 * time.Second); ; time.Sleep(200 * time.Millisecond) {
			for _, name := range seeds {
				if name == remove && len(seeds) > 1 && q.Op == "state" {
					continue // (it goes)
				}
				a, err := askOther(n, name, q)
				if err == nil {
					return a, nil
				}
				last = fmt.Errorf("%s: %w", name, err)
				if errors.As(err, new(final)) {
					return nil, err
				}
			}
			if time.Now().After(limit) {
				return nil, last
			}
		}
	}
	if balance {
		a, err := ask(request{Op: "balance", Balance: "now"})
		if err != nil {
			return bad(err)
		}
		fmt.Println(strings.Join(a.Said, "\n"))
		return 0
	}
	if divide != 0 {
		if err := divideNow(divide, only, ask); err != nil {
			return bad(err)
		}
		return 0
	}
	a, err := ask(request{Op: "state"})
	if err != nil {
		return bad(err)
	}
	if remove == "" {
		fmt.Print(serversText(a))
		return 0
	}
	if a.State.member(remove) == nil {
		return bad(fmt.Errorf("--remove=%s: the servers are %s", remove, strings.Join(addresses(a.State), ", ")))
	}
	seeds = append(seeds, addresses(a.State)...) // (the one that was asked may be the one that goes)
	if _, err := ask(request{Op: "remove", Address: remove}); err != nil {
		return bad(err)
	}
	said := ""
	for ; ; time.Sleep(200 * time.Millisecond) {
		a, err := ask(request{Op: "state"})
		if err != nil {
			return bad(fmt.Errorf("%s is being removed, but nobody says how far that is: %v", remove, err))
		}
		if a.State.member(remove) == nil {
			rest := strings.Join(addresses(a.State), ", ")
			if a.State.Split == "" {
				fmt.Printf("%s is removed: %s go on\n", remove, rest)
			} else {
				fmt.Printf("%s is removed: %s have its groups\n", remove, rest)
			}
			return 0
		}
		left := 0
		for _, g := range a.State.Groups {
			if servedBy(slices.Concat(g.Copies, g.Old), remove) != nil {
				left++
			}
		}
		text := fmt.Sprintf("%d groups still have a copy at %s", left, remove)
		if a.State.Split == "" {
			text = fmt.Sprintf("%s still has a copy", remove)
		}
		if text != said {
			fmt.Println(text)
			said = text
		}
	}
}

func addresses(s *clusterState) []string {
	var out []string
	for _, m := range s.Servers {
		out = append(out, m.Address)
	}
	return out
}

// serversText is the servers, a line each.
func serversText(a *response) string {
	var out strings.Builder
	one := a.State.Split == ""
	backups := fmt.Sprintf("--backups=%d", a.State.backups())
	if n := a.State.copies() - 1; n < a.State.backups() {
		backups += fmt.Sprintf(" (%d until there are more servers)", n)
	}
	if one {
		fmt.Fprintf(&out, "%d servers, %s\n", len(a.State.Servers), backups)
	} else {
		fmt.Fprintf(&out, "%d servers, %s, %d groups, %s\n", len(a.State.Servers), keysOptions(a.State.Split), len(a.State.Groups), backups)
	}
	groups := func(is func(k int, g place) bool) string {
		var ks []string
		for i, g := range a.State.Groups {
			if is(i, g) {
				ks = append(ks, strconv.Itoa(i+1))
			}
		}
		if ks == nil {
			return "-"
		}
		return strings.Join(ks, ",")
	}
	for _, m := range a.State.Servers {
		how := ""
		if slices.Contains(a.Away, m.Address) {
			how = "  away"
			if t := a.Since[m.Address]; t != 0 {
				how += " since " + time.Unix(t, 0).Format("15:04:05")
			}
		}
		if m.Rests != "" {
			how += "  leads nothing until it is started again"
		}
		if m.Leaving {
			how += "  leaving"
		}
		if one {
			does := "  has no copy"
			switch c := servedBy(a.State.Groups[0].Copies, m.Address); {
			case a.Leads[0] == m.Address:
				does = "  leads"
			case a.Leads[0] == "" && a.State.Groups[0].Copies[0].Server == m.Address:
				does = "  led"
			case c != nil && c.Keeps:
				does = "  keeps the journal"
			case c != nil:
				does = "  backs up"
			}
			fmt.Fprintf(&out, "%s%s%s\n", m.Address, does, how)
			continue
		}
		fmt.Fprintf(&out, "%s  leads %s  backs up %s  keeps the journal of %s%s\n", m.Address,
			groups(func(k int, _ place) bool { return a.Leads[k] == m.Address }),
			groups(func(k int, g place) bool {
				c := servedBy(g.Copies, m.Address)
				return c != nil && !c.Keeps && a.Leads[k] != m.Address && !(a.Leads[k] == "" && g.Copies[0].Server == m.Address)
			}),
			groups(func(_ int, g place) bool {
				c := servedBy(g.Copies, m.Address)
				return c != nil && c.Keeps
			}), how)
	}
	var moving []string
	for i, g := range a.State.Groups {
		if !g.Settled {
			moving = append(moving, strconv.Itoa(i+1))
		}
	}
	if moving != nil && one {
		fmt.Fprintln(&out, "a copy is on the way to another server")
	} else if moving != nil {
		fmt.Fprintf(&out, "on the way to other servers: groups %s\n", strings.Join(moving, ","))
	}
	var waits, behind, fewer []string
	for i, g := range a.State.Groups {
		if a.Leads[i] == "" && g.Founded {
			waits = append(waits, strconv.Itoa(i+1))
		}
		if len(g.Copies) > 2 && slices.ContainsFunc(g.Copies, func(c copyAt) bool { return slices.Contains(a.Away, c.Server) }) {
			fewer = append(fewer, strconv.Itoa(i+1))
		}
		if g.Behind {
			behind = append(behind, strconv.Itoa(i+1))
		}
	}
	if waits != nil && one {
		fmt.Fprintln(&out, "no server leads: if the one that did doesn't come back, --failover has its backup lead")
	} else if waits != nil {
		fmt.Fprintf(&out, "no server leads groups %s: if the one that did doesn't come back, --failover has their backups lead\n", strings.Join(waits, ","))
	}
	for _, d := range a.State.Divisions {
		if d.Done && d.Only != "" {
			fmt.Fprintf(&out, "group %d has half of what group %d had of %s\n", d.New, d.Of, d.Only)
		} else if d.Done {
			fmt.Fprintf(&out, "group %d has half of what was group %d's\n", d.New, d.Of)
		} else {
			fmt.Fprintf(&out, "group %d is being divided: group %d gets half of %s\n", d.Of, d.New, cmp.Or(d.Only, "it"))
		}
	}
	if behind != nil && one {
		fmt.Fprintln(&out, "the backup is away or behind")
	} else if behind != nil {
		fmt.Fprintf(&out, "the backup is away or behind: groups %s\n", strings.Join(behind, ","))
	}
	if fewer != nil {
		what := "one of its backups is away"
		if !one {
			what = "one of the servers is away of groups " + strings.Join(fewer, ",")
		}
		others := 0
		for _, m := range a.State.Servers {
			if !m.Leaving && !slices.Contains(a.Away, m.Address) {
				others++
			}
		}
		switch after := a.State.replaceAfter(); {
		case after == 0:
			fmt.Fprintf(&out, "%s, and --replace-after=off: nothing takes its place\n", what)
		case others < len(a.State.Groups[0].Copies):
			fmt.Fprintf(&out, "%s: if another fails too, they stop. A server that joins would take its place\n", what)
		default:
			fmt.Fprintf(&out, "%s: another takes its place %s after it went away\n", what, replaceText(after))
		}
	}
	return out.String()
}
