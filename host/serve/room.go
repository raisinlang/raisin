// How much disk and memory a server has left, looked at every ten seconds
// (design/balance.md, "When disk or memory runs low").
//
// There are two levels. At "low" something is to move, at once and not at night
// (that is for the server that keeps the list of servers). At "critical" the
// server protects itself: with the disk, it refuses events before it gives
// them to the program, so that none fails halfway, and it takes them again by
// itself when there is room. One of several servers hands over what it leads
// and ends instead (groups.go), if the others can go on without it.
//
// The levels go by what is free, and by the fastest that it went down in the
// last seven days, minute by minute (as far as this run has seen): of the
// memory, what is free; of the disk, what the journal and the files beside it
// grew by, as only that has to fit.
//
//	          low                                          critical
//	memory    under twice the biggest fall within 10 min,  under 5% of all
//	          or 15% of all
//	disk      full within three days at the rate of the    under 20 minutes of the fastest
//	          week's fastest day, or under 10% of all      growth, or 200 MB
//
// RAISINSERVE_ROOM=FILE has it read what is free from FILE instead, for tests:
// a JSON object with any of disk, disk_total, memory, memory_total, in bytes.
// RAISINSERVE_ROOM_EVERY=DURATION looks that often.
package main

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type level int32

const (
	roomOK level = iota
	roomLow
	roomCritical
)

func (l level) String() string {
	return [...]string{"ok", "low", "critical"}[l]
}

const (
	criticalDisk = 200 << 20 // bytes
	// week is how many minutes are kept
	week = 7 * 24 * 60
)

// errDiskFull refuses an event at the critical level.
var errDiskFull = fmt.Errorf("the disk is nearly full")

// room watches the free disk where a journal is, and the free memory.
type room struct {
	dir   string
	name  string // the journal's, in dir: its files are those whose names begin so
	every time.Duration
	fake  string // RAISINSERVE_ROOM

	disk, memory         atomic.Int32 // level
	diskFree, memoryFree atomic.Int64
	diskTotal, memoryAll atomic.Int64
	mu                   sync.Mutex
	// in each minute: the most that the journal's files took, and the least
	// memory that was free; the last at the end
	usedMins, memoryMins []int64
	minute               time.Time // of the last of those
	usedWas, memoryWas   steady
	// arriving says whether a group is on its way here: what it takes of the disk and memory isn't growth
	arriving atomic.Pointer[func() bool]
	// in bytes: what is low, under that
	diskLow, memoryLow atomic.Int64
	changed            func(r *room, what string, was, is level)
	stop               chan struct{}
}

// newRoom looks at the room where the journal is (or only at the memory, without
// one), until stop. changed is told of a new level, which it may say.
func newRoom(journal string, changed func(r *room, what string, was, is level)) *room {
	r := &room{every: 10 * time.Second, fake: os.Getenv("RAISINSERVE_ROOM"), changed: changed, stop: make(chan struct{})}
	if journal != "" {
		r.dir = dirOf(journal)
		r.name = baseOf(journal)
	}
	if d, err := time.ParseDuration(os.Getenv("RAISINSERVE_ROOM_EVERY")); err == nil && d > 0 {
		r.every = d
	}
	r.look()
	go func() {
		for {
			select {
			case <-r.stop:
				return
			case <-time.After(r.every):
				r.look()
			}
		}
	}()
	return r
}

func baseOf(path string) string {
	if i := strings.LastIndex(path, "/"); i >= 0 {
		return path[i+1:]
	}
	return path
}

func dirOf(path string) string {
	if i := strings.LastIndex(path, "/"); i > 0 {
		return path[:i]
	} else if i == 0 {
		return "/"
	}
	return "."
}

// diskCritical says whether events are to be refused. (A nil room: never.)
func (r *room) diskCritical() bool {
	return r != nil && r.dir != "" && level(r.disk.Load()) == roomCritical
}

