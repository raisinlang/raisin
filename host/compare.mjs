// compare.mjs — what changed between two releases of a program, and how the
// new one goes on from the state of the old (EXTENSIONS.md, "Upgrading a
// server"): what typecheck/main.ray --definitions says of each is compared,
// definition by definition.
//
// compare(old, new, sent) gives {plan, errors, notes}: the plan for
// "\0upgrade" (compiler/ext/reactive.ray, _r_upgrade), why there can't be one
// that is sure to work, and what to know. A field is worked out again if all
// that its new definition refers to is derived (stored in a relation, or
// worked out only from such values); else it keeps the value that the old
// release gave it. In doubt it is kept.

import { unsafe } from "./safe.mjs";

const LEFT_OUT = new Set(["at", "paren", "oppos", "callee", "reads", "iter", "keyed", "again", "lookup", "block"]);
const isNode = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

// The variable that a name node reads, and whether as it was before.
export function plain(id) {
  if (id.startsWith("%module.")) id = id.slice(8);
  return id.startsWith("previous(") ? { name: id.slice(9, -1), before: true } : { name: id, before: false };
}

function targets(t, out = []) {
  if (t.kind === "name") out.push(t.id);
  else for (const e of t.elems ?? []) targets(e, out);
  return out;
}

// The names that statements assign (not in what is nested in them).
function assigned(stmts, out = []) {
  for (const s of stmts ?? []) {
    if (s.kind === "assign") targets(s.lhs, out);
    if (s.kind === "for") targets(s.target, out);
    if (s.kind === "def") out.push(s.name);
    assigned(s.body, out);
    assigned(s.else_, out);
  }
  return out;
}

// Is e a list that has something in it, whatever there is?
const filled = (e) => (["list", "tuple"].includes(e?.kind) && e.elems.length > 0) || (e?.kind === "binop" && e.op === "+" && (filled(e.x) || filled(e.y)));

export class Program {
  /** data: the parsed line of --definitions. */
  constructor(data) {
    this.path = data.path;
    this.data = data;
    this.main = data.modules[data.path];
    this.defs = new Map();
    for (const d of data.defs) {
      const { node } = d;
      const def = { name: node.name, node, on: d.on ?? null, type: d.type ?? "Any", at: node.at, values: d.values };
      def.loop = node.of !== undefined;
      def.relation = !!node.relation || (def.loop && !!node.rows);
      def.fields = new Map();
      if (def.relation && !def.loop && node.value?.block) for (const a of node.value.args) def.fields.set(a.name, { name: a.name, value: a.value, at: a.at, id: !!a.idfield });
      this.defs.set(node.name, def);
    }
    this.inputs = new Map(data.inputs.map((i) => [i.name, i]));
    this.marks = new Map(data.marks.map((m) => [`${m.kind} ${m.name}`, m]));
    this.prints = new Map();
    this.fns = new Map();
    for (const def of this.defs.values()) def.source = !def.relation && !def.loop && this.refs(this.whole(def)).length === 0;
  }

  // All that lone def's value depends on, as one node.
  whole(def) {
    const { node } = def;
    return { kind: "tuple", elems: [node.value, node.on_expr, node.cond, ...(node.on ?? []).map((t) => (t.kind ? t : { kind: "name", ...t }))].filter(isNode) };
  }

  reactive(name) {
    return this.defs.has(name) || this.inputs.has(name) || name === "transaction" || (name.endsWith("_error") && (this.defs.has(name.slice(0, -6)) || this.inputs.has(name.slice(0, -6))));
  }

  // Are its members rows, there till they are deleted?
  stored(name) {
    return this.defs.get(name)?.relation ?? (this.inputs.has(name) && !this.inputs.get(name).gone);
  }

  // The reactive variables that expression e reads: [{name, before, iter,
  // keyed, field: the one that is read, or null: all of it, at}].
  refs(e) {
    const out = [];
    const read = (n, field, bound) => {
      if (bound.has(n.id)) return;
      const { name, before } = plain(n.id);
      if (!this.reactive(name)) return;
      // (given whole to a function: only what that reads of it counts)
      for (const f of field === null && n.reads?.length > 0 ? n.reads : [field]) out.push({ name, before, iter: !!n.iter && !n.keyed, keyed: !!n.keyed, field: f, at: n.at });
    };
    const walk = (x, bound) => {
      if (Array.isArray(x)) return x.forEach((v) => walk(v, bound));
      if (!isNode(x) || x.kind === "special") return;
      if (x.kind === "name") return read(x, null, bound);
      if (x.kind === "dot") {
        let of = x.x;
        if (of.kind === "index" && of.x.kind === "name" && of.x.keyed) {
          walk(of.i, bound);
          return read(of.x, x.name, bound);
        }
        if (of.kind === "name") return read(of, x.name, bound);
        return walk(of, bound);
      }
      if (x.kind === "lambda") {
        x.params.forEach((p) => walk(p.default, bound));
        return walk(x.body, new Set([...bound, ...x.params.map((p) => p.name)]));
      }
      if (x.kind === "comp") {
        const inner = new Set(bound);
        for (const c of x.clauses) if (c.kind === "for") targets(c.target).forEach((n) => inner.add(n));
        x.clauses.forEach((c, i) => walk(c.kind === "for" ? c.iter : c.test, i === 0 ? bound : inner));
        return walk(x.body, inner);
      }
      for (const [k, v] of Object.entries(x)) if (k !== "at") walk(v, bound);
    };
    walk(e, new Set());
    return out;
  }

