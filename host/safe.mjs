// safe.mjs — does a release do exactly what the last one did, as long as
// nothing comes in that the last one couldn't receive (`--mode=safe`;
// EXTENSIONS.md, "Checking a release")?
//
// Each program is simplified as if no new field, enum value or input ever
// came: what values each variable and field can then have is worked out
// (Facts), from the inputs into the stored rows and on, until nothing is
// added, and what follows from that is written in place of what is there: a
// condition that can't hold goes away, with all that depends on it. What is
// left of the two is then compared as it is written, definition by
// definition. So a yes is certain, and a no means only that it can't be told.
import { plain } from "./compare.mjs";

const isNode = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

// ---- the values that something can have: {c: Map of constants (key -> its
// node), s: what else: null, "any" (but None, which is always in c), {rec:
// Map of fields, open, extra: has it fields that the last release doesn't
// have}, {list: its elements'} or {cases: Map of name -> [value], open}}.
// With neither: it fails.

const name_ = (id) => ({ kind: "name", id });
const NONE = name_("None");
const constant = (key, node) => ({ c: new Map([[key, node]]), s: null });
const none = constant("None", NONE);
const truths = { true: constant("True", name_("True")), false: constant("False", name_("False")) };
const bool = { c: new Map([...truths.true.c, ...truths.false.c]), s: null };
const some = { c: new Map(), s: "any" };
const any = { c: none.c, s: "any" };
const fails = { c: new Map(), s: null };
const number = (n) => constant(`num ${n}`, { kind: "int", val: String(n) });
const noList = constant("[]", { kind: "list", elems: [] });
const shaped = (s) => ({ c: new Map(), s });
const failed = (v) => v.c.size === 0 && v.s === null;
const maybeNone = (v) => v.c.has("None");
const isNone = (v) => v.s === null && v.c.size === 1 && v.c.has("None");
const but = (v) => ({ c: new Map([...v.c].filter(([k]) => k !== "None")), s: v.s });
const single = (v) => {
  if (v.s === null && v.c.size === 1) return [...v.c.values()][0];
  if (v.c.size === 0 && v.s?.cases && !v.s.open && v.s.cases.size === 1) {
    const [[n, held]] = v.s.cases;
    if (held.length === 0) return { kind: "call", fn: name_("%prelude._case_new"), args: [{ name: null, star: "", value: { kind: "string", val: JSON.stringify(n) } }] };
  }
  return null;
};

function join(a, b, depth = 0) {
  if (a === b || failed(b)) return a;
  if (failed(a)) return b;
  const c = new Map([...a.c, ...b.c]);
  let s = a.s === null ? b.s : b.s === null ? a.s : meet(a.s, b.s, depth);
  if (c.size > 8 || depth > 6) s = "any";
  return s === "any" ? { c: c.has("None") ? none.c : new Map(), s } : { c, s };
}

function meet(a, b, depth) {
  if (a === "any" || b === "any") return "any";
  if (a.rec && b.rec) {
    const rec = new Map();
    for (const f of new Set([...a.rec.keys(), ...b.rec.keys()])) rec.set(f, a.rec.has(f) && b.rec.has(f) ? join(a.rec.get(f), b.rec.get(f), depth + 1) : any);
    return { rec, open: a.open || b.open, extra: a.extra ?? b.extra };
  }
  if (a.list && b.list) return { list: join(a.list, b.list, depth + 1), fresh: a.fresh || b.fresh };
  if (a.cases && b.cases) {
    const cases = new Map(a.cases);
    for (const [n, held] of b.cases) cases.set(n, cases.has(n) ? held.map((v, i) => join(v, cases.get(n)[i] ?? any, depth + 1)) : held);
    return { cases, open: a.open || b.open };
  }
  return "any";
}

const show = (v) => JSON.stringify(v, (k, x) => (x instanceof Map ? [...x.entries()].sort((p, q) => (p[0] < q[0] ? -1 : 1)) : k === "at" ? undefined : x));

/** The name of a relation or variable in v, somewhere, that has fields the last release didn't have; or null. */
function extra(v, depth = 0) {
  if (v.s === null || v.s === "any" || depth > 8) return null;
  if (v.s.extra) return v.s.extra;
  for (const x of v.s.rec?.values() ?? v.s.cases?.values() ?? [v.s.list]) for (const y of [x].flat()) {
    const n = extra(y, depth + 1);
    if (n) return n;
  }
  return null;
}

// Is v true, where that is known?
function truth(v) {
  if (failed(v) || v.s === "any") return null;
  const of = [...v.c.keys()].map((k) => !["None", "False", "num 0", 'str ""', "[]"].includes(k));
  if (v.s !== null) of.push(v.s.list ? null : true);
  return of.every((x) => x === of[0]) ? of[0] : null;
}

// Are a and b equal, where that is known?
function equal(a, b) {
  if (failed(a) || failed(b)) return null;
  if (a.s === null && b.s === null && a.c.size === 1 && b.c.size === 1) return [...a.c.keys()][0] === [...b.c.keys()][0];
  if ([...a.c.keys()].some((k) => b.c.has(k))) return null;
  if (a.s === "any" || b.s === "any") return a.s === "any" && b.s === null && b.c.size === 1 && isNone(b) ? false : b.s === "any" && isNone(a) ? false : null;
  if (a.s === null || b.s === null) return (a.s?.list && b.c.has("[]")) || (b.s?.list && a.c.has("[]")) ? null : false;
  if (a.s.cases && b.s.cases) {
    if (a.s.open || b.s.open) return null;
    const both = [...a.s.cases.keys()].filter((n) => b.s.cases.has(n));
    if (both.length === 0) return false;
    return a.c.size === 0 && b.c.size === 0 && single(a) && single(b) ? true : null;
  }
  return null;
}

// ---- what can come in

const ENUM = "UNRECOGNIZED";

// What a field of type t reads as where the sender didn't set it (serve/grpc.ray).
function unset(t) {
  if (t?.con === "opt" || t?.con === "None") return none;
  if (t?.con === "int") return number(0);
  if (t?.con === "float") return constant("num 0", { kind: "float", val: "0.0" });
  if (t?.con === "str") return constant('str ""', { kind: "string", val: '""' });
  if (t?.con === "bool") return truths.false;
  if (t?.con === "list") return noList;
  if (t?.cases?.[ENUM]) return shaped({ cases: new Map([[Object.keys(t.cases)[0], []]]), open: false });
  return any;
}

// What the last release could receive of what had type `had`, as the next one
// has it, with type `has`. added(path, case) says whether a case is new.
function received(had, has, added, extras, path = []) {
  if (had === "Any" || has === "Any" || !had || !has || had.fn || has.fn) return any;
  if (had.con === "opt" || has.con === "opt") {
    const v = received(had.con === "opt" ? had.args[0] : had, has.con === "opt" ? has.args[0] : has, added, extras, path);
    return join(none, v);
  }
  if (had.rec && has.rec) {
    const rec = new Map();
    let more = null;
    for (const [f, t] of Object.entries(has.rec)) {
      if (had.rec[f] !== undefined) rec.set(f, received(had.rec[f], t, added, extras, [...path, f]));
      else if (had.open) rec.set(f, any);
      else {
        rec.set(f, unset(t));
        more = path.join(".");
      }
    }
    return shaped({ rec, open: had.open || has.open, extra: more });
  }
  if (had.cases && has.cases) {
    const cases = new Map();
    for (const [n, t] of Object.entries(has.cases)) if (had.cases[n] !== undefined || !added(path, n)) cases.set(n, (t.args ?? []).map((x, i) => (had.cases[n]?.args?.[i] === undefined ? any : received(had.cases[n].args[i], x, added, extras, [...path, n]))));
    return shaped({ cases, open: had.open || has.open });
  }
  if (had.con === "list" && has.con === "list") return shaped({ list: received(had.args[0], has.args[0], added, extras, [...path, "[]"]) });
  return had.con === "bool" ? bool : some;
}

