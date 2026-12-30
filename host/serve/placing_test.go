package main

import (
	"fmt"
	"math/rand"
	"slices"
	"testing"
)

// A server that is lost: the others get what it had, if there are enough of them, and give it its
// share when it is back. No group is given to others that only the lost server has all of.
func TestLost(t *testing.T) {
	for seed := range 400 {
		r := rand.New(rand.NewSource(int64(seed)))
		s := &clusterState{Version: 1}
		n, backups := 2+r.Intn(5), r.Intn(4)
		s.Backups = &backups
		alive := map[string]bool{}
		for i := range n {
			name := fmt.Sprintf("s%d", i)
			s.Servers, alive[name] = append(s.Servers, member{Address: name}), true
		}
		for range 1 + r.Intn(12) {
			s.Groups = append(s.Groups, place{At: 1, Copies: []copyAt{{Server: "s0", Since: 1}}, Founded: true, Settled: true})
		}
		lost := map[string]bool{}
		settle := func() {
			for steps := 0; ; steps++ {
				if steps > 500 {
					t.Fatalf("seed %d: no end", seed)
				}
				s.Version++
				servers, copies := s.without(lost)
				p := &places{all: s.Groups, servers: servers, alive: aliveOf(alive, servers), copies: copies, at: s.Version, lost: lost, evens: true}
				if k, to, ok := p.next(free(s.Groups, alive, 2)); ok {
					p.place(k, to)
					continue
				}
				some := false
				for i, g := range s.Groups {
					if !g.Settled && !slices.ContainsFunc(g.Copies, func(c copyAt) bool { return !alive[c.Server] }) {
						s.Groups[i].Settled, s.Groups[i].Old, some = true, nil, true
					}
				}
				if !some {
					return
				}
			}
		}
		even := func(what string, servers []string, copies int) {
			p := &places{all: s.Groups, servers: servers}
			for name, is := range map[string]func(int, copyAt) bool{"programs": runs, "leaders": leads, "keepers": keeps} {
				least, most := 1000, 0
				for _, c := range p.count(is) {
					least, most = min(least, c), max(most, c)
				}
				if most-least > 1 {
					t.Errorf("seed %d, %s: %d servers, %d backups: %s: %d to %d", seed, what, n, backups, name, least, most)
				}
			}
			for k, g := range s.Groups {
				if len(g.Copies) != copies || !g.Settled {
					t.Fatalf("seed %d, %s: %d servers, %d backups: group %d: %v", seed, what, n, backups, k, g)
				}
			}
		}
		all := s.stay()
		settle()
		even("at first", all, min(n, backups+1))
		was := s.clone().Groups
		gone := all[r.Intn(n)]
		delete(alive, gone)
		settle()
		if !slices.EqualFunc(s.Groups, was, func(a, b place) bool { return slices.Equal(a.Copies, b.Copies) }) {
			t.Fatalf("seed %d: something moved before the server was lost", seed)
		}
		lost[gone] = true
		settle()
		stuck := false
		for k, g := range s.Groups {
			had := servedBy(was[k].Copies, gone) != nil
			waits := had && (min(n, backups+1) >= n || backups <= 1 && was[k].Copies[0].Server == gone)
			stuck = stuck || waits
			if is := servedBy(g.Copies, gone) != nil; is != waits {
				t.Fatalf("seed %d: %d servers, %d backups, without %s: group %d had %v, and has %v", seed, n, backups, gone, k, was[k], g)
			}
			if waits && !slices.Equal(g.Copies, was[k].Copies) {
				t.Fatalf("seed %d: group %d waits, and had %v, and has %v", seed, k, was[k], g)
			}
		}
		if !stuck {
			even("without one", slices.DeleteFunc(slices.Clone(all), func(name string) bool { return name == gone }), min(n-1, backups+1))
		}
		alive[gone] = true
		clear(lost)
		settle()
		even("when it is back", all, min(n, backups+1))
	}
}

// Servers come, go and are away, in any order, and --backups changes; the groups' copies are placed
// after each, and are then spread evenly, on servers that stay, without a
// step that leaves a group without most of its copies.
func TestPlacing(t *testing.T) {
	for seed := range 400 {
		r := rand.New(rand.NewSource(int64(seed)))
		n := 1 + r.Intn(16)
		all := make([]place, n)
		for k := range all {
			all[k] = place{At: 1, Copies: []copyAt{{Server: "s0", Since: 1}}, Founded: true, Settled: true}
		}
		servers, came, version := []string{"s0"}, 1, 1
		backups := defaultBackups
		if r.Intn(2) == 0 {
			backups = r.Intn(maxBackups + 1)
		}
		for range 12 {
			if len(servers) < 7 && (len(servers) == 1 || r.Intn(3) > 0) {
				servers = append(servers, fmt.Sprintf("s%d", came))
				came++
			} else {
				i := r.Intn(len(servers))
				servers = slices.Delete(slices.Clone(servers), i, i+1)
			}
			if r.Intn(8) == 0 {
				backups = r.Intn(maxBackups + 1)
			}
			alive := map[string]bool{}
			for _, s := range servers {
				alive[s] = true
			}
			p := &places{all: all, servers: servers, alive: alive, copies: min(len(servers), backups+1), evens: true}
			steps := 0
			for {
				version++
				p.at = version
				k, to, ok := p.next(free(all, alive, 2))
				if !ok {
					// those under way get there
					moved := false
					for i := range all {
						if !all[i].Settled {
							all[i].Settled, all[i].Old, moved = true, nil, true
						}
					}
					if moved {
						continue
					}
					break
				}
				if steps++; steps > 10*n+20 {
					t.Fatalf("seed %d: no end", seed)
				}
				was := all[k]
				p.place(k, to)
				had := 0
				for _, c := range slices.Concat(was.Copies, was.Old) {
					if servedBy(all[k].Copies, c.Server) != nil || servedBy(all[k].Old, c.Server) != nil {
						had++
					}
				}
				if had != len(was.Copies)+len(was.Old) {
					t.Fatalf("seed %d: a copy is gone at once: %v, then %v", seed, was, all[k])
				}
			}
			for k, pl := range all {
				if len(pl.Copies) != p.copies {
					t.Fatalf("seed %d: group %d has %v", seed, k, pl.Copies)
				}
				for i, c := range pl.Copies {
					if !slices.Contains(servers, c.Server) || servedBy(pl.Copies[:i], c.Server) != nil || c.Keeps != (i >= 2) {
						t.Fatalf("seed %d: group %d has %v, of %v", seed, k, pl.Copies, servers)
					}
				}
			}
			for name, is := range map[string]func(int, copyAt) bool{"programs": runs, "leaders": leads, "keepers": keeps} {
				var counts []int
				for _, c := range p.count(is) {
					counts = append(counts, c)
				}
				if slices.Max(counts)-slices.Min(counts) > 1 {
					t.Errorf("seed %d: %d groups, %d servers: %s: %v", seed, n, len(servers), name, counts)
				}
			}
		}
	}
}
