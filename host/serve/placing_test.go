package main

import (
	"fmt"
	"math/rand"
	"slices"
	"testing"
)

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
			p := &places{all: all, servers: servers, alive: alive, copies: min(len(servers), backups+1)}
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