// Where the types of an input's fields differ, but for what is new: a path, or null.
function changedType(had, has, path) {
  if (had?.rec && has?.rec) {
    for (const [f, t] of Object.entries(had.rec)) {
      const at = has.rec[f] === undefined ? `${path}.${f}` : changedType(t, has.rec[f], `${path}.${f}`);
      if (at) return at;
    }
    return null;
  }
  if (had?.cases && has?.cases) {
    for (const [n, t] of Object.entries(had.cases)) if (has.cases[n] === undefined || JSON.stringify(t) !== JSON.stringify(has.cases[n])) return path;
    return null;
  }
  if (had?.con && has?.con && had.con === has.con && had.args.length === has.args.length) {
    for (const [i, t] of had.args.entries()) if (changedType(t, has.args[i], path)) return path;
    return null;
  }
  return JSON.stringify(had) === JSON.stringify(has) ? null : path;
}

// ---- simplifying

const MUTATES = new Set(["append", "extend", "insert", "pop", "remove", "clear", "sort", "reverse", "update", "setdefault", "popitem", "add", "discard"]);
const ELEMENTS = new Set(["sorted", "reversed", "list", "tuple"]);
const FILES = new Set(["write_file", "print", "eprint"]);
const COMPARES = new Set(["==", "!=", "<", ">", "<=", ">=", "in", "not in", "is", "is not"]);

function targets(t, out = []) {
  if (t.kind === "name") out.push(t.id);
  else for (const e of t.elems ?? []) targets(e, out);
  return out;
}

// All names in x, as often as they are there.
function names(x, out = []) {
  if (Array.isArray(x)) for (const v of x) names(v, out);
  else if (isNode(x)) {
    if (x.kind === "name") out.push(x.id);
    for (const [k, v] of Object.entries(x)) if (k !== "at" && k !== "case") names(v, out);
  }
  return out;
}

// The names that statements set, or whose value they may change.
function written(x, out = []) {
  if (Array.isArray(x)) for (const v of x) written(v, out);
  else if (isNode(x)) {
    if (x.kind === "assign") targets(x.lhs, out);
    if (x.kind === "assign" && x.lhs.kind !== "name") names(x.lhs, out);
    if (x.kind === "for") targets(x.target, out);
    if (x.kind === "def") out.push(x.name);
    if (x.kind === "call" && x.fn.kind === "dot" && MUTATES.has(x.fn.name)) names(x.fn.x, out);
    for (const [k, v] of Object.entries(x)) if (k !== "at") written(v, out);
  }
  return out;
}

const isBool = (e) => (e.kind === "binop" && COMPARES.has(e.op)) || (e.kind === "unop" && e.op === "not") || (e.kind === "name" && ["True", "False"].includes(e.id)) || (e.kind === "call" && e.fn.kind === "name" && ["from", "new", "matching", "bool"].includes(e.fn.id)) || (e.kind === "binop" && ["and", "or"].includes(e.op) && isBool(e.x) && isBool(e.y));
const literalOf = (e) => (e.kind === "int" || e.kind === "float" ? constant(`num ${Number(e.val)}`, e) : e.kind === "string" ? constant(`str ${e.val}`, e) : null);

class Facts {
  /** program: a Program; receives: input -> the values that may come, absent if none ever do. */
  constructor(program, receives) {
    this.p = program;
    this.receives = receives;
    this.state = new Map(); // variable -> its value, or its members'
    this.alive = new Set(); // the ones that ever get one, or change
    this.there = new Set(); // the relations that may have rows from before
    this.wholes = new Map(); // where -> the relation used whole there
    this.top = false; // is nothing known of the state?
    this.where = "";
  }

  // ---- what a name is

  own(def, field) {
    if (!def.cycles) {
      // (a field that is worked out from itself, over others, reads what they were)
      const reads = new Map([...def.fields.values()].map((f) => [f.name, new Set(this.p.refs(f.value).filter((r) => r.name === def.name && !r.before && r.field).map((r) => r.field))]));
      def.cycles = new Map();
      for (const f of def.fields.keys()) {
        const seen = new Set();
        const todo = [f];
        while (todo.length > 0) for (const g of reads.get(todo.pop()) ?? []) if (!seen.has(g)) {
          seen.add(g);
          todo.push(g);
        }
        def.cycles.set(f, seen);
      }
    }
    return def.cycles.get(field) ?? new Set();
  }

  // The value of variable `name` where def (its field) reads it.
  read(name, iter) {
    const { def } = this.at;
    const known = this.state.get(name);
    if (iter) return this.top || !known ? any : this.alive.has(name) || this.there.has(name) ? shaped({ list: but(known) }) : noList;
    if (name === def?.name && def.relation) {
      if (this.at.fresh) return none;
      if (this.top) return any;
      return join(none, known);
    }
    if (this.p.inputs.has(name)) {
      const v = this.receives.get(name);
      if (!v) return none;
      return this.at.sure === name ? v : join(none, v);
    }
    if (this.top || !known) return any;
    const arrives = def?.on && (def.on.events.includes(name) || def.on.maybe.includes(name));
    if (!this.alive.has(name) && !this.there.has(name) && (arrives || this.p.defs.get(name)?.relation)) return none;
    return join(none, known);
  }

  // v is used as it is, by what can tell what fields it has.
  sink(v) {
    const n = extra(v);
    if (n) this.wholes.set(this.where, n);
    return v;
  }

  dot(v, f) {
    if (failed(v)) return fails;
    if (v.s === "any" || v.s?.cases || v.s?.list || [...v.c.keys()].some((k) => k !== "None")) return any;
    const of = v.s === null ? none : (v.s.rec.get(f) ?? any);
    return maybeNone(v) ? join(none, of) : of;
  }

  // ---- expressions: {n: what is left of e, v: its value}

  sure(n, path, bound) {
    return this.p.mayFail(n, path, new Set(), bound) === null;
  }

  fold({ n, v }, cx) {
    const lit = single(v);
    return lit && n.kind !== lit.kind && this.sure(n, cx.path, cx.bound) ? { n: lit, v } : lit && n.kind === "name" && lit.kind === "name" ? { n: lit, v } : { n, v };
  }

  go(e, cx) {
    const r = this.step(e, cx);
    return this.fold(r, cx);
  }

  with(cx, more) {
    const env = new Map([...cx.env, ...more]);
    return { ...cx, env, bound: new Set(env.keys()) };
  }

  use(e, cx) {
    const r = this.go(e, cx);
    this.sink(r.v);
    return r;
  }

  step(e, cx) {
    const lit = literalOf(e);
    if (lit) return { n: e, v: lit };
    switch (e.kind) {
      case "name":
        return { n: e, v: this.nameValue(e, cx) };
      case "dot":
        return this.dotted(e, cx);
      case "binop":
        return this.binop(e, cx);
      case "unop": {
        const x = e.op === "not" ? this.test(e.x, cx) : this.use(e.x, cx);
        const t = e.op === "not" ? truth(x.v) : null;
        return { n: { ...e, x: x.n }, v: failed(x.v) ? fails : t !== null ? truths[!t] : e.op === "not" ? bool : some };
      }
      case "cond": {
        const t = this.test(e.test, cx);
        const is = truth(t.v);
        if (failed(t.v)) return { n: { ...e, test: t.n }, v: fails };
        if (is !== null && this.sure(t.n, cx.path, cx.bound)) return this.go(is ? e.then : e.else_, cx);
        const [a, b] = [this.go(e.then, cx), this.go(e.else_, cx)];
        return { n: { ...e, test: t.n, then: a.n, else_: b.n }, v: join(a.v, b.v) };
      }
      case "call":
        return this.call(e, cx);
      case "list":
      case "tuple": {
        const xs = e.elems.map((x) => this.go(x, cx));
        const v = xs.some((x) => failed(x.v)) ? fails : xs.length === 0 ? shaped({ list: some, fresh: true }) : shaped({ list: xs.map((x) => x.v).reduce((a, b) => join(a, b)), fresh: e.kind === "list" });
        return { n: { ...e, elems: xs.map((x) => x.n) }, v };
      }
      case "comp":
        return this.comp(e, cx);
      case "index": {
        const [x, i] = [this.go(e.x, cx), this.use(e.i, cx)];
        const v = failed(x.v) || failed(i.v) ? fails : x.v.s?.list ? x.v.s.list : any;
        if (!x.v.s?.list) this.sink(x.v);
        if (e.x.kind === "name" && e.x.keyed && !cx.env.has(e.x.id)) {
          const { name } = plain(e.x.id);
          return { n: { ...e, i: i.n }, v: this.top ? any : this.alive.has(name) || this.there.has(name) ? join(none, this.state.get(name) ?? any) : none };
        }
        return { n: { ...e, x: x.n, i: i.n }, v };
      }
      case "slice": {
        const x = this.go(e.x, cx);
        const n = { ...e, x: x.n };
        for (const [k, y] of Object.entries(e)) if (k !== "x" && k !== "at" && isNode(y)) n[k] = this.use(y, cx).n;
        return { n, v: x.v.s?.list ? shaped({ list: x.v.s.list, fresh: true }) : any };
      }
      case "lambda":
        return this.lambda(e, cx, []);
      default: {
        // (a dict, and what is only here: its parts, each used as it is)
        const each = (x) => (Array.isArray(x) ? x.map(each) : isNode(x) && x.kind ? this.use(x, cx).n : x);
        const n = {};
        for (const [k, x] of Object.entries(e)) n[k] = k === "at" ? x : each(x);
        return { n, v: any };
      }
    }
  }

