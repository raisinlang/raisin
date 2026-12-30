// The keys that events are split by (--independent-by and --related-by;
// EXTENSIONS.md, "Groups"), and which groups each of them says.
//
// An independent key says where an event has to be: those with one value of it
// are taken by one group, one after another. There may be several, each for
// other methods: --independent-by=order_id,account has a method whose request
// has an order_id go by that, and else by its account. After a key come the
// methods, forms and components in which it has another name:
// order_id,Cancel.clordid,account,Book.acct.
//
// The related key says what the data is about that independent events share: a
// request with it and no independent key goes to every group (with
// --spread, to those that have the data of its value).
//
// All of it is kept as one text: order_id,account,related=symbol,spread=1,spread=ACME=4.
// (Until December 2026 `related=` was `affinity=`.)
package main

import (
	"cmp"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"google.golang.org/protobuf/reflect/protoreflect"
)

// routes says which group a request is for. It is never changed: another takes
// its place, for another release, or once a key was added.
type routes struct {
	split   string // the text that it was made of (keysText)
	keys    []independentKey
	related string             // --related-by's field, or ""
	spread  int                // --spread: how many groups have the data of one of its values; 0: all
	spreads map[string]int     // ... of these values, instead
	methods map[string]*method // by path
	unknown []string           // the names in keys' others that are no method's: a form's or a component's, or wrong
}

type independentKey struct {
	field string
	other map[string]string // its name in a method, form or component, by that one's name, where it is another
}

// keysText is how the text is written now.
func keysText(split string) string {
	return strings.ReplaceAll(split, ",affinity=", ",related=")
}

// keysOptions is the text as the options that say it.
func keysOptions(split string) string {
	var keys, spreads []string
	related := ""
	for _, part := range strings.Split(keysText(split), ",") {
		if f, ok := strings.CutPrefix(part, "related="); ok {
			related = " --related-by=" + f
		} else if s, ok := strings.CutPrefix(part, "spread="); ok {
			spreads = append(spreads, s)
		} else {
			keys = append(keys, part)
		}
	}
	out := "--independent-by=" + strings.Join(keys, ",") + related
	if len(spreads) > 0 {
		out += " --spread=" + strings.Join(spreads, ",")
	}
	return out
}

// routesOf reads the text of the keys, for the services of a descriptor set.
func routesOf(split, descriptorSet string) (*routes, error) {
	all := map[string]*method{}
	if descriptorSet != "" {
		files, err := readPool(descriptorSet)
		if err != nil {
			return nil, err
		}
		for _, m := range methods(files) {
			all[m.path] = m
		}
	}
	return routesFor(split, all)
}

func routesFor(split string, all map[string]*method) (*routes, error) {
	split = keysText(split)
	rt := &routes{split: split, methods: all, spreads: map[string]int{}}
	if split == "" {
		return rt, nil
	}
	bad := func(text string, args ...any) (*routes, error) {
		return nil, fmt.Errorf("%s: %s", keysOptions(split), fmt.Sprintf(text, args...))
	}
	names := map[string][]*method{}
	for _, m := range all {
		names[m.name] = append(names[m.name], m)
	}
	for _, part := range strings.Split(split, ",") {
		if f, ok := strings.CutPrefix(part, "related="); ok {
			if f == "" || strings.ContainsAny(f, ".=") || rt.related != "" {
				return bad("--related-by wants one FIELD")
			}
			rt.related = f
			continue
		}
		if s, ok := strings.CutPrefix(part, "spread="); ok {
			value, count, named := strings.Cut(s, "=")
			if !named {
				value, count = "", s
			}
			k, err := strconv.Atoi(count)
			if err != nil || k < 1 || !named && rt.spread != 0 || named && value == "" {
				return bad("--spread wants N, then VALUE=N for each value of the --related-by field that is to have another number of groups")
			}
			if named {
				rt.spreads[value] = k
			} else {
				rt.spread = k
			}
			continue
		}
		name, field, of := strings.Cut(part, ".")
		if name == "" || of && (field == "" || len(rt.keys) == 0) || strings.Contains(part, "=") {
			return bad("want FIELD, or FIELD,NAME.OTHER,... where a method, form or component NAME calls it OTHER, and then other keys the same way")
		}
		if !of {
			if slices.ContainsFunc(rt.keys, func(k independentKey) bool { return k.field == name }) {
				return bad("%s is there twice", name)
			}
			rt.keys = append(rt.keys, independentKey{name, map[string]string{}})
			continue
		}
		if _, was := rt.other(name); was != "" {
			return bad("%s can go by one key only", name)
		}
		if names[name] == nil {
			rt.unknown = append(rt.unknown, name)
		}
		for _, m := range names[name] {
			if m.input.Fields().ByName(protoreflect.Name(field)) == nil {
				return bad("%s: %s has no field %s", part, m.input.Name(), field)
			}
		}
		rt.keys[len(rt.keys)-1].other[name] = field
	}
	if len(rt.keys) == 0 {
		return bad("want a FIELD")
	}
	if slices.ContainsFunc(rt.keys, func(k independentKey) bool { return k.field == rt.related }) {
		return bad("%s can't be both", rt.related)
	}
	if (rt.spread != 0 || len(rt.spreads) > 0) && (rt.related == "" || rt.spread == 0) {
		return bad("--spread needs --related-by, and a number for every value first")
	}
	for _, m := range all {
		key, _ := rt.keyField(m)
		for _, fd := range []protoreflect.FieldDescriptor{key, rt.relatedOf(m)} {
			if fd != nil && (fd.IsList() || fd.IsMap() || fd.Message() != nil) {
				return bad("%s.%s isn't one value", m.input.Name(), fd.Name())
			}
		}
	}
	return rt, nil
}

