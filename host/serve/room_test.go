package main

import "testing"

func TestFallRise(t *testing.T) {
	for _, c := range []struct {
		mins []int64
		span int
		fall int64
	}{
		{nil, 20, 0},
		{[]int64{100, 90, 80}, 20, 20},
		{[]int64{100, 90, 80}, 1, 10},
		{[]int64{100, -1, 50, 120, 60}, 2, 60},
		{[]int64{100, -1, 50, 120, 60}, 4, 60},
		{[]int64{100, 90, 120, 130, 40}, 4, 90},
		{[]int64{100, 90, 120, 130, 40}, 2, 90},
		{[]int64{10, 20, 30}, 5, 0},
	} {
		if got := fall(c.mins, c.span); got != c.fall {
			t.Errorf("fall(%v, %d) = %d, not %d", c.mins, c.span, got, c.fall)
		}
	}
	if got := rise([]int64{10, -1, 30, 5, 50}, 2); got != 45 {
		t.Errorf("rise = %d, not 45", got)
	}
}
