// gRPC for raisinserve (EXTENSIONS.md, "gRPC"): the transport, with grpc-go,
// and the conversion of messages to the program's values and back. What
// the program serves and calls, and how requests and answers become its
// input and output, is serve/grpc.ray's.
//
// Messages are not compiled in: they are dynamic (dynamicpb), from the
// descriptor set, and travel as bytes (rawCodec).
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/credentials/insecure"
	"google.golang.org/grpc/health"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protodesc"
	"google.golang.org/protobuf/reflect/protoreflect"
	"google.golang.org/protobuf/reflect/protoregistry"
	"google.golang.org/protobuf/types/descriptorpb"
	"google.golang.org/protobuf/types/dynamicpb"
)

// rawCodec passes messages through as bytes: they are encoded and decoded
// here, from the descriptor set.
type rawCodec struct{}

func (rawCodec) Marshal(v any) ([]byte, error) {
	if b, ok := v.(*[]byte); ok {
		return *b, nil
	}
	if m, ok := v.(proto.Message); ok { // (the health service's)
		return proto.Marshal(m)
	}
	return nil, fmt.Errorf("rawCodec: can't marshal %T", v)
}

func (rawCodec) Unmarshal(data []byte, v any) error {
	if b, ok := v.(*[]byte); ok {
		*b = append([]byte(nil), data...)
		return nil
	}
	if m, ok := v.(proto.Message); ok {
		return proto.Unmarshal(data, m)
	}
	return fmt.Errorf("rawCodec: can't unmarshal into %T", v)
}

func (rawCodec) Name() string { return "proto" }

// method is a method of a service in the descriptor set.
type method struct {
	name, path, service string
	input, output       protoreflect.MessageDescriptor
	streaming           bool // the answer is a stream
	clientStreaming     bool // the request is
	// Of a method served: what the type checker finds of its requests
	// (compiler/ext/effects.ray, by serve/grpc.ray's plan): "NO_SIDE_EFFECTS",
	// "IDEMPOTENT" or "IDEMPOTENCY_UNKNOWN". That is what goes, not the
	// .proto's idempotency_level, which isn't read (the checker refuses a
	// program whose .proto says more than it finds).
	level string
	// now: its answer is made in the update that takes the request (not a
	// stream, nor keyed by what comes later), as the checker finds too.
	now bool
}

func methods(files *protoregistry.Files) []*method {
	var out []*method
	files.RangeFiles(func(fd protoreflect.FileDescriptor) bool {
		for i := 0; i < fd.Services().Len(); i++ {
			sd := fd.Services().Get(i)
			for j := 0; j < sd.Methods().Len(); j++ {
				md := sd.Methods().Get(j)
				out = append(out, &method{
					name:      string(md.Name()),
					path:      "/" + string(sd.FullName()) + "/" + string(md.Name()),
					service:   string(sd.FullName()),
					input:     md.Input(),
					output:    md.Output(),
					streaming: md.IsStreamingServer(),

					clientStreaming: md.IsStreamingClient(),
				})
			}
		}
		return true
	})
	sort.Slice(out, func(i, j int) bool { return out[i].path < out[j].path })
	return out
}

// ---- messages as the program's values

// unrecognized is the case of an enum's number that has no name
// (compiler/descriptors.ray).
const unrecognized = "UNRECOGNIZED"

// fields is a message as the fields of a struct: [(name, source)], each
// value written as the program's standard input reads it. Every field is
// there but a message and an `optional` field that isn't set; a oneof is
// one field, a case named as the member that is set (.email("a@b.com")), or
// None; a field id that is 0 (unset) is left out too, as one the
// sender didn't give (top: the message is a request's or reply's, not one
// inside it). (A member's key is its relation's name + "_id": a message's
// id is a field like any other.)
func fields(m protoreflect.Message, top bool) [][2]string {
	out := [][2]string{}
	fds := m.Descriptor().Fields()
	for i := 0; i < fds.Len(); i++ {
		fd := fds.Get(i)
		if od := oneof(fd); od != nil {
			if od.Fields().Get(0) == fd {
				v := "None"
				if set := m.WhichOneof(od); set != nil {
					v = "." + string(set.Name()) + "(" + source(set, m.Get(set)) + ")"
				}
				out = append(out, [2]string{string(od.Name()), v})
			}
			continue
		}
		if (fd.Kind() == protoreflect.MessageKind || fd.Kind() == protoreflect.GroupKind || fd.ContainingOneof() != nil) &&
			!fd.IsList() && !fd.IsMap() && !m.Has(fd) {
			continue
		}
		if top && fd.Name() == "id" && !m.Has(fd) {
			continue
		}
		out = append(out, [2]string{string(fd.Name()), source(fd, m.Get(fd))})
	}
	return out
}

// oneof is the oneof that fd is a member of, or nil: also for proto3's
// `optional`, whose oneof no one wrote.
func oneof(fd protoreflect.FieldDescriptor) protoreflect.OneofDescriptor {
	if od := fd.ContainingOneof(); od != nil && !od.IsSynthetic() {
		return od
	}
	return nil
}

func structSource(m protoreflect.Message) string {
	var parts []string
	for _, f := range fields(m, false) {
		parts = append(parts, fmt.Sprintf("%s = %s", f[0], f[1]))
	}
	return "struct(" + strings.Join(parts, ", ") + ")"
}

