package main

import (
	"strings"
	"testing"
)

const positionsServices = "../../tests/groups/positions/positions.binpb"

func routesTo(t *testing.T, split string) *routes {
	t.Helper()
	rt, err := routesOf(split, positionsServices)
	if err != nil {
		t.Fatal(err)
	}
	return rt
}

func TestWhereMethodsGo(t *testing.T) {
	for _, c := range []struct{ split, place, price, book string }{
		{"order_id", "order_id", "", ""},
		{"order_id,affinity=symbol", "order_id", "symbol", ""}, // (as it was written until December 2026)
		{"order_id,account,related=symbol,spread=1,spread=ACME=2", "order_id", "symbol", "account"},
		{"order_id,account,Place.account", "account", "", "account"},
		{"order_id,Place.symbol", "symbol", "", ""},
	} {
		rt := routesTo(t, c.split)
		for _, m := range rt.methods {
			want, ok := map[string]string{"Place": c.place, "Price": c.price, "Book": c.book}[m.name]
			got := rt.place(m)
			if ok && !(got == want || want != "" && strings.HasSuffix(got, " its "+want)) {
				t.Errorf("%s: %s goes %q, not to its %q", c.split, m.name, got, want)
			}
		}
	}
}

func TestKeysThatAreWrong(t *testing.T) {
	for _, split := range []string{"Place.symbol", "order_id,order_id", "order_id,Place.no", "order_id,Place.symbol,account,Place.account",
		"order_id,related=order_id", "order_id,spread=2", "order_id,related=symbol,spread=ACME=2", "order_id,x=1", "order_id,", "related=symbol"} {
		if _, err := routesOf(split, positionsServices); err == nil {
			t.Errorf("%s is taken", split)
		}
	}
}

func TestKeysThatAreAdded(t *testing.T) {
	for _, c := range []struct {
		was, now string
		can      bool
	}{
		{"order_id", "order_id,account", true},
		{"order_id", "order_id,related=symbol", true},
		{"order_id,Book.account", "order_id,account", true}, // (Book goes by its account still)
		{"order_id,related=symbol", "order_id,account,related=symbol", true},
		{"order_id", "order_id,position_of.x", true},
		{"order_id", "account,order_id", false}, // (Place has both)
		{"order_id,account", "order_id", false},
		{"order_id,related=symbol", "order_id", false},
		{"order_id,related=symbol", "order_id,symbol", false},
		{"order_id,related=symbol", "order_id,account,Price.symbol,related=symbol", false},
		{"order_id", "order_id,account,Place.account", false},
		{"order_id,related=symbol", "order_id,related=symbol,spread=2", false},
		{"order_id,note.x", "order_id,note.y", false},
	} {
		if err := grows(routesTo(t, c.was), routesTo(t, c.now)); (err == nil) != c.can {
			t.Errorf("%s to %s: %v", c.was, c.now, err)
		}
	}
}
