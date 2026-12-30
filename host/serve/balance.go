// Moving work to the servers that have room (EXTENSIONS.md, "Moving work by
// itself"; design/balance.md, "The job").
//
// The server that keeps the list of servers (cluster.go) does it, by two rules:
//
// Once a night, in the hour that had the fewest events of the week, it makes one change. If a group's
// program is too busy in bursts for its one core, that group is divided (divide.go). Otherwise it
// changes who does what for one group, if that makes the busiest server at least a tenth less busy
// in bursts, for its cores. It goes by what all the servers noted (load.go),
// two days of it at least. A day later it looks if the clients wait longer than before, and
// if they do, it takes the change back (a division stays), and doesn't try that again for four weeks.
//
// When a server's disk or memory is low (room.go), it moves something away from
// there at once.
//
// Nothing is moved while a group is on its way, or a server is away. How a
// change is made is placing.go's.
package main

import (
	"cmp"
	"errors"
	"fmt"
	"maps"
	"math"
	"os"
	"slices"
	"strings"
	"time"
)

const (
	// lessBusy is what a change has to leave of how busy the busiest server is
	lessBusy = 0.9
	// idleEnough: a server that is less busy than that needs no help
	idleEnough = 0.2
	// tooBusy is how busy a group is in bursts that is to be divided
	tooBusy = 0.6
	// namedKey is the part of a group's requests that a key has for which a division says which half it goes to
	namedKey = 0.05
	// oneKey: a division helps nothing if one half would have more than that
	oneKey = 0.9
	// measuredFor is how many minutes there have to be before the first change
	measuredFor = 48 * 60
	// barredFor is how long a change that was taken back isn't tried again
	barredFor = 28 * 24 * time.Hour
	// keptMoves is how many changes are remembered at most
	keptMoves = 60
)

// move is a change that was made.
type move struct {
	At    int64  `json:"at"` // in seconds since 1970
	Group int    `json:"group"`
	Kind  string `json:"kind"` // of these:
	From  string `json:"from"`
	To    string `json:"to"`
	What  string `json:"what"`           // for people
	For   string `json:"for,omitempty"`  // "disk" or "memory", or "": the load
	Then  string `json:"then,omitempty"` // what came of it
	Back  bool   `json:"back,omitempty"` // it was taken back
}

const (
	swapLead = "lead" // From leads, and To, the full backup, does from then on; and the other way round
	swapFull = "full" // From runs the program, and To only keeps the journal; and the other way round
	giveAway = "give" // To, which has nothing of the group, gets what From has
	inHalves = "half" // the group is divided (From and To are "")
)

// rearranged is where a group's copies are after a change, or false: that can't be done.
// first is what the servers are to do first, if it takes two steps (places.next does the second).
func rearranged(pl place, kind, from, to string, at int) (first, last []copyAt, ok bool) {
	i := slices.IndexFunc(pl.Copies, func(c copyAt) bool { return c.Server == from })
	j := slices.IndexFunc(pl.Copies, func(c copyAt) bool { return c.Server == to })
	if i < 0 || from == to {
		return nil, nil, false
	}
	last = slices.Clone(pl.Copies)
	switch kind {
	case swapLead:
		if i != 0 || j < 0 || last[j].Keeps || pl.Behind {
			return nil, nil, false
		}
		last[0], last[j] = last[j], last[0]
		return last, last, true
	case swapFull:
		if last[i].Keeps || j < 0 || !last[j].Keeps {
			return nil, nil, false
		}
		// (three run the program for a while; the third is the one that is to stop)
		of := slices.DeleteFunc(slices.Clone(pl.Copies), func(c copyAt) bool { return c.Server == from || c.Server == to })
		runs, keeps := pl.Copies[j], pl.Copies[i]
		runs.Keeps = false
		first = slices.Insert(of, 1, runs, keeps)
		last = slices.Clone(first)
		last[2].Keeps = true
		return first, last, true
	case giveAway:
		if j >= 0 {
			return nil, nil, false
		}
		last[i] = copyAt{Server: to, Keeps: last[i].Keeps, Since: at}
		return last, last, true
	}
	return nil, nil, false
}

// roomSaid is what a server says of its room, in bytes.
type roomSaid struct {
	Disk      int64 `json:"disk"` // that is free; -1: unknown
	DiskLow   int64 `json:"disk_low"`
	Memory    int64 `json:"memory"`
	MemoryLow int64 `json:"memory_low"` // under that it is low
	DiskIs    level `json:"disk_is,omitempty"`
	MemoryIs  level `json:"memory_is,omitempty"`
}

func (r *roomSaid) low() bool { return r != nil && (r.DiskIs != roomOK || r.MemoryIs != roomOK) }