func source(fd protoreflect.FieldDescriptor, v protoreflect.Value) string {
	if fd.IsList() {
		l := v.List()
		parts := make([]string, l.Len())
		for i := range parts {
			parts[i] = source1(fd, l.Get(i))
		}
		return "[" + strings.Join(parts, ", ") + "]"
	}
	if fd.IsMap() {
		// a list of struct(key, value), by key: the input has no dicts
		type entry struct{ k, v string }
		var es []entry
		v.Map().Range(func(k protoreflect.MapKey, x protoreflect.Value) bool {
			es = append(es, entry{source1(fd.MapKey(), k.Value()), source1(fd.MapValue(), x)})
			return true
		})
		sort.Slice(es, func(i, j int) bool { return es[i].k < es[j].k })
		parts := make([]string, len(es))
		for i, e := range es {
			parts[i] = "struct(key = " + e.k + ", value = " + e.v + ")"
		}
		return "[" + strings.Join(parts, ", ") + "]"
	}
	return source1(fd, v)
}

func source1(fd protoreflect.FieldDescriptor, v protoreflect.Value) string {
	switch fd.Kind() {
	case protoreflect.BoolKind:
		if v.Bool() {
			return "True"
		}
		return "False"
	case protoreflect.Int32Kind, protoreflect.Sint32Kind, protoreflect.Sfixed32Kind,
		protoreflect.Int64Kind, protoreflect.Sint64Kind, protoreflect.Sfixed64Kind:
		return strconv.FormatInt(v.Int(), 10)
	case protoreflect.Uint32Kind, protoreflect.Fixed32Kind, protoreflect.Uint64Kind, protoreflect.Fixed64Kind:
		return strconv.FormatUint(v.Uint(), 10)
	case protoreflect.FloatKind, protoreflect.DoubleKind:
		f := v.Float()
		if math.IsInf(f, 0) || math.IsNaN(f) {
			return "None" // (the input has no infinities)
		}
		s := strconv.FormatFloat(f, 'g', -1, 64)
		if !strings.ContainsAny(s, ".eEn") {
			s += ".0"
		}
		return s
	case protoreflect.StringKind:
		return strconv.Quote(v.String())
	case protoreflect.BytesKind:
		return strconv.Quote(string(v.Bytes())) // (a string: the input has no bytes)
	case protoreflect.EnumKind:
		if ev := fd.Enum().Values().ByNumber(v.Enum()); ev != nil {
			return "." + string(ev.Name())
		}
		return "." + unrecognized + "(" + strconv.FormatInt(int64(v.Enum()), 10) + ")"
	case protoreflect.MessageKind, protoreflect.GroupKind:
		return structSource(v.Message())
	}
	return "None"
}

// message is a value of the program (as serve.ray reads one: a struct is
// a dict) as a message of type desc: the struct's fields named like the
// message's; others (its key, references) are left out, and so are None.
//
// Values are as JSON gives them (system/host.ray's json_encode): a dict is
// a map, a list or tuple a slice, a number a json.Number (an int's
// without "." or exponent), a case a map of "" (its name) and "values".
func toMessage(desc protoreflect.MessageDescriptor, v any) (*dynamicpb.Message, error) {
	m := dynamicpb.NewMessage(desc)
	d, ok := v.(map[string]any)
	if !ok {
		if s, ok := v.(string); ok {
			return nil, fmt.Errorf("%s: not made of literals and structs: %s", desc.FullName(), strconv.Quote(s))
		}
		return nil, fmt.Errorf("%s: want a struct, got %s", desc.FullName(), typeName(v))
	}
	names := make([]string, 0, len(d))
	for name := range d {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		if d[name] == nil {
			continue
		}
		if od := desc.Oneofs().ByName(protoreflect.Name(name)); od != nil && !od.IsSynthetic() {
			c, held, _ := caseOf(d[name])
			fd := od.Fields().ByName(protoreflect.Name(c))
			if fd == nil || len(held) != 1 {
				return nil, fmt.Errorf("%s: want a case of the oneof, .%s(...), got %s", od.FullName(), od.Fields().Get(0).Name(), typeName(d[name]))
			}
			if held[0] == nil {
				return nil, fmt.Errorf("%s.%s: the case holds None", od.FullName(), c)
			}
			if err := setField(m, fd, held[0]); err != nil {
				return nil, fmt.Errorf("%s.%s: %v", od.FullName(), c, err)
			}
			continue
		}
		fd := desc.Fields().ByName(protoreflect.Name(name))
		if fd == nil {
			continue
		}
		if od := oneof(fd); od != nil {
			return nil, fmt.Errorf("%s.%s: a member of the oneof %s: give that, as .%s(...)", desc.FullName(), name, od.Name(), name)
		}
		if err := setField(m, fd, d[name]); err != nil {
			return nil, fmt.Errorf("%s.%s: %v", desc.FullName(), name, err)
		}
	}
	return m, nil
}

// caseOf is the name of the case v and the values it holds.
func caseOf(v any) (string, []any, bool) {
	d, _ := v.(map[string]any)
	name, ok := d[""].(string)
	held, isList := d["values"].([]any)
	return name, held, ok && isList && len(d) == 2
}

// typeName is v's type, as the program names it.
func typeName(v any) string {
	switch x := v.(type) {
	case nil:
		return "NoneType"
	case bool:
		return "bool"
	case string:
		return "string"
	case json.Number:
		if isInt(x) {
			return "int"
		}
		return "float"
	case []any:
		return "list"
	case map[string]any:
		if name, _, ok := caseOf(v); ok {
			return "." + name
		}
		return "dict"
	}
	return fmt.Sprintf("%T", v)
}

func isInt(n json.Number) bool { return !strings.ContainsAny(string(n), ".eE") }

func elements(v any) ([]any, bool) {
	l, ok := v.([]any)
	return l, ok
}

