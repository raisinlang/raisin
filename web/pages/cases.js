// cases.js — the individual tests in a test file, for its page: tests.js
// says whether the file passes, and this which part of it each result is of.
// What there is one of depends on the kind of test:
//
//   unit tests                 each call of a check (check_eq(...))
//   programs that print        each statement that prints, with its lines
//   reactive programs          each variable, with its changes
//   types                      each definition, with its types
//   errors expected            each error, where it is
//
// A case is {name, state: "pass" | "fail" | "unknown", note, want, got (texts
// that differ, or null), places: [{path, from, to}]}: the lines, from 1, that
// it is of, in the test and in the file with what is expected.
import { tokenize } from "../github/definitions.js";

/** The lines of want and got, in order: [[" " | "-" | "+", line]], those only in want being "-". */
export function align(want, got) {
  let from = 0, end = 0;
  while (from < want.length && from < got.length && want[from] === got[from]) from++;
  while (end < want.length - from && end < got.length - from && want[want.length - 1 - end] === got[got.length - 1 - end]) end++;
  const x = want.slice(from, want.length - end), y = got.slice(from, got.length - end);
  const out = want.slice(0, from).map((l) => [" ", l]);
  if (x.length * y.length > 4e6) out.push(...x.map((l) => ["-", l]), ...y.map((l) => ["+", l]));
  else {
    // the longest common subsequence
    const w = y.length + 1, len = new Uint32Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) len[i * w + j] = x[i] === y[j] ? len[(i + 1) * w + j + 1] + 1 : Math.max(len[(i + 1) * w + j], len[i * w + j + 1]);
    let i = 0, j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) { out.push([" ", x[i++]]); j++; }
      else if (i < x.length && (j === y.length || len[(i + 1) * w + j] >= len[i * w + j + 1])) out.push(["-", x[i++]]);
      else out.push(["+", y[j++]]);
    }
  }
  out.push(...want.slice(want.length - end).map((l) => [" ", l]));
  return out;
}

const linesOf = (text) => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));
const short = (text) => {
  const one = text.replace(/\s*\n\s*/g, " ").trim();
  return one.length > 100 ? `${one.slice(0, 99)}…` : one;
};
const plural = (n, what) => `${n} ${what}${n === 1 ? "" : "s"}`;
const aCase = (name, ok, places, { note = "", want = null, got = null } = {}) => ({ name, state: ok ? "pass" : "fail", note, want: ok ? null : want, got: ok ? null : got, places });

// ---- where things are in a program's text