  // The function, or the statements that make the constant, that a name
  // means in module path: {def, path, name}, {values, path, name}, or null.
  meaning(name, path = this.path) {
    for (let i = 0; i < 100; i++) {
      const m = this.data.modules[path];
      if (!m) return null;
      if (m.loads[name] && !m.defs[name]) {
        [path, name] = m.loads[name];
        continue;
      }
      if (m.defs[name]) return { def: m.defs[name], path, name };
      if (m.values[name]) return { values: m.values[name].filter((s) => s.kind !== "keep" && s.kind !== "once"), path, name };
      return null;
    }
    return null;
  }

  // Text that is the same for expressions (and statements) that mean the
  // same as they are written: without positions, comments and local names,
  // and with the functions and constants that they use.
  print(x, path = this.path) {
    const used = new Map(); // "path name" -> its number
    const parts = [];
    const text = (e, at, bound) => {
      if (Array.isArray(e)) return `[${e.map((v) => text(v, at, bound)).join(",")}]`;
      if (!isNode(e)) return JSON.stringify(e) ?? "null";
      if (e.kind === "name") {
        if (bound.has(e.id)) return `$${bound.get(e.id)}`;
        const { name, before } = plain(e.id);
        if (at === this.path && this.reactive(name)) return before ? `previous ${name}` : `@${name}`;
        const m = this.meaning(name, at);
        return m ? thing(m) : `%${name}`;
      }
      if (e.kind === "lambda") {
        const inner = new Map(bound);
        e.params.forEach((p) => inner.set(p.name, inner.size));
        return `lambda(${e.params.map((p) => `${p.star ?? ""}${text(p.default, at, bound)}`).join(",")}:${text(e.body, at, inner)})`;
      }
      if (e.kind === "comp") {
        const inner = new Map(bound);
        for (const c of e.clauses) if (c.kind === "for") targets(c.target).forEach((n) => inner.set(n, inner.size));
        return `${e.comp}(${e.clauses.map((c, i) => `${c.kind} ${text(c.target, at, inner)} ${text(c.iter ?? c.test, at, i === 0 ? bound : inner)}`).join(";")}:${text(e.body, at, inner)})`;
      }
      if (e.kind === "special") return text(e.def, e.path, new Map()); // (safe.mjs's: a function, for some values of its parameters)
      if (e.kind === "def") {
        const inner = new Map(bound);
        const params = e.params.map((p) => p.name);
        params.forEach((p) => inner.set(p, p)); // (a call may name them)
        for (const n of assigned(e.body)) if (!params.includes(n)) inner.set(n, inner.size);
        const body = e.body.filter((s, i) => !(i === 0 && s.kind === "expr" && (s.x ?? s.value)?.kind === "string"));
        return `def(${e.params.map((p) => `${p.star ?? ""}${p.name}=${text(p.default, at, bound)}`).join(",")}:${text(body, at, inner)})`;
      }
      return `{${Object.keys(e).filter((k) => !LEFT_OUT.has(k) && !(e.kind === "assign" && k === "case") && e[k] !== null && e[k] !== undefined && e[k] !== "").sort().map((k) => `${k}:${text(e[k], at, bound)}`).join(",")}}`;
    };
    const thing = ({ def, values, path: at, name }) => {
      const key = `${at} ${name}`;
      if (!used.has(key)) {
        used.set(key, used.size);
        const i = used.get(key);
        parts[i] = "";
        parts[i] = def ? text(def, at, new Map()) : values.map((s) => text(s.kind === "assign" && s.lhs.kind === "name" ? s.rhs : s, at, new Map())).join(";");
      }
      return `#${used.get(key)}`;
    };
    const top = text(x, path, new Map());
    return [top, ...parts].join("\n");
  }

  printOf(def, field = null) {
    const key = field === null ? def.name : `${def.name}.${field}`;
    if (!this.prints.has(key)) {
      let x;
      if (field !== null) x = def.fields.get(field)?.value;
      else if (def.relation && !def.loop) x = { on: def.on.expr, mode: def.on.mode };
      else x = Object.fromEntries(Object.entries(def.node).filter(([k]) => k !== "name" && k !== "implicit_id"));
      this.prints.set(key, x === undefined ? null : this.print(x));
    }
    return this.prints.get(key);
  }

  // Is def, not a relation, worked out only from what is derived?
  derived(name, seen = new Set()) {
    const def = this.defs.get(name);
    if (!def) return false; // (an input, or a relation of errors)
    if (def.relation && !def.loop) return true;
    if (seen.has(name)) return true;
    seen.add(name);
    if (def.source || def.node.on || def.node.on_expr || def.node.cond || (def.loop && !def.relation)) return false;
    return this.refs(this.whole(def)).every((r) => !r.before && r.name !== name && this.derived(r.name, seen));
  }

