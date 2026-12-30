// Requests that every group takes (EXTENSIONS.md, "Groups"): those that name only
// the --related-by field. The server in front hands each group what came while the
// group took the ones before, in one call: so they share the way there and
// back, the group's sync, and what its copies have to say to each other. Each
// group hears of them in the same order.
package main

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"slices"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/types/dynamicpb"
)

const (
	// relatedPath is the method by which a group is given them: a relatedBatch,
	// for a stream of relatedAnswers. The first message says that the program
	// has all of them, and is the answers that are there by then.
	relatedPath = "/raisinserve/Related"
	// relatedBytes is about how large a message of it may get
	relatedBytes = 1 << 20
	// innerBytes is the largest message between raisinserve's own processes:
	// one of a client's, 4 MB at most, and what is said about it
	innerBytes = 5 << 20
)

// relatedRequest is one of the batch. answer: the group's answer is what
// the client gets; else only a failure is said.
type relatedRequest struct {
	path   string
	data   []byte
	answer bool
}

// relatedAnswer is the answer to the request at that place in the batch.
type relatedAnswer struct {
	at int
	answer
}

func putBytes(out, data []byte) []byte {
	return append(binary.AppendUvarint(out, uint64(len(data))), data...)
}

// parts reads what putBytes and binary.AppendUvarint wrote.
type parts struct {
	in  []byte
	bad bool
}

func (p *parts) number() uint64 {
	v, n := binary.Uvarint(p.in)
	if n <= 0 {
		p.in, p.bad = nil, true
		return 0
	}
	p.in = p.in[n:]
	return v
}

func (p *parts) bytes() []byte {
	n := p.number()
	if n > uint64(len(p.in)) {
		p.in, p.bad = nil, true
		return nil
	}
	out := p.in[:n:n]
	p.in = p.in[n:]
	return out
}

var errRelated = status.Error(codes.Internal, "raisinserve's own message can't be read")

func putRequests(rs []relatedRequest) (out []byte) {
	for _, r := range rs {
		wanted := byte(0)
		if r.answer {
			wanted = 1
		}
		out = putBytes(putBytes(append(out, wanted), []byte(r.path)), r.data)
	}
	return out
}

func readRequests(in []byte) (rs []relatedRequest, err error) {
	p := parts{in: in}
	for len(p.in) > 0 {
		wanted := p.number() != 0
		rs = append(rs, relatedRequest{answer: wanted, path: string(p.bytes()), data: p.bytes()})
	}
	if p.bad {
		return nil, errRelated
	}
	return rs, nil
}

// errNotTaken is the answer to a request that the program wasn't given, as this
// copy of the group leads no more: it can be sent again.
var errNotTaken = errors.New("not taken")

const codeNotTaken, codeStale = 99, 98 // (no gRPC codes)

func putAnswer(out []byte, a relatedAnswer) []byte {
	out = binary.AppendUvarint(out, uint64(a.at))
	if a.err == errNotTaken {
		return putBytes(binary.AppendUvarint(out, codeNotTaken), nil)
	}
	if a.err == errStale {
		return putBytes(binary.AppendUvarint(out, codeStale), nil)
	}
	if a.err != nil {
		s := status.Convert(a.err)
		return putBytes(binary.AppendUvarint(out, uint64(s.Code())), []byte(s.Message()))
	}
	return putBytes(append(out, 0), a.data)
}

func readAnswers(in []byte) (as []relatedAnswer, err error) {
	p := parts{in: in}
	for len(p.in) > 0 {
		a := relatedAnswer{at: int(p.number())}
		code := codes.Code(p.number())
		if a.data = p.bytes(); code == codeNotTaken {
			a.err = errNotTaken
		} else if code == codeStale {
			a.err = errStale
		} else if code != codes.OK {
			a.err, a.data = status.Error(code, string(a.data)), nil
		}
		as = append(as, a)
	}
	if p.bad {
		return nil, errRelated
	}
	return as, nil
}

// ---- the server in front

