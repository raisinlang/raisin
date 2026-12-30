package main

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestDividedGroups(t *testing.T) {
	d := func(of, new int) division { return division{Of: of, split: split{New: new}, Done: true} }
	divs := []division{d(1, 3), d(1, 4), d(3, 5)}
	for k, want := range map[int]int{1: 1, 2: 2, 3: 1, 4: 1, 5: 1} {
		if got := rootOf(k, 2, divs); got != want {
			t.Errorf("group %d came of %d, not %d", k, got, want)
		}
	}
	for k, want := range map[int]int{1: 4, 2: 0, 3: 5, 4: 4, 5: 5} {
		if got := epochOf(k, divs); got != want {
			t.Errorf("group %d's epoch is %d, not %d", k, got, want)
		}
	}
}

func TestHalf(t *testing.T) {
	s := split{New: 3, Goes: []string{"ACME"}, Stays: []string{"BOLT"}}
	if !s.half(0, "symbol", "ACME", "") || s.half(0, "symbol", "BOLT", "") {
		t.Error("a key that is named goes elsewhere")
	}
	for n := 2; n < 40; n++ {
		s.New = n
		goes, both := 0, 0
		for i := range 2000 {
			v := fmt.Sprint("O", i)
			if s.half(0, "symbol", v, "") {
				goes++
				if hashBit(v, n+1) {
					both++
				}
			}
		}
		if goes < 850 || goes > 1150 || both < 350 || both > 650 {
			t.Errorf("division %d: %d of 2000 keys go, and %d of those in the next", n, goes, both)
		}
	}
	s = split{New: 3, Only: "ACME"}
	for i := range 100 {
		v := fmt.Sprint("O", i)
		if s.half(0, "order_id", v, "BOLT") || s.half(1, "account", v, "ACME") {
			t.Error("more goes than what has the related key's value")
		}
	}
	if got := splitOf(split{New: 3, Goes: []string{"a<b"}}.line(1)); got == nil || got.Mine != 1 || got.Goes[0] != "a<b" {
		t.Errorf("the line says %v", got)
	}
}

// asks has the clients name keys: by group, how many requests of a day name each.
func (x *balances) asks(notes []loadOf, days int, keys map[int]map[string]int, data map[int]map[string]int) []loadOf {
	counts := func(by map[string]int) (out []keyCount, all int) {
		for v, n := range by {
			out, all = append(out, keyCount{Value: v, N: n}), all+n
		}
		return out, all
	}
	for d := range days {
		for k := range x.s.Groups {
			n := loadLine{T: x.now.Add(-time.Duration(d)*24*time.Hour - time.Hour).Unix(), Group: k + 1, As: "asked"}
			n.Keys, n.Of = counts(keys[k+1])
			n.Data, n.OfData = counts(data[k+1])
			notes[0].lines = append(notes[0].lines, n)
		}
	}
	return notes
}

func TestByHalves(t *testing.T) {
	x := newBalances(2, []int{4, 4, 4}, 0.4, 0.85, 0.3)
	x.settle(t, true)
	few := map[int]map[string]int{2: {"ACME": 40, "BOLT": 30, "CORK": 25, "DUNE": 5}}
	of := func(keys, data map[int]map[string]int, rooms map[string]*roomSaid) (*division, string) {
		return newBalancer(x.s, x.asks(x.notes(3), 3, keys, data), rooms, x.now).byHalves()
	}
	d, why := of(few, nil, nil)
	if d == nil {
		t.Fatal(why)
	}
	if d.Of != 2 || d.New != 4 || !slices.Equal(d.Goes, []string{"BOLT", "CORK"}) || !slices.Equal(d.Stays, []string{"ACME", "DUNE"}) {
		t.Errorf("the division is %+v", d)
	}
	if want := "group 2 is divided, as it is 85% busy in bursts: group 4 gets half of it"; d.What != want {
		t.Errorf("it says %q", d.What)
	}
	for _, c := range []struct {
		why   string
		keys  map[string]int
		rooms map[string]*roomSaid
	}{
		{"ACME is nearly all of it", map[string]int{"ACME": 95, "BOLT": 5}, nil},
		{"no room", few[2], map[string]*roomSaid{"s1": {Disk: 1 << 30, DiskLow: 1 << 29, Memory: -1}}},
	} {
		if d, why := of(map[int]map[string]int{2: c.keys}, nil, c.rooms); d != nil || !strings.Contains(why, c.why) {
			t.Errorf("not %q: %v, %q", c.why, d, why)
		}
	}
	// a group isn't divided again for what it did before
	x.s.Groups = append(x.s.Groups, x.s.Groups[1])
	x.s.Divisions = []division{{Of: 2, split: d.split, Done: true, When: x.now.Unix()}}
	x.busy = append(x.busy, 0)
	was := x.notes(3)
	for i := range was { // (group 4 wasn't there)
		was[i].lines = slices.DeleteFunc(was[i].lines, func(n loadLine) bool { return n.Group == 4 })
	}
	b := newBalancer(x.s, was, nil, x.now)
	if d, _ := b.byHalves(); d != nil {
		t.Errorf("it is divided twice: %+v", d)
	}
	if got := burstsOf(b.busy[3]); got < 410 || got > 440 {
		t.Errorf("the new group is said to do %.0f thousandths of a core", got)
	}
	// ... but if a half is too busy itself
	x.now = x.now.Add(4 * 24 * time.Hour)
	x.busy = []float64{0.4, 0.3, 0.3, 0.8}
	if d, why := of(nil, nil, nil); d == nil || d.Of != 4 || d.New != 5 {
		t.Errorf("the busy half: %v, %q", d, why)
	}

	// no core is left for another
	x = newBalances(0, []int{2}, 0.9, 0.7)
	if d, why := newBalancer(x.s, x.notes(3), nil, x.now).byHalves(); d != nil || !strings.Contains(why, "no server has a core free") {
		t.Errorf("a third group on two cores: %v, %q", d, why)
	}
}

// With --spread, one value of the related key gets another group once all that have it are too busy.
func TestSpreadMore(t *testing.T) {
	x := newBalances(0, []int{8}, 0.8, 0.7, 0.2)
	x.s.Split = "order_id,related=symbol,spread=1,spread=ACME=2"
	data := map[int]map[string]int{1: {"ACME": 90, "BOLT": 10}, 2: {"ACME": 80, "CORK": 20}, 3: {"DUNE": 9}}
	d, why := newBalancer(x.s, x.asks(x.notes(3), 3, nil, data), nil, x.now).byHalves()
	if d == nil || d.Of != 1 || d.Only != "ACME" {
		t.Fatalf("%+v, %q", d, why)
	}
	if want := "ACME is in one more group, as all that have it are over 60% busy in bursts: group 4 gets half of what group 1 has of it"; d.What != want {
		t.Errorf("it says %q", d.What)
	}
	x.busy[1] = 0.3
	if d, why := newBalancer(x.s, x.asks(x.notes(3), 3, nil, data), nil, x.now).byHalves(); d == nil || d.Only != "" {
		t.Errorf("%+v, %q", d, why)
	}
}