  nameValue(e, cx) {
    const { id } = e;
    if (cx.env.has(id)) return cx.env.get(id);
    if (id === "None") return none;
    if (id === "True" || id === "False") return truths[id === "True"];
    const { name } = plain(id);
    if (cx.path === this.p.path && this.p.reactive(name)) return this.read(name, !!e.iter && !e.keyed);
    const m = this.p.meaning(name, cx.path);
    if (m?.values?.length === 1 && m.values[0].kind === "assign" && m.values[0].op === "=") return literalOf(m.values[0].rhs) ?? any;
    return any;
  }

  dotted(e, cx) {
    const { x } = e;
    if (x.kind === "name" && !cx.env.has(x.id) && cx.path === this.p.path) {
      const { name, before } = plain(x.id);
      const { def, field } = this.at;
      if (name === def?.name && def.relation && !x.iter) {
        // (its own value, as it was, reads as its type's zero where there is none, but before a `??`)
        const was = before || this.at.fresh || this.top || field === null || field === e.name || this.own(def, e.name).has(field) || !def.fields.has(e.name);
        if (was) return { n: e, v: cx.guarded ? this.dot(this.read(name, false), e.name) : any };
        return { n: e, v: this.state.get(name)?.s?.rec?.get(e.name) ?? none };
      }
    }
    // (an enum's value, by its name in the .proto file)
    if (x.kind === "dot" && x.x.kind === "name" && !cx.env.has(x.x.id)) {
      const m = this.p.meaning(x.x.id, cx.path);
      const r = m?.values?.length === 1 ? m.values[0].rhs : null;
      if (r?.kind === "call" && r.fn.kind === "dot" && r.fn.name === "file" && /^[A-Z][A-Z0-9_]*$/.test(e.name) && !/^[A-Z0-9_]+$/.test(x.name)) return { n: e, v: shaped({ cases: new Map([[e.name, []]]), open: false }) };
    }
    const r = this.go(x, { ...cx, guarded: false });
    return { n: { ...e, x: r.n }, v: this.dot(r.v, e.name) };
  }

  // e where only its truth counts.
  test(e, cx) {
    if (e.kind === "binop" && (e.op === "and" || e.op === "or")) return this.fold(this.both(e, cx, true), cx);
    return this.go(e, cx);
  }

  both(e, cx, only) {
    const or = e.op === "or";
    const x = only ? this.test(e.x, cx) : this.go(e.x, cx);
    if (failed(x.v)) return x;
    const t = truth(x.v);
    if (t === or) return x;
    const y = only ? this.test(e.y, cx) : this.go(e.y, cx);
    if (t === !or && this.sure(x.n, cx.path, cx.bound)) return y;
    const u = truth(y.v);
    if (u !== null && this.sure(y.n, cx.path, cx.bound) && (only || (isBool(x.n) && single(y.v)))) {
      if (u === !or) return x;
      if (this.sure(x.n, cx.path, cx.bound)) return { n: truths[or].c.get(or ? "True" : "False"), v: truths[or] };
    }
    return { n: { ...e, x: x.n, y: y.n }, v: failed(y.v) ? x.v : only || isBool({ ...e, x: x.n, y: y.n }) ? bool : join(x.v, y.v) };
  }

  binop(e, cx) {
    const { op } = e;
    if (op === "and" || op === "or") return this.both(e, cx, false);
    if (op === "??") {
      const x = this.go(e.x, { ...cx, guarded: true });
      const sure = this.sure(x.n, cx.path, cx.bound);
      if (failed(x.v) || (isNone(x.v) && sure)) return this.go(e.y, cx);
      if (!maybeNone(x.v) && sure) return x;
      const y = this.go(e.y, cx);
      return { n: { ...e, x: x.n, y: y.n }, v: join(but(x.v), y.v) };
    }
    if (op === "is" || op === "is not") {
      const x = this.go(e.x, { ...cx, guarded: true });
      const y = this.go(e.y, cx);
      const v = !isNone(y.v) ? bool : isNone(x.v) ? truths[op === "is"] : !maybeNone(x.v) && !failed(x.v) ? truths[op !== "is"] : failed(x.v) ? fails : bool;
      return { n: { ...e, x: x.n, y: y.n }, v };
    }
    if ((op === "in" || op === "not in") && ["list", "tuple"].includes(e.y.kind)) {
      const x = this.use(e.x, cx);
      const ys = e.y.elems.map((y) => this.use(y, cx));
      if (failed(x.v) || ys.some((y) => failed(y.v))) return { n: { ...e, x: x.n }, v: fails };
      const left = ys.filter((y) => equal(x.v, y.v) !== false || !this.sure(y.n, cx.path, cx.bound));
      const v = left.length === 0 ? truths[op !== "in"] : left.some((y) => equal(x.v, y.v)) ? truths[op === "in"] : bool;
      if (left.length === 1) return { n: { kind: "binop", op: op === "in" ? "==" : "!=", x: x.n, y: left[0].n, at: e.at }, v };
      return { n: { ...e, x: x.n, y: { ...e.y, kind: "tuple", elems: left.map((y) => y.n) } }, v };
    }
    const [x, y] = [this.go(e.x, cx), this.go(e.y, cx)];
    const n = { ...e, x: x.n, y: y.n };
    if (failed(x.v) || failed(y.v)) return { n, v: fails };
    if (op === "+" && [x, y].every((z) => z.v.s?.list && z.v.c.size === 0)) return { n, v: shaped({ list: join(x.v.s.list, y.v.s.list), fresh: true }) };
    this.sink(x.v);
    this.sink(y.v);
    if (op === "==" || op === "!=") {
      const is = equal(x.v, y.v);
      return { n, v: is === null ? bool : truths[is === (op === "==")] };
    }
    if (COMPARES.has(op)) {
      const [a, b] = [x.v, y.v].map((v) => (v.s === null && v.c.size === 1 && [...v.c.keys()][0].startsWith("num ") ? Number([...v.c.keys()][0].slice(4)) : NaN));
      if (Number.isNaN(a) || Number.isNaN(b) || !/[<>]/.test(op)) return { n, v: bool };
      return { n, v: truths[op === "<" ? a < b : op === ">" ? a > b : op === "<=" ? a <= b : a >= b] };
    }
    // (x + 0, x - 0 and x * 1 are x, where the constant is an int, and as little a value where x is None)
    const int = (z, k) => z.n.kind === "int" && z.v.c.has(`num ${k}`);
    const whole = (z) => this.sure(z.n, cx.path, cx.bound);
    if ((op === "+" || op === "-") && int(y, 0) && whole(x)) return x;
    if (op === "+" && int(x, 0) && whole(y)) return y;
    if (op === "*" && int(y, 1) && whole(x)) return x;
    if (op === "*" && int(x, 1) && whole(y)) return y;
    return { n, v: maybeNone(x.v) || maybeNone(y.v) ? any : some };
  }

  bind(t, v) {
    return t.kind === "name" ? [[t.id, v]] : (this.sink(v), targets(t).map((n) => [n, any]));
  }