// takes says whether that much more fits, so that `times` of what is low stays.
func (r *roomSaid) takes(disk, memory, times int64) bool {
	return r == nil || (r.Disk < 0 || r.Disk-disk >= times*r.DiskLow) && (r.Memory < 0 || r.Memory-memory >= times*r.MemoryLow)
}

// balancer is what is known when a change is chosen.
type balancer struct {
	s       *clusterState
	servers []string // those that stay
	cores   []float64
	rooms   map[string]*roomSaid
	now     time.Time

	// by minute, from `from` on: thousandths of a core
	from  int64
	days  int                // that the minutes are of
	other [][]float64        // by server: what isn't raisinserve's
	busy  [][]float64        // by group: what its leader takes (of a time before it was divided: a guess)
	back  []float64          // by group: a full backup's part of that
	reads map[[2]int]float64 // by group and server: how much of a core the pages take, on average
	seen  int                // minutes that something is known of
	perMs float64            // what the servers' processes take for each that the programs do

	noted             []loadOf // the last week's
	disk, runs, keeps []int64  // by group, in bytes: files, memory where the program runs, and where it doesn't
}

// keeping is what a copy that only keeps the journal costs, of what the leader does.
const keeping = 0.1

// newBalancer adds up what the servers noted. lines: of each of s.stay().
func newBalancer(s *clusterState, from []loadOf, rooms map[string]*roomSaid, now time.Time) *balancer {
	b := &balancer{s: s, servers: s.stay(), rooms: rooms, now: now, reads: map[[2]int]float64{}}
	from = asDivided(lastWeek(from, now), s.done())
	b.noted = from
	groups, servers := loadSum(from)
	first, last := int64(math.MaxInt64), int64(0)
	seen := map[int64]bool{}
	for _, l := range servers {
		for t := range l.own {
			first, last, seen[t] = min(first, t), max(last, t), true
		}
	}
	b.seen = len(seen)
	if b.seen > 0 {
		b.from = first - first%(24*60)
		b.days = int(last/(24*60)-first/(24*60)) + 1
	}
	fill := func(by map[int64]int, times float64) []float64 {
		v := make([]float64, b.days*24*60)
		for t, n := range by {
			if i := t - b.from; i >= 0 && i < int64(len(v)) {
				v[i] = float64(n) * times
			}
		}
		return v
	}
	var own, known float64
	for _, name := range b.servers {
		l := &serverLoad{}
		if i := slices.IndexFunc(servers, func(l *serverLoad) bool { return l.name == name }); i >= 0 {
			l = servers[i]
		}
		b.cores = append(b.cores, float64(max(1, cmp.Or(s.member(name).Cores, l.cores))))
		b.other = append(b.other, fill(l.other, 1))
		for _, n := range l.own {
			own += float64(n)
		}
	}
	backs := make([]float64, len(s.Groups))
	b.disk, b.runs, b.keeps = make([]int64, len(s.Groups)), make([]int64, len(s.Groups)), make([]int64, len(s.Groups))
	for _, of := range from {
		at := slices.Index(b.servers, of.server)
		for _, n := range of.lines {
			if n.Group < 1 || n.Group > len(s.Groups) || n.As == "asked" {
				continue
			}
			k := n.Group - 1
			for _, v := range n.Busy {
				known += float64(v) / 60
				if n.As == "backs" {
					backs[k] += float64(v) / 60
				}
			}
			for _, v := range n.Reads {
				known += float64(v) / 60
				if at >= 0 && b.seen > 0 {
					b.reads[[2]int{k, at}] += float64(v) / 60 / float64(b.seen)
				}
			}
			if now.Unix()-n.T < 24*3600 {
				b.disk[k] = max(b.disk[k], n.Disk<<20)
				if c := servedBy(s.Groups[k].Copies, of.server); c != nil && !c.Keeps {
					b.runs[k] = max(b.runs[k], n.Memory<<20)
				} else if c != nil {
					b.keeps[k] = max(b.keeps[k], n.Memory<<20)
				}
			}
		}
	}
	b.perMs = 1
	if known > 0 {
		b.perMs = min(max(own/known, 1), 4)
	}
	for k := range s.Groups {
		g := groups[k+1]
		if g == nil {
			g = &groupLoad{}
		}
		v := fill(g.busy, 1.0/60)
		sum := 0.0
		for _, n := range v {
			sum += n
		}
		b.busy = append(b.busy, v)
		part := 0.9
		if sum > 0 && backs[k] > 0 {
			part = min(max(backs[k]/sum, 0.3), 1.2)
		}
		b.back = append(b.back, part)
		if b.keeps[k] == 0 || b.keeps[k] > b.runs[k] {
			b.keeps[k] = min(b.runs[k], 50<<20)
		}
	}
	return b
}

