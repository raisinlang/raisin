// router.mjs — which copy of a partitioned program a line of standard input
// goes to (host/shards.mjs; EXTENSIONS.md, "Partitions"), for running it
// (shards.mjs) and for running it again apart (apart.mjs).

// --------------------------------------------------------- input lines

const IDSTART = /[A-Za-z_]/;
const IDCHAR = /[A-Za-z0-9_]/;

// The tokens of a line of standard input (as compiler/ext/reactive.ray's
// _r_tokens): {k: "num" | "str" | "name" | "op", v, text, at, end}; null
// if there is one it doesn't know (the program then says what is wrong).
function tokens(s) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === " " || c === "\t") { i++; continue; }
    if (c === "#") break;
    const at = i;
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(s[i + 1] ?? ""))) {
      while (i < s.length && (IDCHAR.test(s[i]) || s[i] === "." || ((s[i] === "+" || s[i] === "-") && /[eE]/.test(s[i - 1]) && !/^0[xX]/.test(s.slice(at, i))))) i++;
      out.push({ k: "num", text: s.slice(at, i), at, end: i });
      continue;
    }
    let raw = false;
    let q = c;
    if ((c === "r" || c === "b") && (s[i + 1] === '"' || s[i + 1] === "'")) { if (c === "b") return null; raw = true; q = s[++i]; }
    if (q === '"' || q === "'") {
      const triple = s.slice(i, i + 3) === q.repeat(3);
      const close = triple ? q.repeat(3) : q;
      let j = i + close.length;
      let v = "";
      for (;;) {
        if (j >= s.length) return null;
        if (s.startsWith(close, j)) { j += close.length; break; }
        if (s[j] === "\\") {
          const d = s[j + 1];
          if (raw) { v += s.slice(j, j + 2); j += 2; continue; }
          const simple = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"', a: "\x07", b: "\b", f: "\f", v: "\v", "0": "\0" };
          if (d in simple && !(d === "0" && /[0-7]/.test(s[j + 2] ?? ""))) { v += simple[d]; j += 2; continue; }
          return null; // (\x, \u, octal...: the program decodes those; the router doesn't route by them)
        }
        v += s[j++];
      }
      out.push({ k: "str", v, text: s.slice(at, j), at, end: j });
      i = j;
      continue;
    }
    if (IDSTART.test(c)) {
      while (i < s.length && IDCHAR.test(s[i])) i++;
      out.push({ k: "name", v: s.slice(at, i), text: s.slice(at, i), at, end: i });
      continue;
    }
    if (s.startsWith("??", i) || s.startsWith("//", i) || s.startsWith("==", i)) return null;
    if ("+-[](),:;=.".includes(c)) { out.push({ k: "op", v: c, text: c, at, end: i + 1 }); i++; continue; }
    return null;
  }
  return out;
}

// The canonical text of a key (a value as a line writes it: tokens from
// at), as the program compares keys (1 == 1.0), and where it ends:
// [text, next] or null.
function keyText(toks, at) {
  const t = toks[at];
  if (!t) return null;
  let sign = "";
  let k = at;
  if (t.k === "op" && (t.v === "-" || t.v === "+")) { sign = t.v; k++; }
  const u = toks[k];
  if (!u) return null;
  if (u.k === "num") {
    const text = u.text.replace(/_/g, "");
    let n;
    if (/^0[xob]/i.test(text) || /^[0-9]+$/.test(text)) {
      try { n = BigInt(text); } catch { return null; }
      return [`n:${sign === "-" ? -n : n}`, k + 1];
    }
    const f = Number(text);
    if (Number.isNaN(f)) return null;
    const g = sign === "-" ? -f : f;
    return [Number.isInteger(g) && Math.abs(g) < 2 ** 53 ? `n:${BigInt(g)}` : `f:${g}`, k + 1];
  }
  if (sign) return null;
  if (u.k === "str") return [`s:${u.v}`, k + 1];
  if (u.k === "name" && (u.v === "True" || u.v === "False")) return [`b:${u.v}`, k + 1];
  return null;
}

// Skip a value (tokens from at): the index after it, or -1.
function skipValue(toks, at) {
  let depth = 0;
  for (let i = at; i < toks.length; i++) {
    const t = toks[i];
    if (t.k === "op" && (t.v === "(" || t.v === "[")) depth++;
    else if (t.k === "op" && (t.v === ")" || t.v === "]")) { if (--depth < 0) return -1; if (depth === 0) return i + 1; }
    else if (depth === 0 && t.k === "op" && (t.v === ";" || t.v === ",")) return i === at ? -1 : i;
    else if (depth === 0 && !(t.k === "op" && (t.v === "-" || t.v === "+" || t.v === ".")) && !(t.k === "name" && (t.v === "struct" || toks[i - 1]?.v === ".") && toks[i + 1]?.v === "(")) return i + 1;
  }
  return depth === 0 ? toks.length : -1;
}

