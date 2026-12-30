package main

import (
	"fmt"
	"os"
	"strings"
	"testing"
	"time"
)

func TestWaitSteps(t *testing.T) {
	last := 0
	for d := 50 * time.Microsecond; d < 100*time.Second; d = d * 11 / 10 {
		i := waitStep(d)
		if i < last || d > stepWait(i)*1001/1000 || i > 0 && d <= stepWait(i-1)*999/1000 {
			t.Fatalf("%v is of step %d, up to %v", d, i, stepWait(i))
		}
		last = i
	}
	if waitStep(time.Hour) != waitSteps {
		t.Fatal("an hour isn't of the last step")
	}
}

// The busiest of many values are found, with about their share.
func TestSketch(t *testing.T) {
	var s sketch
	for i := range 10000 {
		switch {
		case i%2 == 0:
			s.add("half")
		case i%10 == 1:
			s.add("tenth")
		default:
			s.add(fmt.Sprint("other", i))
		}
	}
	got := s.counts()
	if s.total != 10000 || len(got) != busiest || got[0].Value != "half" || got[0].N < 5000 || got[0].N > 5300 {
		t.Fatalf("%d: %v", s.total, got[:3])
	}
	for _, k := range got {
		if k.Value == "tenth" && k.N >= 1000 {
			return
		}
	}
	t.Fatalf("no tenth: %v", got)
}

// What a server notes is there again after it is started again, and forgotten after nine days.
func TestLedger(t *testing.T) {
	journal := t.TempDir() + "/x.journal"
	here := func() map[int]groupHere { return map[int]groupHere{2: {leads: true, journal: journal + ".group2"}} }
	old := fmt.Sprintf(`{"t":%d,"group":2,"as":"leads","events":[7]}`+"\n", time.Now().Add(-10*24*time.Hour).Unix())
	if err := os.WriteFile(journal+".load", []byte(old), 0o644); err != nil {
		t.Fatal(err)
	}
	l := newLedger(journal, nil, nil, here)
	l.waited(2, 3*time.Millisecond)
	l.named(2, false, "O1")
	l.heard(2, tellsLoad+`{"events":120,"busy":600}`)
	if l.heard(2, "something else") {
		t.Fatal("it takes what isn't its line")
	}
	l.close()
	l = newLedger(journal, nil, nil, here)
	defer l.close()
	groups, servers := loadSum([]loadOf{{"a", l.all()}})
	g := groups[2]
	if len(groups) != 1 || len(servers) != 1 || g.led != "a" {
		t.Fatalf("%v %v", groups, servers)
	}
	events := 0
	for _, n := range g.events {
		events += n
	}
	if events != 120 || g.keys["O1"] != 1 || waitOf(g.waits, 0, 0.99) != "3.2 ms" {
		t.Fatalf("%d events, %v, %s", events, g.keys, waitOf(g.waits, 0, 0.99))
	}
}

// The report adds up what several servers noted.
func TestLoadText(t *testing.T) {
	hour := time.Date(2026, 12, 29, 14, 0, 0, 0, time.Local).Unix()
	mins := func(n int, burst int) []int {
		out := make([]int, 60)
		for i := range out {
			out[i] = n
		}
		out[30] = burst
		return out
	}
	waits := make([]int, waitSteps+1)
	waits[10], waits[20] = 98, 2
	a := []loadLine{
		{T: hour, Group: 1, As: "leads", Events: mins(600, 1200), Busy: mins(6000, 30000)},
		{T: hour, Group: 1, As: "asked", Waits: waits, Longest: []int{0, 150}, Keys: []keyCount{{"ACME", 75, 9}}, Of: 100},
		{T: hour, Cores: 4, Own: mins(100, 2000), Other: mins(0, 0), Free: []int64{4096, 1024}, MemoryAll: 8192, DiskFree: 500, DiskAll: 100000},
	}
	b := []loadLine{
		{T: hour, Group: 1, As: "backs", Events: mins(600, 1200), Busy: mins(6000, 30000)},
		{T: hour, Group: 1, As: "asked", Waits: waits, Longest: []int{0, 250}, Keys: []keyCount{{"ACME", 25, 9}}, Of: 100},
	}
	got := loadText([]loadOf{{"a", a}, {"b", b}}, "2 servers", []string{"c"})
	for _, want := range []string{"busiest hour Tuesday 14:00   2 servers\n", "10   11%", "50%", "250 ms", "ACME 50%", "led by a", "room for 2.0 times", "2.0 of 4", "1.0 GB", "LOW: memory, disk", "c can't be asked"} {
		if !strings.Contains(got, want) {
			t.Errorf("no %q in\n%s", want, got)
		}
	}
}
