// Which server of a cluster (cluster.go) has which copies of the groups.
//
// Each group has as many backups as --backups says, or as there are other servers
// (clusterState.copies), on different servers: one copy leads, one runs the program too, and
// the others only keep the journal. With two backups any one server can fail; with
// one, somebody has to have the backup lead then (failover.go).
//
// When servers come or go, each gets as many as the others, give or take one, or, if they have more
// or fewer cores, as many for each core: of the copies that run the program, then
// of those that lead, then of the keepers. As few copies as possible move for
// it. After that, work moves by what each group does (balance.go).
package main

import (
	"cmp"
	"maps"
	"slices"
)

// places is what the placing works with.
type places struct {
	all     []place
	servers []string        // those that stay, in the order that they came
	alive   map[string]bool // ... and are there
	copies  int             // of each group
	at      int             // the version of the state that this makes
	rests   map[string]bool // those that are to lead nothing
	lost    map[string]bool // those that have been away for so long that others get what they had
	cores   map[string]int  // that each has; 0: not known
	low     map[string]bool // those with too little disk or memory
	evens   bool            // each server is to get its share (or else balance.go moves them)
}

// share is what of the copies a server is to have, against the others: by its cores.
func (p *places) share(s string) int { return max(1, p.cores[s]) }

// gives says whether one server is to give another a copy, by how many each has.
func (p *places) gives(n map[string]int, hi, lo string) bool {
	return n[hi]*p.share(lo) > (n[lo]+1)*p.share(hi)
}

// waits says whether a group has to wait for a server that is lost: the others don't have all
// that it had, or can't agree without it.
func (p *places) waits(pl place) bool {
	there := 0
	some := false
	for _, c := range pl.Copies {
		some = some || p.lost[c.Server]
		if p.alive[c.Server] {
			there++
		}
	}
	if len(pl.Copies) <= 2 {
		return some && !p.alive[pl.Copies[0].Server] // (--failover has the backup lead)
	}
	return some && there*2 <= len(pl.Copies)
}

// count is how many copies each server that stays has, of those that `is` accepts.
func (p *places) count(is func(i int, c copyAt) bool) map[string]int {
	n := map[string]int{}
	for _, s := range p.servers {
		n[s] = 0
	}
	for _, pl := range p.all {
		for i, c := range pl.Copies {
			if _, ok := n[c.Server]; ok && is(i, c) {
				n[c.Server]++
			}
		}
	}
	return n
}

func runs(_ int, c copyAt) bool  { return !c.Keeps }
func leads(i int, _ copyAt) bool { return i == 0 }
func keeps(_ int, c copyAt) bool { return c.Keeps }

// least is the server of those that are there that has the fewest, by n, and isn't in `but`; or "".
func (p *places) least(n map[string]int, but []copyAt) string {
	best := ""
	for _, s := range p.servers {
		if p.alive[s] && servedBy(but, s) == nil && (best == "" || p.low[best] && !p.low[s] ||
			p.low[best] == p.low[s] && (n[s]+1)*p.share(best) < (n[best]+1)*p.share(s)) {
			best = s
		}
	}
	return best
}