  // The elements of v, where it is gone through.
  elements(all) {
    const v = but(all); // (going through None fails)
    if (v.s?.list && [...v.c.keys()].every((k) => k === "[]")) return v.s.list;
    if (v.s === null && v.c.size === 1 && v.c.has("[]")) return fails;
    this.sink(v);
    return any;
  }

  comp(e, cx) {
    let inner = cx;
    let never = false;
    const clauses = [];
    for (const c of e.clauses) {
      if (c.kind === "for") {
        const it = this.go(c.iter, inner);
        const of = this.elements(it.v);
        if (failed(it.v)) return { n: e, v: fails };
        never ||= failed(of);
        inner = this.with(inner, this.bind(c.target, failed(of) ? any : of));
        clauses.push({ ...c, iter: it.n });
      } else {
        const t = this.test(c.test, inner);
        const is = truth(t.v);
        never ||= is === false;
        if (is !== true || !this.sure(t.n, inner.path, inner.bound)) clauses.push({ ...c, test: t.n });
      }
    }
    if (never && e.comp === "list" && clauses.every((c) => this.sure(c.iter ?? c.test, inner.path, inner.bound))) return { n: noList.c.get("[]"), v: noList };
    const list = e.comp === "list" && isNode(e.body) && e.body.kind;
    const body = list ? this.go(e.body, inner) : null;
    const bodies = list ? body.n : Array.isArray(e.body) ? e.body.map((b) => this.use(b, inner).n) : isNode(e.body) ? this.use(e.body, inner).n : e.body;
    return { n: { ...e, clauses, body: bodies }, v: list ? shaped({ list: failed(body.v) ? any : body.v, fresh: true }) : some };
  }

  lambda(e, cx, given) {
    const again = written(cx.body ?? []);
    const env = new Map([...cx.env].map(([n, v]) => [n, again.filter((m) => m === n).length > 1 ? (this.sink(v), any) : v]));
    e.params.forEach((p, i) => env.set(p.name, p.star || p.default ? any : (given[i] ?? any)));
    const body = this.go(e.body, { ...cx, env, bound: new Set(env.keys()) });
    return { n: { ...e, params: e.params.map((p) => (p.default ? { ...p, default: this.use(p.default, cx).n } : p)), body: body.n }, v: some, gives: body.v };
  }

  // ---- calls

  call(e, cx) {
    const { fn } = e;
    if (fn.kind === "name" && !cx.env.has(fn.id)) {
      const { name } = plain(fn.id);
      if (name.startsWith("_case_") || fn.id.startsWith("%prelude._case_")) return this.caseCall(e, cx, fn.id.replace("%prelude.", ""));
      const m = this.p.meaning(name, cx.path);
      if (m?.def) return this.user(e, cx, m);
      if (!m) return this.builtin(e, cx, name);
    }
    if (fn.kind === "dot") {
      const x = this.go(fn.x, cx);
      const args = e.args.map((a) => ({ a, ...this.use(a.value, cx) }));
      this.sink(x.v);
      const n = { ...e, fn: { ...fn, x: x.n }, args: args.map((r) => ({ ...r.a, value: r.n })) };
      return { n, v: failed(x.v) || args.some((r) => failed(r.v)) ? fails : any };
    }
    const f = this.use(fn, cx);
    const args = e.args.map((a) => ({ a, ...this.use(a.value, cx) }));
    return { n: { ...e, fn: f.n, args: args.map((r) => ({ ...r.a, value: r.n })) }, v: args.some((r) => failed(r.v)) ? fails : any };
  }

  caseCall(e, cx, name) {
    const args = e.args.map((a) => this.go(a.value, cx));
    const n = { ...e, args: e.args.map((a, i) => ({ ...a, value: args[i].n })) };
    // (which cases it has only counts for the text of its error)
    if (name === "_case_fail") return { n: { ...n, args: n.args.slice(0, 1) }, v: fails };
    if (args.some((a) => failed(a.v))) return { n, v: fails };
    const of = JSON.parse(e.args[name === "_case_new" ? 0 : 1].value.val);
    if (name === "_case_new") return { n, v: shaped({ cases: new Map([[of, args.slice(1).map((a) => a.v)]]), open: false }) };
    const { v } = args[0];
    const cases = v.s?.cases && !v.s.open ? v.s.cases : null;
    if (name === "_case_get") return { n, v: cases?.get(of)?.[Number(e.args[2].value.val)] ?? any };
    if (isNone(v)) return { n, v: none };
    if (!cases) return { n, v: maybeNone(v) ? join(none, bool) : bool };
    const is = !cases.has(of) ? truths.false : cases.size === 1 ? truths.true : bool;
    return { n, v: maybeNone(v) ? join(none, is) : is };
  }

  builtin(e, cx, name) {
    if (name === "struct" && e.args.every((a) => a.name && !a.star)) {
      const args = e.args.map((a) => this.go(a.value, cx));
      const n = { ...e, args: e.args.map((a, i) => ({ ...a, value: args[i].n })) };
      return { n, v: args.some((a) => failed(a.v)) ? fails : shaped({ rec: new Map(e.args.map((a, i) => [a.name, args[i].v])), open: false, extra: null }) };
    }
    if (["from", "new", "matching"].includes(name)) {
      const by = e.args[e.args.length - 1].value;
      const t = by.kind === "name" && !cx.env.has(by.id) ? plain(by.id).name : null;
      const never = t !== null && !this.top && (this.p.inputs.has(t) ? !this.receives.has(t) : this.p.defs.has(t) && !this.alive.has(t));
      return { n: e, v: never ? truths.false : bool };
    }
    const first = e.args.length > 0 && !e.args[0].name && !e.args[0].star ? this.go(e.args[0].value, cx) : null;
    const of = first && (ELEMENTS.has(name) || name === "min" || name === "max") && (e.args.length === 1 || e.args.slice(1).every((a) => a.name)) ? first.v : null;
    const elem = of && (of.s?.list || of.c.has("[]")) ? (of.s?.list ?? any) : null;
    let keyed = false;
    const args = e.args.map((a, i) => {
      if (i === 0 && first) return first;
      if (elem && a.name === "key") {
        keyed = true;
        const f = a.value;
        if (f.kind === "lambda") return this.lambda(f, cx, [elem]);
        const m = f.kind === "name" && !cx.env.has(f.id) ? this.p.meaning(f.id, cx.path) : null;
        if (m?.def) return { n: this.special(m, [{ value: elem }], cx)?.n ?? (this.sink(elem), f), v: some };
        this.sink(elem);
      }
      return this.use(a.value, cx);
    });
    const n = { ...e, args: e.args.map((a, i) => ({ ...a, value: args[i].n })) };
    if (args.some((a) => failed(a.v)) || name === "fail") return { n, v: fails };
    if (first && !(elem && (keyed || !["sorted", "min", "max"].includes(name))) && !["len", "bool", "hasattr", "type"].includes(name)) this.sink(first.v);
    if (name === "len" && first.v.s === null && first.v.c.size === 1 && first.v.c.has("[]")) return { n, v: number(0) };
    if (elem && ELEMENTS.has(name)) return { n, v: first.v.s?.list ? shaped({ list: elem, fresh: true }) : noList };
    if (elem) return { n, v: elem };
    if (name === "bool" && first) return { n, v: truth(first.v) === null ? bool : truths[truth(first.v)] };
    if (["len", "str", "int", "float", "abs", "sum", "repr", "type", "round", "range"].includes(name)) return { n, v: some };
    return { n, v: name === "any" || name === "all" || name === "hasattr" ? bool : any };
  }