// The assignments of a line: [{name, value: {struct: {field: token index},
// close: the offset of its ")", empty: no fields} or null}], or null if
// it isn't one the router understands.
function assignments(s) {
  const toks = tokens(s);
  if (toks === null) return null;
  const out = [];
  let i = 0;
  while (i < toks.length) {
    const n = toks[i];
    if (n.k !== "name" || toks[i + 1]?.v !== ":") return null;
    const a = { name: n.v, value: null, start: n.at, stop: 0, valueAt: toks[i + 2]?.at ?? n.at };
    let j = i + 2;
    if (toks[j]?.k === "name" && toks[j].v === "struct" && toks[j + 1]?.v === "(") {
      const fields = {};
      let k = j + 2;
      while (toks[k] && toks[k].v !== ")") {
        if (toks[k].k !== "name" || toks[k + 1]?.v !== "=") return null;
        fields[toks[k].v] = k + 2;
        k = skipValue(toks, k + 2);
        if (k < 0 || !toks[k]) return null;
        if (toks[k].v === ",") k++;
        else if (toks[k].v !== ")") return null;
      }
      if (!toks[k]) return null;
      a.value = { fields, close: toks[k].at, empty: Object.keys(fields).length === 0, toks };
      j = k + 1;
    } else {
      j = skipValue(toks, j);
      if (j < 0) return null;
    }
    a.stop = toks[j - 1].end;
    out.push(a);
    if (j < toks.length && toks[j].v !== ";") return null;
    i = j + 1;
  }
  return out;
}

// FNV-1a: which of n shards a key's text goes to (1..n)
function shardOf(text, n) {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(text)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return 1 + (h % n);
}

// text with assignment a (and a ";" beside it) blanked out: what is left
// keeps its columns
function blank(text, a) {
  let from = a.start;
  let to = a.stop;
  const after = /^\s*;/.exec(text.slice(to));
  if (after) to += after[0].length;
  else {
    const before = /;\s*$/.exec(text.slice(0, from));
    if (before) from -= before[0].length;
  }
  return text.slice(0, from) + " ".repeat(to - from) + text.slice(to);
}

// What there is to know of a run with n shards of a program whose plan is
// plan (host/partition.mjs's), to run it so again: {n, plan}. Two runs with
// the same are partitioned alike.
export function shardsOf(plan, n) {
  const { partitions, once, transaction, time } = plan;
  return { n, plan: { partitions, once, transaction, time } };
}

export class Router {
  constructor({ n, plan }) {
    this.shards = n;
    this.plan = plan;
    this.roots = Object.create(null); // root -> the field its lines are routed by
    this.keys = {}; // relation of a partition -> the field that holds that key
    for (const p of plan.partitions) {
      Object.assign(this.roots, p.roots);
      Object.assign(this.keys, p.roots, p.keys);
    }
    this.next = Object.create(null); // root -> the last key given
    this.placed = Object.create(null); // root (routed by another field) -> key -> shard
    this.reports = plan.transaction || plan.time; // (shards say what their events did)
  }

  // Is name a relation of a partition (or its errors)? Each copy has some of
  // its members.
  isMerged(name) {
    return Object.hasOwn(this.keys, name) || (name.endsWith("_error") && Object.hasOwn(this.keys, name.slice(0, -"_error".length)));
  }

  // The shard that has the member of a partition's relation whose key is
  // text, as source.
  shardFor(text) {
    const key = keyText(tokens(text) ?? [], 0);
    return key === null ? 1 : shardOf(key[0], this.shards);
  }

  // The command that has shard k give keys that no other shard gives.
  keysOf(k) {
    return `\0keys ${k} ${this.shards}`;
  }

  // What a snapshot keeps of it, lines being how many there were; and back.
  state(lines) {
    return {
      n: lines,
      next: Object.fromEntries(Object.entries(this.next).map(([r, v]) => [r, String(v)])),
      placed: Object.fromEntries(Object.entries(this.placed).map(([r, m]) => [r, [...m]])),
    };
  }
  restore({ next, placed }) {
    for (const [r, v] of Object.entries(next)) this.next[r] = BigInt(v);
    for (const [r, m] of Object.entries(placed)) this.placed[r] = new Map(m);
  }

  seen(root, key) {
    if (!key.startsWith("n:")) return;
    const v = BigInt(key.slice(2));
    if (v > (this.next[root] ?? 0n)) this.next[root] = v;
  }