// next says where the copies of one group are to be instead, or false: all
// are where they should be, or can't be yet. free: the group may be moved now.
func (p *places) next(free func(k int) bool) (int, []copyAt, bool) {
	mayMove := free
	free = func(k int) bool { return mayMove(k) && !p.waits(p.all[k]) }
	stays := func(c copyAt) bool { return slices.Contains(p.servers, c.Server) }
	run, lead, keep := p.count(runs), p.count(leads), p.count(keeps)
	// a group that has too few or too many, or one on a server that goes
	for k, pl := range p.all {
		goes := slices.ContainsFunc(pl.Copies, func(c copyAt) bool { return !stays(c) })
		if len(pl.Copies) == p.copies && !goes || !free(k) && !(goes && pl.Founded && !pl.Settled) || p.waits(pl) {
			continue
		}
		have := slices.Concat(pl.Copies, pl.Old)
		full := slices.DeleteFunc(slices.Clone(have), func(c copyAt) bool { return c.Keeps || !stays(c) })
		keeper := slices.DeleteFunc(have, func(c copyAt) bool { return !c.Keeps || !stays(c) })
		if p.copies == 1 {
			// (one that has it, if there is one, and is there)
			slices.SortStableFunc(full, func(a, b copyAt) int {
				if p.alive[a.Server] != p.alive[b.Server] {
					if p.alive[a.Server] {
						return -1
					}
					return 1
				}
				return lead[a.Server] - lead[b.Server]
			})
			if len(full) == 0 {
				if s := p.least(run, nil); s != "" {
					full = []copyAt{{Server: s, Since: p.at}}
				} else {
					continue
				}
			}
			return k, full[:1], true
		}
		if p.copies == 2 && len(full) == 1 && len(keeper) > 0 {
			// (it goes on keeping the journal at first: to run the program it has to start again,
			// and if the third server is away, the one that leads needs its vote until that one is out)
			return k, slices.Concat(full, keeper[:1]), true
		}
		full, keeper = full[:min(len(full), 2)], keeper[:min(len(keeper), p.copies-2)]
		for len(full) < 2 {
			s := p.least(run, slices.Concat(full, keeper))
			if s == "" {
				break
			}
			full = append(full, copyAt{Server: s, Since: p.at})
		}
		for len(keeper) < p.copies-2 {
			s := p.least(keep, slices.Concat(full, keeper))
			if s == "" {
				break
			}
			keeper = append(keeper, copyAt{Server: s, Keeps: true, Since: p.at})
		}
		if to := slices.Concat(full, keeper); len(to) == p.copies {
			return k, to, true
		}
	}
	for k, pl := range p.all {
		// (the second step of that)
		if len(pl.Copies) == 2 && pl.Copies[1].Keeps && free(k) {
			to := slices.Clone(pl.Copies)
			to[1].Keeps = false
			return k, to, true
		}
	}
	if len(p.alive) < len(p.servers) {
		return 0, nil, false // (the one that is away may be back soon)
	}
	for k, pl := range p.all {
		// (the second step of rearranged's swapFull: three run the program for a while)
		if len(pl.Copies) > 2 && !pl.Copies[2].Keeps && free(k) {
			to := slices.Clone(pl.Copies)
			to[2].Keeps = true
			return k, to, true
		}
	}
	if !p.evens {
		return 0, nil, false
	}
	// a server that has two more than another gives it one (for as many cores)
	for _, of := range p.uneven(run) {
		hi, lo := of[0], of[1]
		best, kind := -1, 0
		for k, pl := range p.all {
			if i := slices.IndexFunc(pl.Copies, func(c copyAt) bool { return c.Server == hi && !c.Keeps }); i >= 0 && free(k) {
				// (rather one that lo has nothing of; and the backup's than the leader's)
				of := 1
				switch c := servedBy(pl.Copies, lo); {
				case i == 0 && p.rests[lo]:
					continue
				case c == nil && (i == 1 || p.copies == 1):
					of = 4
				case c == nil:
					of = 3
				case !c.Keeps:
					continue
				}
				if of > kind {
					best, kind = k, of
				}
			}
		}
		if best >= 0 {
			how := giveAway
			if kind == 1 {
				how = swapFull
			}
			if to, _, ok := rearranged(p.all[best], how, hi, lo, p.at); ok && (to[0].Server == p.all[best].Copies[0].Server || !p.rests[to[0].Server]) {
				return best, to, true
			}
		}
	}
	if p.copies < 2 {
		return 0, nil, false
	}
	// (the lead goes to the backup, whose server may give another away in turn)
	if k, _, ok := p.towards(lead, free, 0, func(c []copyAt, to string) bool { return c[1].Server == to && !p.rests[to] }); ok {
		to := slices.Clone(p.all[k].Copies)
		to[0], to[1] = to[1], to[0]
		return k, to, true
	}
	for i := 2; i < p.copies; i++ {
		if k, lo, ok := p.towards(keep, free, i, func(c []copyAt, to string) bool { return servedBy(c, to) == nil }); ok {
			to := slices.Clone(p.all[k].Copies)
			to[i] = copyAt{Server: lo, Keeps: true, Since: p.at}
			return k, to, true
		}
	}
	return 0, nil, false
}

