// raisinserve --load: what the servers noted (load.go), added up, for people.
package main

import (
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"
	"text/tabwriter"
	"time"
)

// loadOf is one server's lines.
type loadOf struct {
	server string // "": the only one
	lines  []loadLine
}

// groupLoad is what is known of a group.
type groupLoad struct {
	events, busy, related, reads map[int64]int // by minute (its number since 1970): where it is led
	waits                        [waitSteps + 1]int
	longest                      int // ms
	keys, data                   map[string]int
	named, namedData             int
	led                          string // the server that led it last
	ledAt                        int64
}

// serverLoad is what is known of a server.
type serverLoad struct {
	name                       string
	cores                      int
	own, other                 map[int64]int // thousandths of a core
	free                       int64         // MB, the least; -1: unknown
	memoryAll                  int64
	diskFree, diskAll, diskWas int64                   // MB, in the last hour
	sizes                      map[int]map[int64]int64 // MB that each group's files took, by hour
	last                       int64
}

// lastWeek is the lines that are of the last seven days.
func lastWeek(from []loadOf, now time.Time) []loadOf {
	var out []loadOf
	for _, of := range from {
		of.lines = slices.DeleteFunc(slices.Clone(of.lines), func(n loadLine) bool { return now.Unix()-n.T >= 7*24*3600 })
		out = append(out, of)
	}
	return out
}

// loadSum adds the servers' lines up.
func loadSum(from []loadOf) (map[int]*groupLoad, []*serverLoad) {
	groups := map[int]*groupLoad{}
	var servers []*serverLoad
	minutes := func(to map[int64]int, t int64, mins []int) {
		for i, v := range mins {
			if v != 0 {
				to[t/60+int64(i)] += v
			}
		}
	}
	for _, of := range from {
		s := &serverLoad{name: cmp.Or(of.server, "this server"), own: map[int64]int{}, other: map[int64]int{}, free: -1, diskFree: -1, sizes: map[int]map[int64]int64{}}
		servers = append(servers, s)
		for _, n := range of.lines {
			if n.Group == 0 {
				minutes(s.own, n.T, n.Own)
				minutes(s.other, n.T, n.Other)
				s.cores = cmp.Or(n.Cores, s.cores)
				for _, v := range n.Free {
					if v > 0 && (s.free < 0 || v < s.free) {
						s.free = v
					}
				}
				if n.T >= s.last {
					s.last = n.T
					s.memoryAll = cmp.Or(n.MemoryAll, s.memoryAll)
					if n.DiskAll > 0 {
						s.diskFree, s.diskAll = n.DiskFree, n.DiskAll
					}
				}
				continue
			}
			g := groups[n.Group]
			if g == nil {
				g = &groupLoad{events: map[int64]int{}, busy: map[int64]int{}, related: map[int64]int{}, reads: map[int64]int{}, keys: map[string]int{}, data: map[string]int{}}
				groups[n.Group] = g
			}
			switch n.As {
			case "leads":
				minutes(g.events, n.T, n.Events)
				minutes(g.busy, n.T, n.Busy)
				minutes(g.related, n.T, n.Related)
				if n.T >= g.ledAt {
					g.led, g.ledAt = of.server, n.T
				}
			case "asked":
				for i, v := range n.Waits {
					if i <= waitSteps {
						g.waits[i] += v
					}
				}
				for _, v := range n.Longest {
					g.longest = max(g.longest, v)
				}
				for _, k := range n.Keys {
					g.keys[k.Value] += k.N
				}
				for _, k := range n.Data {
					g.data[k.Value] += k.N
				}
				g.namedData += n.OfData
				g.named += n.Of
			}
			if n.As != "asked" {
				minutes(g.reads, n.T, n.Reads)
				if s.sizes[n.Group] == nil {
					s.sizes[n.Group] = map[int64]int64{}
				}
				s.sizes[n.Group][n.T] = max(s.sizes[n.Group][n.T], n.Disk)
			}
		}
	}
	return groups, servers
}

