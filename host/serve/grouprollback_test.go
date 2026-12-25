package main

import (
	"slices"
	"testing"
)

func TestGroupsBack(t *testing.T) {
	old := releaseNote{Made: "1", Before: "0", Date: "a"}
	upgraded := releaseNote{Made: "2", Before: "1", Date: "b"}
	back := releaseNote{Made: "1", Before: "2", Date: "c", RolledBack: true}
	again := releaseNote{Made: "2", Before: "1", Date: "d", RolledBack: true}
	for _, c := range []struct {
		what string
		are  []releaseNote
		want []int // nil: refused
	}{
		{"all are upgraded", []releaseNote{upgraded, upgraded}, []int{1, 2}},
		{"one isn't", []releaseNote{upgraded, old, upgraded}, []int{1, 3}},
		{"one has gone back", []releaseNote{upgraded, back, upgraded}, []int{1, 3}},
		{"all have", []releaseNote{back, back}, []int{1, 2}},
		{"one of those has come again", []releaseNote{back, again}, []int{1}},
		{"others came from elsewhere", []releaseNote{old, back}, nil},
		{"the first release", []releaseNote{{Made: "1", Date: "a"}}, nil},
	} {
		are := map[int]releaseNote{}
		for i, r := range c.are {
			are[i+1] = r
		}
		got, err := groupsBack(are)
		if !slices.Equal(got, c.want) || (err != nil) != (c.want == nil) {
			t.Errorf("%s: %v, %v", c.what, got, err)
		}
	}
}