  user(e, cx, m) {
    const { params } = m.def;
    const given = [];
    const plainArgs = params.every((p) => !p.star) && e.args.every((a) => !a.star);
    let failing = false;
    const args = e.args.map((a, i) => {
      const r = this.go(a.value, cx);
      failing ||= failed(r.v);
      const at = a.name ? params.findIndex((p) => p.name === a.name) : i;
      if (plainArgs && at >= 0 && at < params.length) given[at] = { value: r.v, node: r.n };
      return r;
    });
    const spec = plainArgs ? this.special(m, given, cx) : null;
    if (!spec) {
      args.forEach((r) => this.sink(r.v));
      return { n: { ...e, args: e.args.map((a, i) => ({ ...a, value: args[i].n })) }, v: failing ? fails : any };
    }
    const kept = [];
    const left = params.filter((p, i) => {
      const keep = spec.uses.has(p.name) || (given[i] && !this.sure(given[i].node, cx.path, cx.bound));
      if (keep && given[i]) {
        const { node } = given[i];
        const read = node.reads ? fieldsOf(spec.n.def.body, p.name) : null; // (what is left of the function may read less)
        kept.push({ name: p.name, star: "", value: read && !read.includes(null) ? { ...node, reads: [...new Set(read)] } : node });
      }
      return keep;
    });
    const n = { ...e, fn: { ...spec.n, def: { ...spec.n.def, params: left } }, args: kept };
    return { n, v: failing ? fails : spec.v };
  }

  // Function m with these values for its parameters: {n, v, uses: the names in what is left of it}; null if it can't be told.
  special(m, given, cx) {
    const key = `${m.path} ${m.name}`;
    if (cx.calls.includes(key) || cx.calls.length > 12) return null;
    const { params, body } = m.def;
    const env = new Map();
    const base = { path: m.path, env: new Map(), bound: new Set(), calls: [...cx.calls, key], guarded: false, body };
    params.forEach((p, i) => {
      let v = given[i]?.value ?? (p.default ? this.go(p.default, base).v : any);
      if (v.s?.fresh && written(body).includes(p.name)) {
        this.sink(v);
        v = any;
      }
      env.set(p.name, v);
    });
    const r = this.block(body.filter((s, i) => !(i === 0 && s.kind === "expr" && (s.x ?? s.value)?.kind === "string")), { ...base, env, bound: new Set([...env.keys(), ...written(body)]) });
    const v = r.ends ? r.gives : join(r.gives, none);
    const stmts = shorter(r.out, (x) => this.sure(x, m.path, new Set([...params.map((p) => p.name), ...written(body)])));
    return { n: { kind: "special", path: m.path, def: { kind: "def", name: m.name, params, body: stmts } }, v, uses: new Set(names(stmts)) };
  }

  // Statements: {out: what is left, gives: what they return, ends: do they always, env}.
  block(stmts, cx) {
    const out = [];
    let gives = fails;
    let env = cx.env;
    const here = () => ({ ...cx, env });
    const set = (n, v) => {
      env = new Map(env);
      env.set(n, v);
    };
    // (after a loop, or what may change a list, nothing is known of what it sets)
    const forget = (x) => {
      for (const n of new Set(written(x))) if (cx.bound.has(n)) {
        if (env.has(n) && names(cx.body).filter((m) => m === n).length > names(x).filter((m) => m === n).length) this.sink(env.get(n));
        set(n, any);
      }
    };
    for (const s of stmts) {
      if (s.kind === "return") {
        const r = s.value ? this.go(s.value, here()) : { n: null, v: none };
        out.push({ ...s, value: r.n });
        return { out, gives: join(gives, r.v), ends: true, env };
      }
      if (s.kind === "if") {
        const t = this.test(s.test, here());
        if (failed(t.v)) return { out: [...out, { ...s, test: t.n }], gives, ends: true, env };
        const is = truth(t.v);
        const known = is !== null && this.sure(t.n, cx.path, cx.bound);
        const [a, b] = [is === false ? null : this.block(s.body, here()), is === true ? null : this.block(s.else_ ?? [], here())];
        for (const r of [a, b]) if (r) gives = join(gives, r.gives);
        if (known) out.push(...(a ?? b).out);
        else out.push({ ...s, test: t.n, body: a?.out ?? s.body, else_: b?.out ?? s.else_ });
        const left = [a, b].filter((r) => r && !r.ends);
        if (left.length === 0) return { out, gives, ends: true, env };
        const merged = new Map(left[0].env);
        for (const r of left.slice(1)) for (const n of new Set([...merged.keys(), ...r.env.keys()])) merged.set(n, merged.has(n) && r.env.has(n) ? join(merged.get(n), r.env.get(n)) : any);
        env = merged;
        continue;
      }
      if (s.kind === "for" || s.kind === "while") {
        const it = s.kind === "for" ? this.go(s.iter, here()) : null;
        if (it && failed(it.v)) return { out: [...out, { ...s, iter: it.n }], gives, ends: true, env };
        const of = it ? this.elements(it.v) : any;
        if (it && failed(of) && this.sure(it.n, cx.path, cx.bound)) continue;
        forget(s);
        const t = it ? null : this.test(s.test, here());
        if (it) for (const [n, v] of this.bind(s.target, failed(of) ? any : of)) set(n, written(s.body).includes(n) ? any : v);
        const r = this.block(s.body, here());
        gives = join(gives, r.gives);
        out.push({ ...s, ...(it ? { iter: it.n } : { test: t.n }), body: r.out });
        forget(s);
        continue;
      }
      if (s.kind === "assign") {
        const r = this.go(s.rhs, here());
        const lhs = s.lhs.kind === "name" ? s.lhs : this.targetOf(s.lhs, here());
        out.push({ ...s, lhs, rhs: r.n });
        if (failed(r.v)) return { out, gives, ends: true, env };
        if (s.lhs.kind === "name" && s.op === "=") {
          const mutable = r.v.s?.fresh && written(cx.body).filter((n) => n === s.lhs.id).length > 1;
          if (mutable) this.sink(r.v);
          set(s.lhs.id, mutable ? any : r.v);
        } else {
          this.sink(r.v);
          forget({ ...s, rhs: null });
        }
        forget(s.rhs);
        continue;
      }
      if (s.kind === "expr") {
        const r = this.go(s.x ?? s.value, here());
        out.push({ ...s, [s.x ? "x" : "value"]: r.n });
        if (failed(r.v)) return { out, gives, ends: true, env };
        forget(s);
        continue;
      }
      if (s.kind === "def") for (const n of names(s)) if (env.has(n)) {
        this.sink(env.get(n));
        set(n, any);
      }
      out.push(s);
      if (s.kind === "def") set(s.name, any);
      else if (!["pass", "break", "continue", "def"].includes(s.kind)) forget(s);
    }
    return { out, gives, ends: false, env };
  }

  targetOf(t, cx) {
    if (t.kind === "index") return { ...t, x: this.go(t.x, cx).n, i: this.use(t.i, cx).n };
    if (t.kind === "dot") return { ...t, x: this.go(t.x, cx).n };
    return t;
  }

  // ---- definitions

  // What is left of e, in def (its field), and its value.
  simple(e, def, field = null, more = {}) {
    this.at = { def, field, ...more };
    this.where = field === null ? def.name : `${def.name}.${field}`;
    this.wholes.delete(this.where);
    return this.go(e, { path: this.p.path, env: new Map(), bound: new Set(), calls: [], guarded: false });
  }

  simpleTest(e, def) {
    this.at = { def, field: null };
    this.where = def.name;
    if (!e) return { n: null, v: bool }; // (every change of what its fields read)
    return this.test(e, { path: this.p.path, env: new Map(), bound: new Set(), calls: [], guarded: false });
  }

  comes(name) {
    return this.p.inputs.has(name) ? this.receives.has(name) : this.p.defs.has(name) ? this.alive.has(name) || !!this.p.defs.get(name).source : true;
  }

  // Does def ever change, or get a member?
  live(def) {
    const { node } = def;
    if (def.relation && !def.loop) return truth(this.simpleTest(def.on.expr, def).v) !== false && (def.on.events.length === 0 || def.on.events.some((t) => this.comes(t)));
    if (def.loop) return !(this.simple(node.value, def).v.s === null && this.simple(node.value, def).v.c.has("[]")) && this.p.refs(node.value).some((r) => this.comes(r.name));
    if (node.on_expr) return truth(this.simpleTest(node.on_expr, def).v) !== false;
    if (node.on) return node.on.some((t) => this.comes(plain(t.id).name));
    if (node.cond && truth(this.simpleTest(node.cond, def).v) === false) return false;
    const refs = this.p.refs(node.value);
    return refs.length === 0 || refs.some((r) => r.name !== def.name && this.comes(r.name));
  }

