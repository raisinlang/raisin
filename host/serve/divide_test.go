package main

import (
	"fmt"
	"testing"
)

func TestDividedKeys(t *testing.T) {
	d := func(of, new int) division { return division{Of: of, split: split{New: new}, Done: true} }
	divs := []division{d(1, 3), d(1, 4), d(3, 5)}
	// each key is one group's, and what a group gives after a division it hadn't given before
	seen := map[int]int{}
	for k := 1; k <= 5; k++ {
		at, n := keysFor(k, 2, divs)
		for key := at; key < 200; key += n {
			if seen[key] != 0 {
				t.Errorf("groups %d and %d both give the key %d", seen[key], k, key)
			}
			seen[key] = k
		}
	}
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