func setField(m *dynamicpb.Message, fd protoreflect.FieldDescriptor, v any) error {
	if fd.IsMap() {
		mp := m.Mutable(fd).Map()
		add := func(k, x any) error {
			kv, err := value(fd.MapKey(), k)
			if err != nil {
				return fmt.Errorf("key: %v", err)
			}
			xv, err := value(fd.MapValue(), x)
			if err != nil {
				return fmt.Errorf("value: %v", err)
			}
			mp.Set(kv.MapKey(), xv)
			return nil
		}
		if d, ok := v.(map[string]any); ok {
			// (JSON's keys are strings: an int key is its digits)
			for k, x := range d {
				var key any = k
				if mk := fd.MapKey().Kind(); mk != protoreflect.StringKind && mk != protoreflect.BoolKind {
					key = json.Number(k)
				} else if mk == protoreflect.BoolKind {
					key = k == "true" || k == "True"
				}
				if err := add(key, x); err != nil {
					return err
				}
			}
			return nil
		}
		es, ok := elements(v)
		if !ok {
			return fmt.Errorf("want a dict or a list of struct(key, value), got %s", typeName(v))
		}
		for _, e := range es {
			d, ok := e.(map[string]any)
			k, kok := d["key"]
			x, xok := d["value"]
			if !ok || !kok || !xok {
				data, _ := json.Marshal(e)
				return fmt.Errorf("want struct(key = ..., value = ...), got %s", data)
			}
			if err := add(k, x); err != nil {
				return err
			}
		}
		return nil
	}
	if fd.IsList() {
		es, ok := elements(v)
		if !ok {
			return fmt.Errorf("want a list, got %s", typeName(v))
		}
		l := m.Mutable(fd).List()
		for i, e := range es {
			x, err := value(fd, e)
			if err != nil {
				return fmt.Errorf("[%d]: %v", i, err)
			}
			l.Append(x)
		}
		return nil
	}
	x, err := value(fd, v)
	if err != nil {
		return err
	}
	m.Set(fd, x)
	return nil
}

// value is v as one value of field fd.
func value(fd protoreflect.FieldDescriptor, v any) (protoreflect.Value, error) {
	bad := func() (protoreflect.Value, error) {
		return protoreflect.Value{}, fmt.Errorf("want %s, got %s", fd.Kind(), typeName(v))
	}
	num, isNum := v.(json.Number)
	intOK := isNum && isInt(num)
	str, isStr := v.(string)
	switch fd.Kind() {
	case protoreflect.BoolKind:
		b, ok := v.(bool)
		if !ok {
			return bad()
		}
		return protoreflect.ValueOfBool(b), nil
	case protoreflect.Int32Kind, protoreflect.Sint32Kind, protoreflect.Sfixed32Kind:
		n, err := strconv.ParseInt(string(num), 10, 32)
		if !intOK || err != nil {
			return bad()
		}
		return protoreflect.ValueOfInt32(int32(n)), nil
	case protoreflect.Int64Kind, protoreflect.Sint64Kind, protoreflect.Sfixed64Kind:
		n, err := strconv.ParseInt(string(num), 10, 64)
		if !intOK || err != nil {
			return bad()
		}
		return protoreflect.ValueOfInt64(n), nil
	case protoreflect.Uint32Kind, protoreflect.Fixed32Kind:
		n, err := strconv.ParseUint(string(num), 10, 32)
		if !intOK || err != nil {
			return bad()
		}
		return protoreflect.ValueOfUint32(uint32(n)), nil
	case protoreflect.Uint64Kind, protoreflect.Fixed64Kind:
		n, err := strconv.ParseUint(string(num), 10, 64)
		if !intOK || err != nil {
			return bad()
		}
		return protoreflect.ValueOfUint64(n), nil
	case protoreflect.FloatKind, protoreflect.DoubleKind:
		f, err := num.Float64()
		if !isNum || err != nil {
			return bad()
		}
		if fd.Kind() == protoreflect.FloatKind {
			return protoreflect.ValueOfFloat32(float32(f)), nil
		}
		return protoreflect.ValueOfFloat64(f), nil
	case protoreflect.StringKind:
		if !isStr {
			return bad()
		}
		return protoreflect.ValueOfString(str), nil
	case protoreflect.BytesKind:
		if !isStr {
			return bad()
		}
		return protoreflect.ValueOfBytes([]byte(str)), nil
	case protoreflect.EnumKind:
		name, held, ok := caseOf(v)
		if !ok {
			return protoreflect.Value{}, fmt.Errorf("want a case of enum %s, got %s", fd.Enum().FullName(), typeName(v))
		}
		if ev := fd.Enum().Values().ByName(protoreflect.Name(name)); ev != nil && len(held) == 0 {
			return protoreflect.ValueOfEnum(ev.Number()), nil
		}
		if name == unrecognized && len(held) == 1 {
			num, _ := held[0].(json.Number)
			if n, err := strconv.ParseInt(string(num), 10, 32); err == nil {
				return protoreflect.ValueOfEnum(protoreflect.EnumNumber(n)), nil
			}
		}
		return protoreflect.Value{}, fmt.Errorf("no value .%s in enum %s", name, fd.Enum().FullName())
	case protoreflect.MessageKind, protoreflect.GroupKind:
		m, err := toMessage(fd.Message(), v)
		if err != nil {
			return protoreflect.Value{}, err
		}
		return protoreflect.ValueOfMessage(m), nil
	}
	return bad()
}

// ---- the server and the client

// maxBehind is how many messages of a stream may wait for a client that
// doesn't read them as fast as they come; the stream of one further behind
// is ended.
const maxBehind = 10000

// answer is the answer to a request, or a message of its stream.
type answer struct {
	data []byte
	err  error
}

