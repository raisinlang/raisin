// definitions.js — what the text under the pointer refers to, for
// control-click: the definition of a name in Raisin code, the file (and
// line) that a link or a path names. No page here: viewer.js shows what is
// found, test/definitions_test.mjs runs it.
//
// It reads the text only (tokens, indentation, load()s), not types: `x.f`
// is f of the module or the struct that x is seen to be, else the builtin
// method of that name.
import { config } from "./config.js";

const KEYWORDS = new Set("and break continue def elif else for if in lambda load not or pass return while None True False".split(" "));
const IDENT = /[A-Za-z_]\w*/y;

// ---- tokens

/** [{type: "id" | "str" | "comment" | "num" | "op", from, to, text, depth, group}]:
 * group: the index of the bracket token it is inside, or -1. */
export function tokenize(text) {
  const out = [];
  const open = []; // the brackets around, as indexes of out
  const add = (type, from, to) => out.push({ type, from, to, text: text.slice(from, to), group: open.at(-1) ?? -1, line: 0 });
  for (let i = 0; i < text.length;) {
    const ch = text[i];
    if (/\s/.test(ch)) { i++; continue; }
    let to = i + 1;
    if (ch === "#") {
      to = text.indexOf("\n", i);
      if (to < 0) to = text.length;
      add("comment", i, to);
    } else if (/["']/.test(ch) || /^(?:r|b|rb)["']/.test(text.slice(i, i + 3))) {
      let q = i;
      while (!/["']/.test(text[q])) q++;
      const quote = text.startsWith(text[q].repeat(3), q) ? text[q].repeat(3) : text[q];
      to = q + quote.length;
      while (to < text.length && !text.startsWith(quote, to) && !(quote.length === 1 && text[to] === "\n")) to += text[to] === "\\" ? 2 : 1;
      to = Math.min(text.length, text.startsWith(quote, to) ? to + quote.length : to);
      add("str", i, to);
      Object.assign(out.at(-1), { inner: q + quote.length, value: text.slice(q + quote.length, text.endsWith(quote, to) ? to - quote.length : to) });
    } else if (/[A-Za-z_]/.test(ch)) {
      IDENT.lastIndex = i;
      to = i + IDENT.exec(text)[0].length;
      add("id", i, to);
    } else if (/\d/.test(ch)) {
      to = i + /^[\w.]+/.exec(text.slice(i, i + 400))[0].length;
      add("num", i, to);
    } else {
      if (")]}".includes(ch)) open.pop();
      add("op", i, to);
      if ("([{".includes(ch)) open.push(out.length - 1);
    }
    i = to;
  }
  return out;
}

// lib/prelude.ray and others are modules in a string (`PRELUDE = r'''...'''`):
// the text with the quotes blanked, so that what is inside is read as code.
function unwrap(text) {
  const m = /^(\w+) = r'''/.exec(text);
  const end = m ? text.lastIndexOf("'''") : -1;
  if (!m || end <= m[0].length) return { code: text, wrapper: null };
  return { code: " ".repeat(m[0].length) + text.slice(m[0].length, end) + "   " + text.slice(end + 3), wrapper: m[1] };
}

// ---- what binds the names

/**
 * A file's bindings: [{name, at, from, to, kind, ...}], a name bound at
 * offset `at`, for the text [from, to); kind: "def", "var", "param", "load"
 * ({path, orig}), "reactive" or "field" (of the reactive variable `of`).
 */
function scan(text) {
  const { code, wrapper } = unwrap(text);
  const tokens = tokenize(code);
  const bindings = [];
  const bind = (kind, name, at, from, to, more = {}) => bindings.push({ kind, name, at, from, to, ...more });
  if (wrapper) bind("var", wrapper, 0, 0, text.length);

  // the lines of code: the tokens from each line's first to the next one's
  const real = tokens.map((t, i) => ({ ...t, i })).filter((t) => t.type !== "comment");
  const lines = [];
  let last = 0; // the end of the token before
  for (const t of real) {
    const start = code.lastIndexOf("\n", t.from - 1) + 1;
    if (!lines.length || (t.group === -1 && start >= last && !/\\\n[ \t]*$/.test(code.slice(last, t.from)) && !")]}".includes(t.text))) {
      lines.push({ indent: code.slice(start, t.from).replace(/\t/g, "    ").length, from: t.from, tokens: [] });
    }
    lines.at(-1).tokens.push(t);
    last = t.to;
  }
  if (wrapper && lines.length) lines[0].indent = 0;
  const closing = (list, k) => { // the index of the bracket that closes list[k]
    const inside = list.findIndex((t, j) => j > k && t.group === list[k].group && ")]}".includes(t.text));
    return inside < 0 ? list.length : inside;
  };
  // the names of a parameter list
  const params = (list, group, from, to, fn) => {
    list.forEach((t, j) => {
      const before = list[j - 1]?.text;
      if (t.type === "id" && t.group === group && (j === 0 || before === "," || before === "*")) bind("param", t.text, t.from, from, to, { fn });
    });
  };
  const defs = []; // those around: {indent, from, to}
  let block = null; // the reactive variable's block: {name, indent, from}
  lines.forEach((line, n) => {
    const { tokens: ts, indent } = line;
    while (defs.length && defs.at(-1).indent >= indent) defs.pop();
    if (block && indent <= block.indent) block = null;
    const scope = defs.at(-1) ?? { from: 0, to: code.length };
    const end = (k) => { // where the block of line k ends
      let j = k + 1;
      while (j < lines.length && lines[j].indent > lines[k].indent) j++;
      return lines[j]?.from ?? code.length;
    };
    const [a, b, c] = ts;
    let done = 0; // the tokens that are no targets of an assignment
    if (a.text === "def" && b?.type === "id") {
      bind("def", b.text, b.from, scope.from, scope.to);
      const def = { indent, from: b.to, to: end(n) };
      const close = c ? closing(ts, 2) : ts.length;
      if (c) params(ts.slice(3, close), c.i, def.from, def.to, b.from);
      defs.push(def);
      done = close;
    } else if (a.text === "load" && b?.text === "(") {
      const path = ts[2]?.type === "str" ? ts[2].value : null;
      ts.forEach((t, j) => {
        if (t.type !== "str" || j <= 2 || path === null) return;
        const renamed = ts[j - 1].text === "=" ? ts[j - 2] : null;
        bind("load", renamed ? renamed.text : t.value, renamed ? renamed.from : t.inner, 0, code.length, { path, orig: t.value });
      });
      return;
    } else if (indent === 0 && (a.text === "take" ? b : c)?.type === "id" && (a.text === "take" || (a.text === "give" && b?.text === "take"))) {
      // take name, take a name, take qty : 1, give take a price on held
      // symbol: ...: what something outside gives values (and its block)
      let k = a.text === "give" ? 2 : 1;
      if (/^an?$/.test(ts[k].text) && ts[k + 1]?.type === "id") k++;
      const x = ts[k];
      bind("reactive", x.text, x.from, 0, code.length, { taken: true });
      if (ts.at(-1).text === ":") block = { name: x.text, indent, from: line.from, to: end(n) };
      done = ts.length;
    } else if (indent === 0 && a.type === "id" && !KEYWORDS.has(a.text)) {
      // name: expr, a name: ..., name on expr: ..., name from(...) ...: ...
      // (`give` may be in front: give name: expr, give a name: ...)
      const word = (w, t) => w.test(t.text) && ts[ts.indexOf(t) + 1]?.type === "id" && !["on", "from"].includes(ts[ts.indexOf(t) + 1].text);
      let k = word(/^give$/, a) ? 1 : 0;
      if (word(/^an?$/, ts[k])) k++;
      const [x, next] = ts.slice(k);
      if (next && (next.text === ":" || next.text === "on" || next.text === "from")) {
        bind("reactive", x.text, x.from, 0, code.length);
        block = { name: x.text, indent, from: line.from, to: end(n) };
        done = ts.length;
      }
    } else if (block) {
      const [x, next] = a.text === "id" && b?.type === "id" ? [b, c] : [a, b];
      if (x.type === "id" && next?.text === ":") {
        bind("field", x.text, x.from, block.from, block.to, { of: block.name });
        done = ts.length;
      }
    }
    // targets: a, (b, c) = ...; for x in ...
    const eq = ts.findIndex((t, j) => t.text === "=" && t.group === -1 && ts[j + 1]?.text !== "=" && !/[=!<>+\-*/%&|^]/.test(ts[j - 1]?.text ?? "="));
    const targets = (list, from, to) => list.forEach((t, j) => {
      const next = list[j + 1]?.text;
      if (t.type === "id" && !KEYWORDS.has(t.text) && list[j - 1]?.text !== "." && next !== "." && next !== "[" && next !== "(") bind("var", t.text, t.from, from, to, { value: ts[ts.indexOf(t) + 2] ?? null });
    });
    if (eq > done && !(done && a.text === "def")) targets(ts.slice(0, eq), scope.from, scope.to);
    ts.forEach((t, k) => {
      if (t.text === "for") {
        const until = ts.findIndex((x, j) => j > k && x.text === "in" && x.group === t.group);
        const g = t.group < 0 ? null : tokens[t.group];
        const close = g ? tokens.find((x, j) => j > t.group && x.group === g.group && ")]}".includes(x.text)) : null;
        if (until > 0) targets(ts.slice(k + 1, until), g ? g.from : scope.from, g ? close?.to ?? code.length : scope.to);
      } else if (t.text === "lambda") {
        const colon = ts.findIndex((x, j) => j > k && x.text === ":" && x.group === t.group);
        const stop = ts.find((x, j) => j > colon && (x.group < t.group || (x.group === t.group && (x.text === "," || ")]}".includes(x.text)))));
        if (colon > 0) params(ts.slice(k + 1, colon), t.group, t.from, stop?.from ?? ts.at(-1).to);
      }
    });
  });
  // (a name that is taken and defined is found at its definition)
  const defined = new Set(bindings.filter((b) => b.kind === "reactive" && !b.taken).map((b) => b.name));
  return { code, tokens, bindings: bindings.filter((b) => !b.taken || !defined.has(b.name)) };
}

// The binding of name as read at offset: the innermost one; of several of
// the same scope, the one above it (a reactive variable's first: the rest
// are updates).
function lookup(scanned, name, offset) {
  let best = null;
  for (const b of scanned.bindings) {
    if (b.name !== name || b.kind === "field" || offset < b.from || offset > b.to) continue;
    if (!best || b.to - b.from < best.to - best.from) best = b;
    else if (b.to - b.from === best.to - best.from && b.kind !== "reactive" && b.at <= offset) best = b;
  }
  return best;
}

// ---- paths

const dirOf = (path) => path.slice(0, path.lastIndexOf("/") + 1);
export function normalize(path) {
  const parts = [];
  for (const s of path.split("/")) {
    if (s === "..") {
      if (!parts.length) return null; // outside the repository
      parts.pop();
    } else if (s !== "" && s !== ".") parts.push(s);
  }
  return parts.join("/");
}

const lineAt = (text, offset) => {
  const before = text.slice(0, offset).split("\n");
  return { line: before.length, column: before.at(-1).length };
};
const place = (path, text, offset = 0, length = 0) => ({ path, offset, length, ...lineAt(text, offset) });
export const slug = (heading) => heading.trim().toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/g, "-");

// Where in a file `#fragment` is: a line, a heading, an element's id.
function anchor(path, text, fragment) {
  const line = /^L(\d+)/.exec(fragment);
  if (line) {
    const at = text.split("\n").slice(0, Number(line[1]) - 1).join("\n").length;
    return place(path, text, Number(line[1]) > 1 ? Math.min(text.length, at + 1) : 0);
  }
  if (/\.md$/i.test(path)) {
    const seen = new Map();
    for (const m of text.replace(/^(```|~~~)[^]*?^\1/gm, (s) => s.replace(/[^\n]/g, " ")).matchAll(/^#{1,6}[ \t]+(.+)$/gm)) {
      const s = slug(m[1].replace(/\[([^\]]*)\]\([^)]*\)/g, "$1"));
      const n = seen.get(s) ?? 0;
      seen.set(s, n + 1);
      if ((n ? `${s}-${n}` : s) === fragment.toLowerCase()) return place(path, text, m.index);
    }
  }
  const id = new RegExp(`\\b(?:id|name)=["']?${fragment.replace(/[^\w-]/g, "\\$&")}(?![\\w-])`).exec(text);
  return place(path, text, id?.index ?? 0);
}

/** The place that a link in the file at path leads to, or null. */
async function followLink(files, path, text, link) {
  link = link.trim().replace(/&amp;/g, "&");
  const own = new RegExp(`^${config.web}/${config.repo}/(?:blob|tree)/${config.base}/`);
  if (own.test(link)) link = link.replace(own, "/");
  else if (/^(https?|mailto):|^\/\//.test(link)) return { url: link };
  if (/^[a-z][\w+.-]*:/i.test(link)) return null;
  const [, p, , fragment] = /^([^?#]*)(\?[^#]*)?(?:#(.*))?$/s.exec(link) ?? [];
  if (p === undefined || (p === "" && !fragment)) return null;
  let name = p;
  try { name = decodeURIComponent(p); } catch {}
  let to = null;
  if (name === "") to = path;
  // (from the file's directory, as a link is; else from the repository's root)
  for (const from of name === "" ? [] : [dirOf(path), ""]) {
    const base = normalize(from + name);
    if (base === null) continue;
    for (const end of ["", ".html", "/index.html", "/README.md"]) {
      const at = normalize(base + end);
      if (at && await files.exists(at)) { to = at; break; }
    }
    if (to) break;
  }
  if (!to) return null;
  const there = to === path ? text : await files.read(to);
  if (there === null) return null;
  return fragment ? anchor(to, there, fragment) : place(to, there);
}

// The path or URL around offset, in any text ("see lib/dsl.ray."), or null.
function pathAround(text, offset) {
  const start = text.slice(0, offset).search(/[\w./@:?#=&%~+-]*$/);
  const word = /^[\w./@:?#=&%~+-]*/.exec(text.slice(start))[0].replace(/[.:?]+$/, "");
  if (/^https?:\/\/./.test(word)) return word;
  const m = /^[\w./@~+-]+(#[\w-]+)?/.exec(word.replace(/^:+/, ""));
  return m && /[./]/.test(m[0]) && /\w/.test(m[0]) ? m[0] : null;
}

// The link that offset is in, in markdown or HTML (or CSS), or null.
function linkAround(path, text, offset) {
  const within = (re, target) => {
    for (const m of text.matchAll(re)) {
      if (m.index > offset) break;
      if (offset <= m.index + m[0].length) return target(m);
    }
    return null;
  };
  if (/\.md$/i.test(path)) {
    const found = within(/!?\[(?:[^[\]]|\[[^\]]*\])*\]\(\s*<?([^)>\s]+)>?(?:\s+["'(][^)]*)?\)/g, (m) => m[1])
      ?? within(/^\[[^\]]+\]:\s*<?([^>\s]+)>?.*$/gm, (m) => m[1])
      ?? within(/\[([^[\]]+)\](?:\[([^[\]]*)\])?/g, (m) => {
        const name = (m[2] || m[1]).toLowerCase();
        return [...text.matchAll(/^\[([^\]]+)\]:\s*<?([^>\s]+)>?/gm)].find((r) => r[1].toLowerCase() === name)?.[2] ?? null;
      });
    if (found) return found;
  }
  if (/\.(md|html?|svg)$/i.test(path)) {
    const found = within(/\b(?:href|src|action|formaction|poster|data)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi, (m) => m[1] ?? m[2] ?? m[3]);
    if (found) return found;
  }
  if (/\.(css|html?)$/i.test(path)) return within(/url\(\s*["']?([^"')]+)["']?\s*\)/g, (m) => m[1]);
  return null;
}

// ---- names

const MODULES = new Set(["math", "time", "proto"]);
// what the compiler rewrites, rather than the library defines
const REWRITTEN = { from: "matching", matching: "matching", new: "matching", dir: "dir", provenance: "none" };

const globalOf = (scanned, name) => lookup(scanned, name, scanned.code.length);

// A builtin function's definition: in Raisin (the prelude), else the
// function that writes its Wasm, else its line in the compiler's list.
async function builtin(files, name) {
  const found = async (path, ...patterns) => {
    const text = await files.read(path);
    for (const re of patterns) {
      const m = re.exec(text ?? "");
      if (m) return place(path, text, m.index + m[1].length, m[2].length);
    }
    return null;
  };
  const wasm = (rt) => new RegExp(`(add_func\\(m, ")(${rt})"`);
  if (MODULES.has(name)) return found(`lib/${name}.ray`, new RegExp(`(\\n(?:def )?)(_${name}_module)\\b`), /()(\w+)/);
  if (REWRITTEN[name]) {
    const at = await found(`compiler/ext/${REWRITTEN[name]}.ray`, /()(#)/);
    if (at) return { ...at, length: 0 };
  }
  const rt = `rt_${name.replace(/^_/, "")}`;
  return await found("lib/prelude.ray", new RegExp(`(\\ndef )(${name})\\(`))
    ?? await found("lib/builtins.ray", wasm(rt), wasm(`${rt}_of`))
    ?? await found("lib/runtime.ray", wasm(rt), wasm(`${rt}_of`))
    ?? found("compiler/codegen.ray", new RegExp(`(\\n    ")(${name})": \\(`));
}

async function method(files, name) {
  for (const [path, re] of [
    ["lib/builtins.ray", new RegExp(`(\\n +method\\(")(${name})"`)],
    ["lib/prelude.ray", new RegExp(`(\\ndef )(_m_${name})\\(`)],
  ]) {
    const text = await files.read(path);
    const m = re.exec(text ?? "");
    if (m) return place(path, text, m.index + m[1].length, m[2].length);
  }
  return null;
}

// A name that another file defines at its top level (or loads itself).
async function imported(files, from, path, name, depth = 0) {
  const at = normalize(dirOf(from) + path) ?? "";
  const text = at && depth < 10 ? await files.read(at) : null;
  if (text === null) return null;
  const b = globalOf(scan(text), name);
  if (!b) return place(at, text);
  if (b.kind === "load") return await imported(files, at, b.path, b.orig, depth + 1) ?? place(at, text, b.at, b.name.length);
  return place(at, text, b.at, name.length);
}

async function nameAt(files, path, text, scanned, index) {
  const { tokens } = scanned;
  const t = tokens[index];
  const name = t.text;
  const here = (b) => (b.kind === "load" ? imported(files, path, b.path, b.orig) : place(path, text, b.at, name.length));
  const prev = tokens[index - 1], next = tokens[index + 1];
  if (prev?.text === ".") return attribute(files, path, text, scanned, index, here);
  // f(name = ...): the parameter of f
  if (next?.text === "=" && tokens[index + 2]?.text !== "=" && t.group >= 0 && tokens[t.group].text === "(" && /^[(,]$/.test(prev?.text ?? "")) {
    const callee = tokens[t.group - 1];
    if (callee?.type === "id" && tokens[t.group - 2]?.text !== "def") {
      if (callee.text === "load") {
        const b = scanned.bindings.find((b) => b.kind === "load" && b.at === t.from);
        if (b) return here(b);
      }
      const fn = await nameAt(files, path, text, scanned, t.group - 1);
      if (fn?.path) {
        const there = fn.path === path ? text : await files.read(fn.path);
        const p = scan(there).bindings.find((b) => b.kind === "param" && b.fn === fn.offset && b.name === name);
        return p ? place(fn.path, there, p.at, name.length) : fn;
      }
      return null;
    }
  }
  const b = lookup(scanned, name, t.from);
  if (b) return here(b);
  // (in a reactive variable's block, its fields by name)
  const field = scanned.bindings.find((b) => b.kind === "field" && b.name === name && t.from >= b.from && t.from < b.to);
  if (field && next?.text !== "(") return here(field);
  return KEYWORDS.has(name) ? null : builtin(files, name);
}

async function attribute(files, path, text, scanned, index, here) {
  const { tokens, bindings } = scanned;
  const name = tokens[index].text;
  const recv = tokens[index - 2];
  const simple = recv?.type === "id" && tokens[index - 3]?.text !== "." ? recv : null;
  const b = simple && lookup(scanned, simple.text, simple.from);
  if (simple && !b && MODULES.has(simple.text)) {
    const at = `lib/${simple.text}.ray`, there = await files.read(at);
    const f = there && globalOf(scan(there), `_mod_${simple.text}__${name}`);
    if (f) return place(at, there, f.at, f.name.length);
    const listed = new RegExp(`name == "(${name})"`).exec(there ?? "");
    return listed ? place(at, there, listed.index + 9, name.length) : null;
  }
  if (b?.kind === "reactive") {
    const field = bindings.find((f) => f.kind === "field" && f.of === simple.text && f.name === name);
    if (field) return here(field);
  }
  // a struct's field: struct(name = ...), of this variable's if it is one
  const fields = tokens.filter((t, i) => t.type === "id" && t.text === name && tokens[i + 1]?.text === "=" && t.group > 0 && tokens[t.group].text === "(" && tokens[t.group - 1].text === "struct");
  const own = b?.value?.text === "struct" ? fields.find((t) => tokens[t.group - 1].from === b.value.from) : null;
  if (own) return place(path, text, own.from, name.length);
  // x.f(y), f being a function here (EXTENSIONS.md, "Functions called as methods")
  const fn = tokens[index + 1]?.text === "(" ? bindings.find((d) => d.kind === "def" && d.name === name && d.from === 0) : null;
  if (fn) return here(fn);
  const m = await method(files, name);
  if (m) return m;
  const any = bindings.find((f) => f.kind === "field" && f.name === name);
  return any ? here(any) : fields.length ? place(path, text, fields[0].from, name.length) : null;
}

// ---- the whole

/**
 * What is at offset of the text of the file at path: a promise of {path,
 * offset, length, line, column} (line from 1; path may be this one) or
 * {url}, or null if nothing is found.
 * files: {read(path): its text or null, exists(path): whether it is there,
 * list(): all of the paths}, each a promise.
 */
export async function find(files, path, text, offset) {
  if (/\.ray(_i?t)?$/.test(path)) {
    const scanned = scan(text);
    const { tokens } = scanned;
    const touching = tokens.map((t, i) => i).filter((i) => tokens[i].from <= offset && offset <= tokens[i].to);
    const index = touching.find((i) => tokens[i].type === "id") ?? touching.find((i) => /str|comment/.test(tokens[i].type));
    if (index === undefined) return null;
    const t = tokens[index];
    if (t.type === "id") return nameAt(files, path, text, scanned, index);
    if (t.type === "str") {
      const loaded = scanned.bindings.find((b) => b.kind === "load" && (b.at === t.inner || (b.orig === t.value && tokens[index - 1]?.text === "=" && tokens[index - 2]?.from === b.at)));
      if (loaded) return imported(files, path, loaded.path, loaded.orig);
      if (/^[^\s]+$/.test(t.value) && /[./]/.test(t.value)) {
        const to = await followLink(files, path, text, t.value);
        if (to) return to;
      }
      if (/^rt_\w+$/.test(t.value)) {
        for (const p of [path, "lib/runtime.ray", "lib/builtins.ray"]) {
          const there = p === path ? text : await files.read(p);
          const m = new RegExp(`add_func\\(m, "${t.value}"`).exec(there ?? "");
          if (m) return place(p, there, m.index + 13, t.value.length);
        }
      }
    }
    const word = pathAround(text, offset);
    const to = word && await followLink(files, path, text, word);
    if (to) return to;
    // (a name mentioned in a comment)
    const from = text.slice(0, offset).search(/\w*$/);
    const b = globalOf(scanned, /^\w*/.exec(text.slice(from))[0]);
    return b && b.kind !== "load" ? place(path, text, b.at, b.name.length) : null;
  }
  if (/\.html?$/.test(path)) {
    // $name in a template: the program's, next to it
    const from = text.slice(0, offset).search(/\$?\w*$/);
    const m = /^\$([A-Za-z_]\w*)/.exec(text.slice(from));
    if (m && m[1] !== "include" && m[1] !== "for" && m[1] !== "if") {
      const dir = dirOf(path);
      for (const p of (await files.list()).filter((p) => p.endsWith(".ray") && dirOf(p) === dir)) {
        const there = await files.read(p);
        const b = there === null ? null : globalOf(scan(there), m[1]);
        if (b && b.kind !== "load") return place(p, there, b.at, b.name.length);
      }
    }
  }
  const link = linkAround(path, text, offset) ?? pathAround(text, offset);
  return link ? followLink(files, path, text, link) : null;
}