  // Why an expression may fail, whatever its operands' types say; null if it
  // can't, or only where a `??` catches it.
  mayFail(x, path = this.path, calls = new Set(), bound = new Set()) {
    const go = (e) => {
      if (Array.isArray(e)) {
        for (const v of e) {
          const why = go(v);
          if (why) return why;
        }
        return null;
      }
      if (!isNode(e)) return null;
      const k = e.kind;
      if (k === "binop" && e.op === "??") return go(e.y);
      if (k === "binop" && ["/", "//", "%"].includes(e.op)) {
        const zero = !(["int", "float"].includes(e.y.kind) && Number(e.y.val) !== 0) && !(e.op === "%" && e.x.kind === "string");
        if (zero) return `it divides by what may be 0`;
      }
      if (k === "index" && !(e.x.kind === "name" && e.x.keyed)) return go(e.x) ?? go(e.i) ?? "it reads an element, `x[i]`, that may not be there";
      if (k === "while") return "it may not end";
      if (k === "call") {
        const why = this.callFails(e, path, calls, bound);
        if (why) return why;
      }
      if (k === "def") return null;
      if (k === "special") return this.mayFail(e.def.body, e.path, calls, new Set([...e.def.params.map((p) => p.name), ...assigned(e.def.body)]));
      if (k === "lambda") return go(e.body);
      for (const [key, v] of Object.entries(e)) {
        if (key === "at") continue;
        const why = go(v);
        if (why) return why;
      }
      return null;
    };
    return go(x);
  }

  callFails(e, path, calls, bound) {
    const { fn } = e;
    if (fn.kind === "name") {
      if (bound.has(fn.id)) return null;
      const { name } = plain(fn.id);
      const m = this.meaning(name, path);
      if (m?.def) {
        const key = `${m.path} ${m.name}`;
        if (calls.has(key)) return null;
        const why = this.mayFail(m.def.body, m.path, new Set([...calls, key]), new Set([...m.def.params.map((p) => p.name), ...assigned(m.def.body)]));
        return why ? `${m.name}: ${why}` : null;
      }
      if (name === "fail" || name === "%prelude._case_fail") return "it calls fail()";
      if (["int", "float", "unrepr", "cast", "chr", "ord", "bytes", "read_file", "getattr"].includes(name) && !(name === "getattr" && e.args.length > 2)) {
        const literal = e.args.length === 1 && ["int", "float"].includes(e.args[0].value.kind);
        return literal ? null : `${name}() may fail`;
      }
      if ((name === "max" || name === "min") && e.args.filter((a) => !a.name).length < 2 && !filled(e.args[0]?.value)) return `${name}() of a list fails if it is empty`;
      return null;
    }
    if (fn.kind === "dot" && ["index", "rindex", "pop", "remove", "popitem"].includes(fn.name)) return `.${fn.name}() may fail`;
    return null;
  }
}

// ---- types (definitions.ray's)

const strip = (t) => (t?.con === "opt" ? t.args[0] : t);

/** May every value of type have be held as one of type want? "maybe": have isn't known. */
export function fits(have, want) {
  if (want === "Any" || want?.fn) return true;
  if (have === "Any" || have?.fn) return "maybe";
  if (have.con === "opt") return want.con === "opt" ? fits(have.args[0], want.args[0]) : false;
  if (have.con === "None") return ["opt", "None"].includes(want.con);
  want = strip(want);
  const all = (xs) => (xs.includes(false) ? false : xs.includes("maybe") ? "maybe" : true);
  if (have.con && want.con) {
    if (have.con !== want.con) return have.con === "int" && want.con === "float";
    if (have.con === "tuple" && have.args.length !== want.args.length) return false;
    return all(have.args.map((a, i) => (want.args[i] === undefined ? true : fits(a, want.args[i]))));
  }
  if (have.rec && want.rec) return all(Object.entries(want.rec).map(([f, t]) => (have.rec[f] === undefined ? (t.con === "opt" ? true : have.open ? "maybe" : false) : fits(have.rec[f], t))));
  if (have.cases && want.cases) return all([...Object.entries(have.cases).map(([c, t]) => (want.cases[c] === undefined ? want.open : fits(t, want.cases[c]))), have.open && !want.open ? "maybe" : true]);
  return false;
}

export function typeText(t) {
  if (t === "Any" || !t) return "a value of any kind";
  if (t.fn) return "a function";
  if (t.rec) return `struct(${Object.keys(t.rec).join(", ")})`;
  if (t.cases) return Object.keys(t.cases).map((c) => `.${c}`).join(" | ") || "a case";
  if (t.con === "opt") return `${typeText(t.args[0])} or None`;
  return t.args?.length ? `${t.con} of ${t.args.map(typeText).join(", ")}` : t.con;
}