// asDivided is what was noted as if each group had been divided all along: of what was before, each half is
// taken to have done half.
func asDivided(from []loadOf, divs []division) []loadOf {
	half := func(v []int) (a, b []int) {
		for _, n := range v {
			a, b = append(a, n-n/2), append(b, n/2)
		}
		return a, b
	}
	for _, d := range divs {
		for i, of := range from {
			lines := slices.Clone(of.lines)
			for j, n := range of.lines {
				if n.Group == d.Of && n.T < d.When && n.As != "asked" {
					other := loadLine{T: n.T, Group: d.New, As: n.As, Memory: n.Memory, Disk: n.Disk}
					lines[j].Busy, other.Busy = half(n.Busy)
					lines[j].Reads, other.Reads = half(n.Reads)
					lines = append(lines, other)
				}
			}
			from[i].lines = lines
		}
	}
	return from
}

// inBurstsAt is how busy the i-th server is in bursts, for its cores, if the groups' copies are at `at`: the
// average of its busiest 1% of the minutes. What came on one day alone doesn't count.
func (b *balancer) inBurstsAt(i int, at []place) float64 {
	v := make([]float64, b.days*24*60)
	pages := 0.0
	for k, pl := range at {
		j := slices.IndexFunc(pl.Copies, func(c copyAt) bool { return c.Server == b.servers[i] })
		if j < 0 {
			continue
		}
		part := 1.0
		if pl.Copies[j].Keeps {
			part = keeping
		} else {
			if j > 0 {
				part = b.back[k]
			}
			// (the pages that a server showed go with the program that it runs)
			pages += b.reads[[2]int{k, i}]
			for h, name := range b.servers {
				if c := servedBy(pl.Copies, name); h != i && b.reads[[2]int{k, h}] > 0 && (c == nil || c.Keeps) {
					pages += b.reads[[2]int{k, h}] / float64(b.running(pl))
				}
			}
		}
		for m, n := range b.busy[k] {
			v[m] += part * n
		}
	}
	for m := range v {
		v[m] = b.perMs * (v[m] + pages) / max(b.cores[i]*1000-b.other[i][m], 100)
	}
	return burstsOf(v)
}

// running is how many of a group's copies run the program.
func (b *balancer) running(pl place) int {
	n := 0
	for _, c := range pl.Copies {
		if !c.Keeps {
			n++
		}
	}
	return max(n, 1)
}

// burstsOf is the average of the busiest 1% of the minutes, without the day on which they were
// the busiest, if there are several.
func burstsOf(v []float64) float64 {
	const day = 24 * 60
	days := len(v) / day
	if days == 0 {
		return 0
	}
	n := max(1, max(1, days-1)*day/100)
	top := make([][]float64, days)
	for d := range top {
		of := slices.Clone(v[d*day : (d+1)*day])
		slices.Sort(of)
		top[d] = of[max(0, day-n):]
	}
	least := math.Inf(1)
	for without := range top {
		var all []float64
		for d, of := range top {
			if d != without || days == 1 {
				all = append(all, of...)
			}
		}
		slices.Sort(all)
		sum := 0.0
		for _, x := range all[len(all)-n:] {
			sum += x
		}
		least = min(least, sum/float64(n))
	}
	return least
}

// proposed is a change that might be made.
type proposed struct {
	move
	first []copyAt
	after []float64 // how busy each server would be in bursts
}

// all is every change that can be made, the cheapest first.
func (b *balancer) all() []proposed {
	var out []proposed
	for _, kind := range []string{swapLead, swapFull, giveAway} {
		for k, pl := range b.s.Groups {
			for _, from := range pl.Copies {
				for _, to := range b.servers {
					first, last, ok := rearranged(pl, kind, from.Server, to, b.s.Version+1)
					if !ok || !slices.Contains(b.servers, from.Server) || b.s.member(last[0].Server).Rests != "" {
						continue
					}
					out = append(out, proposed{move: move{At: b.now.Unix(), Group: k + 1, Kind: kind, From: from.Server, To: to}, first: first})
				}
			}
		}
	}
	return out
}

// needs is what a change takes of the server that gets the work, in bytes.
func (b *balancer) needs(p proposed) (disk, memory int64) {
	k := p.Group - 1
	runs := !servedBy(b.s.Groups[k].Copies, p.From).Keeps
	switch {
	case p.Kind == swapFull:
		return 0, b.runs[k] - b.keeps[k]
	case p.Kind == giveAway && runs:
		return b.disk[k], b.runs[k]
	case p.Kind == giveAway:
		return b.disk[k], b.keeps[k]
	}
	return 0, 0
}

// barred says whether a change was tried within four weeks and taken back.
func (b *balancer) barred(p proposed) bool {
	return slices.ContainsFunc(b.s.Moves, func(m move) bool {
		return m.Back && m.Group == p.Group && m.Kind == p.Kind && m.From == p.From && m.To == p.To && b.now.Sub(time.Unix(m.At, 0)) < barredFor
	})
}

