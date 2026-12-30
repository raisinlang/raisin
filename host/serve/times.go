// Where a request's time goes, for tools/exchange_times.mjs: with
// RAISINSERVE_TIMES=FILE, raisinserve appends a line to FILE for each
// request that it answers (but a stream's), once its answer is sent:
//
//	go DECODE WAIT CALL AFTER SEND node TOTAL PROGRAM JOURNAL
//
// in ms. Here: from the handler's start until the request waits for the
// program (receiving and decoding it, DECODE), until the call that gives it to
// the program begins (WAIT: for its turn, behind others), that call
// (CALL: through the pipes to host/serve_node.mjs and back), until its answer
// is there (AFTER: an answer that comes later, of another call), and until it
// is sent (SEND). And of the call, in node: all of it (TOTAL: serve.ray's
// work, the program's, and its journal's), the program's work on its lines
// (PROGRAM: host/called.mjs's converse) and waiting until its journal is on
// disk (JOURNAL: its settle). Requests given in one call (grpc.many) have that
// call's times each.
package main

import (
	"fmt"
	"os"
	"sync"
	"time"
)

var (
	times   *os.File // RAISINSERVE_TIMES's, or nil
	timesMu sync.Mutex
)

func init() {
	if path := os.Getenv("RAISINSERVE_TIMES"); path != "" {
		f, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
		if err != nil {
			fmt.Fprintf(os.Stderr, "raisinserve: RAISINSERVE_TIMES: %v\n", err)
			os.Exit(2)
		}
		times = f
	}
}

// timed notes when the call that gave the program rs began, and its end
// (now), with node's times of it.
func timed(rs []*arrived, given time.Time, sv *serveRay) {
	if times == nil {
		return
	}
	now := time.Now()
	for _, r := range rs {
		if !r.early { // (answerEarly noted its own)
			r.given, r.called, r.node = given, now, sv.times
		}
	}
}

// timesOf writes r's line, once its answer (or failure) was sent.
func timesOf(r *arrived) {
	if times == nil || r.given.IsZero() {
		return
	}
	sent := time.Now()
	ms := func(d time.Duration) float64 { return float64(d.Nanoseconds()) / 1e6 }
	node := [3]float64{}
	copy(node[:], r.node)
	timesMu.Lock()
	defer timesMu.Unlock()
	fmt.Fprintf(times, "go %.3f %.3f %.3f %.3f %.3f node %.3f %.3f %.3f\n",
		ms(r.decoded.Sub(r.came)), ms(r.given.Sub(r.decoded)), ms(r.called.Sub(r.given)),
		ms(r.answered.Sub(r.called)), ms(sent.Sub(r.answered)), node[0], node[1], node[2])
}