// look finds out what is free now.
func (r *room) look() {
	var disk, diskAll, memory, memoryAll, used int64 = -1, -1, -1, -1, -1
	if r.dir != "" {
		disk, diskAll = diskSpace(r.dir)
		used = r.used()
	}
	memory, memoryAll = memorySpace()
	if r.fake != "" {
		var f struct {
			Disk        *int64 `json:"disk"`
			DiskTotal   *int64 `json:"disk_total"`
			Memory      *int64 `json:"memory"`
			MemoryTotal *int64 `json:"memory_total"`
		}
		if data, err := os.ReadFile(r.fake); err == nil && json.Unmarshal(data, &f) == nil {
			for _, v := range []struct {
				from *int64
				to   *int64
			}{{f.Disk, &disk}, {f.DiskTotal, &diskAll}, {f.Memory, &memory}, {f.MemoryTotal, &memoryAll}} {
				if v.from != nil {
					*v.to = *v.from
				}
			}
		}
	}
	arrives := false
	if f := r.arriving.Load(); f != nil {
		arrives = (*f)()
	}
	r.mu.Lock()
	used, left := r.usedWas.next(used, arrives), r.memoryWas.next(memory, arrives)
	now := time.Now().Truncate(time.Minute)
	if !now.Equal(r.minute) {
		r.usedMins, r.memoryMins = appendWeek(r.usedMins, -1), appendWeek(r.memoryMins, left)
		r.minute = now
	}
	if used >= 0 {
		r.usedMins[len(r.usedMins)-1] = max(r.usedMins[len(r.usedMins)-1], used)
	}
	r.memoryMins[len(r.memoryMins)-1] = minKnown(r.memoryMins[len(r.memoryMins)-1], left)
	diskLevel, memoryLevel := roomOK, roomOK
	if disk >= 0 && r.dir != "" {
		r.diskLow.Store(max(diskAll/10, 3*rise(r.usedMins, 24*60)))
		switch {
		case disk < criticalDisk || disk < rise(r.usedMins, 20):
			diskLevel = roomCritical
		case disk < r.diskLow.Load():
			diskLevel = roomLow
		}
	}
	if memory >= 0 && memoryAll > 0 {
		r.memoryLow.Store(max(memoryAll*15/100, 2*fall(r.memoryMins, 10)))
		switch {
		case memory < memoryAll/20:
			memoryLevel = roomCritical
		case memory < r.memoryLow.Load():
			memoryLevel = roomLow
		}
	}
	r.mu.Unlock()
	r.diskFree.Store(disk)
	r.diskTotal.Store(diskAll)
	r.memoryFree.Store(memory)
	r.memoryAll.Store(memoryAll)
	if was := level(r.disk.Swap(int32(diskLevel))); was != diskLevel && r.changed != nil {
		r.changed(r, "disk", was, diskLevel)
	}
	if was := level(r.memory.Swap(int32(memoryLevel))); was != memoryLevel && r.changed != nil {
		r.changed(r, "memory", was, memoryLevel)
	}
}

// steady is an amount without its changes while a group was on its way.
type steady struct {
	last, off int64
	known     bool
}

func (s *steady) next(v int64, arrives bool) int64 {
	if v < 0 {
		return v
	}
	if arrives && s.known {
		s.off = s.last - v
	}
	s.last, s.known = max(0, v+s.off), true
	return s.last
}

// says is what the other servers are told. (Of a nil room: nil.)
func (r *room) says() *roomSaid {
	if r == nil {
		return nil
	}
	disk := r.diskFree.Load()
	if r.dir == "" {
		disk = -1
	}
	return &roomSaid{Disk: disk, DiskLow: r.diskLow.Load(), Memory: r.memoryFree.Load(), MemoryLow: r.memoryLow.Load(),
		DiskIs: level(r.disk.Load()), MemoryIs: level(r.memory.Load())}
}

func appendWeek(mins []int64, v int64) []int64 {
	if len(mins) >= week {
		mins = append(mins[:0], mins[len(mins)-week+1:]...)
	}
	return append(mins, v)
}

// minKnown is the lesser of two amounts, of which -1 is unknown.
func minKnown(a, b int64) int64 {
	if a < 0 || b >= 0 && b < a {
		return b
	}
	return a
}