// grpcHost runs serve/grpc.ray's side: it is called under the lock
// (*mu) that serves the program one update at a time.
type grpcHost struct {
	sv        *serveRay // serve.ray (and grpc.ray), whose state is the server's
	mu        sync.Locker
	byName    map[string]*method       // the methods served and called, by name
	served    map[string]*method       // the methods served, by path
	methodsMu sync.RWMutex             // held with mu to change byName and served: to read them, one is enough
	waiting   map[string][]chan answer // (several: a request repeated, `take a M_request on unique id`)
	whose     map[chan answer]*waits   // of those that wait: whose they are, as the server in front said (divide.go)
	conns     map[string]*grpc.ClientConn
	targets   map[string]string // service ("" for any) -> address
	uncalled  bool              // calls aren't made, but fail (--mode=play)
	timeout   time.Duration
	load      *ledger         // what this server notes of how it does, if it is alone; or nil
	grouped   bool            // it is a group's: it takes relatedPath too
	calls     *callLog        // the calls made, for the next start (nil: no journal)
	tells     map[string]bool // the inputs that the program reads
	quick     map[string]bool // the methods whose requests request gives as text (serve/grpc.ray's now)
	busy      int             // requests (but streams) not answered yet, and calls
	qmu       sync.Mutex
	queue     []*arrived      // the requests that the program hasn't been given (under qmu)
	turn      chan struct{}   // full while somebody gives it some
	each      time.Duration   // about how long it takes for one
	current   *arrived        // the request that is being given the program alone, or nil
	began     time.Time       // ... when that began (for RAISINSERVE_TIMES)
	health    *health.Server  // what load balancers ask (stop.go)
	told      map[string]bool // the services that it knows
	closing   chan struct{}   // closed when the server stops: the streams end
	copies    *copies         // the server is one of several, or nil
	room      *room           // its disk: refused when it is nearly full (room.go), or nil
	// calling is done when this copy leads no more: its calls end
	calling     context.Context
	stopCalling context.CancelFunc
}

// leads says whether this server may take events: it is alone, or leads.
func (g *grpcHost) leads() bool { return g.copies == nil || g.copies.leadsNow() }

// notLeading refuses a request that another copy of the server may take.
func (g *grpcHost) notLeading() error {
	return status.Error(codes.Unavailable, errNotLeading.Error())
}

// call calls grpc.ray's function fn (serve/main.ray's "grpc." + fn), which
// is given the server's state first.
func (g *grpcHost) call(fn string, args ...any) (any, error) {
	v, _, err := g.sv.call("grpc."+fn, args...)
	return v, err
}

// request gives the program a request for m: what serve/grpc.ray's request
// gives, what after does, and maybe if after is to be called again. Under the
// lock.
func (g *grpcHost) request(m *method, fields [][2]string) (any, error) {
	text, plain := g.plain(m, fields)
	if !plain {
		return g.call("request", m.name, fields)
	}
	v, _, err := g.sv.callText("grpc.now", m.name, text)
	return v, err
}

// plain is the fields as grpc.now and grpc.many have them, if it can be one of
// those that gives the program such a request. Under the lock.
func (g *grpcHost) plain(m *method, fields [][2]string) (text string, ok bool) {
	parts := make([]string, len(fields))
	ok = g.quick[m.name]
	for i, f := range fields {
		parts[i] = f[0] + " = " + f[1]
		ok = ok && f[0] != "id"
	}
	text = strings.Join(parts, ", ")
	return text, ok && !strings.Contains(text, "\n")
}

// ---- requests that wait for the program
//
// One that comes while the program is busy waits in line. Whoever has the turn
// next gives the program those that came first, in one call if it can
// (grpc.many): so they share a sync, or what the copies have to say to each other,
// and one way from here to Node and back.

const (
	// together is how many requests one call is for at most, and
	// longest about how long it may take: their answers all wait for its end
	together = 64
	longest  = 5 * time.Millisecond
)

// arrived is a request that waits, or what came of it once done is closed.
type arrived struct {
	m      *method
	fields [][2]string
	ch     chan answer // is given its answer, or answers
	done   chan struct{}
	id     any   // its key
	err    error // it was refused
	// elsewhere: this copy of the server doesn't take it (any more)
	elsewhere bool
	counted   bool // it is one of busy
	// early: it was answered during the call that gave it to the program
	// (answerEarly), which closed done
	early   bool
	related bool // it names only the related key
	// epoch is what the server in front knows of the group's divisions, or -1: it isn't said; stale: it is
	// to know more first; key: whose it is, or nil (divide.go)
	epoch int
	stale bool
	key   *keyOf
	// with RAISINSERVE_TIMES (times.go): when it came, when the call that
	// gives it the program began and ended, and node's times of that call
	came, decoded, given, called, answered time.Time
	node                                   []float64
}

// give has the program get rs, after those that came before, and returns once it did.
func (g *grpcHost) give(rs ...*arrived) {
	g.qmu.Lock()
	g.queue = append(g.queue, rs...)
	g.qmu.Unlock()
	r := rs[len(rs)-1] // (the others are done before it)
	select {
	case <-r.done:
		return
	case g.turn <- struct{}{}:
	}
	// (in a goroutine of its own, which keeps the turn until r is done with:
	// r may be answered before the call that gives it ends, answerEarly, and
	// its handler then goes on)
	go func() {
		defer func() { <-g.turn }()
		for {
			select {
			case <-r.done:
				return
			default:
				g.giveNext()
			}
		}
	}()
	<-r.done
}