// inBursts is the average of the busiest 1% of the minutes, of `all`, at least one.
func inBursts(by map[int64]int, all int) float64 {
	vs := slices.Collect(maps.Values(by))
	slices.SortFunc(vs, func(a, b int) int { return b - a })
	n := min(max(1, (all+99)/100), len(vs))
	if n == 0 {
		return 0
	}
	sum := 0
	for _, v := range vs[:n] {
		sum += v
	}
	return float64(sum) / float64(n)
}

// waitOf is how long the given part of the clients waited at most.
func waitOf(waits [waitSteps + 1]int, longest int, part float64) string {
	total := 0
	for _, n := range waits {
		total += n
	}
	if total == 0 {
		return "-"
	}
	sum := 0
	for i, n := range waits {
		if sum += n; float64(sum) >= part*float64(total) {
			if ms := time.Duration(longest) * time.Millisecond; longest > 0 && ms < stepWait(i) {
				return duration(ms)
			}
			return duration(stepWait(i))
		}
	}
	return "-"
}

func duration(d time.Duration) string {
	switch ms := float64(d) / 1e6; {
	case ms < 10:
		return fmt.Sprintf("%.1f ms", ms)
	case ms < 1000:
		return fmt.Sprintf("%.0f ms", ms)
	}
	return fmt.Sprintf("%.1f s", d.Seconds())
}

func rate(n float64) string {
	if n < 10 {
		return fmt.Sprintf("%.1f", n)
	}
	return fmt.Sprintf("%.0f", n)
}

// busiestOf is the first few of the values, with their share of all.
func busiestOf(n map[string]int, of int) string {
	if of == 0 {
		return ""
	}
	vs := slices.SortedFunc(maps.Keys(n), func(a, b string) int { return cmp.Or(n[b]-n[a], strings.Compare(a, b)) })
	var out []string
	for _, v := range vs[:min(2, len(vs))] {
		if share := 100 * n[v] / of; share >= 1 {
			out = append(out, fmt.Sprintf("%s %d%%", v, min(share, 100)))
		}
	}
	return strings.Join(out, ", ")
}