  // v, as the checker's type of def's field has it: with None or not (it is refused then).
  typed(def, field, v) {
    const t = def.values.find(([p]) => p === (field ?? ""))?.[1];
    return t === undefined || t === "Any" || t.con === "opt" || t.con === "None" ? v : but(v);
  }

  // What def's old value, or its rows' (field), may be: an older release may
  // have made it, so only its type tells; null if it is worked out again.
  stored(old, def, field = null) {
    const had = old.defs.get(def.name);
    if (!had || had.relation !== def.relation || had.loop !== def.loop || (def.loop && !def.relation)) return null;
    if (field === null && !def.relation && this.p.derived(def.name)) return null;
    const t = field === null ? had.type : had.type?.rec?.[field];
    if (t === undefined) return null;
    return received(t, t, () => false, []);
  }

  /**
   * Work out the values of all variables. old: the last release (this one, or
   * the one before it), whose values are there; isExtra(def, field): didn't it
   * have that?
   */
  settle(old, isExtra) {
    const { defs } = this.p;
    for (const def of defs.values()) {
      this.state.set(def.name, none);
      if (old.defs.get(def.name)?.relation && def.relation) this.there.add(def.name);
    }
    for (let round = 0; ; round++) {
      let more = false;
      for (const def of defs.values()) {
        if (!this.alive.has(def.name) && this.live(def)) {
          this.alive.add(def.name);
          more = true;
        }
        const waits = def.node.on || def.node.on_expr || def.node.cond;
        const before = def.relation && !def.loop ? null : this.stored(old, def);
        if (!this.alive.has(def.name) && !this.there.has(def.name) && !before && (def.relation || def.loop || waits)) continue;
        let v;
        if (def.relation && !def.loop) {
          const rec = new Map();
          let extras = null;
          for (const f of def.fields.values()) {
            const r = this.simple(f.value, def, f.name);
            rec.set(f.name, this.stored(old, def, f.name) ?? this.typed(def, f.name, r.v));
            if (isExtra(def.name, f.name)) extras = def.name;
          }
          if (!rec.has("id")) rec.set("id", some);
          v = shaped({ rec, open: false, extra: extras });
        } else if (def.source) v = any;
        else if (def.loop && before) v = before;
        else if (def.loop) {
          const l = this.simple(def.node.value, def).v;
          v = l.s?.list ?? any;
          if (v.s?.rec && !v.s.rec.has("id")) v = shaped({ ...v.s, open: true });
        } else {
          v = this.simple(def.node.value, def).v;
          if (v.s?.rec && [...v.s.rec.keys()].some((f) => isExtra(def.name, f))) v = { ...v, s: { ...v.s, extra: def.name } };
          if (before) v = v.s?.rec && before.s?.rec ? { c: before.c, s: { ...before.s, rec: new Map([...v.s.rec, ...before.s.rec]), extra: v.s.extra } } : before;
        }
        const was = this.state.get(def.name);
        const now = round > 60 ? any : join(was, v);
        if (show(now) !== show(was)) {
          this.state.set(def.name, now);
          more = true;
        }
      }
      if (!more) return this;
    }
  }
}

// Statements without names for what is used once they are given (`x = o.qty`,
// `return x + 1`), so that it doesn't count whether there is one.
function shorter(stmts, sure) {
  const simple = (e) => ["name", "int", "float", "string"].includes(e.kind) || (e.kind === "dot" && simple(e.x)) || (e.kind === "unop" && simple(e.x)) || (e.kind === "binop" && simple(e.x) && simple(e.y)) || (e.kind === "cond" && simple(e.test) && simple(e.then) && simple(e.else_));
  const put = (x, n, e) => {
    if (Array.isArray(x)) return x.map((v) => put(v, n, e));
    if (!isNode(x)) return x;
    if (x.kind === "name" && x.id === n) return e;
    return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, k === "at" ? v : put(v, n, e)]));
  };
  const all = written(stmts);
  const walk = (list) => {
    let rest = list.map((s) => ({ ...s, ...(Array.isArray(s.body) ? { body: walk(s.body) } : {}), ...(Array.isArray(s.else_) ? { else_: walk(s.else_) } : {}) }));
    for (let i = 0; i < rest.length; i++) {
      const s = rest[i];
      if (s.kind !== "assign" || s.op !== "=" || s.lhs.kind !== "name" || !simple(s.rhs) || !sure(s.rhs)) continue;
      const n = s.lhs.id;
      const later = rest.slice(i + 1);
      const from = names(s.rhs);
      if (all.filter((m) => m === n).length > 1 || names(stmts).filter((m) => m === n).length !== names(later).filter((m) => m === n).length + 1) continue;
      if (written(later).some((m) => from.includes(m)) || later.some((x) => x.kind === "def")) continue;
      rest = [...rest.slice(0, i), ...put(later, n, s.rhs)];
      i--;
    }
    return rest;
  };
  // (what is set and never read)
  let out = walk(stmts);
  for (let n = -1; n !== out.length; ) {
    n = out.length;
    const read = names(out);
    out = out.filter((s) => !(s.kind === "assign" && s.op === "=" && s.lhs.kind === "name" && sure(s.rhs) && read.filter((m) => m === s.lhs.id).length === 1));
  }
  return out;
}

// ---- comparing

// (a component: typecheck/ says of it whether it can be asked)
const isComponent = (d) => d.asked !== undefined;

/**
 * Why it can't be told that `next` does what `old` (Programs) did for all that
 * old could receive: [{at, text}]. sent: the names of what is sent to other
 * systems.
 */