// is is how busy each server is in bursts with the groups as they are.
func (b *balancer) is() []float64 {
	var out []float64
	for i := range b.servers {
		out = append(out, b.inBurstsAt(i, b.s.Groups))
	}
	return out
}

// byHalves is the division of the busiest group that is too busy, or nil and why there is none.
func (b *balancer) byHalves() (*division, string) {
	s := b.s
	if s.Split == "" {
		return nil, "the servers have no --independent-by"
	}
	if b.seen < measuredFor {
		return nil, fmt.Sprintf("it needs two days of measurements, and has %d hours", b.seen/60)
	}
	since := make([]int64, len(s.Groups)) // each group is as it is since then
	for _, d := range s.done() {
		since[d.Of-1], since[d.New-1] = d.When, d.When
	}
	is := make([]float64, len(s.Groups))
	most := -1
	for k, busy := range b.busy {
		of := slices.Clone(busy)
		if b.now.Unix()-since[k] < measuredFor*60 {
			continue // (too little is known of what it is now)
		}
		for m := range of[:min(max(0, since[k]/60-b.from+59), int64(len(of)))] {
			of[m] = 0
		}
		if is[k] = burstsOf(of) / 1000; most < 0 || is[k] > is[most] {
			most = k
		}
	}
	if most < 0 || is[most] <= tooBusy {
		return nil, fmt.Sprintf("no group is over %.0f%% busy in bursts", 100*tooBusy)
	}
	k := most + 1
	busy := fmt.Sprintf("group %d is %.0f%% busy in bursts", k, 100*is[most])
	// (half of it needs a core that is free enough in bursts: groups that do little are in nobody's way)
	free := 0.0
	for i, at := range b.is() {
		free = max(free, (1-at)*b.cores[i])
	}
	if free < is[most]/2 {
		return nil, busy + ", and no server has a core free for half of it"
	}
	// (each server gets another copy, unless there are more servers than copies)
	copies, room, runs := s.copies(), 0, 0
	for _, name := range b.servers {
		if r := b.rooms[name]; r.takes(b.disk[most], b.keeps[most], 1) && !r.low() {
			room++
			if r.takes(b.disk[most], b.runs[most], 1) {
				runs++
			}
		}
	}
	if room < copies || runs < min(copies, 2) {
		return nil, busy + ", and the servers' disks or memory have no room for another"
	}
	// what was asked of each group since then
	keys, data := map[string]int{}, make([]map[string]int, len(s.Groups))
	named, ofData := 0, 0
	for _, of := range b.noted {
		for _, n := range of.lines {
			if n.As != "asked" || n.Group < 1 || n.Group > len(s.Groups) || n.T < since[n.Group-1] {
				continue
			}
			for _, v := range n.Data {
				if data[n.Group-1] == nil {
					data[n.Group-1] = map[string]int{}
				}
				data[n.Group-1][v.Value] += v.N
			}
			if n.Group == k {
				for _, v := range n.Keys {
					keys[v.Value] += v.N
				}
				named, ofData = named+n.Of, ofData+n.OfData
			}
		}
	}
	d, err := s.mayDivide(k, nil)
	if err != nil {
		return nil, err.Error()
	}
	// The busiest keys go where there is less yet. The others go by a bit of their hash: half, about.
	names := slices.SortedFunc(maps.Keys(keys), func(a, b string) int { return cmp.Or(keys[b]-keys[a], strings.Compare(a, b)) })
	goes, stays, rest := 0, 0, named
	for _, v := range names {
		n := min(keys[v], rest)
		if float64(n) < namedKey*float64(named) || strings.HasSuffix(v, "...") { // (a long one is cut short)
			continue
		}
		rest -= n
		if goes < stays {
			goes, d.Goes = goes+n, append(d.Goes, v)
		} else {
			stays, d.Stays = stays+n, append(d.Stays, v)
		}
	}
	if named > 0 && float64(max(goes, stays))+float64(rest)/2 > oneKey*float64(named) {
		return nil, fmt.Sprintf("%s, and %s is nearly all of it: one key can't be divided", busy, names[0])
	}
	d.What = fmt.Sprintf("group %d is divided, as it is %.0f%% busy in bursts: group %d gets half of it", k, 100*is[most], d.New)
	// If it is one value of the related key, and all groups that have that are too busy, one more group gets that alone.
	if rt, err := routesFor(s.Split, nil); err == nil && rt.spreading() {
		for v, n := range data[most] {
			if 2*n <= ofData || strings.HasSuffix(v, "...") {
				continue
			}
			all := true
			for i := range s.Groups {
				all = all && (data[i][v] == 0 || is[i] > tooBusy)
			}
			if all {
				d.Only, d.Goes, d.Stays = v, nil, nil
				d.What = fmt.Sprintf("%s is in one more group, as all that have it are over %.0f%% busy in bursts: group %d gets half of what group %d has of it", v, 100*tooBusy, d.New, k)
			}
		}
	}
	return d, ""
}