// names is the independent keys, to be read: "order_id or account".
func (rt *routes) names() string {
	var out []string
	for _, k := range rt.keys {
		out = append(out, k.field)
	}
	return strings.Join(out, " or ")
}

// other is the field that is the key of the method, form or component name, and
// which key it is, if it was said (NAME.FIELD); else "".
func (rt *routes) other(name string) (int, string) {
	for i, k := range rt.keys {
		if f := cmp.Or(k.other[name], k.other[strings.TrimSuffix(name, "_request")]); f != "" {
			return i, f
		}
	}
	return 0, ""
}

// keyField is the field of m's requests that says which group, or nil, and
// which of the keys it is: the first that they have.
func (rt *routes) keyField(m *method) (protoreflect.FieldDescriptor, int) {
	if i, f := rt.other(m.name); f != "" {
		return m.input.Fields().ByName(protoreflect.Name(f)), i
	}
	for i, k := range rt.keys {
		if fd := m.input.Fields().ByName(protoreflect.Name(k.field)); fd != nil {
			return fd, i
		}
	}
	return nil, 0
}

// relatedField is the field of m's requests that --related-by names, if they
// have no keyField: such a request goes to every group. Else nil.
func (rt *routes) relatedField(m *method) protoreflect.FieldDescriptor {
	if fd, _ := rt.keyField(m); fd != nil {
		return nil
	}
	return rt.relatedOf(m)
}

// relatedOf is the field of m's requests that --related-by names, or nil.
func (rt *routes) relatedOf(m *method) protoreflect.FieldDescriptor {
	if rt.related == "" {
		return nil
	}
	return m.input.Fields().ByName(protoreflect.Name(rt.related))
}

// spreading says whether --spread was given.
func (rt *routes) spreading() bool { return rt.spread != 0 }

// needsRelated says whether an event that goes by key i needs the --related-by
// field too: with --spread, the first key's do, as they are taken where the
// data of its value is. Those of another key go by it alone: an account's have
// to be in one group, whatever symbols they name.
func (rt *routes) needsRelated(i int) bool { return rt.spreading() && i == 0 }

// ofKey is the group of an event with value v of key i, and a, the value of
// the --related-by field.
func (l *layout) ofKey(rt *routes, i int, v, a string) *group {
	first := l.of(v)
	if rt.needsRelated(i) {
		some := l.firstWith(rt, a)
		first = some[hashOf(v)%uint32(len(some))]
	}
	return l.half(first, i, rt.keys[i].field, v, a)
}

// posted is the key of a form or POST r, of body, for name: its value, which
// key it is, and whether it has one.
func (rt *routes) posted(r *http.Request, body []byte, name string) (string, int, bool) {
	if i, f := rt.other(name); f != "" {
		v, ok := requestValue(r, body, f)
		return v, i, ok
	}
	for i, k := range rt.keys {
		if v, ok := requestValue(r, body, k.field); ok {
			return v, i, true
		}
	}
	return "", 0, false
}

// postedTo is what a form or POST at path is for: /NAME or /api/NAME.
func postedTo(path string) string {
	parts := strings.Split(strings.Trim(path, "/"), "/")
	if len(parts) > 1 && (parts[0] == "api" || parts[0] == "admin") {
		parts = parts[1:]
	}
	return parts[0]
}

// conf is the keys as serve/serve.ray's start takes them.
func (rt *routes) conf() map[string]any {
	keys, other := []any{}, []any{}
	for _, k := range rt.keys {
		keys = append(keys, k.field)
		var names []string
		for name, f := range k.other {
			names = append(names, name+"."+f)
		}
		other = append(other, strings.Join(names, ","))
	}
	unknown := []any{}
	for _, n := range rt.unknown {
		unknown = append(unknown, n)
	}
	return map[string]any{"independent": keys, "other": other, "related": rt.related, "spread": rt.spreading(), "unknown": unknown}
}