// t for the plan, which the program reads as a literal of its own.
const literal = (t) => (t === "Any" || t.fn ? "Any" : t.con ? { con: t.con, args: t.args.map(literal) } : Object.fromEntries(Object.entries(t).map(([k, v]) => [k, k === "open" ? Number(v) : Object.fromEntries(Object.entries(v).map(([f, x]) => [f, literal(x)]))])));

// ---- what a new field is where the events that it reads aren't there

// "ok", "none" or "maybe"; absent(ref): the same, of what a ref reads.
function nothing(program, x, absent, bound = new Set()) {
  const worst = (xs) => (xs.includes("none") ? "none" : xs.includes("maybe") ? "maybe" : "ok");
  const held = (xs) => (xs.every((v) => v === "ok") ? "ok" : "maybe");
  const go = (e, b) => {
    if (!isNode(e)) return "ok";
    switch (e.kind) {
      case "name":
        if (e.id === "None") return "none";
        if (b.has(e.id)) return "ok";
        return program.reactive(plain(e.id).name) ? worst(program.refs(e).map(absent)) : "ok";
      case "dot": {
        const [r] = program.refs(e);
        const direct = e.x.kind === "name" && !b.has(e.x.id) && r;
        if (direct) return absent(r);
        if (e.x.kind === "index" && e.x.x.keyed) return worst([go(e.x.i, b), "maybe"]);
        return go(e.x, b);
      }
      case "binop": {
        if (e.op === "??") {
          const a = go(e.x, b);
          if (a === "ok" && !program.mayFail(e.x)) return "ok";
          const y = go(e.y, b);
          return y === "ok" ? "ok" : a === "none" ? y : "maybe";
        }
        if (e.op === "is" || e.op === "is not") return "ok";
        return worst([go(e.x, b), go(e.y, b)]);
      }
      case "cond": {
        const t = truth(e.test, b);
        if (t !== null) return go(t ? e.then : e.else_, b);
        const test = go(e.test, b);
        if (test !== "ok") return test;
        const [y, n] = [go(e.then, b), go(e.else_, b)];
        return y === n ? y : "maybe";
      }
      case "call":
        if (e.fn.kind === "name" && e.fn.id === "struct" && e.block) return held(e.args.map((a) => go(a.value, b)));
        return held([e.fn.kind === "dot" ? go(e.fn.x, b) : "ok", ...e.args.map((a) => go(a.value, b))]);
      case "list":
      case "tuple":
        return held(e.elems.map((v) => go(v, b)));
      case "dict":
        return held(e.entries.flat().map((v) => go(v, b)));
      case "comp": {
        const inner = new Set(b);
        for (const c of e.clauses) if (c.kind === "for") targets(c.target).forEach((n) => inner.add(n));
        const first = go(e.clauses[0].iter, b);
        if (first !== "ok") return first;
        return held([...e.clauses.slice(1).map((c) => go(c.iter ?? c.test, inner)), ...(Array.isArray(e.body) ? e.body : [e.body]).map((v) => go(v, inner))]);
      }
      case "lambda":
        return "ok";
      default:
        return worst(Object.entries(e).filter(([k, v]) => k !== "at" && isNode(v)).map(([, v]) => go(v, b)));
    }
  };
  // (`x is None` of what isn't there)
  const truth = (e, b) => {
    if (e.kind === "binop" && (e.op === "is" || e.op === "is not") && e.y.kind === "name" && e.y.id === "None") {
      const v = go(e.x, b);
      return v === "maybe" ? null : (v === "none") === (e.op === "is");
    }
    if (e.kind === "unop" && e.op === "not") {
      const t = truth(e.x, b);
      return t === null ? null : !t;
    }
    if (e.kind === "binop" && (e.op === "and" || e.op === "or")) {
      const x = truth(e.x, b);
      if (x === null) return null;
      return x === (e.op === "or") ? x : truth(e.y, b);
    }
    if (e.kind === "call" && e.fn.kind === "name" && e.fn.id === "from" && e.args.length > 1 && go(e.args[1].value, b) === "none") return false;
    return null;
  };
  return go(x, bound);
}

// What follows its last `??`, if that is written out.
function defaultOf(e) {
  while (e?.kind === "binop" && e.op === "??") {
    e = e.y;
    if (e.kind !== "binop" || e.op !== "??") return ["int", "float", "string"].includes(e.kind) ? e.val : e.kind === "name" && ["True", "False"].includes(e.id) ? e.id : null;
  }
  return null;
}

// Where the program reads the clock when it starts: `time.now()` in a constant.
function clocks(program) {
  const out = [];
  const walk = (x) => {
    if (Array.isArray(x)) x.forEach(walk);
    else if (isNode(x)) {
      if (x.kind === "def" || x.kind === "lambda") return;
      if (x.kind === "dot" && x.name === "now" && x.x.kind === "name" && x.x.id === "time") out.push(x.at ?? null);
      Object.values(x).forEach(walk);
    }
  };
  for (const m of Object.values(program.data.modules)) for (const stmts of Object.values(m.values)) walk(stmts);
  return out;
}