// anyTooBusy says whether a group is too busy, divided lately or not.
func (b *balancer) anyTooBusy() bool {
	return slices.ContainsFunc(b.busy, func(v []float64) bool { return burstsOf(v) > 1000*tooBusy })
}

// byLoad is the change that makes the busiest server less busy, or nil and why there is none.
func (b *balancer) byLoad() (*proposed, string) {
	if len(b.servers) < 2 {
		return nil, "there is one server"
	}
	if b.seen < measuredFor {
		return nil, fmt.Sprintf("it needs two days of measurements, and has %d hours", b.seen/60)
	}
	is := b.is()
	most := slices.Max(is)
	if most < idleEnough {
		return nil, fmt.Sprintf("no server is over %.0f%% busy in bursts", 100*idleEnough)
	}
	var best *proposed
	for _, p := range b.all() {
		if best != nil && p.Kind != best.Kind {
			break // (a cheaper one will do)
		}
		from, to := slices.Index(b.servers, p.From), slices.Index(b.servers, p.To)
		if is[from] < 0.95*most && is[to] < 0.95*most || b.barred(p) {
			continue
		}
		if disk, memory := b.needs(p); !b.rooms[p.To].takes(disk, memory, 1) || (disk > 0 || memory > 0) && b.rooms[p.To].low() {
			continue
		}
		at := slices.Clone(b.s.Groups)
		_, at[p.Group-1].Copies, _ = rearranged(at[p.Group-1], p.Kind, p.From, p.To, 0)
		p.after = slices.Clone(is)
		helps, harms := false, false
		for _, pl := range at[p.Group-1].Copies {
			j := slices.Index(b.servers, pl.Server)
			if j >= 0 {
				p.after[j] = b.inBurstsAt(j, at)
			}
		}
		p.after[from] = b.inBurstsAt(from, at)
		for i := range is {
			helps = helps || is[i] >= 0.95*most && p.after[i] <= lessBusy*is[i]
			harms = harms || p.after[i] > is[i]*1.001 && p.after[i] > lessBusy*most
		}
		if !helps || harms {
			continue
		}
		if best == nil || slices.Max(p.after) < slices.Max(best.after)-1e-9 ||
			slices.Max(p.after) < slices.Max(best.after)+1e-9 && squares(p.after) < squares(best.after) {
			best = &p
		}
	}
	if best == nil {
		return nil, "none that there is room for would make the busiest server a tenth less busy"
	}
	i := -1
	for j, v := range is {
		if v >= 0.95*most && best.after[j] <= lessBusy*v && (i < 0 || v > is[i]) {
			i = j
		}
	}
	best.What = fmt.Sprintf("%s, so that %s is %.0f%% busy in bursts, not %.0f%%", b.text(best.move), b.servers[i], 100*best.after[i], 100*is[i])
	return best, ""
}

func squares(v []float64) (n float64) {
	for _, x := range v {
		n += x * x
	}
	return n
}

// text is a change for people.
func (b *balancer) text(m move) string {
	pl := b.s.Groups[m.Group-1]
	name := groupName(b.s, m.Group)
	switch m.Kind {
	case swapLead:
		return fmt.Sprintf("%s: %s leads, and %s is its full backup", name, m.To, m.From)
	case swapFull:
		does := "is its full backup"
		if pl.Copies[0].Server == m.From {
			does = "runs its program too"
		}
		return fmt.Sprintf("%s: %s %s, and %s keeps only the journal", name, m.To, does, m.From)
	}
	what := "the lead"
	switch i := slices.IndexFunc(pl.Copies, func(c copyAt) bool { return c.Server == m.From }); {
	case i > 0 && pl.Copies[i].Keeps:
		what = "the journal backup"
	case i > 0:
		what = "the full backup"
	}
	return fmt.Sprintf("%s: %s goes from %s to %s", name, what, m.From, m.To)
}

// groupName is the k-th group, for people.
func groupName(s *clusterState, k int) string {
	if s.Split == "" {
		return "the program"
	}
	return fmt.Sprintf("group %d", k)
}