// ---- a key that is added

// place says where m's requests go, or "" if they are refused.
func (rt *routes) place(m *method) string {
	key, i := rt.keyField(m)
	switch {
	case key != nil && rt.needsRelated(i) && rt.relatedOf(m) == nil:
		return ""
	case key != nil:
		return "to the group of its " + string(key.Name())
	case m.streaming:
		return "to every group"
	case rt.relatedField(m) != nil:
		return "to the groups of its " + rt.related
	}
	return ""
}

// moved says which of the methods that both have would have events elsewhere
// than before; nil: none. One that was refused has no events.
func moved(was, now *routes) error {
	for _, path := range slices.Sorted(maps.Keys(now.methods)) {
		m := was.methods[path]
		if m == nil {
			continue
		}
		if a, b := was.place(m), now.place(now.methods[path]); a != "" && a != b {
			return fmt.Errorf("%s goes %s, and that can't be changed, as there may be events of it already (now it would %s)", m.name, a, cmp.Or(strings.Replace(b, "to ", "go to ", 1), "be refused"))
		}
	}
	return nil
}

// grows says why the keys of now can't take the place of was's, whose events are
// split already; nil: they can. Keys can be added after those that there are,
// and a related key where there was none, as nothing that was taken goes
// elsewhere then.
func grows(was, now *routes) error {
	cant := func(why string) error {
		return fmt.Errorf("the events are split with %s, which can't become %s: %s", keysOptions(was.split), keysOptions(now.split), why)
	}
	if len(now.keys) < len(was.keys) || !slices.EqualFunc(was.keys, now.keys[:len(was.keys)], func(a, b independentKey) bool { return a.field == b.field }) {
		return cant("keys can only be added, after those that there are")
	}
	if was.related != "" && now.related != was.related {
		return cant("the related key can't be changed")
	}
	if now.spread != was.spread || !maps.Equal(now.spreads, was.spreads) {
		return cant("--spread can't be changed (yet)")
	}
	for _, n := range was.unknown {
		_, a := was.other(n)
		if _, b := now.other(n); a != b {
			return cant(fmt.Sprintf("%s goes by its %s", n, a))
		}
	}
	if err := moved(was, now); err != nil {
		return cant(err.Error())
	}
	return nil
}

// grow adds keys: to is the text of all. What was taken stays where it is.
// (note: false: only for this run)
func (g *groups) grow(to string, note bool) error {
	g.routing.Lock()
	defer g.routing.Unlock()
	was := g.routes.Load()
	if keysText(to) == was.split {
		return nil
	}
	now, err := routesFor(to, was.methods)
	if err == nil {
		err = grows(was, now)
	}
	if err != nil {
		return err
	}
	show := func() {}
	if g.shown.again != nil { // (which looks at the forms, too)
		if show, err = g.shown.again(now, was); err != nil {
			return err
		}
	} else if len(now.unknown) > 0 {
		return errUnknown(now)
	}
	if g.cluster != nil {
		for end := time.Now().Add(20 * time.Second); ; time.Sleep(200 * time.Millisecond) {
			_, err := g.cluster.answer(request{Op: "keys", Split: now.split, Was: was.split})
			var last final
			if err == nil {
				break
			} else if errors.As(err, &last) || time.Now().After(end) {
				return err
			}
		}
	}
	if note {
		if err := g.notes(now.split, g.at.Load().base); err != nil {
			return err
		}
	}
	g.routes.Store(now)
	show()
	say("the events are split with %s from now on", keysOptions(now.split))
	return nil
}

func errUnknown(rt *routes) error {
	return fmt.Errorf("%s: there is no method %s", keysOptions(rt.split), rt.unknown[0])
}

// follows takes in the keys that another server of the cluster has added.
func (g *groups) follows() {
	for {
		s, changed := g.cluster.now()
		if s != nil {
			if err := g.reroute(keysText(s.Split)); err != nil {
				say("taking in the keys %s: %v", keysOptions(s.Split), err)
				select {
				case <-g.closing:
					return
				case <-time.After(time.Second):
				}
				continue
			}
		}
		select {
		case <-g.closing:
			return
		case <-changed:
		}
	}
}

func (g *groups) reroute(split string) error {
	g.routing.Lock()
	defer g.routing.Unlock()
	was := g.routes.Load()
	if split == was.split {
		return nil
	}
	now, err := routesFor(split, was.methods)
	if err != nil {
		return err
	}
	show := func() {}
	if g.shown.again != nil {
		if show, err = g.shown.again(now, nil); err != nil {
			return err
		}
	}
	if err := g.notes(split, g.at.Load().base); err != nil {
		return err
	}
	g.routes.Store(now)
	show()
	say("the events are split with %s from now on", keysOptions(split))
	return nil
}