  // Where a line goes: {owner: the copy it is for, out: the line, with the
  // keys given, own: what of it the owner gets, time: {text: the line for
  // copy 0 with the time that a shard's event comes with, value: the time,
  // last: is it the line's last value} or null, refused: why no copy gets
  // it, or null}. keys: root -> the key (as source) that a member without
  // one is to be given, if it was given one before.
  route(text, keys = {}) {
    const { plan, shards, next, placed } = this;
    let owner = 0;
    let out = text;
    let timeAt = null; // the time it gives with a shard's event (plan.time)
    let refused = null;
    const as = assignments(text);
    if (as === null) {
      // (not a line the router understands: the program says what is
      // wrong with it, unless it may be a root's member)
      // (any of its parts: `time : 1; x : ...` too)
      for (const m of text.matchAll(/(?:^|;)\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/g)) {
        if (this.roots[m[1]] !== undefined) refused = "can't read it: a root's line is read by the router, and this one has a syntax error, or what the router doesn't read (an escape such as \\x or \\u, bytes)";
      }
    } else {
      const owners = new Set();
      for (let ai = as.length - 1; ai >= 0; ai--) {
        // (from the last: a key added doesn't move what is before it)
        const a = as[ai];
        const field = this.roots[a.name];
        if (field === undefined) {
          if (plan.time && a.name === "time" && timeAt === null) timeAt = a;
          else owners.add(0);
          continue;
        }
        if (a.value === null) { refused = `${a.name}'s member isn't a struct(...)`; break; }
        const { fields, toks } = a.value;
        let key;
        if (fields[field] === undefined) {
          if (field !== "id") { refused = `${a.name}'s member has no ${field}, the field it is routed by`; break; }
          if (plan.once[a.name]) { owners.add(1); continue; } // (`once fill.id`: it needs a key of its own; the program refuses it, in any shard)
          const got = keyText(tokens(keys[a.name] ?? "") ?? [], 0);
          let id = keys[a.name];
          if (got === null) {
            id = (next[a.name] ?? 0n) + 1n;
            next[a.name] = id;
          } else this.seen(a.name, got[0]);
          key = got === null ? `n:${id}` : got[0];
          // (the key, before the struct's ")": nothing before it moves)
          const add = (a.value.empty ? "" : ", ") + `id = ${id}`;
          out = out.slice(0, a.value.close) + add + out.slice(a.value.close);
          if (timeAt !== null && timeAt.start > a.value.close) {
            timeAt = { start: timeAt.start + add.length, stop: timeAt.stop + add.length, valueAt: timeAt.valueAt + add.length };
          }
        } else {
          const kt = keyText(toks, fields[field]);
          if (kt === null) { refused = `${a.name}'s ${field} isn't a plain key (a number, a string, a bool)`; break; }
          key = kt[0];
        }
        if (fields.id !== undefined) {
          const it = keyText(toks, fields.id);
          if (it) this.seen(a.name, it[0]);
        }
        const s = shardOf(key, shards);
        if (field !== "id" && fields.id !== undefined) {
          const it = keyText(toks, fields.id);
          const at = (placed[a.name] ??= new Map());
          if (it) {
            if (at.has(it[0]) && at.get(it[0]) !== s) { refused = `${a.name} ${it[0].slice(2)} would move to another shard`; break; }
            at.set(it[0], s);
          }
        }
        owners.add(s);
      }
      if (timeAt !== null && (owners.size === 0 || owners.has(0))) { owners.add(0); timeAt = null; }
      if (!refused && owners.size > 1) refused = "it gives values to variables that run apart (a line can give one shard's, or the rest of the program's)";
      if (!refused && owners.size === 1) owner = [...owners][0];
    }
    if (!refused) {
      const time = timeAt && {
        text: out.slice(0, timeAt.stop).replace(/[^\s]/g, (ch, i) => (i < timeAt.start ? " " : ch)),
        value: out.slice(timeAt.valueAt, timeAt.stop),
        last: out.slice(timeAt.stop).trim() === "",
      };
      return { owner, out, own: timeAt ? blank(out, timeAt) : out, time, refused };
    }
    return { owner: 0, out: text, own: "", time: null, refused };
  }

  // What copy 0 gets of a line that a shard applied: its time, if the
  // event stood, after the alarms due by then, as one program fires them,
  // then the event's transactions. applied: did it (undefined: it was no
  // event); txns: the transactions, as the shard said them. {before:
  // [command], line, after: [command]}.
  forGlobal(time, applied, txns) {
    const before = [];
    let line = "";
    if (time && applied !== undefined) {
      before.push("\0alarms " + time.value);
      if (applied) {
        if (this.plan.transaction) before.push("\0quiet");
        line = time.text;
      }
    }
    const after = txns.map((t, i) => {
      // (a line whose last value is the time: that is its event, as
      // one program has it, with the errors of the shard's event)
      if (i === 0 && time?.last && t.startsWith("[")) return `\0transaction ${t.slice(0, -1)}, struct(event = ${time.value}, event_name = "time")]`;
      if (i === 0 && time?.last) { // (a release compiled when errors were names: "struct(...)")
        const m = /^struct\(errors = (\[.*?\]), event = /.exec(t);
        if (m) return `\0transaction struct(errors = ${m[1]}, event = ${time.value}, event_name = "time")`;
      }
      return "\0transaction " + t;
    });
    return { before, line, after };
  }
}