class Source {
  constructor(path, text) {
    this.path = path;
    this.lines = text.split("\n");
    this.tokens = tokenize(text);
    let line = 1, at = 0;
    const to = (offset) => {
      for (; at < offset; at++) if (text[at] === "\n") line++;
      return line;
    };
    for (const t of this.tokens) {
      t.first = to(t.from);
      t.last = to(t.to);
    }
  }
  /** The token that closes the bracket, tokens[i]. */
  close(i) {
    const { group } = this.tokens[i];
    return this.tokens.find((t, j) => j > i && t.group === group && /^[)\]}]$/.test(t.text)) ?? this.tokens.at(-1);
  }
  place(from, to = from) { return { path: this.path, from, to }; }
  /** The lines that belong together by their brackets with this one. */
  statement(line) {
    let from = line, to = line;
    this.tokens.forEach((t, i) => {
      if (t.type === "comment" || t.first > line) return;
      const last = t.group < 0 && /^[([{]$/.test(t.text) ? this.close(i).last : t.last;
      if (last < line) return;
      from = Math.min(from, t.first);
      to = Math.max(to, last);
    });
    return this.place(from, to);
  }
  text({ from, to }) { return short(this.lines.slice(from - 1, to).join("\n")); }
  /** The definition of a name at the top level, with its block; or null. */
  definition(name) {
    const starts = [`^(?:def |(?:ref )?(?:an? )?)${name}\\b(?! *[.([]).*[:=]`, `^def ${name}\\b`, `^[^=:#("\\[ ][^=:#("\\[]*\\b${name}\\b[^=:("\\[]*=`].map((p) => new RegExp(p));
    const i = this.lines.findIndex((l) => starts.some((s) => s.test(l)));
    if (i < 0) return null;
    let end = this.statement(i + 1).to;
    for (let j = end; j < this.lines.length && /^\s|^$|^#/.test(this.lines[j]); j++) if (/^\s+\S/.test(this.lines[j])) end = j + 1;
    return this.place(i + 1, end);
  }
}

// ---- unit tests: their checks

const MARK = "@@case ";
// (failures: the list that a check adds to, in each tests/*_test.ray)
const TRACE = `def _case_escape_(s):
    return s.replace("\\\\", "\\\\\\\\").replace("\\n", "\\\\n").replace("\\t", "\\\\t")

def _case_(n, f):
    def run(*args, **kwargs):
        before = len(failures)
        print("${MARK}begin\\t%d\\t%s" % (n, _case_escape_(args[0]) if args and type(args[0]) == "string" else ""))
        r = f(*args, **kwargs)
        print("${MARK}end\\t" + "\\t".join([_case_escape_(x) for x in failures[before:]]))
        return r
    return run

`;

/**
 * A unit test's text that also prints when each check starts and ends, and
 * where the checks are, by their numbers there; or null if it has none. A
 * check is a call of a function whose def adds to the list failures.
 */
export function traceChecks(path, text) {
  if (!/^failures = \[\]/m.test(text)) return null;
  const source = new Source(path, text), { tokens } = source;
  const checks = new Map(); // name -> the lines of its def
  for (const [, name] of text.matchAll(/^def (\w+)\(/gm)) {
    const at = source.definition(name);
    if (/\bfailures\.append\(/.test(source.lines.slice(at.from - 1, at.to).join("\n"))) checks.set(name, at);
  }
  const sites = [];
  let traced = "", from = 0;
  tokens.forEach((t, i) => {
    if (t.type !== "id" || !checks.has(t.text) || tokens[i + 1]?.text !== "(" || ["def", "."].includes(tokens[i - 1]?.text)) return;
    const end = source.close(i + 1), places = [source.place(t.first, end.last)];
    // (one of no arguments is a test of its own, wherever in it the cursor is)
    if (tokens[i + 2] === end) places.push(checks.get(t.text));
    traced += `${text.slice(from, t.from)}_case_(${sites.length}, ${t.text})`;
    from = t.to;
    sites.push({ name: short(text.slice(t.from, end.to)), places });
  });
  return sites.length ? { text: TRACE + traced + text.slice(from), sites } : null;
}

/** What such a run printed, without that. */
export const untraced = (printed) => printed.split("\n").filter((l) => !l.startsWith(MARK)).join("\n");

/** The cases of such a run, given what it printed. */
export function checkCases(sites, printed) {
  const unescape = (s) => s.replace(/\\(.)/g, (_, c) => ({ n: "\n", t: "\t" })[c] ?? c);
  const cases = sites.map(() => []);
  const open = []; // the checks going on, one inside another
  const finish = (check, failures) => {
    // (not those of the checks inside it, which have said so)
    for (const f of check.inner) if (failures.includes(f)) failures.splice(failures.indexOf(f), 1);
    const { name, places } = sites[check.n];
    const said = failures.map((f) => (check.name && f.startsWith(`${check.name}: `) ? f.slice(check.name.length + 2) : f)).join("\n");
    const m = /^got ([^]*), want ([^]*)$/.exec(said);
    cases[check.n].push(aCase(check.name || name, !failures.length, places, m ? { got: m[1], want: m[2] } : { got: said }));
  };
  for (const line of printed.split("\n")) {
    if (!line.startsWith(MARK)) continue;
    const [what, ...rest] = line.slice(MARK.length).split("\t");
    if (what === "begin") open.push({ n: Number(rest[0]), name: unescape(rest[1]), inner: [] });
    else if (open.length) {
      const failures = rest.filter((s) => s !== "").map(unescape);
      open.at(-2)?.inner.push(...failures);
      finish(open.pop(), failures);
    }
  }
  // (an error stopped the program in these, and before the rest)
  for (const { n, name } of open) cases[n].push({ ...aCase(name || sites[n].name, false, sites[n].places), note: "stopped by an error" });
  return cases.flatMap((all, n) => (all.length ? all : [{ ...aCase(sites[n].name, true, sites[n].places), state: "unknown", note: "not reached" }]));
}

// ---- programs that print, and reactive ones

/**
 * What prints, or changes, the lines of a program's output. writes: what it
 * wrote, [{text, frames}]: frames the calls that it was in ("file:line:col",
 * outermost first), or null for a line of the change feed ("%x = 1").
 * expected: the file with the output wanted, if there is one.
 */
/** The value of a string literal as repr writes it (its escapes: \n, \t, \xNN, \uNNNN...). */
function unquoted(q) {
  const esc = { n: "\n", t: "\t", r: "\r", a: "\x07", b: "\b", f: "\f", v: "\v" };
  return q.slice(1, -1).replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (_, e) =>
    e.length > 1 ? String.fromCodePoint(parseInt(e.slice(1), 16)) : esc[e] ?? e);
}

export function outputCases(path, text, want, writes, expected) {
  const source = new Source(path, text);
  const cases = new Map(); // by what they are of
  const get = (key, name, places) => {
    if (!cases.has(key)) cases.set(key, { key, name, places, lines: 0, want: [], got: [], wrong: false, at: [], change: key.startsWith("%") });
    return cases.get(key);
  };
  const ofChange = (line) => {
    // (a name may be written @"…": EXTENSIONS.md, "Names written as strings")
    const m = /^%(?:@("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|(\w+))/.exec(line);
    let name = m?.[2] ?? unquoted(m?.[1] ?? '""');
    const base = name.replace(/_error$/, "");
    if (source.definition(base) || !source.definition(name)) name = base;
    const at = source.definition(name);
    return get(`%${name}`, name, at ? [at] : []);
  };
  const ofPrint = (frames) => {
    const at = frames.map((f) => /^(.*):(\d+):\d+$/.exec(f)).filter((m) => m && m[1] === path).map((m) => Number(m[2]));
    if (!at.length) return get("", "printed elsewhere", []);
    const lines = [...new Set(at)];
    return get(lines.join(), "", lines.map((l) => source.statement(l)));
  };
  const feed = writes.some((w) => w.frames === null);
  // each line's case: that of what wrote its start
  const got = [], owners = [];
  let line = "", owner = null;
  for (const w of writes) {
    for (const part of w.text.split(/(?<=\n)/)) {
      if (part === "") continue;
      owner ??= w.frames ? ofPrint(w.frames) : ofChange(w.text);
      line += part;
      if (!part.endsWith("\n")) continue;
      got.push(line.slice(0, -1));
      owners.push(owner);
      line = "";
      owner = null;
    }
  }
  if (line) { got.push(line); owners.push(owner); }

  let i = 0, j = 0, last = null, missing = [], extra = []; // lines of want, of got
  const settle = () => {
    // a line that differs goes with the one printed in its place
    missing.forEach(([l, at], k) => {
      const c = feed && /^%(\w|@["'])/.test(l) ? ofChange(l) : extra[k] ?? last ?? get("", "not printed", []);
      c.want.push(l);
      c.at.push(at);
      c.wrong = true;
    });
    [missing, extra] = [[], []];
  };
  for (const [k, l] of align(linesOf(want), got)) {
    if (k === "-") { missing.push([l, ++i]); continue; }
    const c = owners[j++];
    c.lines++;
    if (k === "+") {
      c.got.push(l);
      c.wrong = true;
      extra.push(c);
      continue;
    }
    settle();
    c.at.push(++i);
    last = c;
  }
  settle();
  const all = [...cases.values()];
  // a print's name is the outermost statement that is its alone (not main(),
  // nor what is in a function that several call)
  const prints = all.filter((c) => !c.name);
  for (const c of prints) c.name = source.text(c.places.find((p) => !prints.some((o) => o !== c && o.places.some((q) => q.from === p.from))) ?? c.places.at(-1));
  return all.map((c) => aCase(c.name, !c.wrong, [...c.places, ...(expected ? ranges(expected, c.at) : [])],
    { note: plural(c.lines, "line"), want: c.want.join("\n"), got: c.got.join("\n") }));
}

// Lines' numbers, as places.
function ranges(path, lines) {
  const out = [];
  for (const l of lines.sort((a, b) => a - b)) {
    if (out.at(-1)?.to === l - 1) out.at(-1).to = l;
    else out.push({ path, from: l, to: l });
  }
  return out;
}

/** The error that ends a program, where it happens: a list of one, or none if there is none, nor one wanted. */
export function errorCases(path, text, want, got, expected) {
  if (want === "" && got === "") return [];
  const source = new Source(path, text);
  const at = [...(got || want).matchAll(/^ {2}(.*):(\d+):\d+: in /gm)].filter((m) => m[1] === path).map((m) => source.statement(Number(m[2])));
  return [aCase(short(linesOf(want || got).at(-1)), want === got, [...at.reverse(), ...(expected ? [{ path: expected, from: 1, to: linesOf(want).length }] : [])], { want, got })];
}

/** The error that keeps a program from compiling: want is part of it. */
export function compileErrorCases(path, want, error) {
  const m = /^(.*?):(\d+):\d+: /m.exec(error ?? "") ?? (/^(\d+):\d+: /.exec(want) && [null, path, /^\d+/.exec(want)[0]]);
  return [aCase(want, error !== null && error.includes(want), m ? [{ path: m[1], from: Number(m[2]), to: Number(m[2]) }] : [], { want, got: error ?? "(it compiled)" })];
}

// ---- types, and type errors

// The definitions of a .ray_it file: [{name, text, from, to}].
function definitions(text) {
  const out = [];
  linesOf(text).forEach((l, i) => {
    if (/^(#|$)/.test(l)) return;
    if (/^\s/.test(l) && out.length) {
      out.at(-1).text += `\n${l}`;
      out.at(-1).to = i + 1;
    } else out.push({ name: /^(?:def |(?:ref +)?(?:an? +)?)(\w+)/.exec(l)?.[1] ?? l, text: l, from: i + 1, to: i + 1 });
  });
  return out;
}

/** The types inferred, by definition. */
export function typeCases(path, text, want, got, expected) {
  const source = new Source(path, text), found = definitions(got);
  // (x_error is of the reactive variable x)
  const place = (name) => source.definition(name) ?? source.definition(name.replace(/_error$/, ""));
  const cases = definitions(want).map((w) => {
    const i = found.findIndex((g) => g.name === w.name);
    const [g] = i < 0 ? [null] : found.splice(i, 1);
    const at = place(w.name);
    return aCase(short(w.text.split("\n")[0]), g?.text === w.text, [...(at ? [at] : []), { path: expected, from: w.from, to: w.to }], { want: w.text, got: g?.text ?? "" });
  });
  for (const g of found) cases.push(aCase(short(g.text.split("\n")[0]), false, [place(g.name)].filter(Boolean), { note: "not expected", want: "", got: g.text }));
  return cases;
}

// The errors in the type checker's report: [{name, text, path, line, from, to}].
function reported(text) {
  const out = [];
  linesOf(text).forEach((l, i) => {
    const m = /^(\S+?):(\d+):\d+: (?:error: )?(.*)/.exec(l);
    if (m && !m[3].startsWith("note: ")) out.push({ name: m[3], text: l, path: m[1], line: Number(m[2]), from: i + 1, to: i + 1 });
    else if (out.length && !/^\d+ type errors? in /.test(l)) {
      out.at(-1).text += `\n${l}`;
      out.at(-1).to = i + 1;
    }
  });
  return out;
}

/** The type errors, each where it is. */
export function typeErrorCases(want, got, expected) {
  const found = reported(got), all = reported(want);
  const take = (test) => {
    const i = found.findIndex(test);
    return i < 0 ? null : found.splice(i, 1)[0];
  };
  const same = all.map((w) => take((g) => g.text === w.text));
  const cases = all.map((w, i) => {
    const g = same[i] ?? take((g) => g.path === w.path && g.line === w.line);
    return aCase(w.name, g?.text === w.text, [{ path: w.path, from: w.line, to: w.line }, { path: expected, from: w.from, to: w.to }], { want: w.text, got: g?.text ?? "" });
  });
  for (const g of found) cases.push(aCase(g.name, false, [{ path: g.path, from: g.line, to: g.line }], { note: "not expected", want: "", got: g.text }));
  return cases;
}

// ---- the cursor

/**
 * The cases (their indexes) that the cursor is in, at an offset of the text
 * of path: those of the fewest lines around it. Where a loop makes many of
 * one check, only those named after the string that the cursor is in.
 */
export function casesAt(cases, path, text, offset) {
  const line = text.slice(0, offset).split("\n").length;
  let best = Infinity, found = [];
  cases.forEach((c, i) => {
    for (const p of c.places) {
      const size = p.to - p.from;
      if (p.path !== path || line < p.from || line > p.to || size > best) continue;
      if (size < best) [best, found] = [size, []];
      if (found.at(-1) !== i) found.push(i);
    }
  });
  const string = tokenize(text).find((t) => t.type === "str" && t.from <= offset && offset <= t.to)?.value;
  if (!string) return found;
  // (its name may have the string's value, or its text)
  const named = (all) => all.filter((i) => cases[i].name === string || cases[i].name.endsWith(` ${string}`));
  const here = named(found);
  if (here.length || found.length) return here.length ? here : found;
  return path.endsWith(".ray") ? named(cases.map((_, i) => i)) : [];
}