// forRoom is the change that gives a server more room whose disk or memory is low, or nil, and
// what to say of a server for which there is none.
func (b *balancer) forRoom() (*proposed, string) {
	why := ""
	for _, name := range b.servers {
		r := b.rooms[name]
		if !r.low() {
			continue
		}
		what, free, low := "disk", r.Disk, r.DiskLow
		if r.DiskIs < r.MemoryIs {
			what, free, low = "memory", r.Memory, r.MemoryLow
		}
		var best *proposed
		var bestFrees int64
		for _, p := range b.all() {
			if p.From != name || p.Kind == swapLead || b.rooms[p.To].low() ||
				what == "memory" && servedBy(b.s.Groups[p.Group-1].Copies, name).Keeps { // (that has hardly any)
				continue
			}
			disk, memory := b.needs(p)
			frees := memory
			if what == "disk" {
				frees = disk
			}
			// (one that was low itself gets nothing until it has twice the room; and what frees hardly
			// any of what is missing isn't worth the way)
			times := int64(1)
			if slices.ContainsFunc(b.s.Moves, func(m move) bool {
				return m.For != "" && m.From == p.To && b.now.Unix()-m.At < 7*24*3600
			}) {
				times = 2
			}
			if frees <= (low-free)/10 || !b.rooms[p.To].takes(disk, memory, times) {
				continue
			}
			// (the first that is enough, or else the one that frees the most; the disk: that first)
			enough := what == "memory" && best != nil && free+bestFrees >= low
			if best == nil || !enough && frees > bestFrees {
				best, bestFrees = &p, frees
			}
		}
		if best != nil {
			best.For = what
			best.What = fmt.Sprintf("%s, as the %s of %s is low (%s free)", b.text(best.move), what, name, mb(free))
			return best, ""
		}
		why = fmt.Sprintf("the %s of %s is low (%s free), and nothing that can move to another server would help much: make room there, or add a server", what, name, mb(free))
	}
	return nil, why
}

// judge looks at what came of the last change that was made for the load, once it is a day old: whether to
// take it back, and what to say of it; or "": nothing yet.
func (b *balancer) judge(from []loadOf) (i int, back bool, then string) {
	i = len(b.s.Moves) - 1
	for i >= 0 && (b.s.Moves[i].For != "" || b.s.Moves[i].Kind == inHalves && b.s.pending() != nil) {
		i--
	}
	if i < 0 || b.s.Moves[i].Then != "" || b.now.Unix()-b.s.Moves[i].At < 23*3600 {
		return i, false, ""
	}
	at := b.s.Moves[i].At
	at += 3600 - at%3600 // (the hours after that)
	const day = 24 * 3600
	waits := func(since int64) (steps [waitSteps + 1]int, events int) {
		for _, of := range from {
			for _, n := range of.lines {
				if n.T < since || n.T >= since+day {
					continue
				}
				if n.As == "asked" {
					for s, v := range n.Waits {
						if s <= waitSteps {
							steps[s] += v
						}
					}
				} else if n.As == "leads" {
					for _, v := range n.Events {
						events += v
					}
				}
			}
		}
		return steps, events
	}
	of99 := func(steps [waitSteps + 1]int) time.Duration {
		total, sum := 0, 0
		for _, v := range steps {
			total += v
		}
		for s, v := range steps {
			if sum += v; total >= 100 && float64(sum) >= 0.99*float64(total) {
				return stepWait(s)
			}
		}
		return 0
	}
	since, events := waits(at)
	before, was := waits(at - 7*day)
	if of99(before) == 0 {
		before, was = waits(at - day - 3600) // (the day before, then)
	}
	is, wasFor := of99(since), of99(before)
	if is == 0 || wasFor == 0 {
		return i, false, "too few requests came to tell what it did"
	}
	then = fmt.Sprintf("99%% of the clients waited %s at most in the day after it, and %s before", duration(is), duration(wasFor))
	return i, b.s.Moves[i].Kind != inHalves && float64(is) > 1.2*float64(wasFor) && float64(events) <= 1.1*float64(was), then
}

// quietest is the hour of the day (UTC) that had the fewest events, with those beside it.
func quietest(from []loadOf) int {
	var by [24]int
	for _, of := range from {
		for _, n := range of.lines {
			if n.As == "leads" {
				for _, v := range n.Events {
					by[n.T/3600%24] += v
				}
			}
		}
	}
	best, least := 0, math.MaxInt
	for h := range by {
		if n := 4*by[h] + by[(h+1)%24] + by[(h+23)%24]; n < least {
			best, least = h, n
		}
	}
	return best
}

// ---- in the server that keeps the list

// loads is what all the servers noted, and the room that they have.
func (c *cluster) loads(s *clusterState) ([]loadOf, error) {
	var out []loadOf
	for _, name := range s.stay() {
		if name == c.name {
			out = append(out, loadOf{name, c.noted()})
			continue
		}
		a, err := askOther(c.net, name, request{Op: "load"})
		if err != nil {
			return nil, fmt.Errorf("%s can't be asked: %w", name, err)
		}
		out = append(out, loadOf{name, a.Load})
	}
	return out, nil
}

// rooms is the room that each server says it has.
func (c *cluster) rooms() map[string]*roomSaid {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := map[string]*roomSaid{}
	for name, o := range c.others {
		if o.hello.Room != nil {
			out[name] = o.hello.Room
		}
	}
	if r := c.room.says(); r != nil {
		out[c.name] = r
	}
	return out
}