// giveNext gives the program the requests that came first. By whoever has the turn.
func (g *grpcHost) giveNext() {
	g.mu.Lock()
	defer g.mu.Unlock()
	most := together
	if g.each > 0 {
		most = max(1, min(most, int(longest/g.each)))
	}
	g.qmu.Lock()
	n := min(most, len(g.queue))
	next := g.queue[:n:n]
	g.queue = g.queue[n:]
	g.qmu.Unlock()
	defer func() {
		for _, r := range next {
			if !r.early {
				close(r.done)
			}
		}
	}()
	if g.copies != nil && !g.copies.takes() {
		for _, r := range next {
			r.elsewhere = true
		}
		return
	}
	if g.copies != nil {
		had := g.copies.epoch()
		next = slices.DeleteFunc(slices.Clone(next), func(r *arrived) bool {
			if r.stale = r.epoch >= 0 && r.epoch < had; r.stale {
				close(r.done)
			}
			return r.stale
		})
	}
	began, busy := time.Now(), g.sv.meter.took()
	var plain []*arrived
	var texts [][2]string
	giveMany := func() {
		given := time.Now()
		if len(plain) == 1 {
			g.cameAlone(plain[0], given)
		} else if len(plain) > 1 {
			g.cameAll(plain, texts)
		}
		timed(plain, given, g.sv)
		plain, texts = nil, nil
	}
	full := g.room.diskCritical()
	for _, r := range next {
		if g.served[r.m.path] == nil { // (a rollback)
			r.err = notServed(r.m.path)
			continue
		}
		if full {
			r.err = status.Error(codes.ResourceExhausted, errDiskFull.Error())
			continue
		}
		if !r.m.streaming {
			g.busy++
			r.counted = true
		}
		if text, ok := g.plain(r.m, r.fields); ok {
			plain, texts = append(plain, r), append(texts, [2]string{r.m.name, text})
			continue
		}
		giveMany()
		given := time.Now()
		g.cameAlone(r, given)
		timed([]*arrived{r}, given, g.sv)
	}
	giveMany()
	g.each = (3*g.each + time.Since(began)/time.Duration(max(1, n))) / 4
	k := 0
	for _, r := range next {
		if r.related {
			k++
		}
	}
	if k > 0 && g.sv.meter != nil {
		g.sv.meter.related.Add((g.sv.meter.took() - busy) * int64(k) / int64(n))
	}
}

// cameAlone is came, for r given the program in a call of its own, which
// may answer it before it ends (answerEarly). given: when it began.
func (g *grpcHost) cameAlone(r *arrived, given time.Time) {
	g.current, g.began = r, given
	defer func() { g.current = nil }()
	g.came(r, g.request)
}

// came notes what came of r, which request gives the program. Under the lock.
func (g *grpcHost) came(r *arrived, request func(*method, [][2]string) (any, error)) {
	res, err := request(r.m, r.fields)
	both := listOf(res)
	if err != nil {
		if r.early { // (answered: what else it did may be lost)
			fmt.Fprintln(os.Stderr, "raisinserve: grpc:", err)
			return
		}
		r.err = g.failed(err)
		return
	}
	if len(both) < 2 {
		return
	}
	if !r.early {
		g.wait(r, both[0])
	}
	g.did(both)
}

// answerEarly gives the request being given the program (g.current) its
// answer, which a call says before it ends (serve/host.ray's answer_early:
// after() gives what did, {"ready": [(method, id, value, error)]}), and lets
// it go: what else the call does goes out when it ends. times: node's
// until then, with RAISINSERVE_TIMES. Under the lock.
func (g *grpcHost) answerEarly(did any, times []float64) {
	d, _ := did.(map[string]any)
	for _, x := range listOf(d["ready"]) {
		t := listOf(x) // (method, id, value, error)
		name, _ := t[0].(string)
		r := g.current
		if r == nil || r.early || r.m.name != name || r.m.streaming {
			fmt.Fprintf(os.Stderr, "raisinserve: grpc: an early answer for %s, which isn't the request given\n", name)
			continue
		}
		var a answer
		if e := listOf(t[3]); e != nil {
			c, _ := e[0].(string)
			msg, _ := e[1].(string)
			a.err = status.Error(codeOf(c), msg)
		} else {
			a = g.encoded(r.m, t[2])
		}
		r.ch <- a
		r.id, r.early = t[1], true
		if r.counted { // (done with it here: its handler doesn't wait for the lock)
			g.busy--
			r.counted = false
		}
		if times != nil {
			r.given, r.called, r.node = g.began, time.Now(), times
		}
		close(r.done)
	}
}

// cameAll is came, for several that are given in one call.
func (g *grpcHost) cameAll(rs []*arrived, texts [][2]string) {
	res, err := g.call("many", texts)
	both := listOf(res)
	ids := []any{}
	if err == nil && len(both) == 2 {
		ids = listOf(both[0])
	}
	if err == nil && len(ids) != len(rs) {
		err = errors.New("serve/grpc.ray's many gave too few answers")
	}
	if err != nil {
		for _, r := range rs {
			r.err = g.failed(err)
		}
		return
	}
	for i, r := range rs {
		g.wait(r, ids[i])
	}
	g.did(both)
}

// failed is why a request has no answer.
func (g *grpcHost) failed(err error) error {
	if !g.leads() {
		return g.notLeading()
	}
	return internal(err)
}

// wait has r wait for its answer: id is its key, or (code, message), as it is refused.
func (g *grpcHost) wait(r *arrived, id any) {
	if e := listOf(id); e != nil {
		c, _ := e[0].(string)
		msg, _ := e[1].(string)
		r.err = status.Error(codeOf(c), msg)
		return
	}
	r.id = id
	key := waitKey(r.m.name, id)
	g.waiting[key] = append(g.waiting[key], r.ch)
	if r.key != nil && !r.m.streaming {
		g.whose[r.ch] = &waits{key: r.key, name: r.m.name, id: id}
	}
}

// did delivers what requests did: res is what grpc.request, now or many gave.
func (g *grpcHost) did(res []any) {
	g.deliver(res[1])
}

func notServed(path string) error {
	return status.Errorf(codes.Unimplemented, "%s: the program serves no such method (it would define %s_response)", path, lastPart(path))
}