// fall is the most that the free space went down within `span` minutes of the
// week. (Each minute's least, against the most of those before it in the span.)
func fall(mins []int64, span int) int64 {
	var most int64
	type at struct {
		i int
		v int64
	}
	var before []at // the greatest of the span, in a falling line
	for i, v := range mins {
		for len(before) > 0 && before[0].i < i-span {
			before = before[1:]
		}
		if v >= 0 {
			if len(before) > 0 && before[0].v-v > most {
				most = before[0].v - v
			}
			for len(before) > 0 && before[len(before)-1].v <= v {
				before = before[:len(before)-1]
			}
			before = append(before, at{i, v})
		}
	}
	return most
}

// rise is the most that an amount went up within `span` minutes of the week.
func rise(mins []int64, span int) int64 {
	neg := make([]int64, len(mins))
	for i, v := range mins {
		neg[i] = -1
		if v >= 0 {
			neg[i] = 1<<62 - v
		}
	}
	return fall(neg, span)
}

// used is how much the journal's files take, those beside it included.
func (r *room) used() int64 {
	var n int64
	var walk func(dir string, all bool)
	walk = func(dir string, all bool) {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return
		}
		for _, e := range entries {
			if !all && e.Name() != r.name && !strings.HasPrefix(e.Name(), r.name+".") {
				continue
			}
			if e.IsDir() {
				walk(dir+"/"+e.Name(), true)
			} else if info, err := e.Info(); err == nil {
				n += info.Size()
			}
		}
	}
	walk(r.dir, false)
	return n
}

// mb is an amount for people.
func mb(n int64) string {
	switch {
	case n >= 10<<30:
		return fmt.Sprintf("%d GB", n>>30)
	case n >= 1<<30:
		return fmt.Sprintf("%.1f GB", float64(n)/(1<<30))
	}
	return fmt.Sprintf("%d MB", n>>20)
}

// sayRoom is what a server says of a new level.
func sayRoom(r *room, what string, was, is level) {
	free := r.diskFree.Load()
	if what == "memory" {
		free = r.memoryFree.Load()
	}
	switch {
	case what == "disk" && is == roomCritical:
		say("the disk is nearly full (%s free): events are refused until there is room again", mb(free))
	case what == "disk" && was == roomCritical:
		say("there is room on the disk again (%s free): events are taken", mb(free))
	case is == roomOK:
		say("there is enough %s again (%s free)", what, mb(free))
	default:
		say("the %s is %s: %s free", what, is, mb(free))
	}
}

// state is what the servers agreed on, or nil: this server is alone.
func (g *groups) state() *clusterState {
	if g.cluster == nil {
		return nil
	}
	s, _ := g.cluster.now()
	return s
}

// fullDisk is closed when this server's disk is nearly full, and the others
// can go on without it: it hands over what it leads, and ends. If they
// couldn't, it stays, and its groups refuse events, as a server alone does.
func (g *groups) fullDisk() chan struct{} {
	out := make(chan struct{})
	if g.cluster == nil || g.room == nil {
		return out
	}
	go func() {
		stays := false // (it said so)
		for ; ; time.Sleep(g.room.every) {
			if !g.room.diskCritical() {
				stays = false
				continue
			}
			if g.cluster.goesOnWithout(g.cluster.name) {
				say("the disk is nearly full (%s free): this server hands its groups to the others, and ends", mb(g.room.diskFree.Load()))
				close(out)
				return
			}
			if !stays {
				say("the disk is nearly full, but the others can't go on without this server: it stays, and its groups refuse events")
				stays = true
			}
		}
	}()
	return out
}

// goesOnWithout says whether every group of which the server named has a copy
// can go on without that: most of the others are there, or the one backup, which isn't behind;
// and none is being moved.
func (c *cluster) goesOnWithout(name string) bool {
	s, _ := c.now()
	alive := c.alive()
	if s == nil || s.copies() < 2 {
		return false
	}
	for _, p := range s.Groups {
		if servedBy(slices.Concat(p.Copies, p.Old), name) == nil {
			continue
		}
		if !p.Settled {
			return false
		}
		n := 0
		for _, c := range p.Copies {
			if c.Server != name && alive[c.Server] {
				n++
			}
		}
		if 2*n <= len(p.Copies) && !(p.oneBackup() && n == 1 && !p.Behind) {
			return false
		}
	}
	return true
}