// related is a request that groups take: the answer is the first one's, once
// all have it, or a failure.
type related struct {
	relatedRequest
	a    string       // its related key
	left atomic.Int32 // the groups that haven't answered
	mu   sync.Mutex
	out  answer
	done chan struct{}
	over func()
}

// answered notes a group's answer.
func (r *related) answered(first bool, a answer) {
	r.mu.Lock()
	if a.err != nil && r.out.err == nil {
		r.out.err = a.err
	} else if first {
		r.out.data = a.data
	}
	r.mu.Unlock()
	if r.left.Add(-1) == 0 {
		close(r.done)
		r.over()
	}
}

// toTake is one that a group is to be given.
type toTake struct {
	*related
	first bool
}

// everyGroup has each group of to take a request for m (one answer) that
// names only the related key: each keeps the data of its own. The answer is the
// first one's; a failure is any's. (The groups that did take
// it have it then: a client that sends it again has them take it twice,
// unless the program says `once`.)
func (g *groups) everyGroup(stream grpc.ServerStream, m *method, in []byte, rt *routes, a string) error {
	r := &related{relatedRequest: relatedRequest{path: m.path, data: in}, a: a, done: make(chan struct{})}
	g.busy.Add(1) // (until each group has it, whether or not the client waits)
	r.over = func() { g.busy.Add(-1) }
	g.relating.Lock() // (each group is to get them in the same order)
	to := g.at.Load().withData(rt, a)
	r.left.Store(int32(len(to)))
	for i, gr := range to {
		gr.take(toTake{r, i == 0})
	}
	g.relating.Unlock()
	select {
	case <-r.done:
	case <-stream.Context().Done():
		return status.FromContextError(stream.Context().Err()).Err()
	}
	if r.out.err != nil {
		return r.out.err
	}
	return stream.SendMsg(&r.out.data)
}

// take has the group be given r, after those that came before.
func (gr *group) take(r toTake) {
	gr.takingMu.Lock()
	defer gr.takingMu.Unlock()
	gr.toTake = append(gr.toTake, r)
	gr.takes()
}

// takes has the group be given what waits, if it isn't yet. Under takingMu.
func (gr *group) takes() {
	if !gr.taking && !gr.holds && len(gr.toTake) > 0 {
		gr.taking = true
		go gr.takeAll()
	}
}

// shares is for a group that was divided, and other, which has the other half (only: of what has that
// value of the related key): what waits for this one is for both; and so is what it is being
// given, if it comes back, as it was divided before that (giveBatch). Under relating.
func (gr *group) shares(other *group, only string) {
	gr.takingMu.Lock()
	defer gr.takingMu.Unlock()
	other.takingMu.Lock()
	defer other.takingMu.Unlock()
	gr.known, other.known = other.number, other.number
	gr.half, gr.only = other, only
	other.toTake = append(other.toTake, forOther(gr.toTake, only)...)
	if other.holds = gr.taking; !other.holds {
		gr.half = nil
		other.takes()
	}
}

// forOther is those of rs that the other half of a group is to be given too.
func forOther(rs []toTake, only string) (out []toTake) {
	for _, r := range rs {
		if only == "" || r.a == only {
			r.left.Add(1)
			out = append(out, toTake{r.related, false})
		}
	}
	return out
}

// lets has the other half be given what waits for it, once this one's batch that was on its way when it was
// divided is done with.
func (gr *group) lets() {
	gr.takingMu.Lock()
	other := gr.half
	gr.half = nil
	gr.takingMu.Unlock()
	if other != nil {
		other.takingMu.Lock()
		other.holds = false
		other.takes()
		other.takingMu.Unlock()
	}
}