// loadText says it. about: "3 servers, --independent-by=symbol, 8 groups, --backups=2"; away: servers
// that couldn't be asked.
func loadText(from []loadOf, about string, away []string) string {
	groups, servers := loadSum(from)
	first, last := int64(1<<62), int64(0)
	hours := map[int64]int{}
	seen := map[int64]bool{} // the minutes that there were
	for _, g := range groups {
		for t, n := range g.events {
			hours[t/60] += n
		}
	}
	for _, s := range servers {
		for t := range s.own {
			seen[t] = true
		}
	}
	for _, g := range groups {
		for t := range g.events {
			seen[t] = true
		}
	}
	for t := range seen {
		first, last = min(first, t), max(last, t)
	}
	var out strings.Builder
	if len(seen) == 0 {
		fmt.Fprintf(&out, "nothing is noted yet: that begins a minute after the start   %s\n", about)
		return out.String()
	}
	busiestHour := slices.MaxFunc(append(slices.Sorted(maps.Keys(hours)), last/60), func(a, b int64) int { return hours[a] - hours[b] })
	inHour := 0 // (minutes of it that are over, or have begun)
	for t := range seen {
		if t/60 == busiestHour {
			inHour++
		}
	}
	inHour = max(inHour, 1)
	span := fmt.Sprintf("last %d days", (last-first)/60/24+1)
	if last-first < 48*60 {
		span = fmt.Sprintf("last %d hours", (last-first)/60+1)
	}
	if last-first < 60 {
		span = "last hour"
	}
	fmt.Fprintf(&out, "%s, busiest hour %s   %s\n", span, time.Unix(busiestHour*3600, 0).Format("Monday 15:04"), about)

	related, keyed, reads := false, false, false
	for _, g := range groups {
		related = related || len(g.related) > 0 || len(g.data) > 0
		keyed = keyed || len(g.keys) > 0
		reads = reads || len(g.reads) > 0
	}
	hourOf := func(by map[int64]int) (n int) {
		for t, v := range by {
			if t/60 == busiestHour {
				n += v
			}
		}
		return n
	}
	w := tabwriter.NewWriter(&out, 0, 0, 2, ' ', tabwriter.AlignRight)
	head := []string{"group", "events/s", "busy", "in bursts"}
	if related {
		head = append(head, "for the related key")
	}
	if reads {
		head = append(head, "for pages")
	}
	head = append(head, "half within", "99% within", "longest")
	fmt.Fprintf(w, "%s\t", strings.Join(head, "\t"))
	if keyed || related {
		fmt.Fprintf(w, " busiest keys")
	}
	fmt.Fprintln(w)
	part := func(ms float64, of float64) string { return fmt.Sprintf("%.0f%%", 100*ms/of) }
	var all groupLoad
	total, most := 0, 0.0
	for _, k := range slices.SortedFunc(maps.Keys(groups), func(a, b int) int {
		return cmp.Or(hourOf(groups[b].busy)-hourOf(groups[a].busy), a-b)
	}) {
		g := groups[k]
		bursts := inBursts(g.busy, len(seen)) / 60000
		most = max(most, bursts)
		total += hourOf(g.events)
		row := []string{fmt.Sprint(k), rate(float64(hourOf(g.events)) / float64(inHour) / 60), part(float64(hourOf(g.busy)), float64(inHour)*60000), fmt.Sprintf("%.0f%%", 100*bursts)}
		if related {
			row = append(row, part(float64(hourOf(g.related)), float64(max(hourOf(g.busy), 1))))
		}
		if reads {
			row = append(row, part(float64(hourOf(g.reads)), float64(inHour)*60000))
		}
		row = append(row, waitOf(g.waits, g.longest, 0.5), waitOf(g.waits, g.longest, 0.99), duration(time.Duration(g.longest)*time.Millisecond))
		keys := busiestOf(g.keys, g.named)
		if data := busiestOf(g.data, g.namedData); data != "" {
			keys = strings.TrimPrefix(keys+"; "+data, "; ")
		}
		if g.led != "" {
			if keyed || related {
				keys = fmt.Sprintf("%-36s", keys)
			}
			keys += "  led by " + g.led
		}
		fmt.Fprintf(w, "%s\t %s\n", strings.Join(row, "\t"), keys)
		for i, n := range g.waits {
			all.waits[i] += n
		}
		all.longest = max(all.longest, g.longest)
	}
	// (how much more the busiest group, or server, could take)
	for _, s := range servers {
		if own, other := inBursts(s.own, len(seen)), inBursts(s.other, len(seen)); own > 0 && float64(s.cores)*1000 > other {
			most = max(most, own/(float64(s.cores)*1000-other))
		}
	}
	row := []string{"all", rate(float64(total) / float64(inHour) / 60), "", ""}
	if related {
		row = append(row, "")
	}
	if reads {
		row = append(row, "")
	}
	row = append(row, waitOf(all.waits, all.longest, 0.5), waitOf(all.waits, all.longest, 0.99), duration(time.Duration(all.longest)*time.Millisecond))
	room := ""
	if most > 0.001 {
		room = fmt.Sprintf(" room for %s times the events in bursts", rate(max(1/most, 1)))
	}
	fmt.Fprintf(w, "%s\t%s\n", strings.Join(row, "\t"), room)
	w.Flush()

	fmt.Fprintln(&out)
	w = tabwriter.NewWriter(&out, 0, 0, 2, ' ', tabwriter.AlignRight)
	fmt.Fprintf(w, "server\tcores in bursts\tof others\tmemory left\tdisk left\t\n")
	for _, s := range servers {
		var low []string
		memory, disk := "-", "-"
		if s.free >= 0 {
			if memory = mb(s.free << 20); s.memoryAll > 0 && s.free < s.memoryAll*15/100 {
				low = append(low, "memory")
			}
		}
		if s.diskFree >= 0 {
			disk = mb(s.diskFree << 20)
			days := daysLeft(s)
			if days >= 0 && days < 1000 {
				disk += fmt.Sprintf(", %d days", days)
			}
			if s.diskAll > 0 && s.diskFree < s.diskAll/10 || days >= 0 && days < 3 {
				low = append(low, "disk")
			}
		}
		flag := ""
		if low != nil {
			flag = " LOW: " + strings.Join(low, ", ")
		}
		fmt.Fprintf(w, "%s\t%.1f of %d\t%.1f\t%s\t%s\t%s\n", s.name, inBursts(s.own, len(seen))/1000, s.cores, inBursts(s.other, len(seen))/1000, memory, disk, flag)
	}
	w.Flush()
	for _, name := range away {
		fmt.Fprintf(&out, "%s can't be asked: what it noted is left out\n", name)
	}
	return out.String()
}