export function unsafe(old, next, sent = new Set()) {
  const out = [];
  const bad = (at, text) => out.push({ at, text: `not safe, as far as can be told: ${text}` });
  const why = (list, more) => (list.length > 0 ? ` (${[...new Set(list)].join("; ")})` : more ?? "");

  // the old program, as it is
  const olds = new Map();
  for (const [n, i] of old.inputs) olds.set(n, received(i.type, i.type, () => false, []));
  const was = new Facts(old, olds).settle(old, () => false);

  // what is new in what comes in
  const known = []; // cases that aren't new, though the .proto file didn't have them
  const required = [];
  const added = (input) => (path, n) => {
    if (path.length === 1 && refuses(old, olds, input, path[0])) return true;
    known.push(`.${n} isn't new: the last release takes a ${input}.${path.join(".")} that it doesn't know`);
    return false;
  };
  const news = new Map();
  for (const [n, i] of next.inputs) {
    const had = old.inputs.get(n);
    if (!had) continue;
    if (had.gone !== i.gone) bad(null, `the events of ${n} are ${i.gone ? "no longer kept" : "kept now"}`);
    if (had.type?.rec && i.type?.rec && had.type.open) {
      // (without a schema: what the last release had, whatever it was, if it did nothing with it)
      const rec = new Map();
      let more = null;
      const whole = !had.gone || usesWhole(old, n);
      for (const [f, t] of Object.entries(i.type.rec)) {
        const isNew = !had.reads.includes(f) && had.type.rec[f] === undefined && !whole;
        if (isNew) more = n;
        else if (!had.reads.includes(f)) known.push(`${n}.${f} isn't new: the last release ${had.gone ? "uses" : "keeps"} all of what it gets as ${n}`);
        if (isNew && t?.con !== "opt") required.push(`${n}.${f}`);
        rec.set(f, isNew ? none : any);
      }
      news.set(n, shaped({ rec, open: true, extra: more }));
      continue;
    }
    const at = changedType(had.type, i.type, n);
    if (at) bad(null, `${at} is of another type now`);
    news.set(n, received(had.type, i.type, added(n), [], []));
    if (news.get(n).s?.rec && news.get(n).s.extra !== null) news.get(n).s.extra = n;
  }
  for (const f of required) bad(null, `an event without ${f}, which is new, is refused now (read it as \`${f} ?? value\`)`);
  for (const n of old.inputs.keys()) if (!next.inputs.has(n)) bad(null, `${n} is no longer read`);
  const isExtra = (name, field) => {
    const d = old.defs.get(name);
    if (!d) return true;
    const fields = d.relation && !d.loop ? d.fields : new Map((d.node.value?.args ?? []).map((a) => [a.name, a]));
    return field !== "id" && !fields.has(field);
  };
  const is = new Facts(next, news).settle(old, isExtra);

  // `keep` and `once`, and what runs once at the start
  for (const [k, m] of old.marks) if (!next.marks.has(k) || next.print(next.marks.get(k)) !== old.print(m)) bad(next.marks.get(k)?.at, `\`${k}\` has changed`);
  for (const [k, m] of next.marks) if (!old.marks.has(k) && old.inputs.has(m.name)) bad(m.at, `\`${k}\` is new`);
  const starts = (p) => {
    const at = new Map();
    for (const [path, m] of Object.entries(p.data.modules)) for (const s of Object.values(m.values).flat()) if (!["assign", "keep", "once"].includes(s.kind)) at.set(p.print(s, path), s.at);
    return at;
  };
  const [before, after] = [starts(old), starts(next)];
  for (const [t, at] of after) if (!before.has(t)) bad(at, "what the program does when it starts has changed");
  if ([...before.keys()].some((t) => !after.has(t))) bad(null, "what the program does when it starts has changed");

  // definition by definition
  const texts = (f, e, def, field, more) => f.p.print(f.simple(e, def, field, more).n);
  const always = ({ n, v }) => (truth(v) === true && single(v) ? null : n);
  const fires = (f, def) => {
    const { node } = def;
    if (def.relation && !def.loop) return f.p.print({ on: f.simpleTest(def.on.expr, def).n, mode: def.on.mode, ids: [...def.on.ids].sort().join(" "), shared: def.on.events.filter((t) => f.comes(t)).map((t) => `${t} ${def.on.shared[t]}`).sort().join(" ") });
    const rest = Object.fromEntries(Object.entries(node).filter(([k]) => !["value", "on", "on_expr", "cond", "name", "implicit_id", "at"].includes(k)));
    return f.p.print({ rest, on: (node.on ?? []).map((t) => plain(t.id).name).filter((t) => f.comes(t)).sort().join(" "), on_expr: node.on_expr ? f.simpleTest(node.on_expr, def).n : null, cond: node.cond ? always(f.simpleTest(node.cond, def)) : null });
  };
  // What else than what is left of e makes the program work it out again.
  const others = (f, e, n) => {
    // (an event comes as a whole)
    const what = (r) => (f.p.inputs.has(r.name) ? r.name : `${r.name}.${r.field}`);
    const left = new Set(f.p.refs(n).map(what));
    return f.p.refs(e).filter((r) => f.comes(r.name) && !left.has(what(r))).filter((r) => {
      const v = f.state.get(r.name)?.s?.rec?.get(r.field);
      return !(v && isExtra(r.name, r.field) && f.p === next && [...v.c.keys()].filter((k) => k !== "None").length <= 1 && (v.s === null || single(but(v))));
    }).map(what);
  };
  const level = (p, def, n) => p.refs(n).every((r) => !r.before && (r.name === def.name ? def.relation && r.field !== null && !r.iter : def.relation ? p.defs.get(r.name)?.relation && !r.iter && !r.keyed : p.derived(r.name)));
  const same = (d, def, a, b, field, at) => {
    const what = field === null ? def.name : `${def.name}.${field}`;
    const [x, y] = [was.simple(a, d, field), is.simple(b, def, field)];
    const whole = is.wholes.get(is.where);
    if (whole) return bad(at, `${what} uses all of ${whole}, which has new fields`);
    if (old.print(x.n) !== next.print(y.n)) return bad(at, `${what} is worked out in another way, also without anything new${why(known)}`);
    const [p, q] = [others(was, a, x.n), others(is, b, y.n)];
    const more = [...q.filter((r) => !p.includes(r)), ...p.filter((r) => !q.includes(r))];
    if (more.length > 0 && !level(next, def, y.n)) bad(at, `${what} is also worked out again when ${more[0].replace(/\.null$/, "")} changes, and refers to events or to what it was before`);
  };
  // A field, or all of a variable, that the last release didn't have.
  const harmless = (def, field, e, at) => {
    const what = field === null ? def.name : `${def.name}.${field}`;
    const r = is.simple(e, def, field);
    r.v = is.typed(def, field, r.v);
    const fail = next.mayFail(r.n);
    if (failed(r.v) || fail) return void bad(at, `${what} is new, and an event for which it fails is refused now${why(fail ? [fail] : [])}`);
    if (!single(r.v) && def.values.find(([p]) => p === (field ?? ""))?.[2]) return void bad(at, `${what} is new, and an event for which it is None is refused now`);
    if (writes(next, r.n)) return void bad(at, `${what} is new, and writes a file`);
    return r;
  };
  const block = (d) => (d.relation || d.loop ? null : d.node.value?.kind === "call" && d.node.value.fn.id === "struct" && d.node.value.args.every((a) => a.name) ? d.node.value.args : null);

  for (const [name, d] of old.defs) {
    const def = next.defs.get(name);
    if (!def) {
      if (was.alive.has(name)) bad(null, `${name} is gone`);
      continue;
    }
    if (d.relation !== def.relation || d.loop !== def.loop || d.source !== def.source) {
      bad(def.at, `${name} is something else now`);
      continue;
    }
    if (fires(was, d) !== fires(is, def)) bad(def.at, `${name} ${def.relation && !def.loop ? "takes other events" : "is worked out at other times"}, also without anything new${why(known)}`);
    const parts = def.relation && !def.loop ? [d.fields, def.fields] : block(d) && block(def) ? [new Map(block(d).map((a) => [a.name, a])), new Map(block(def).map((a) => [a.name, a]))] : null;
    if (!parts) same(d, def, d.node.value, def.node.value, null, def.at);
    else {
      const [had, has] = parts;
      for (const [f, a] of had) if (has.has(f)) same(d, def, a.value, has.get(f).value, def.relation ? f : null, has.get(f).at ?? def.at);
      else if (f !== "del" || truth(was.simple(a.value, d, f).v) !== false) bad(def.at, `${name}.${f} is gone`);
      for (const [f, a] of has) {
        if (had.has(f)) continue;
        const r = harmless(def, def.relation ? f : null, a.value, a.at ?? def.at);
        if (!r) continue;
        if (f === "del") {
          if (truth(r.v) !== false) bad(a.at ?? def.at, `${name}.del is new, and may delete members`);
          continue;
        }
        if (a.idfield || a.id) bad(a.at ?? def.at, `${name}.${f} is new, and an id field`);
        const lit = single(r.v);
        const zero = isNone(r.v) || (/_(call|response)$/.test(name) && lit && truth(r.v) === false);
        if (sent.has(name) && !zero) bad(a.at ?? def.at, `${name}.${f} is new, and sent to other systems`);
        else if (!lit) {
          const twice = quiet(next, def, f, r.n, r.v) ? null : counts(next, name);
          if (twice) bad(a.at ?? def.at, `${name}.${f} is new, and may change when nothing else of ${name} does, which ${twice} would notice${why(known)}`);
        }
      }
    }
    if (sent.has(name) && !(def.relation && !def.loop)) {
      const n = extra(is.state.get(name));
      if (n && n !== name) bad(def.at, `${name}, which is sent to other systems, has all of ${n}, which has new fields`);
    } else if (sent.has(name)) for (const [f, v] of is.state.get(name).s?.rec ?? []) if (extra(v)) bad(def.fields.get(f)?.at ?? def.at, `${name}.${f}, which is sent to other systems, has all of ${extra(v)}, which has new fields`);
  }

  for (const [name, def] of next.defs) {
    if (old.defs.has(name) || def.source) continue;
    if (!is.alive.has(name) && (def.relation || def.loop || def.node.on || def.node.on_expr)) continue;
    if (name === "alarm") {
      bad(def.at, "alarm is new, and wakes the program");
      continue;
    }
    if (sent.has(name) && is.alive.has(name)) {
      bad(def.at, `${name} is new, and sent to other systems`);
      continue;
    }
    if (old.inputs.has(name)) {
      bad(def.at, `${name} was an input`);
      continue;
    }
    if (!def.relation || def.loop) {
      harmless(def, null, def.node.value, def.at);
      if (def.node.on_expr) harmless(def, null, def.node.on_expr, def.at);
      if (def.loop && def.relation) bad(def.at, `${name} is new, and may refuse an event whose elements have the same id`);
      continue;
    }
    const on = is.simpleTest(def.on.expr, def).n;
    const refusing = names(on).filter((n) => n === def.name).length > calls(on).filter((n) => n === "from").length;
    const ids = def.on.ids.filter((f) => f !== "id" || def.fields.has("id"));
    if (next.mayFail(on)) bad(def.at, `${name} is new, and its \`on\` may fail`);
    if (refusing) bad(def.at, `${name} is new, and its \`on\`, with new() or matching(), refuses the events that it isn't true for`);
    else {
      const shares = def.on.events.filter((t) => is.comes(t)).map((t) => [t, def.on.shared[t]]);
      const loose = shares.find(([, how]) => how === "maybe");
      if (loose) bad(def.at, `${name} is new, and may refuse ${loose[0]}, which may not have the id field that the two have in common`);
      else if (ids.length > 1 || (ids.length === 1 && shares.some(([, how]) => how !== "yes"))) bad(def.at, `${name} is new, and refuses an event ${ids.length > 1 ? `whose ${ids.join(" and ")} are those of two members` : `with the ${ids[0]} of a member that is there`}`);
    }
    for (const f of def.fields.values()) harmless(def, f.name, f.value, f.at);
  }

  // what pages, /api and the prompt ask
  const m = [old, next].map((p) => p.main.defs);
  for (const [n, d] of Object.entries(m[0])) {
    if (!isComponent(d)) continue;
    const e = m[1][n];
    if (!e || !isComponent(e)) {
      bad(e?.at, `${n}, which pages can ask, is ${e ? "something else now" : "gone"}`);
      continue;
    }
    const asked = (f, def) => {
      f.at = { def: null, field: null };
      f.where = `${n}()`;
      const r = f.special({ def, path: f.p.path, name: n }, def.params.map((p) => (d.params.some((q) => q.name === p.name) ? { value: any } : undefined)), { calls: [] });
      // (each field is set by a statement of its own, and the struct made of them)
      const body = r.n.def.body.slice(0, -1);
      const args = r.n.def.body[r.n.def.body.length - 1]?.value?.args ?? [];
      const sets = new Map(body.filter((s) => s.kind === "assign" && s.lhs.kind === "name").map((s) => [s.lhs.id, s.rhs]));
      const fields = new Map(args.map((a) => [a.name, a.value.kind === "name" && sets.has(a.value.id) ? sets.get(a.value.id) : a.value]));
      return { rest: f.p.print({ body: body.filter((s) => !(s.kind === "assign" && fields.has(s.lhs.id))) }), fields };
    };
    const [a, b] = [asked(was, d), asked(is, e)];
    if (e.params.slice(0, d.params.length).some((p, i) => p.name !== d.params[i].name) || e.params.slice(d.params.length).some((p) => !p.default)) bad(e.at, `${n}, which pages can ask, has other parameters`);
    const differs = a.rest !== b.rest ? "" : [...a.fields].find(([f, x]) => !b.fields.has(f) || old.print(x) !== next.print(b.fields.get(f)))?.[0];
    if (differs !== undefined) bad(e.at, `${n}${differs && `.${differs}`}, which pages can ask, is worked out in another way, also without anything new${why(known)}`);
  }
  return out;
}