// takeAll gives the group what waits, until nothing does.
func (gr *group) takeAll() {
	for {
		gr.takingMu.Lock()
		n, size := 0, 0
		for n < min(together, len(gr.toTake)) && (n == 0 || size+len(gr.toTake[n].data) <= relatedBytes) {
			size += len(gr.toTake[n].data)
			n++
		}
		batch, known := gr.toTake[:n:n], gr.known
		if gr.toTake = gr.toTake[n:]; n == 0 {
			gr.toTake, gr.taking = nil, false
		}
		gr.takingMu.Unlock()
		if n == 0 {
			return
		}
		took := make(chan struct{})
		go gr.giveBatch(batch, took, time.Now().Add(holding), known)
		<-took
		gr.lets()
	}
}

// giveBatch gives the group a batch, and notes its answers. took is closed once
// the program has it (an answer may come long after), or it failed. What the
// group says that it didn't take, as the copy asked leads no more, it is given
// again until limit. known: the newest division of the group that this server knew when it was its turn. If there
// was another, the group takes none of it, and is given it again, as the other half is.
func (gr *group) giveBatch(batch []toTake, took chan struct{}, limit time.Time, known int) {
	divided := func(batch []toTake) {
		ok := gr.g.newer(context.Background(), gr, known)
		gr.takingMu.Lock()
		now, other, only := gr.known, gr.half, gr.only
		gr.takingMu.Unlock()
		if !ok || other == nil {
			for _, r := range batch {
				r.answered(r.first, answer{err: errStale})
			}
			close(took)
			return
		}
		other.takingMu.Lock()
		other.toTake = append(forOther(batch, only), other.toTake...)
		other.takingMu.Unlock()
		gr.giveBatch(batch, took, time.Now().Add(holding), now)
	}
	again := func(rest []toTake) {
		if time.Now().After(limit) {
			for _, r := range rest {
				r.answered(r.first, answer{err: status.Error(codes.Unavailable, errNotLeading.Error())})
			}
			close(took)
			return
		}
		time.Sleep(5 * time.Millisecond)
		gr.giveBatch(rest, took, limit, known)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	ctx = metadata.AppendToOutgoingContext(ctx, epochMark, strconv.Itoa(known))
	requests := make([]relatedRequest, len(batch))
	for i, r := range batch {
		requests[i] = r.relatedRequest
		requests[i].answer = r.first
	}
	in := putRequests(requests)
	s, err := gr.open(ctx, &grpc.StreamDesc{ServerStreams: true}, relatedPath)
	if err == nil {
		if err = s.SendMsg(&in); err == nil || err == io.EOF { // (EOF: RecvMsg says why)
			err = s.CloseSend()
		}
	}
	first := true
	open := map[int]toTake{}
	for i, r := range batch {
		open[i] = r
	}
	for err == nil && len(open) > 0 {
		var out []byte
		if err = s.RecvMsg(&out); err != nil {
			break
		}
		var answers []relatedAnswer
		if answers, err = readAnswers(out); err != nil {
			break
		}
		var rest []toTake
		stale := false
		slices.SortStableFunc(answers, func(a, b relatedAnswer) int { return a.at - b.at }) // (what is given again: in that order)
		for _, a := range answers {
			r, is := open[a.at]
			if !is {
				continue
			}
			delete(open, a.at)
			if a.err == errNotTaken || a.err == errStale {
				rest, stale = append(rest, r), stale || a.err == errStale
			} else {
				r.answered(r.first, a.answer)
			}
		}
		if first && stale {
			go divided(rest)
		} else if first && len(rest) > 0 {
			go again(rest)
		} else if first {
			close(took)
		}
		first = false
	}
	if first && len(endOf(s).Get(notTaken)) > 0 {
		again(batch)
		return
	}
	if err == io.EOF {
		err = status.Errorf(codes.Unavailable, "%s stopped before it answered", gr)
	}
	for _, r := range open {
		r.answered(r.first, answer{err: err})
	}
	if first {
		close(took)
	}
}

// endOf is what ended s says at its end; s: nil if it wasn't begun.
func endOf(s grpc.ClientStream) metadata.MD {
	if s == nil {
		return nil
	}
	return s.Trailer()
}

// ---- a group

// takeRelated gives the program a batch of them.
func (g *grpcHost) takeRelated(stream grpc.ServerStream) error {
	came := time.Now()
	var in []byte
	if err := stream.RecvMsg(&in); err != nil {
		return err
	}
	requests, err := readRequests(in)
	if err != nil {
		return err
	}
	var ready []relatedAnswer                       // by the time the program has all of them
	late := make(chan relatedAnswer, len(requests)) // and later
	var rs []*arrived
	var at []int
	for i, q := range requests {
		g.methodsMu.RLock()
		m := g.served[q.path]
		g.methodsMu.RUnlock()
		if m == nil || m.streaming {
			ready = append(ready, relatedAnswer{i, answer{err: notServed(q.path)}})
			continue
		}
		req := dynamicpb.NewMessage(m.input)
		if err := proto.Unmarshal(q.data, req); err != nil {
			ready = append(ready, relatedAnswer{i, answer{err: status.Error(codes.InvalidArgument, err.Error())}})
			continue
		}
		at = append(at, i)
		rs = append(rs, &arrived{m: m, fields: fields(req, true), ch: make(chan answer, 1), done: make(chan struct{}), related: true, came: came, decoded: time.Now(), epoch: epochIn(stream.Context())})
	}
	inner := g.copies != nil && fromCopy(stream.Context())
	untaken := true
	for left, leftAt := rs, at; len(left) > 0; {
		if g.copies != nil {
			here, err := g.copies.route(stream.Context(), inner, func(ctx context.Context, to string) (bool, error) {
				if !untaken { // (the other would take all)
					return true, errNotLeading
				}
				return g.forward(ctx, stream, &method{path: relatedPath, streaming: true}, in, to)
			})
			if err == nil && !here {
				return nil
			}
			if err != nil {
				if errors.Is(err, errNotLeading) {
					err = errNotTaken
				}
				if untaken {
					if err == errNotTaken {
						err = g.notLeading()
					}
					if inner {
						stream.SetTrailer(metadata.Pairs(notTaken, "1"))
					}
					return status.Convert(err).Err()
				}
				for _, i := range leftAt {
					ready = append(ready, relatedAnswer{i, answer{err: err}})
				}
				break
			}
		}
		g.give(left...)
		var again []*arrived
		var againAt []int
		counted := 0
		for k, r := range left {
			if r.elsewhere {
				r.elsewhere, r.done = false, make(chan struct{})
				again, againAt = append(again, r), append(againAt, leftAt[k])
				continue
			}
			untaken = false
			if r.stale { // (it wasn't taken, but as some before it may have been, that is its answer)
				ready = append(ready, relatedAnswer{leftAt[k], answer{err: errStale}})
				continue
			}
			a := relatedAnswer{leftAt[k], answer{err: r.err}}
			if r.err == nil {
				select {
				case a.answer = <-r.ch:
					r.answered = time.Now()
				default:
					go func() {
						if r.counted {
							defer g.done()
						}
						late <- relatedAnswer{a.at, g.answerTo(stream.Context(), r.m, r.id, r.ch, &r.answered)}
						timesOf(r)
					}()
					continue
				}
			}
			ready = append(ready, a)
			timesOf(r)
			if r.counted {
				counted++
			}
		}
		g.mu.Lock()
		g.busy -= counted
		g.mu.Unlock()
		left, leftAt = again, againAt
	}
	for n := len(ready); ; n += len(ready) {
		var out []byte
		for _, a := range ready {
			if !requests[a.at].answer && a.err == nil {
				a.data = nil
			}
			if len(out) > 0 && len(out)+len(a.data) > relatedBytes {
				if err := stream.SendMsg(&out); err != nil {
					return err
				}
				out = nil
			}
			out = putAnswer(out, a)
		}
		if err := stream.SendMsg(&out); err != nil {
			return err
		}
		if n >= len(requests) {
			return nil
		}
		ready = []relatedAnswer{<-late}
		for more := true; more; {
			select {
			case a := <-late:
				ready = append(ready, a)
			default:
				more = false
			}
		}
	}
}