// daysLeft is how many days the disk lasts, if the server's files grow as in the day of
// the last week in which they grew fastest; -1: too little is known, or they don't.
func daysLeft(s *serverLoad) int64 {
	// (what a group had when it came here isn't growth)
	grown := map[int64]int64{}
	for _, of := range s.sizes {
		was := int64(-1)
		for _, t := range slices.Sorted(maps.Keys(of)) {
			if grown[t] += 0; was >= 0 {
				grown[t] += of[t] - was
			}
			was = of[t]
		}
	}
	hours := slices.Sorted(maps.Keys(grown))
	if len(hours) < 2 {
		return -1
	}
	most, total := int64(0), int64(0)
	for _, t := range hours {
		total += grown[t]
		grown[t] = total
	}
	for i, t := range hours {
		for j := i - 1; j >= 0 && t-hours[j] <= 24*3600; j-- {
			most = max(most, grown[t]-grown[hours[j]])
		}
	}
	if span := hours[len(hours)-1] - hours[0]; span < 24*3600 {
		most = most * 24 * 3600 / span
	}
	if most <= 0 {
		return -1
	}
	return s.diskFree / most
}

// aboutLoad is main() for --load: it returns the exit status. n, seeds: of a cluster; else journal:
// a server's that is alone, which may run or not.
func aboutLoad(n *copyNet, seeds []string, journal string) int {
	bad := func(err error) int {
		fmt.Fprintln(os.Stderr, "raisinserve:", err)
		return 1
	}
	if n == nil {
		if journal == "" {
			return bad(errors.New("--load needs the program, or --journal=FILE: what a server does is noted beside its journal"))
		}
		about := "1 server"
		var is groupsOf
		if data, err := os.ReadFile(journal + ".groups"); err == nil && json.Unmarshal(data, &is) == nil && is.Groups > 0 {
			about += fmt.Sprintf(", %s, %d groups", keysOptions(is.Split), is.Groups)
		}
		now := time.Now()
		lines := append(readLoad(journal+".load", now), readLoad(journal+".load.now", now)...)
		fmt.Print(loadText(lastWeek([]loadOf{{"", lines}}, now), about, nil))
		return 0
	}
	var state *clusterState
	var last error
	for _, name := range seeds {
		a, err := askOther(n, name, request{Op: "peek"})
		if err == nil && a.State != nil {
			state = a.State
			break
		}
		last = fmt.Errorf("%s: %v", name, err)
	}
	if state == nil {
		return bad(last)
	}
	var from []loadOf
	rooms := map[string]*roomSaid{}
	var away []string
	for _, name := range addresses(state) {
		if a, err := askOther(n, name, request{Op: "load"}); err != nil {
			away = append(away, name)
		} else {
			from, rooms[name] = append(from, loadOf{name, a.Load}), a.Room
		}
	}
	about := fmt.Sprintf("%d servers", len(state.Servers))
	if state.Split != "" {
		about += fmt.Sprintf(", %s, %d groups", keysOptions(state.Split), len(state.Groups))
	}
	fmt.Print(loadText(lastWeek(from, time.Now()), fmt.Sprintf("%s, --backups=%d", about, state.copies()-1), away))
	if len(away) == 0 {
		fmt.Print(movesText(state, from, rooms, time.Now()))
	}
	return 0
}