// Does new field f of relation def, worked out as e, only change when the
// member's others do, or never once it is there?
function quiet(p, def, f, e, v) {
  if (e.kind === "binop" && e.op === "??" && e.x.kind === "dot" && e.x.x.kind === "name" && e.x.x.id === def.name && e.x.name === f && !maybeNone(v)) return true;
  return p.refs(e).every((r) => r.name === def.name && !r.before && !r.iter && r.field !== null && r.field !== f);
}

function fieldsOf(e, name, out = []) {
  if (Array.isArray(e)) for (const x of e) fieldsOf(x, name, out);
  else if (isNode(e)) {
    if (e.kind === "dot" && e.x.kind === "name" && e.x.id === name) out.push(e.name);
    else {
      if (e.kind === "name" && e.id === name) out.push(null);
      for (const [k, v] of Object.entries(e)) if (k !== "at") fieldsOf(v, name, out);
    }
  }
  return out;
}

// What counts how often relation `name` changes, or keeps what it once was: a variable's name, or null.
function counts(p, name, seen = new Set([name])) {
  for (const def of p.defs.values()) {
    const e = def.relation && !def.loop ? [def.on.expr, ...[...def.fields.values()].map((f) => f.value)] : [p.whole(def)];
    if (def.name === name || seen.has(def.name) || !e.some((x) => p.refs(x).some((r) => r.name === name))) continue;
    seen.add(def.name);
    const pure = def.relation && !def.loop ? [...def.fields.values()].every((f) => p.refs(f.value).every((r) => !r.before && !r.iter && (r.name === def.name ? r.field !== null && r.field !== f.name : p.defs.get(r.name)?.relation))) : p.derived(def.name);
    if (!pure) return def.name;
    const more = counts(p, def.name, seen);
    if (more) return more;
  }
  return null;
}

function calls(x, out = []) {
  if (Array.isArray(x)) for (const v of x) calls(v, out);
  else if (isNode(x)) {
    if (x.kind === "call" && x.fn.kind === "name") out.push(x.fn.id);
    for (const [k, v] of Object.entries(x)) if (k !== "at") calls(v, out);
  }
  return out;
}

// Does x, or a function that it calls, write a file or print?
function writes(p, x, path = p.path, seen = new Set()) {
  for (const n of new Set(names(x))) {
    if (FILES.has(n)) return true;
    const m = p.meaning(n, path);
    if (!m?.def || seen.has(`${m.path} ${m.name}`)) continue;
    seen.add(`${m.path} ${m.name}`);
    if (writes(p, m.def.body, m.path, seen)) return true;
  }
  return false;
}

// Does anything in p use all of an event of input `name`, not only its fields?
function usesWhole(p, name) {
  const f = new Facts(p, new Map([...p.inputs].map(([n]) => [n, n === name ? shaped({ rec: new Map(), open: true, extra: n }) : any])));
  f.top = true;
  for (const def of p.defs.values()) {
    f.state.set(def.name, any);
    for (const [k, e] of def.relation && !def.loop ? [...def.fields.values()].map((x) => [x.name, x.value]) : [[null, p.whole(def)]]) if (extra(f.simple(e, def, k).v)) return true;
  }
  return f.wholes.size > 0;
}

// Does p refuse every event of input `name` with a value in enum field `field` that it doesn't know?
function refuses(p, receives, name, field) {
  const v = receives.get(name);
  if (!v?.s?.rec) return false;
  const unknown = shaped({ cases: new Map([[ENUM, [some]]]), open: false });
  const f = new Facts(p, new Map([...receives, [name, shaped({ ...v.s, rec: new Map([...v.s.rec, [field, unknown]]) })]]));
  f.top = true;
  for (const def of p.defs.values()) {
    const e = def.relation && !def.loop ? def.on.expr : def.node.on_expr;
    let how = "from";
    if (e) {
      const takes = (x) => {
        if (x.kind === "binop" && x.op === "or") return takes(x.x) ?? takes(x.y);
        if (x.kind === "binop" && x.op === "and" && x.x.kind === "binop" && x.x.x.id === def.name && x.x.y.id === "None" && takes(x.y)) return x.x.op === "is" ? "new" : def.on?.shared[name] === "yes" ? "matching" : null;
        return x.kind === "call" && x.fn.id === "from" && plain(x.args[x.args.length - 1].value.id ?? "").name === name ? "from" : null;
      };
      how = takes(e);
      if (how === null) continue;
    } else if (def.node.on ? !def.node.on.some((t) => t.id === name) : def.node.cond || !p.refs(p.whole(def)).some((r) => r.name === name && !r.before)) continue;
    const parts = def.relation && !def.loop ? [...def.fields.values()].map((x) => [x.name, x.value]) : [[null, def.node.value]];
    for (const [k, x] of parts) if (failed(f.simple(x, def, k, { sure: name, fresh: how === "new" }).v)) return true;
  }
  return false;
}