// quiet says why nothing can be moved now, or "".
func (c *cluster) quiet(s *clusterState) string {
	alive := c.alive()
	for _, name := range s.stay() {
		if !alive[name] {
			return name + " is away"
		}
	}
	if d := s.pending(); d != nil {
		return fmt.Sprintf("group %d is being divided", d.Of)
	}
	if s.Evening || len(s.stay()) < len(s.Servers) || slices.ContainsFunc(s.Groups, func(p place) bool {
		return !p.Settled || len(p.Copies) != s.copies() || len(p.Copies) > 1 && p.Copies[1].Keeps || len(p.Copies) > 2 && !p.Copies[2].Keeps
	}) {
		return "groups are being moved"
	}
	return ""
}

// makes has the servers make a change, if they are still as they were.
func (c *cluster) makes(b *balancer, p *proposed) error {
	err := c.change(func(s *clusterState) (bool, error) {
		if len(s.Groups) != len(b.s.Groups) || s.Groups[p.Group-1].At != b.s.Groups[p.Group-1].At || c.quiet(s) != "" {
			return false, errors.New("the servers changed meanwhile")
		}
		first, _, ok := rearranged(s.Groups[p.Group-1], p.Kind, p.From, p.To, s.Version)
		if !ok {
			return false, errors.New("the servers changed meanwhile")
		}
		(&places{all: s.Groups, at: s.Version}).place(p.Group-1, first)
		s.Moves = append(s.Moves, p.move)
		s.Moves = s.Moves[max(0, len(s.Moves)-keptMoves):]
		return true, nil
	})
	if err == nil {
		say("servers: %s", p.What)
	}
	return err
}

// tonight makes the night's change, or takes the last one back, and says so.
func (c *cluster) tonight(s *clusterState, from []loadOf) (string, error) {
	b := newBalancer(s, from, c.rooms(), time.Now())
	i, back, then := b.judge(from)
	if then != "" {
		var undo *proposed
		if back {
			// (the change the other way round)
			m := s.Moves[i]
			m.From, m.To, m.At, m.For, m.Then = m.To, m.From, b.now.Unix(), "", "-"
			if _, _, ok := rearranged(s.Groups[m.Group-1], m.Kind, m.From, m.To, 0); ok && s.member(m.To) != nil {
				m.What, m.Back = "taken back: "+b.text(m), false
				undo = &proposed{move: m}
			}
		}
		if err := c.change(func(now *clusterState) (bool, error) {
			if j := slices.IndexFunc(now.Moves, func(m move) bool { return m.At == s.Moves[i].At && m.Group == s.Moves[i].Group }); j >= 0 {
				now.Moves[j].Then, now.Moves[j].Back = then, undo != nil
			}
			return true, nil
		}); err != nil {
			return "", err
		}
		if undo != nil {
			return undo.What, c.makes(b, undo)
		}
	}
	no := ""
	if d, why := b.byHalves(); d != nil {
		_, err := c.divide(request{Group: d.Of, Halves: &d.split, Why: d.What})
		if err == nil {
			return d.What, nil
		}
		// (what is in the program's way is there each night: something else may help meanwhile)
		no = err.Error()
		say("servers: %s", no)
		if err := c.change(func(now *clusterState) (bool, error) { now.Undivided = no; return now.pending() == nil, nil }); err != nil {
			return "", err
		}
	} else if b.anyTooBusy() {
		no = why
	}
	p, why := b.byLoad()
	if p == nil {
		if no != "" {
			why = no + "; " + why
		}
		return "nothing is moved: " + why, nil
	}
	return p.What, c.makes(b, p)
}

// balances does all that, for as long as the server runs.
func (c *cluster) balances() {
	lowSince := map[string]time.Time{}
	var said, looked time.Time
	every := 10 * time.Second
	if d, err := time.ParseDuration(os.Getenv("RAISINSERVE_ROOM_EVERY")); err == nil && d > 0 {
		every = d
	}
	for ; ; time.Sleep(every) {
		s, _ := c.now()
		if s == nil || c.leader() != c.name || s.Balance == "off" || len(s.stay()) < 2 && s.Split == "" || c.quiet(s) != "" {
			clear(lowSince)
			continue
		}
		rooms := c.rooms()
		some := false
		for _, name := range s.stay() {
			r := rooms[name]
			if !r.low() {
				delete(lowSince, name)
				continue
			}
			if lowSince[name].IsZero() {
				lowSince[name] = time.Now()
			}
			// (what is low for a minute; critical: at once)
			if max(r.DiskIs, r.MemoryIs) == roomCritical || time.Since(lowSince[name]) >= 6*every {
				some = true
			}
		}
		if some && len(s.stay()) > 1 && time.Since(said) > time.Hour {
			from, err := c.loads(s)
			if err != nil {
				c.rarely("servers: %v", err)
				continue
			}
			b := newBalancer(s, from, rooms, time.Now())
			if p, why := b.forRoom(); p != nil {
				if err := c.makes(b, p); err != nil {
					c.rarely("servers: %v", err)
				}
				clear(lowSince)
			} else if why != "" {
				say("servers: %s", why)
				said = time.Now()
			}
			continue
		}
		if time.Since(looked) < 20*time.Minute {
			continue
		}
		looked = time.Now()
		if slices.ContainsFunc(s.Moves, func(m move) bool { return m.For == "" && time.Since(time.Unix(m.At, 0)) < 20*time.Hour }) {
			continue // (one a night)
		}
		from, err := c.loads(s)
		if err == nil && quietest(from) == time.Now().UTC().Hour() {
			_, err = c.tonight(s, from)
		}
		if err != nil {
			c.rarely("servers: %v", err)
		}
	}
}

