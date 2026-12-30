package main

import (
	"fmt"
	"math/rand"
	"slices"
	"strings"
	"testing"
	"time"
)

// balances is servers with so many cores, and groups that take so much of one by day in their
// busiest minutes, with what the servers would note.
type balances struct {
	s     *clusterState
	cores []int
	busy  []float64 // of a core
	odd   map[int]float64
	now   time.Time
}

func newBalances(backups int, cores []int, busy ...float64) *balances {
	x := &balances{s: &clusterState{Version: 1, Split: "id", Backups: &backups}, cores: cores, busy: busy, now: time.Unix(1_800_000_000, 0).Truncate(24 * time.Hour).Add(3 * time.Hour)}
	for i := range cores {
		x.s.Servers = append(x.s.Servers, member{Address: fmt.Sprintf("s%d", i), Cores: cores[i]})
	}
	for range busy {
		x.s.Groups = append(x.s.Groups, place{At: 1, Copies: []copyAt{{Server: "s0", Since: 1}}, Founded: true, Settled: true})
	}
	return x
}

// settle places the copies until each is where it is to be.
func (x *balances) settle(t *testing.T, evens bool) {
	for steps := 0; ; steps++ {
		if steps > 1000 {
			t.Fatal("no end")
		}
		x.s.Version++
		p := &places{all: x.s.Groups, servers: x.s.stay(), alive: map[string]bool{}, cores: map[string]int{}, copies: x.s.copies(), at: x.s.Version, evens: evens}
		for _, m := range x.s.Servers {
			p.alive[m.Address], p.cores[m.Address] = true, m.Cores
		}
		k, to, ok := p.next(free(x.s.Groups, p.alive, 2))
		if ok {
			p.place(k, to)
			continue
		}
		some := false
		for i := range x.s.Groups {
			if !x.s.Groups[i].Settled {
				x.s.Groups[i].Settled, x.s.Groups[i].Old, some = true, nil, true
			}
		}
		if !some {
			return
		}
	}
}

// notes is what they note in so many days, of which the minutes from 14:00 on are the busy ones.
func (x *balances) notes(days int) []loadOf {
	var out []loadOf
	for i, m := range x.s.Servers {
		of := loadOf{server: m.Address}
		for h := -24 * days; h < 0; h++ {
			at := x.now.Add(time.Duration(h) * time.Hour)
			times := 0.1
			if at.UTC().Hour() == 14 {
				times = 1
			}
			own := make([]int, 60)
			for k, pl := range x.s.Groups {
				j := slices.IndexFunc(pl.Copies, func(c copyAt) bool { return c.Server == m.Address })
				if j < 0 {
					continue
				}
				n := loadLine{T: at.Unix(), Group: k + 1, As: "backs", Memory: 200, Disk: 1000}
				busy := 60000 * x.busy[k] * times
				if o, ok := x.odd[k]; ok && h/24 == -1 && at.UTC().Hour() == 14 {
					busy = 60000 * o
				}
				switch {
				case j == 0:
					n.As, n.Waits = "leads", nil
				case pl.Copies[j].Keeps:
					busy, n.Memory = 0, 30
				default:
					busy *= 0.9
				}
				for range 60 {
					n.Busy = append(n.Busy, int(busy))
					n.Events = append(n.Events, int(busy/10))
				}
				for q := range own {
					own[q] += int(busy / 60)
				}
				of.lines = append(of.lines, n)
			}
			of.lines = append(of.lines, loadLine{T: at.Unix(), Cores: x.cores[i], Own: own})
		}
		out = append(out, of)
	}
	return out
}

// night has them make the night's change.
func (x *balances) night(t *testing.T) (*proposed, string) {
	x.now = x.now.Add(24 * time.Hour)
	b := newBalancer(x.s, x.notes(3), nil, x.now)
	p, why := b.byLoad()
	if p == nil {
		return nil, why
	}
	x.s.Version++
	first, _, ok := rearranged(x.s.Groups[p.Group-1], p.Kind, p.From, p.To, x.s.Version)
	if !ok {
		t.Fatalf("%v can't be made", p)
	}
	(&places{all: x.s.Groups, at: x.s.Version}).place(p.Group-1, first)
	x.settle(t, false)
	x.s.Moves = append(x.s.Moves, p.move)
	// (what was foreseen is what comes)
	if is := newBalancer(x.s, x.notes(3), nil, x.now).is(); slices.Max(is) > slices.Max(p.after)+0.02 {
		t.Fatalf("%s: foreseen %.2f, and it is %.2f", p.What, p.after, is)
	}
	return p, ""
}