// waitKey: a request's, by its method's name and its id (JSON).
func waitKey(name string, id any) string {
	data, _ := json.Marshal(id)
	return name + "\x00" + string(data)
}

// codeName is c as gRPC's documents write it: DEADLINE_EXCEEDED.
func codeName(c codes.Code) string {
	var b strings.Builder
	prev := ' '
	for _, r := range c.String() {
		if r >= 'A' && r <= 'Z' && prev >= 'a' && prev <= 'z' {
			b.WriteByte('_')
		}
		b.WriteRune(r)
		prev = r
	}
	return strings.ToUpper(b.String())
}

func codeOf(name string) codes.Code {
	for c := codes.OK; c <= codes.Unauthenticated; c++ {
		if strings.EqualFold(strings.ReplaceAll(c.String(), "_", ""), strings.ReplaceAll(name, "_", "")) {
			return c
		}
	}
	return codes.Unknown
}

// after delivers what the updates since the last look did (serve/grpc.ray's
// after): answers to the requests waiting, and new calls, which it starts.
// Under the lock.
func (g *grpcHost) after() {
	res, err := g.call("after")
	if err != nil {
		fmt.Fprintln(os.Stderr, "raisinserve: grpc:", err)
		return
	}
	g.deliver(res)
}

// deliver delivers what serve/grpc.ray's after gave. Under the lock.
func (g *grpcHost) deliver(res any) {
	d, _ := res.(map[string]any)
	for _, r := range listOf(d["ready"]) {
		t := listOf(r) // (method, id, value, error)
		name, _ := t[0].(string)
		chs := g.waiting[waitKey(name, t[1])]
		if chs == nil {
			continue
		}
		var a answer
		if e := listOf(t[3]); e != nil {
			c, _ := e[0].(string)
			msg, _ := e[1].(string)
			a.err = status.Error(codeOf(c), msg)
		} else {
			a = g.encoded(g.byName[name], t[2])
		}
		if !g.byName[name].streaming {
			delete(g.waiting, waitKey(name, t[1]))
			for _, ch := range chs {
				delete(g.whose, ch)
			}
		}
		for _, ch := range slices.Clone(chs) {
			select {
			case ch <- a:
			default: // (only a stream's fills up)
				g.drop(name, t[1], ch)
				close(ch)
			}
		}
	}
	for _, c := range listOf(d["calls"]) {
		t := listOf(c) // (method, id, value)
		name, _ := t[0].(string)
		m := g.byName[name]
		g.calls.called(madeCall{name, t[1], t[2]})
		if m.streaming {
			go g.invoke(m, t[1], t[2])
			continue
		}
		g.busy++
		go func() {
			g.invoke(m, t[1], t[2])
			g.done()
		}()
	}
}

// encoded is value v of the program as an answer of m's.
func (g *grpcHost) encoded(m *method, v any) (a answer) {
	msg, err := toMessage(m.output, v)
	if err == nil {
		a.data, err = proto.Marshal(msg)
	}
	if err != nil {
		a.err = internal(err)
	}
	return a
}

func internal(err error) error { return status.Error(codes.Internal, err.Error()) }

// done says that a request was answered, or a call was replied to.
func (g *grpcHost) done() {
	g.mu.Lock()
	g.busy--
	g.mu.Unlock()
}

// over notes that the call with that key (callKey) was replied to, or
// failed. told: the program's next line says so (reply gives it). Under the
// lock.
func (g *grpcHost) over(key string, told bool) error {
	switch {
	case g.copies == nil:
		g.calls.over(key, told)
	case !g.leads():
		return errNotLeading
	case told:
		g.copies.over = key // (noted with that line: copies.line)
	default:
		if err := g.copies.propose(entry{Over: key}); err != nil {
			return err
		}
		g.calls.over(key, false)
	}
	return nil
}

// reply gives the program the reply to call c, or a message of its stream,
// or its failure, (code, message). Under the lock.
func (g *grpcHost) reply(c madeCall, fieldsOut [][2]string, failure any) error {
	input := c.name + "_reply"
	if failure != nil {
		input = c.name + "_failure"
	}
	if m := g.byName[c.name]; failure != nil || !m.streaming {
		if err := g.over(callKey(c.name, c.id, c.v), g.tells[input]); err != nil {
			return err
		}
	}
	_, err := g.call("reply", c.name, c.id, fieldsOut, failure, c.v)
	return err
}

// fail tells the program that calls failed which the server that made them
// (this one before it was started, or another copy) had no reply to. Under
// the lock.
func (g *grpcHost) fail(cut []madeCall) error {
	for _, c := range cut {
		if g.byName[c.name] == nil { // (the program calls it no more)
			if err := g.over(callKey(c.name, c.id, c.v), false); err != nil {
				return err
			}
			continue
		}
		why := []string{codeName(codes.Unavailable), "the server stopped before the reply came: the call may have been made or not"}
		if err := g.reply(c, [][2]string{}, why); err != nil {
			return err
		}
	}
	return nil
}

// lead has this copy of the server answer requests, and make the calls.
// Under the lock.
func (g *grpcHost) lead() error {
	g.calling, g.stopCalling = context.WithCancel(context.Background())
	if err := g.fail(g.calls.cut()); err != nil {
		return err
	}
	g.after()
	g.tellHealth()
	return nil
}

// yield ends what only the copy that leads does: its requests fail, and may
// be sent again to the one that leads now. Under the lock.
func (g *grpcHost) yield() {
	g.stopCalling()
	g.tellHealth()
	clear(g.whose)
	for key, chs := range g.waiting {
		delete(g.waiting, key)
		for _, ch := range chs {
			select {
			case ch <- answer{err: g.notLeading()}:
			default: // (a stream's that is full)
			}
		}
	}
	if _, err := g.call("forget_all"); err != nil {
		fmt.Fprintln(os.Stderr, "raisinserve: grpc:", err)
	}
}