/** A message of compare()'s, with its place in file (as the program is written: serve/serve.ray adds to its end). */
export const located = (file, { at, text: t }) => `${file.replace(/\.serve\.ray$/, ".ray")}${at ? `:${at[0]}:${at[1]}` : ""}: ${t}`;

// ---- the plan

const errorsOf = (name) => `${name}_error`;

/**
 * How `next` (a Program) goes on from the state of `old`. sent: the names of
 * the relations and variables that are sent to other systems. Returns {plan,
 * errors: [{at, text}], notes: [{at, text}]}.
 */
export function compare(old, next, sent = new Set(), { recursion = false, safe = false } = {}) {
  const errors = [];
  const notes = [];
  const bad = (at, text) => errors.push({ at, text });
  if (recursion) bad(null, "it is compiled with --recursion, and a function that calls itself may never end");
  for (const at of clocks(next)) bad(at, "the program reads the clock when it starts, and so comes to other values at each start: give it a source `time`");
  const note = (at, text) => notes.push({ at, text });
  const ops = [];
  const plan = { take: [], mixed: {}, since: [], defaults: [], types: [], ops };
  const changed = new Map(); // variable -> {fields: Set or null (all), members: did any come or go}
  const kindOf = (p, n) => (p.inputs.has(n) ? "input" : p.defs.get(n)?.source ? "input" : p.defs.get(n)?.loop ? (p.defs.get(n).relation ? "rows" : "events") : p.defs.get(n)?.relation ? "relation" : p.defs.has(n) ? "value" : null);
  const single = (k) => k === "value" || k === "input";
  const take = (n) => {
    plan.take.push(n);
    if (!n.endsWith("~for")) plan.take.push(errorsOf(n));
  };
  const hits = (r) => {
    const c = changed.get(r.name);
    return !!c && (c.fields === null || r.field === null || c.fields.has(r.field));
  };
  const typed = (def, field, at, have, want, copied = "keeps its old values") => {
    const ok = fits(have, want);
    const what = field === null ? def.name : `${def.name}.${field}`;
    if (ok === false) bad(at, `${what} ${copied}, which are ${typeText(have)}, but it is ${typeText(want)} now: give it another name`);
    else if (ok === "maybe") plan.types.push([def.name, field ?? "", literal(want)]);
  };
  // Can what is worked out fail?
  const sure = (def, field, value, why) => {
    const fails = next.mayFail(value);
    if (fails) bad(def.fields.get(field)?.at ?? def.at, `${def.name}${field === null ? "" : `.${field}`} is worked out for ${why}, which may fail: ${fails} (say what it is then: \`(...) ?? value\`)`);
    else {
      const v = def.values.find(([p]) => p === (field ?? "") || p.startsWith(`${field}.`));
      if (v && v[2] && def.fields.size > 0) bad(def.fields.get(field)?.at ?? def.at, `${def.name}.${field} is worked out for ${why}, and may be None: say what it is then, \`(...) ?? value\``);
    }
  };

  // the inputs
  for (const [name, i] of next.inputs) {
    const was = old.inputs.get(name);
    if (!was) {
      if (old.defs.has(name) && old.defs.get(name).source) {
        bad(null, `${name} was a single value, and is a relation now: give one of them another name`);
      }
      continue;
    }
    take(name);
    if (was.gone && !i.gone) {
      ops.push(["fresh", name]);
      note(next.marks.get(`keep ${name}`)?.at, `keep ${name}: from the next event on (those before are gone)`);
    } else if (!was.gone && !i.gone) {
      const [a, b] = [old.marks.get(`keep ${name}`), next.marks.get(`keep ${name}`)];
      if (a?.field !== b?.field) bad(b?.at, `keep ${name}.${b?.field}: the events that are there are told apart by ${name}.${a?.field}: keep that`);
    }
    if (!i.gone && i.type?.rec) for (const [f, t] of Object.entries(i.type.rec)) if (was.type?.rec?.[f] !== undefined && !was.gone) typed({ name }, f, next.marks.get(`keep ${name}`)?.at, was.type.rec[f], t);
  }

  for (const def of next.defs.values()) {
    const { name, node } = def;
    const kind = kindOf(next, name);
    const was = kindOf(old, name);
    const before = old.defs.get(name);
    if (was && was !== kind && !(single(was) && single(kind) && before)) {
      bad(def.at, was === "input" && !before ? `${name} was an input, and is defined now: give it another name` : `${name} was ${kind === "relation" ? "a single value, and is a relation now" : "a relation, and is a single value now"}: give it another name`);
      continue;
    }
    if (kind === "input") {
      if (!before) continue;
      take(name);
      const [had, has] = [strip(before.type)?.rec, strip(def.type)?.rec];
      const more = had && has ? Object.keys(has).filter((f) => !(f in had)) : [];
      if (more.length > 0) ops.push(["more", name]);
      typed(def, null, def.at, more.length > 0 ? { rec: { ...had, ...Object.fromEntries(more.map((f) => [f, has[f]])) }, open: before.type.open } : before.type, def.type);
      if (was === "input" && old.printOf(before) !== next.printOf(def)) note(def.at, `${name} keeps its value: standard input sets it, so what it starts with only counts in a new program`);
      continue;
    }
    if (kind === "events") {
      if (before) take(name);
      continue;
    }
    if (kind === "value") lone(def, before);
    else if (kind === "rows") rows(def, before);
    else relation(def, before);
  }
  for (const name of [...old.defs.keys()]) if (!next.defs.has(name) && !next.inputs.has(name) && !name.endsWith("~for")) note(null, `${name} is gone, with what it held`);
  for (const [name, i] of old.inputs) if (!next.inputs.has(name) && !next.defs.has(name) && !i.gone) note(null, `${name} is gone, with the events that it kept`);
  if (safe) errors.push(...unsafe(old, next, sent));
  return { plan, errors, notes };

  function lone(def, before) {
    const { name, node } = def;
    const all = next.refs(next.whole(def));
    const derived = next.derived(name);
    if (!before) {
      if (node.on || node.on_expr || node.cond || all.some((r) => r.name === name || r.before)) return; // (as it starts)
      if (derived) sure(def, null, node.value, "its first value");
      ops.push([derived ? "calc" : "start", name]);
      changed.set(name, { fields: null, members: false });
      return;
    }
    take(name);
    const same = old.printOf(before) === next.printOf(def);
    const moved = all.some((r) => hits(r) || changed.get(r.name)?.members);
    if (derived && !sent.has(name)) {
      if (same && !moved) return;
      sure(def, null, node.value, "the values that are there");
      ops.push(["calc", name]);
      changed.set(name, { fields: null, members: false });
      return;
    }
    const block = (d) => (d.node.value?.block ? d.node.value.args : null);
    const [a, b] = [block(before), block(def)];
    if (!!a !== !!b) {
      bad(def.at, `${name} keeps its old value, which has ${a ? "fields" : "no fields"}: give it another name`);
      return;
    }
    if (b) {
      const fresh = b.filter((f) => !a.some((g) => g.name === f.name));
      for (const f of fresh) {
        const v = nothing(next, f.value, (r) => (r.name === name && a.some((g) => g.name === r.field) ? "ok" : r.before || r.name === name || !next.derived(r.name) ? "none" : "ok"));
        if (v !== "ok" || next.mayFail(f.value)) bad(f.at, `${name}.${f.name} is new, and has no value until the next event: say what it is until then, \`(...) ?? value\``);
      }
      for (const f of b) if (!fresh.includes(f)) {
        const have = strip(before.type)?.rec?.[f.name];
        const want = strip(def.type)?.rec?.[f.name];
        if (have !== undefined && want !== undefined) typed(def, f.name, f.at, have, want, "keeps its old value");
      }
      if (fresh.length > 0 || a.length !== b.length) {
        ops.push(["part", name]);
        changed.set(name, { fields: new Set(fresh.map((f) => f.name)), members: false });
      }
    } else typed(def, null, def.at, before.type, def.type, "keeps its old value");
    if (!same) note(def.at, `${name} keeps its value until the next event: it refers to ${because(all, name)}`);
  }

  // What isn't derived among refs, for a message.
  function because(all, name, on = []) {
    const r = all.find((x) => x.before) ?? all.find((x) => x.name !== name && !(next.defs.get(x.name)?.relation && !x.iter)) ?? all.find((x) => x.name === name);
    if (!r) return "what isn't stored";
    if (r.before) return `previous(${r.name})`;
    if (r.name === name) return "its own earlier value";
    return `${r.name}, ${next.inputs.has(r.name) || next.defs.get(r.name)?.source ? "which isn't derived" : "a single value"}`;
  }

  function rows(def, before) {
    const { name, node } = def;
    const list = { kind: "tuple", elems: [node.value] };
    const all = next.refs(list);
    const input = !next.defs.has(node.src) || all.some((r) => r.before || !next.derived(r.name));
    if (!before) {
      sure(def, null, node.value, "the rows that are there");
      ops.push(["loop", name]);
      changed.set(name, { fields: null, members: true });
      return;
    }
    take(name);
    const same = old.printOf(before) === next.printOf(def);
    const moved = all.some((r) => hits(r) || changed.get(r.name)?.members);
    if (same && !moved) return;
    if (input) {
      if (!same) {
        if (String(before.node.ids) !== String(node.ids)) bad(def.at, `${node.of}: its id fields have changed, but its rows, which were made from events, stay: give it another name`);
        sure(def, null, node.value, "the rows that are there");
        ops.push(["elements", name]);
        note(def.at, `${node.of} keeps the elements that it has: their list is an event's`);
        changed.set(name, { fields: null, members: false });
      }
      return;
    }
    sure(def, null, node.value, "the rows that are there");
    ops.push(["loop", name]);
    changed.set(name, { fields: null, members: true });
  }

  function relation(def, before) {
    const { name, on } = def;
    const { events, mode } = on;
    const others = next.refs(on.expr).filter((r) => r.name !== name);
    const self = next.refs(on.expr).filter((r) => r.name === name && r.field);
    const isSent = sent.has(name);
    const fromRows = mode !== "each" && mode !== "either" && events.length > 0 && others.every((r) => next.defs.get(r.name)?.relation || (events.includes(r.name) && next.stored(r.name)) || (!r.before && next.derived(r.name)));
    const together = on.ways.some((w) => w.needs.length > 1);
    // which of its fields are worked out from what is derived
    const derived = new Map();
    for (const f of def.fields.values()) {
      derived.set(f.name, next.refs(f.value).every((r) => {
        if (r.before) return false;
        if (r.name === name) return !r.iter && r.field !== null;
        return mode !== "each" && next.defs.has(r.name) && next.stored(r.name) && !r.iter;
      }));
    }
    const refsOf = new Map([...def.fields.values()].map((f) => [f.name, next.refs(f.value)]));
    // (for a value that isn't an event's: is it there without one?)
    const without = (f, has) => nothing(next, f.value, (r) => {
      if (r.before) return "none";
      if (r.name === name) return r.field !== null && r.field !== f.name && has(r.field) ? "ok" : "none";
      if (next.defs.has(r.name)) return next.stored(r.name) || next.defs.get(r.name).source || next.derived(r.name) ? "ok" : "maybe";
      if (next.stored(r.name) && events.includes(r.name)) return !old.stored(r.name) ? (before ? "none" : "ok") : r.field === null || r.field === "id" || old.inputs.get(r.name).type?.rec?.[r.field] !== undefined ? "ok" : "none";
      return "none";
    });
    const adds = (f) => refsOf.get(f).some((r) => r.name === name && r.field === f);
    const useDefault = (f) => {
      const v = defaultOf(f.value);
      if (v !== null) plan.defaults.push([name, f.name, v]);
    };

    if (!before) {
      if (isSent || !fromRows) {
        plan.since.push(name);
        if (events.some((t) => next.stored(t)) || isSent) note(def.at, `${name} is new and starts empty: ${isSent ? "it is sent to other systems" : `it is also made by ${others.find((r) => !next.stored(r.name))?.name ?? "events"}`}`);
        return;
      }
      if (together) bad(def.at, `${name} is new, and its \`on\` takes rows of ${on.ways.find((w) => w.needs.length > 1).needs.join(" and ")} that came together, which isn't known of those that are there`);
      for (const f of def.fields.values()) {
        if (f.name === "del" && !derived.get("del")) continue;
        const v = derived.get(f.name) ? "ok" : without(f, () => true);
        if (v !== "ok") bad(f.at, `${name}.${f.name} has no value for the rows that are there: it refers to ${because(refsOf.get(f.name), name)} (say what it is then: \`(...) ?? value\`)`);
        else sure(def, f.name, f.value, "the rows that are there");
      }
      ops.push(["again", name, def.fields.has("del") && !derived.get("del") ? ["del"] : []]);
      changed.set(name, { fields: null, members: true });
      return;
    }

    take(name);
    const had = before.fields;
    const has = (f) => f === "id" || had.has(f);
    const differs = (f) => old.printOf(before, f) !== next.printOf(def, f);
    const does = new Map(); // field -> "keep" | "calc" | "fill"
    const news = new Set();
    for (const f of def.fields.keys()) {
      if (!had.has(f) && f !== "del") news.add(f);
      does.set(f, "keep");
    }
    // (what a field reads of the rows that `on` names is worked out again when they are, as after a correction)
    const mine = new Set();
    const goes = (f) => {
      if (isSent && had.has(f)) return "keep";
      if (derived.get(f)) return !had.has(f) || differs(f) || refsOf.get(f).some((r) => (r.name === name ? mine.has(r.field) : events.includes(r.name) && !r.keyed && hits(r))) ? "calc" : "keep";
      return news.has(f) ? "fill" : "keep";
    };
    for (let more = true; more; ) {
      more = false;
      for (const f of def.fields.keys()) {
        const now = goes(f);
        if (now !== does.get(f)) {
          does.set(f, now);
          if (now !== "keep") mine.add(f);
          more = true;
        }
      }
    }
    // the ones that add up, over the steps, what isn't known step by step
    const facts = new Set([...def.fields.keys()].filter((f) => !derived.get(f)));
    for (let n = -1; n !== facts.size; ) {
      n = facts.size;
      for (const f of def.fields.keys()) if (refsOf.get(f).some((r) => r.name === name && r.field !== f && facts.has(r.field))) facts.add(f);
    }
    for (const f of def.fields.keys()) {
      if (does.get(f) !== "calc" || !adds(f)) continue;
      const over = refsOf.get(f).find((r) => r.name === name && r.field !== f && facts.has(r.field));
      if (!over) continue;
      if (news.has(f)) bad(def.fields.get(f).at, `${name}.${f} is new, and adds up ${name}.${over.field}, which events set: what that was, step by step, isn't known any more`);
      else {
        does.set(f, "keep");
        mine.delete(f);
        derived.set(f, false);
      }
    }

    const copied = [...def.fields.keys()].filter((f) => had.has(f) && !derived.get(f) && f !== "del");
    const ids = [...on.ids].filter((f) => f !== "id");
    const sameIds = String([...ids].sort()) === String([...before.on.ids].filter((f) => f !== "id").sort()) && def.fields.has("id") === had.has("id");
    const idsMoved = !sameIds || [...ids, "id"].some((f) => does.get(f) === "calc");
    const onMoved = old.printOf(before) !== next.printOf(def);
    const came = events.some((t) => changed.get(t)?.members);
    const reads = others.some((r) => (r.field !== null || r.iter || !events.includes(r.name)) && (hits(r) || (r.iter && changed.get(r.name)?.members))) || self.some((r) => mine.has(r.field));
    const dels = does.get("del") === "calc" && (!had.has("del") || differs("del") || mine.has("del"));
    let again = false;
    if (!isSent && (idsMoved || onMoved || came || reads || dels || (had.has("del") && !def.fields.has("del")))) {
      if (idsMoved && copied.length > 0) {
        bad(def.at, `${name} has another key, but ${copied.map((f) => `${name}.${f}`).join(", ")} ${copied.length > 1 ? "keep" : "keeps"} the old values, whose members are gone: give it another name`);
        return;
      }
      again = fromRows;
      if (again && together) {
        bad(def.at, `${name}: its \`on\` takes rows that came together, which isn't known of those that are there, so its members can't be found again`);
        return;
      }
      const asks = self.find((r) => copied.includes(r.field));
      if (again && asks) {
        bad(def.at, `${name}: its \`on\` reads ${name}.${asks.field}, which keeps its old values, so its members can't be found again`);
        return;
      }
      if (!again && idsMoved) {
        bad(def.at, `${name} has another key, and its members, which events made, can't be found again: give it another name`);
        return;
      }
      if (!again && onMoved) note(def.at, `${name} keeps the members that it has: its \`on\` ${because(others, name).replace(/^/, "names ")}, so it holds from the next event on`);
    } else if (isSent && onMoved) note(def.at, `${name} keeps the members that it has: they were sent to other systems`);

    const pins = [];
    for (const f of def.fields.values()) {
      const did = does.get(f.name);
      if (f.name === "del") {
        if (!derived.get("del") || isSent) pins.push("del");
        else if (did === "calc" || again) sure(def, "del", f.value, "the members that are there");
        continue;
      }
      if (had.has(f.name) && (!derived.get(f.name) || (did === "keep" && !again))) {
        pins.push(f.name);
        typed(def, f.name, f.at, before.type?.rec?.[f.name] ?? "Any", def.type?.rec?.[f.name] ?? "Any");
        const over = !isSent && !derived.get(f.name) && adds(f.name) && refsOf.get(f.name).find((r) => r.name !== name && !r.before && !r.iter && r.field !== null && next.defs.get(r.name)?.relation && changed.get(r.name)?.fields?.has(r.field));
        if (over) bad(f.at, `${name}.${f.name} keeps its old values, as it refers to ${because(refsOf.get(f.name), name)}, but adds up ${over.name}.${over.field}, which is worked out again: they would no longer agree (add up each in a field of its own, and a third of the two)`);
        if (differs(f.name)) note(f.at, `${name}.${f.name} keeps its old values: ${isSent ? "they were sent to other systems" : `it refers to ${because(refsOf.get(f.name), name)}`}`);
        if (again && without(f, has) !== "ok") bad(f.at, `${name}.${f.name} has no value for a member that \`on\` makes now of a row that is there: it refers to ${because(refsOf.get(f.name), name)} (say what it is then: \`(...) ?? value\`)`);
        continue;
      }
      if (derived.get(f.name)) {
        sure(def, f.name, f.value, "the members that are there");
        continue;
      }
      if (without(f, (g) => has(g) || def.fields.has(g)) !== "ok" || next.mayFail(f.value)) bad(f.at, `${name}.${f.name} is new, and has no value for the members that are there: it refers to ${because(refsOf.get(f.name), name)} (say what it is for them: \`(...) ?? value\`)`);
      else useDefault(f);
    }
    const now = [...def.fields.keys()].filter((f) => f !== "del" && !pins.includes(f));
    const gone = [...had.keys()].filter((f) => f !== "del" && !def.fields.has(f));
    if (again) {
      ops.push(["again", name, pins]);
      changed.set(name, { fields: null, members: true });
      plan.mixed[name] = now;
    } else if (now.length > 0 || gone.length > 0 || (does.get("del") === "calc" && !isSent)) {
      ops.push(["fields", name, pins]);
      const c = changed.get(name) ?? { fields: new Set(), members: false };
      now.forEach((f) => c.fields.add(f));
      if (does.get("del") === "calc" && !isSent) c.members = true;
      changed.set(name, c);
      plan.mixed[name] = now;
    } else if (String(events) !== String(before.on.events) || events.some((t) => next.stored(t) !== old.stored(t)) || [...refsOf.values()].flat().some((r) => plan.mixed[r.name]) || others.some((r) => plan.mixed[r.name])) ops.push(["tidy", name]);
  }
}