// Between any servers the busiest one gets less busy night by night, until nothing helps.
func TestBalance(t *testing.T) {
	gains, byCores := 0.0, 0.0
	for seed := range 60 {
		r := rand.New(rand.NewSource(int64(seed)))
		var cores []int
		for range 3 + r.Intn(3) {
			cores = append(cores, []int{2, 4, 8}[r.Intn(3)])
		}
		var busy []float64
		for range 2 + r.Intn(10) {
			busy = append(busy, 0.05+0.75*r.Float64()*r.Float64())
		}
		x := newBalances(r.Intn(4), cores, busy...)
		x.settle(t, true)
		was := slices.Max(newBalancer(x.s, x.notes(3), nil, x.now).is())
		// (as if all had as many cores)
		y := newBalances(*x.s.Backups, cores, busy...)
		for i := range y.s.Servers {
			y.s.Servers[i].Cores = 0
		}
		y.settle(t, true)
		for i := range y.s.Servers {
			y.s.Servers[i].Cores = cores[i]
		}
		same := slices.Max(newBalancer(y.s, y.notes(3), nil, y.now).is())
		byCores += same / was
		nights := 0
		last := was
		for {
			p, _ := x.night(t)
			if p == nil {
				break
			}
			if nights++; nights > 40 {
				t.Fatalf("seed %d: no end: %s", seed, p.What)
			}
			is := slices.Max(p.after)
			if is > last*1.001 {
				t.Fatalf("seed %d: %s: from %.2f to %.2f", seed, p.What, last, is)
			}
			last = is
		}
		gains += was / last
		for k, pl := range x.s.Groups {
			for i, c := range pl.Copies {
				if len(pl.Copies) != x.s.copies() || c.Keeps != (i >= 2) || servedBy(pl.Copies[:i], c.Server) != nil {
					t.Fatalf("seed %d: group %d has %v", seed, k+1, pl.Copies)
				}
			}
		}
	}
	t.Logf("the busiest server is %.2f times less busy for sharing by cores, and then %.2f times by the moves, on average", byCores/60, gains/60)
	if gains/60 < 1.05 {
		t.Errorf("only %.2f times", gains/60)
	}
}

func TestBalanceChoices(t *testing.T) {
	// two servers that back each other up: the cheapest change is that the lead moves
	x := newBalances(2, []int{4, 4, 4}, 0.8, 0.8, 0.1)
	x.s.Groups[0].Copies = []copyAt{{Server: "s0"}, {Server: "s1"}, {Server: "s2", Keeps: true}}
	x.s.Groups[1].Copies = []copyAt{{Server: "s0"}, {Server: "s1"}, {Server: "s2", Keeps: true}}
	x.s.Groups[2].Copies = []copyAt{{Server: "s2"}, {Server: "s1"}, {Server: "s0", Keeps: true}}
	p, why := x.night(t)
	if p == nil || p.Kind != swapFull || p.To != "s2" {
		t.Errorf("not the one that helps: %v %s", p, why)
	}
	// what came on one day alone doesn't count
	x = newBalances(2, []int{4, 4, 4}, 0.1, 0.1)
	x.settle(t, true)
	x.odd = map[int]float64{0: 1}
	if p, why = x.night(t); p != nil || !strings.Contains(why, "over 20%") {
		t.Errorf("one day counts: %v %s", p, why)
	}
	// a day isn't enough
	if _, why := newBalancer(x.s, x.notes(1), nil, x.now).byLoad(); why != "it needs two days of measurements, and has 24 hours" {
		t.Error(why)
	}
	// what was taken back isn't tried again; and nothing goes to a server without room
	x = newBalances(0, []int{8, 2}, 0.8, 0.8)
	x.s.Groups[1].Copies[0].Server, x.s.Groups[0].Copies[0].Server = "s1", "s1"
	b := newBalancer(x.s, x.notes(3), nil, x.now)
	p, why = b.byLoad()
	if p == nil || p.Kind != giveAway || p.What != fmt.Sprintf("group %d: the lead goes from s1 to s0, so that s1 is 40%% busy in bursts, not 80%%", p.Group) {
		t.Fatalf("%v %s", p, why)
	}
	x.s.Moves = []move{p.move}
	x.s.Moves[0].Back = true
	if q, _ := b.byLoad(); q == nil || q.Group == p.Group {
		t.Errorf("again: %v", q)
	}
	b.rooms = map[string]*roomSaid{"s0": {Disk: -1, Memory: 300 << 20, MemoryLow: 200 << 20}}
	if q, _ := b.byLoad(); q != nil {
		t.Errorf("no room, and %s", q.What)
	}
}