// callsOthers says whether the program makes calls. Under the lock.
func (g *grpcHost) callsOthers() bool {
	for _, m := range g.byName {
		if g.served[m.path] != m {
			return true
		}
	}
	return false
}

// follow notes what an update did that another copy of the server had this
// one's program make too: the calls, which the other makes. Under the lock.
func (g *grpcHost) follow() error {
	res, err := g.call("after")
	if err != nil {
		return err
	}
	d, _ := res.(map[string]any)
	for _, c := range listOf(d["calls"]) {
		t := listOf(c)
		name, _ := t[0].(string)
		g.calls.called(madeCall{name, t[1], t[2]})
	}
	return nil
}

// setup has serve/grpc.ray follow the program, which has started. The calls
// that ended with the server that made them (first: this one has made
// none) fail now. Under the lock.
func (g *grpcHost) setup(plan any, first bool) error {
	res, err := g.call("setup", plan)
	if err != nil {
		return err
	}
	pd, _ := plan.(map[string]any)
	g.quick = map[string]bool{}
	for _, x := range listOf(pd["quick"]) {
		g.quick[fmt.Sprint(x)] = true
	}
	g.tells = map[string]bool{}
	for _, x := range listOf(pd["reads"]) {
		g.tells[fmt.Sprint(x)] = true
	}
	var made []madeCall
	for _, c := range listOf(res) {
		t := listOf(c) // (method, id, value)
		name, _ := t[0].(string)
		made = append(made, madeCall{name, t[1], t[2]})
	}
	cut, err := g.calls.begin(made)
	if err != nil || !first || g.copies != nil { // (the copy that leads may have made them: lead)
		return err
	}
	return g.fail(cut)
}

// drop has ch wait no more for the request id of method name.
// Under the lock.
func (g *grpcHost) drop(name string, id any, ch chan answer) {
	delete(g.whose, ch)
	key := waitKey(name, id)
	left := slices.DeleteFunc(g.waiting[key], func(c chan answer) bool { return c == ch })
	if len(left) > 0 {
		g.waiting[key] = left
	} else if _, ok := g.waiting[key]; ok {
		delete(g.waiting, key)
		g.call("forget", name, id)
	}
}

func listOf(v any) []any {
	es, _ := elements(v)
	return es
}

// invoke makes a call of m (id: the call's id in the program; v: its
// value) and gives the program the answer, or each message of a stream.
func (g *grpcHost) invoke(m *method, id, v any) {
	tell := func(fieldsOut [][2]string, failure any) {
		g.mu.Lock()
		defer g.mu.Unlock()
		c := madeCall{m.name, id, v}
		if g.copies != nil && (!g.leads() || !g.calls.isOpen(callKey(m.name, id, v))) {
			return // (the copy that leads now has said that it failed)
		}
		if err := g.reply(c, fieldsOut, failure); err != nil {
			fmt.Fprintln(os.Stderr, "raisinserve: grpc:", err)
		}
		g.after()
	}
	fieldsOut := [][2]string{}
	var failure any // (code, message), if it failed
	fail := func(err error) {
		s := status.Convert(err)
		failure = []string{codeName(s.Code()), s.Message()}
	}
	if g.uncalled {
		fail(status.Error(codes.Unavailable, "it wasn't called: the program plays on a copy of a journal (--calls has it make calls)"))
	} else if req, err := toMessage(m.input, v); err != nil {
		fail(status.Error(codes.InvalidArgument, err.Error()))
	} else if data, err := proto.Marshal(req); err != nil {
		fail(status.Error(codes.InvalidArgument, err.Error()))
	} else if conn, err := g.conn(m.service); err != nil {
		fail(status.Error(codes.Unavailable, err.Error()))
	} else if m.streaming {
		if err := receive(g.calling, conn, m, data, func(msg protoreflect.Message) { tell(fields(msg, true), nil) }); err == nil {
			g.mu.Lock()
			if err := g.over(callKey(m.name, id, v), false); err != nil {
				fmt.Fprintln(os.Stderr, "raisinserve: grpc:", err)
			}
			g.mu.Unlock()
			return
		} else {
			fail(err)
		}
	} else {
		ctx, cancel := context.WithTimeout(g.calling, g.timeout)
		var out []byte
		err := conn.Invoke(ctx, m.path, &data, &out, grpc.ForceCodec(rawCodec{}))
		cancel()
		if err != nil {
			fail(err)
		} else {
			reply := dynamicpb.NewMessage(m.output)
			if err := proto.Unmarshal(out, reply); err != nil {
				fail(status.Error(codes.Internal, err.Error()))
			} else {
				fieldsOut = fields(reply, true)
			}
		}
	}
	tell(fieldsOut, failure)
}

// receive makes a call of m, whose answer is a stream, with the request
// data, and gives each message to got. It returns when the stream ends: nil,
// or why it failed.
func receive(ctx context.Context, conn *grpc.ClientConn, m *method, data []byte, got func(protoreflect.Message)) error {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stream, err := conn.NewStream(ctx, &grpc.StreamDesc{ServerStreams: true}, m.path, grpc.ForceCodec(rawCodec{}))
	if err != nil {
		return err
	}
	if err := stream.SendMsg(&data); err != nil && err != io.EOF { // (EOF: RecvMsg says why)
		return err
	}
	if err := stream.CloseSend(); err != nil {
		return err
	}
	for {
		var out []byte
		if err := stream.RecvMsg(&out); err == io.EOF {
			return nil
		} else if err != nil {
			return err
		}
		msg := dynamicpb.NewMessage(m.output)
		if err := proto.Unmarshal(out, msg); err != nil {
			return status.Error(codes.Internal, err.Error())
		}
		got(msg)
	}
}