// balanceNow is --balance=now: the night's change, without waiting for the night.
func (c *cluster) balanceNow() (string, error) {
	s, _ := c.now()
	if s.Balance == "off" {
		return "", final{errors.New("the servers have --balance=off")}
	}
	if why := c.quiet(s); why != "" {
		return "", fmt.Errorf("nothing can be moved now: %s", why)
	}
	from, err := c.loads(s)
	if err != nil {
		return "", err
	}
	return c.tonight(s, from)
}

// arrives says whether a group is on its way to this server, or from it.
func (c *cluster) arrives() bool {
	s, _ := c.now()
	return s != nil && slices.ContainsFunc(s.Groups, func(p place) bool {
		return !p.Settled && servedBy(slices.Concat(p.Copies, p.Old), c.name) != nil
	})
}

// clears deletes what is left of groups that went to other servers (clustergroups.go's files), while this one's
// disk is low, once those have all of it and are there. (What --failover had a server give up stays.)
func (g *groups) clears() {
	for ; ; time.Sleep(g.room.every) {
		s := g.state()
		if s == nil || level(g.room.disk.Load()) == roomOK || s.Balance == "off" {
			continue
		}
		alive := g.cluster.alive()
		for k, p := range s.Groups {
			left := g.journalOf(k+1) + ".left"
			if _, err := os.Stat(left); err != nil || !p.Settled || p.Behind || len(p.Copies) != s.copies() ||
				slices.ContainsFunc(p.Copies, func(c copyAt) bool { return !alive[c.Server] }) {
				continue
			}
			if err := os.RemoveAll(left); err != nil {
				say("%s can't be deleted: %v", left, err)
				continue
			}
			say("the disk is low: %s is deleted, which this server had of %s before that went to others", left, groupName(s, k+1))
		}
	}
}

// movesText is what --load says of the changes: those of the last week, and the next one.
func movesText(s *clusterState, from []loadOf, rooms map[string]*roomSaid, now time.Time) string {
	var out strings.Builder
	n := 0
	for _, m := range s.Moves {
		if now.Unix()-m.At > 7*24*3600 {
			continue
		}
		if n++; n == 1 {
			fmt.Fprintf(&out, "\nchanges of the last week:\n")
		}
		fmt.Fprintf(&out, "  %s  %s\n", time.Unix(m.At, 0).Format("Mon 2 Jan 15:04"), m.What)
		if m.Then != "" && m.Then != "-" {
			fmt.Fprintf(&out, "    %s\n", m.Then)
		}
	}
	if len(s.stay()) < 2 && s.Split == "" {
		return out.String()
	}
	b := newBalancer(s, from, rooms, now)
	next := ""
	if s.Balance == "off" {
		next = "none (--balance=off)"
	} else if p, _ := b.forRoom(); p != nil {
		next = p.What
	} else if _, back, then := b.judge(from); then != "" && back {
		next = "the last one is taken back: " + then
	} else if d := s.pending(); d != nil {
		next = fmt.Sprintf("none while group %d is being divided", d.Of)
	} else {
		at := now.UTC().Truncate(24 * time.Hour).Add(time.Duration(quietest(from)) * time.Hour).In(now.Location()).Format("15:04")
		d, no := b.byHalves()
		p, why := b.byLoad()
		switch {
		case d != nil && !strings.HasPrefix(s.Undivided, fmt.Sprintf("group %d ", d.Of)):
			next = fmt.Sprintf("%s (at about %s)", d.What, at)
		case p != nil:
			next = fmt.Sprintf("%s (at about %s)", p.What, at)
		case d == nil && no != why && b.anyTooBusy():
			next = "none: " + no + "; " + why
		default:
			next = "none: " + why
		}
	}
	if s.Undivided != "" {
		fmt.Fprintf(&out, "\n%s\n", s.Undivided)
	}
	fmt.Fprintf(&out, "\nnext change: %s\n", next)
	if b.seen >= measuredFor {
		if is := b.is(); slices.Min(is) > 0.6 {
			fmt.Fprintf(&out, "all servers are over 60%% busy in bursts: one more would help\n")
		}
	}
	return out.String()
}