func TestForRoom(t *testing.T) {
	x := newBalances(2, []int{4, 4, 4, 4}, 0.1, 0.1)
	for k := range x.s.Groups {
		x.s.Groups[k].Copies = []copyAt{{Server: "s0"}, {Server: "s1"}, {Server: "s2", Keeps: true}}
	}
	ok := func() *roomSaid {
		return &roomSaid{Disk: 100 << 30, DiskLow: 10 << 30, Memory: 8 << 30, MemoryLow: 1 << 30}
	}
	rooms := map[string]*roomSaid{"s0": ok(), "s1": ok(), "s2": ok(), "s3": ok()}
	b := newBalancer(x.s, x.notes(1), rooms, x.now)
	if p, why := b.forRoom(); p != nil || why != "" {
		t.Errorf("nothing is low, and %v %s", p, why)
	}
	rooms["s1"].Memory, rooms["s1"].MemoryIs = 900<<20, roomLow
	if p, _ := b.forRoom(); p == nil || p.Kind != swapFull || p.From != "s1" || p.To != "s2" ||
		p.What != "group 1: s2 is its full backup, and s1 keeps only the journal, as the memory of s1 is low (900 MB free)" {
		t.Errorf("memory: %v", p)
	}
	rooms["s1"] = ok()
	rooms["s2"].Disk, rooms["s2"].DiskIs = 9<<30, roomLow
	if p, _ := b.forRoom(); p == nil || p.Kind != giveAway || p.From != "s2" || p.To != "s3" {
		t.Errorf("disk: %v", p)
	}
	rooms["s3"].Disk = 10 << 30
	if p, why := b.forRoom(); p != nil || !strings.HasPrefix(why, "the disk of s2 is low (9.0 GB free), and nothing that can move") {
		t.Errorf("no room elsewhere: %v %s", p, why)
	}
}

func TestJudge(t *testing.T) {
	x := newBalances(2, []int{4, 4, 4}, 0.5)
	x.settle(t, true)
	at := x.now.Add(-25 * time.Hour)
	x.s.Moves = []move{{At: at.Unix(), Group: 1, Kind: swapLead, From: "s0", To: "s1"}, {At: at.Unix(), For: "disk", Group: 1}}
	for _, of := range []struct {
		before, after, events int // steps, and events for 100 before
		back                  bool
	}{{10, 10, 100, false}, {10, 14, 100, true}, {10, 14, 130, false}, {14, 10, 100, false}} {
		b := newBalancer(x.s, x.notes(1), nil, x.now)
		var lines []loadLine
		for h := range 9 * 24 {
			n := loadLine{T: x.now.Add(-time.Duration(h) * time.Hour).Unix(), Group: 1, As: "asked", Waits: make([]int, waitSteps+1)}
			m := loadLine{T: n.T, Group: 1, As: "leads", Events: []int{100}}
			n.Waits[of.before] = 100
			if h < 25 {
				n.Waits[of.before], m.Events[0] = 0, of.events
				n.Waits[of.after] = 100
			}
			lines = append(lines, n, m)
		}
		i, back, then := b.judge([]loadOf{{"s0", lines}})
		if i != 0 || back != of.back || !strings.HasPrefix(then, "99% of the clients waited") {
			t.Errorf("%v: %d %v %s", of, i, back, then)
		}
	}
	x.now = at.Add(5 * time.Hour)
	if _, _, then := newBalancer(x.s, nil, nil, x.now).judge(nil); then != "" {
		t.Errorf("too early: %s", then)
	}
}

// Servers with more cores get more, and one with too little room nothing.
func TestShares(t *testing.T) {
	x := newBalances(1, []int{8, 4, 2}, make([]float64, 14)...)
	x.settle(t, true)
	p := &places{all: x.s.Groups, servers: x.s.stay()}
	if n := p.count(runs); n["s0"] < 13 || n["s1"] < 8 || n["s2"] > 5 {
		t.Errorf("runs: %v", n)
	}
	if n := p.count(leads); n["s0"] < 7 || n["s2"] > 3 {
		t.Errorf("leads: %v", n)
	}
}

func TestSteady(t *testing.T) {
	var s steady
	var got []int64
	for _, v := range []struct {
		v       int64
		arrives bool
	}{{100, false}, {110, false}, {500, true}, {900, true}, {910, false}, {-1, false}, {920, false}} {
		got = append(got, s.next(v.v, v.arrives))
	}
	if !slices.Equal(got, []int64{100, 110, 110, 110, 120, -1, 130}) {
		t.Error(got)
	}
}