// uneven is the pairs of servers of which one is to give the other a copy, the most uneven first.
func (p *places) uneven(n map[string]int) [][2]string {
	var out [][2]string
	for _, lo := range p.servers {
		for _, hi := range p.servers {
			if p.gives(n, hi, lo) && !p.low[lo] {
				out = append(out, [2]string{hi, lo})
			}
		}
	}
	much := func(of [2]string) float64 {
		return float64(n[of[0]])/float64(p.share(of[0])) - float64(n[of[1]]+1)/float64(p.share(of[1]))
	}
	slices.SortStableFunc(out, func(a, b [2]string) int { return cmp.Compare(much(b), much(a)) })
	return out
}

// towards is for a server that has the i-th copy of too few groups, by n: a
// group that can give it that one, and the server. That group's has too many,
// or gets another in turn, from one that does, by the fewest steps.
func (p *places) towards(n map[string]int, free func(k int) bool, i int, can func(copies []copyAt, to string) bool) (int, string, bool) {
	// (the shortest way of all, so that each step makes one shorter)
	group, to, least := 0, "", len(p.servers)+1
	for _, lo := range p.servers {
		steps := map[string]int{lo: 0}
		first := map[string]int{lo: -1} // by server that lo can get one from: the last group on the way
		for next := []string{lo}; len(next) > 0; next = next[1:] {
			for k, pl := range p.all {
				if !free(k) || !can(pl.Copies, next[0]) {
					continue
				}
				from := pl.Copies[i].Server
				if _, seen := first[from]; seen {
					continue
				}
				if first[from] = first[next[0]]; next[0] == lo {
					first[from] = k
				}
				steps[from] = steps[next[0]] + 1
				if p.gives(n, from, lo) && !p.low[lo] && steps[from] < least {
					group, to, least = first[from], lo, steps[from]
				}
				next = append(next, from)
			}
		}
	}
	return group, to, to != ""
}

// free is the groups that may be moved: a few at a time, each when it is
// settled and its servers are there.
func free(all []place, alive map[string]bool, atOnce int) func(k int) bool {
	for _, pl := range all {
		if !pl.Settled && !slices.ContainsFunc(pl.Copies, func(c copyAt) bool { return !alive[c.Server] }) {
			atOnce--
		}
	}
	return func(k int) bool { return atOnce > 0 && all[k].Settled && all[k].Founded }
}

// place puts group k's copies at `to`.
func (p *places) place(k int, to []copyAt) {
	was := p.all[k]
	now := place{At: p.at, Copies: to, Founded: was.Founded, Force: was.Force, Forced: was.Forced}
	// (one backup is behind until the copy that leads finds that it isn't: instep.go)
	now.Behind = now.oneBackup() && (was.Behind || !was.oneBackup())
	for _, c := range slices.Concat(was.Copies, was.Old) {
		if servedBy(to, c.Server) == nil && servedBy(now.Old, c.Server) == nil {
			now.Old = append(now.Old, c)
		}
	}
	// (one that was about to go, and is to stay after all)
	for i, c := range to {
		if old := servedBy(was.Old, c.Server); old != nil {
			to[i].Since = old.Since
		}
	}
	p.all[k] = now
}

func aliveOf(alive map[string]bool, servers []string) map[string]bool {
	out := maps.Clone(alive)
	maps.DeleteFunc(out, func(s string, is bool) bool { return !is || !slices.Contains(servers, s) })
	return out
}