func (g *grpcHost) conn(service string) (*grpc.ClientConn, error) {
	addr, ok := g.targets[service]
	if !ok {
		addr = g.targets[""]
	}
	g.mu.Lock() // (conns is shared by the calls)
	defer g.mu.Unlock()
	if c := g.conns[addr]; c != nil {
		return c, nil
	}
	c, err := grpc.NewClient(addr, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		return nil, err
	}
	g.conns[addr] = c
	return c, nil
}

// handle answers a request for any method: one the program serves, else
// Unimplemented.
func (g *grpcHost) handle(_ any, stream grpc.ServerStream) error {
	came := time.Now()
	path, _ := grpc.MethodFromServerStream(stream)
	if path == relatedPath && g.grouped {
		return g.takeRelated(stream)
	}
	g.methodsMu.RLock() // (a rollback may change what is served)
	m := g.served[path]
	g.methodsMu.RUnlock()
	if m == nil {
		return notServed(path)
	}
	var in []byte
	if err := stream.RecvMsg(&in); err != nil {
		return err
	}
	req := dynamicpb.NewMessage(m.input)
	if err := proto.Unmarshal(in, req); err != nil {
		return status.Error(codes.InvalidArgument, err.Error())
	}
	size := 1
	if m.streaming {
		size = maxBehind
	} else if g.load != nil {
		defer func() { g.load.waited(1, time.Since(came)) }()
	}
	ch := make(chan answer, size)
	inner := g.copies != nil && fromCopy(stream.Context())
	r := &arrived{m: m, fields: fields(req, true), ch: ch, done: make(chan struct{}), came: came, decoded: time.Now(), epoch: epochIn(stream.Context()), key: keyIn(stream.Context())}
	for {
		if g.copies != nil {
			here, err := g.copies.route(stream.Context(), inner, func(ctx context.Context, to string) (bool, error) {
				return g.forward(ctx, stream, m, in, to)
			})
			if err != nil && inner {
				stream.SetTrailer(metadata.Pairs(notTaken, "1"))
			}
			if errors.Is(err, errNotLeading) {
				return g.notLeading()
			} else if err != nil {
				return status.Convert(err).Err()
			} else if !here {
				return nil
			}
		}
		if g.give(r); !r.elsewhere {
			break
		}
		r.elsewhere, r.done = false, make(chan struct{})
	}
	if r.stale {
		stream.SetTrailer(metadata.Pairs(staleMark, "1"))
		return errStale
	}
	if r.counted {
		defer g.done()
	}
	if r.err != nil {
		return r.err
	}
	if m.streaming {
		return g.stream(stream, m, r.id, ch)
	}
	if times != nil {
		defer timesOf(r)
	}
	return g.await(stream, m, r.id, ch, &r.answered)
}

// await sends the answer to request id of m, which comes on ch (when: set
// to when it came).
func (g *grpcHost) await(stream grpc.ServerStream, m *method, id any, ch chan answer, when *time.Time) error {
	a := g.answerTo(stream.Context(), m, id, ch, when)
	if a.err != nil {
		return a.err
	}
	return stream.SendMsg(&a.data)
}

// answerTo waits for that answer.
func (g *grpcHost) answerTo(ctx context.Context, m *method, id any, ch chan answer, when *time.Time) answer {
	if _, ok := ctx.Deadline(); !ok {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, g.timeout)
		defer cancel()
	}
	select {
	case a := <-ch:
		*when = time.Now()
		return a
	case <-ctx.Done():
		g.mu.Lock()
		g.drop(m.name, id, ch)
		g.mu.Unlock()
		idText, _ := json.Marshal(id)
		return answer{err: status.Errorf(codes.DeadlineExceeded, "%s_response: no answer to request %s", m.name, idText)}
	}
}

// stream sends the messages of ch, the answers to request id of m, until the
// client leaves or one can't be sent.
func (g *grpcHost) stream(stream grpc.ServerStream, m *method, id any, ch chan answer) error {
	defer func() {
		g.mu.Lock()
		g.drop(m.name, id, ch)
		g.mu.Unlock()
	}()
	// (now, so that the client knows that the request was taken, though
	// there may be no message for a while)
	header := metadata.MD{}
	if g.copies != nil && fromCopy(stream.Context()) {
		header.Set(taken, "1")
	}
	if err := stream.SendHeader(header); err != nil {
		return err
	}
	send := func(a answer, ok bool) error {
		if !ok {
			return status.Errorf(codes.ResourceExhausted, "%s: more than %d messages behind", m.name, maxBehind)
		}
		if a.err != nil {
			return a.err
		}
		return stream.SendMsg(&a.data)
	}
	for {
		select {
		case a, ok := <-ch:
			if err := send(a, ok); err != nil {
				return err
			}
		case <-g.closing:
			// (what it was to be sent already goes first)
			g.mu.Lock()
			g.drop(m.name, id, ch)
			g.mu.Unlock()
			for {
				select {
				case a, ok := <-ch:
					if err := send(a, ok); err != nil {
						return err
					}
				default:
					return status.Error(codes.Unavailable, "the server is stopping")
				}
			}
		case <-stream.Context().Done():
			return status.FromContextError(stream.Context().Err()).Err()
		}
	}
}

func lastPart(path string) string { return path[strings.LastIndex(path, "/")+1:] }

// readPool reads a binary FileDescriptorSet.
func readPool(file string) (*protoregistry.Files, error) {
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	set := new(descriptorpb.FileDescriptorSet)
	if err := proto.Unmarshal(data, set); err != nil {
		return nil, fmt.Errorf("%s: %v", file, err)
	}
	return protodesc.NewFiles(set)
}
