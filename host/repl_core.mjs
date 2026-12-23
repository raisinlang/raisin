// repl_core.mjs — the REPL's session (see host/repl.mjs for how it works),
// independent of where it runs: host/repl.mjs drives it from a terminal in
// Node, web/repl_worker.js from a web page. It uses no Node-only API: the
// host gives it file access and, optionally, a way to keep a program alive.
import { loadModule, runModule } from "./wasmhost.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
// The program's stderr, split into what makes an input fail and warnings
// that don't (lines "prog.ray:4: x is unset: ...", which no program
// writes any more: a None left on startup now makes it fail, and with it
// the input).
function splitWarnings(err) {
  const bad = [], warn = [];
  for (const l of err.split("\n")) (/^\S+:\d+: [A-Za-z_]\w* is unset: /.test(l) ? warn : bad).push(l);
  return [bad.join("\n"), warn.map((l) => l + "\n").join("")];
}

const concatText = (chunks) => {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return decoder.decode(out);
};

// .help's text. In a web page (web: true) there is no .quit, and the prose
// isn't broken into lines: the page wraps it to its width.
export function helpText({ web = false } = {}) {
  const prose = (text) => (web ? text : wrap(text, 76)) + "\n";
  return prose("Starlark REPL on the raisin compiler. Each input recompiles and replays the session " +
    "(Starlark is deterministic, so the state is exactly reproduced).") + "\n" +
    `  .history        show inputs so far
  .type expr      name or expression
  .types          all types so far
  .check on|off   types on each line (defs: of functions)
  .snapshot       keep the state, not the updates, and show it
  .reset          start over
${web ? "  .edit N         change input N (or click it)\n  .serve NAME     open examples/NAME/ (spa ...) as a site, served by this browser\n" : "  .quit           exit (or end of input)\n"}  x: 5            new value for reactive x (or a struct block)

` + prose('Blocks, open brackets and triple-quoted strings continue on "..." lines, ' +
    "which start indented as the block is (backspace to dedent); end a block with an empty line. " +
    'Pasting from a REPL session (lines with the ">>> " prompt) enters the lines typed there, ' +
    "not what was printed. A failing input is not kept.");
}
export const HELP = helpText();

// text's words in lines of at most width characters (a longer word alone)
function wrap(text, width) {
  const lines = [];
  for (const word of text.split(" ")) {
    if (lines.length && lines[lines.length - 1].length + 1 + word.length <= width) lines[lines.length - 1] += " " + word;
    else lines.push(word);
  }
  return lines.join("\n");
}

// ---- classifying input

const STATEMENT_KEYWORDS = new Set(["def", "if", "for", "while", "load", "return", "pass", "break", "continue", "elif", "else"]);

// Scan Starlark text: bracket depth, open triple quote, top-level "=".
function scan(text) {
  let depth = 0, quote = null, assign = false, defines = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") { i++; continue; }
      if (text.startsWith(quote, i)) { i += quote.length - 1; quote = null; }
      else if (quote.length === 1 && c === "\n") quote = null; // unterminated; let the compiler say so
      continue;
    }
    if (c === "#") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (c === '"' || c === "'") { quote = text.startsWith(c.repeat(3), i) ? c.repeat(3) : c; i += quote.length - 1; continue; }
    if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "=" && depth === 0) {
      const prev = text[i - 1], next = text[i + 1];
      if (next !== "=" && !"=!<>".includes(prev ?? "")) assign = true; // =, +=, -=, ...
      if (next === "=") i++;
    } else if (c === "d" && depth === 0 && /^def[ \t]/.test(text.slice(i, i + 4)) &&
               /^[ \t]*$/.test(text.slice(text.lastIndexOf("\n", i - 1) + 1, i))) {
      defines = true; // a def statement (at the start of a line)
    }
  }
  return { depth, tripleOpen: quote !== null && quote.length === 3, assign, defines };
}

// Whether text's first statement begins with a block's header: a line that
// ends with ":", the first or, if that leaves brackets open, the one that
// closes them.
function opensBlock(text) {
  const lines = text.split("\n");
  let n = 1;
  while (n < lines.length && scan(lines.slice(0, n).join("\n")).depth > 0) n++;
  return lines[n - 1].replace(/#.*$/, "").trimEnd().endsWith(":");
}

/** Whether text (the lines typed so far) needs more lines. */
export function needsMore(text) {
  const { depth, tripleOpen } = scan(text);
  if (depth > 0 || tripleOpen || /\\\s*$/.test(text)) return true;
  return opensBlock(text) && text.slice(text.lastIndexOf("\n") + 1).trim() !== ""; // block: ends with an empty line
}

/**
 * The indentation that the line after `text` (the lines typed so far of an
 * unfinished input) starts with: that of its last line, and one more tab
 * if that line opens a block (ends with ":"). None inside a triple-quoted
 * string, where it would be part of the string.
 */
export function nextIndent(text) {
  const { depth, tripleOpen } = scan(text);
  if (tripleOpen) return "";
  const last = text.slice(text.lastIndexOf("\n") + 1);
  const indent = /^[ \t]*/.exec(last)[0];
  return depth === 0 && last.replace(/#.*$/, "").trimEnd().endsWith(":") ? indent + "\t" : indent;
}

/**
 * Text pasted into the REPL, as the lines to type. If it was copied from a
 * REPL session (a line starts with the ">>> " prompt), that is the lines
 * typed there, without their ">>> " and "... " prompts, and not the lines
 * the REPL printed; else the text as it is. Lines end with "\n"; if a
 * session ends with what the REPL printed, so does the result (the last
 * line typed there was entered).
 */
export function pastedInput(text) {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (!lines.some((l) => /^[ \t]*>>>( |$)/.test(l))) return lines.join("\n");
  const typed = lines.map((l) => /^[ \t]*(?:>>>|\.\.\.)(?: (.*))?$/.exec(l));
  // (the text after the last "\n" is a line not entered yet, unless printed)
  const open = typed[typed.length - 1] ? typed.pop()[1] ?? "" : "";
  return typed.filter((m) => m).map((m) => (m[1] ?? "") + "\n").join("") + open;
}

// The input as the type checker sees it: an expression (assigned to `_`,
// as it is when run), or else statements (a reactive definition, `x: 5`,
// included).
function checkedCode(src, num) {
  return looksLikeStatement(src) || reactiveDefs(src).length
    ? { num, code: src.replace(/\s+$/, ""), offset: 0 }
    : { num, code: `_ = (\n${src}\n)`, offset: 1 };
}

// An expression input that is a statement as typed: a call of print,
// write_file or fail (or one in a conditional, `print(x) if x else None`,
// or after `or`/`and`, `ok or fail("...")`), which is all an expression
// statement at the top level may be (compiler/codegen.ray, check_effects).
// A rough look, as the compiler checks.
function isEffect(src) {
  return /^\s*(print|write_file|fail)\s*\(/.test(src) || /\b(or|and)\s+(print|write_file|fail)\s*\(/.test(src);
}

// A call of a method that changes a collection (`x.append(3)`, `d["k"].pop()`):
// not printed (append's None), but evaluated as `_ = (...)`, and echoed if
// not None.
const MUTATORS = "append|extend|insert|pop|remove|clear|update|setdefault|discard|add|popitem";
function isMutation(src) {
  return new RegExp(`^\\s*[A-Za-z_][\\w.]*(\\[[^\\]\\n]*\\])*\\.(${MUTATORS})\\s*\\(`).test(src);
}

// An expression as the REPL runs it: printed, `print(expr)`, which is the
// input as the session holds it. (A ")" after a comment on the last line
// goes on a line of its own.)
function printCode(src) {
  const text = src.replace(/\s+$/, "");
  const last = text.slice(text.lastIndexOf("\n") + 1);
  const end = commentAt(last);
  return end !== null && end < last.length ? `print(${text}\n)` : `print(${text})`;
}

// The code for that: the value saved in `_` too, then printed. (Its first
// line indented as far as "print(" is long, so that positions in the code
// are those in print(expr).)
function printedCode(src) {
  return { code: `_ = (\n      ${src.replace(/\s+$/, "")}\n)\nprint(_)`, offset: 1 };
}

function looksLikeStatement(src) {
  const word = /^\s*([A-Za-z_]\w*)/.exec(src);
  if (word && STATEMENT_KEYWORDS.has(word[1])) return true;
  if (/^\s*(once|keep)[ \t]+(?!in\b|not\b|is\b|and\b|or\b|if\b)[A-Za-z_]/.test(src)) return true; // `once fill.id`, `keep fill`
  if (opensBlock(src)) return true; // a block
  return scan(src).assign;
}

// Reactive definitions in Starlark text: `name : ...` (or `a name :` /
// `an name :` / `a name on expr :`, a relation; or `name on t1, t2 :`,
// or `name if cond :`)
// starting a top-level statement (a line at column
// 0, outside brackets and strings). Returns [{name, rest, relation}], rest
// being the text of the definition after its name.
const NOT_NAMES = new Set([...STATEMENT_KEYWORDS, "lambda", "not"]);
function reactiveDefs(text) {
  const starts = []; // where top-level statements start
  let depth = 0, quote = null;
  for (let i = 0; i < text.length; i++) {
    if ((i === 0 || text[i - 1] === "\n") && depth === 0 && !quote && /[^\s#]/.test(text[i] ?? "")) starts.push(i);
    const ch = text[i];
    if (quote) {
      if (ch === "\\") { i++; continue; }
      if (text.startsWith(quote, i)) { i += quote.length - 1; quote = null; }
      else if (quote.length === 1 && ch === "\n") quote = null;
      continue;
    }
    if (ch === "#") { while (i + 1 < text.length && text[i + 1] !== "\n") i++; continue; }
    if (ch === '"' || ch === "'") { quote = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch; i += quote.length - 1; continue; }
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
  }
  const defs = [];
  starts.forEach((at, k) => {
    const stmt = text.slice(at, k + 1 < starts.length ? starts[k + 1] : text.length);
    const m = /^(an?[ \t]+)?([A-Za-z_]\w*)[ \t]*:/.exec(stmt) ??
      // (`name on t1, t2: ...`: a definition with triggers, not a relation)
      /^(?:)([A-Za-z_]\w*)(?=[ \t]+on[ \t]+[A-Za-z_]\w*(?:[ \t]*,[ \t]*[A-Za-z_]\w*)*[ \t]*:)/.exec(stmt)?.reduce((a, x, i) => (i === 1 ? a.push(undefined, x) : a.push(x), a), []);
    const g = m ? null : guardedDef(stmt);
    if (g && !NOT_NAMES.has(g[2])) defs.push({ name: g[2], rest: stmt.slice((g[1] ?? "").length + g[2].length), relation: g[1] !== undefined });
    else if (m && !NOT_NAMES.has(m[2])) defs.push({ name: m[2], rest: stmt.slice((m[1] ?? "").length + m[2].length), relation: m[1] !== undefined });
  });
  return defs;
}

// A definition with an expression in its header: `name if cond: ...`,
// `name on t1, t2 if cond: ...` or a relation's `a name on expr:` (a ":" at
// the top level of the statement, after it: not a lambda's, not in
// brackets or strings, as compiler/parser.ray's starts_guarded_def).
// Returns [match, article or undefined, name], or null.
function guardedDef(stmt) {
  const h = /^(an?[ \t]+)([A-Za-z_]\w*)[ \t]+on\b/.exec(stmt) ??
    /^(an?[ \t]+)?([A-Za-z_]\w*)(?:[ \t]+on[ \t]+[A-Za-z_]\w*(?:[ \t]*,[ \t]*[A-Za-z_]\w*)*)?[ \t]+if\b/.exec(stmt);
  if (!h) return null;
  let depth = 0, quote = null, lambdas = 0;
  for (let i = h[0].length; i < stmt.length; i++) {
    const ch = stmt[i];
    if (quote) {
      if (ch === "\\") { i++; continue; }
      if (stmt.startsWith(quote, i)) { i += quote.length - 1; quote = null; }
      continue;
    }
    if (ch === "#") { while (i + 1 < stmt.length && stmt[i + 1] !== "\n") i++; continue; }
    if (ch === '"' || ch === "'") { quote = stmt.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch; i += quote.length - 1; continue; }
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (depth === 0 && (ch === "\n" || ch === ";")) return null;
    else if (depth === 0 && /[A-Za-z_]/.test(ch) && !/[\w]/.test(stmt[i - 1] ?? "")) {
      const word = /^\w+/.exec(stmt.slice(i))[0];
      if (word === "lambda") lambdas++;
      i += word.length - 1;
    } else if (depth === 0 && ch === ":") {
      if (lambdas === 0) return [h[0], h[1], h[2]];
      lambdas--;
    }
  }
  return null;
}

const codeOf = (entries) => entries.filter((c) => !c.update && !c.snapshot);

function reactiveNames(entries) {
  // (a relation x also defines x_error, its relation of errors)
  const names = new Set(codeOf(entries).flatMap((c) => reactiveDefs(c.code).flatMap((d) => d.relation ? [d.name, d.name + "_error"] : [d.name])));
  // An update accepted earlier names a reactive variable too: an implicit
  // relation, which has no definition (a name that a relation reads and
  // nothing defines; the first update of one is found by the compiler's
  // "cannot assign to reactive variable", see submit).
  for (const c of entries) if (c.update) names.add(/^[A-Za-z_]\w*/.exec(c.src)[0]);
  // (and so did the updates a snapshot replaced)
  for (const c of entries) if (c.snapshot) for (const n of c.names) names.add(n);
  return names;
}

// The code for a statement input. After each definition of a reactive
// variable computed from others (b : a + 10), a marker `_shown<num>_b =
// []` says that the session echoes "b = <value>" whenever b is recomputed
// (to a new value) by an update, from the program's change feed (replHost:
// variables defined by literals change only when assigned, and an
// assignment isn't echoed); for a relation (an x: ...), each member it
// gets ("x = <member>"), and so for its errors, x_error, with where the
// member's None started: a hidden definition `_why<num>_x`, whose value
// says it ("<key>\t<x.field>\t<the provenance entry>"), which mapValues
// makes a comment of.
function statementCode(src, num, names, echoed = new Set(), why = true) {
  let code = src.replace(/\s+$/, "");
  const known = new Set(names);
  for (const { name, rest, relation } of reactiveDefs(code)) {
    // (a relation reading `other.field`, other not known: an implicit
    // relation, or a module; echoing costs nothing if it is never updated)
    const derived = (rest.match(/[A-Za-z_]\w*/g) ?? []).some((w) => w !== name && known.has(w)) ||
      (relation && [...rest.replace(/#[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g, '""').matchAll(/(?<![\w.])([A-Za-z_]\w*)[ \t]*\.(?!\d)/g)]
        .some((m) => m[1] !== name));
    known.add(name);
    if (relation) known.add(name + "_error");
    if (!derived) continue;
    // (a relation's errors, x_error, are echoed like its members)
    for (const shownName of relation ? [name, name + "_error"] : [name]) {
      // (a redefinition, with --globalreassign: an earlier input's echo
      // shows it already)
      if (echoed.has(shownName)) continue;
      echoed.add(shownName);
      // (dir() leaves these names out: compiler/ext/dir.ray, _repl_echo)
      code += `\n_shown${num}_${shownName} = []`;
      if (shownName === name + "_error" && why) {
        const e = shownName;
        code += `\n_why${num}_${name} : (str(${e}.id) + "\\t" + (${JSON.stringify(name)} + "." + ${e}.field if ${e}.field else ${JSON.stringify(name)}) + ` +
          `"\\t" + repr(provenance(${e}.value)[0])) if provenance(${e}.value) else None`;
      }
    }
  }
  return { code, offset: 0 };
}

// What the program of a session tells its host (wasmhost's opts.host), as
// the session shows it, pushed (text) in order with its standard output:
// each new value of a variable the session echoes (queue's first item, the
// command "\0changes" that starts the change feed, names them), "x =
// <value>"; and a snapshot ("\0snapshot <state>", as Session.snapshot
// reads it). The values the feed starts with aren't echoed. Call
// read(line) with each line readLine gives the program.
export function replHost(queue, push) {
  const echo = new Set(queue.find((q) => q.echo)?.echo ?? []);
  let pending = "";
  let baseline = false;
  const why = new Map(); // relation -> the comment on its error just made
  const shownNow = new Set(); // errors echoed since the last line read
  return {
    read(line) {
      // (the values as they are, not changes: when the feed starts, and
      // after a restore from a snapshot)
      const cmd = line !== null && line.length > 0 && line[0] === 0 ? String.fromCharCode(...line.slice(0, 9)) : "";
      baseline = cmd.startsWith("\0changes") || cmd === "\0restore ";
      shownNow.clear();
    },
    host(text) {
      pending += text;
      for (let nl = pending.indexOf("\n"); nl >= 0; nl = pending.indexOf("\n")) {
        const l = pending.slice(0, nl);
        pending = pending.slice(nl + 1);
        if (l.startsWith("snapshot ")) { push("\0" + l + "\n"); continue; }
        const m = /^%([A-Za-z_]\w*) ([=+~-]) (.*)$/s.exec(l);
        if (!m || baseline) continue;
        const [, name, op, value] = m;
        if (op === "~") { push(`# ${name} ${value} has come before: ignored\n`); continue; } // (`once fill.id`)
        const w = /^_why\d+_(\w+)$/.exec(name);
        if (w) {
          let t = null;
          try { t = JSON.parse(value); } catch {}
          if (typeof t !== "string") continue;
          const comment = WHY + t.slice(t.indexOf("\t") + 1) + "\n";
          if (shownNow.has(w[1])) push(comment);
          else why.set(w[1], comment);
          continue;
        }
        if (!echo.has(name) || op === "-") continue;
        push(`${name} = ${value}\n`);
        const base = name.endsWith("_error") ? name.slice(0, -"_error".length) : null;
        if (base !== null && echo.has(name)) {
          if (why.has(base)) { push(why.get(base)); why.delete(base); }
          else shownNow.add(base);
        }
      }
    },
  };
}

// The start of the line an echo of x_error prints with where its None
// started (statementCode), which mapValues turns into a comment (whyComment).
const WHY = "#why\t";

// "# x.field was None: <why>, <where>" for a WHY line's rest ("x.field\t"
// + the provenance entry, its position mapped): the origin in words, with
// the source text there for a relation read (`replace.acked`).
function whyComment(rest, entries) {
  const m = /^([^\t]*)\t\("(\w+)", ("(?:\\.|[^"\\])*"), "((?:\\.|[^"\\])*)", (\d+), (\d+)\)$/.exec(rest);
  if (!m) return null;
  const [, what, kind, idRepr, file, line, col] = m;
  let id;
  try { id = JSON.parse(idRepr); } catch { id = idRepr; }
  const where = file + ":" + line + (col !== "0" ? ":" + col : "");
  // the dotted name at that place, if it is in an input of the session
  const input = /^<input (\d+)>$/.exec(file);
  const entry = input && entries.find((c) => String(c.num) === input[1]);
  const typed = entry ? (entry.typed ?? entry.src) : null;
  const text = typed && col !== "0" ? /^[A-Za-z_][\w.]*/.exec((typed.split("\n")[line - 1] ?? "").slice(col - 1))?.[0] : null;
  const why = {
    relation: `${text ?? id} was None (${id} has no matching member)`,
    literal: "None written",
    error: `an error, ${JSON.stringify(id)}`,
    builtin: `${id}() returned None`,
    function: `${id}() returned None`,
    reactive: `${id} was None`,
    self: `${id} reads its own previous value, and has none yet`,
    unfired: `${id} hasn't fired yet`,
    absent: `${id} didn't fire in this update`,
  }[kind] ?? `${kind} ${id}`;
  if (file === "") return `# ${what} failed: ${id}`; // (what the runtime refused, not a None from the program)
  return `# ${what} was None: ${why}, at ${where}`;
}

// The reactive variables that earlier inputs echo (statementCode).
function echoedNames(entries) {
  return new Set(codeOf(entries).flatMap((c) => [...c.code.matchAll(/^_shown\d+_(\w+) = \[\]$/gm)].map((m) => m[1])));
}

// A new value for reactive variable x, as one line of the program's
// standard input (`x : expression`), from `x : expression` on one line or
// from a struct block (`x:` + indented `field: value` lines, a nested block
// for a nested struct), which becomes `x : struct(field = value, ...)`; or
// null if src is neither. (Whether x is reactive is the caller's to say.)
export function updateLine(src) {
  return updateLineMapped(src)?.s ?? null;
}

// updateLine's line as a Mapped: with, for each of its characters, where
// it is in src (for a character it adds, where the next one of src's is),
// so that a position in the line maps back to src (mapPositions).
function updateLineMapped(src) {
  const t = Mapped.of(src).trim();
  if (!t.s.includes("\n")) {
    const m = /^[A-Za-z_]\w*[ \t]*:(?!=)(.*)$/.exec(t.s);
    return m && stripComment(m[1]).trim() !== "" ? t : null;
  }
  const lines = t.split("\n").map((l) => {
    const end = commentAt(l.s);
    return end === null ? null : l.slice(0, end).trimEnd();
  });
  if (lines.some((l) => l === null)) return null;
  const head = /^([A-Za-z_]\w*)[ \t]*:$/.exec(lines[0].s.trimEnd());
  if (!head) return null;
  const body = blockExpr(lines.slice(1).filter((l) => l.s.trim() !== ""));
  return body === null ? null : Mapped.cat(lines[0].slice(0, head[1].length), " : ", body);
}

// A string and, for each of its characters (UTF-16 units), [line, column]
// (from 1) in the text it comes from.
class Mapped {
  constructor(s, at) { this.s = s; this.at = at; }
  static of(text) {
    const at = [];
    let line = 1, col = 1;
    for (const c of text.split("")) {
      at.push([line, col]);
      if (c === "\n") { line++; col = 1; } else col++;
    }
    return new Mapped(text, at);
  }
  // parts: Mapped, or strings added (at the next Mapped's start, or the
  // end of the one before)
  static cat(...parts) {
    let s = "";
    const at = [];
    const pending = [];
    let last = [1, 1];
    for (const p of parts) {
      if (typeof p === "string") {
        s += p;
        pending.push(p.length);
        continue;
      }
      const pos = p.at.length ? p.at[0] : last;
      for (const n of pending) for (let i = 0; i < n; i++) at.push(pos);
      pending.length = 0;
      s += p.s;
      at.push(...p.at);
      if (p.at.length) last = [p.at[p.at.length - 1][0], p.at[p.at.length - 1][1] + 1];
    }
    for (const n of pending) for (let i = 0; i < n; i++) at.push(last);
    return new Mapped(s, at);
  }
  slice(a, b = this.s.length) { return new Mapped(this.s.slice(a, b), this.at.slice(a, b)); }
  trimEnd() { return this.slice(0, this.s.trimEnd().length); }
  trim() {
    const a = this.s.length - this.s.trimStart().length;
    return this.slice(a, Math.max(a, this.s.trimEnd().length));
  }
  split(sep) {
    const out = [];
    let i = 0;
    for (let j; (j = this.s.indexOf(sep, i)) >= 0; i = j + sep.length) out.push(this.slice(i, j));
    out.push(this.slice(i));
    return out;
  }
  // where the character at UTF-8 byte offset `byte` is (past the end: just
  // after the last one)
  posAtByte(byte) {
    let b = 0;
    for (let i = 0; i < this.s.length; i++) {
      if (b >= byte) return this.at[i];
      const c = this.s.codePointAt(i);
      b += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
      if (c >= 0x10000) i++;
    }
    const e = this.at[this.at.length - 1];
    return e ? [e[0], e[1] + 1] : [1, 1];
  }
}

// line without its comment (outside strings); null if it has a
// triple-quoted string (which a one-line form can't hold)
function stripComment(line) {
  const end = commentAt(line);
  return end === null ? null : line.slice(0, end).trimEnd();
}

// where line's comment starts (outside strings; its length if it has
// none), or null if it has a triple-quoted string
function commentAt(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
    } else if (c === "#") return i;
    else if (c === '"' || c === "'") {
      if (line.startsWith(c.repeat(3), i)) return null;
      quote = c;
    }
  }
  return line.length;
}

// `struct(field = value, ...)` for the lines (Mapped) of a struct block's
// body (comments gone, blank lines dropped), or null if they aren't one
function blockExpr(lines) {
  const indentOf = (l) => /^[ \t]*/.exec(l.s)[0].length;
  if (!lines.length || indentOf(lines[0]) === 0) return null;
  const ind = indentOf(lines[0]);
  const fields = [];
  for (let i = 0; i < lines.length;) {
    if (indentOf(lines[i]) !== ind) return null;
    const l = lines[i++];
    // (`id f: value`, an id field, gives f)
    const m = /^([ \t]*(?:id[ \t]+(?=[A-Za-z_]))?)([A-Za-z_]\w*)[ \t]*:(.*)$/.exec(l.s);
    if (!m) return null;
    let value = l.slice(m[0].length - m[3].length).trim();
    if (value.s === "") {
      const sub = [];
      while (i < lines.length && indentOf(lines[i]) > ind) sub.push(lines[i++]);
      value = blockExpr(sub);
      if (value === null) return null;
    } else {
      while (scan(value.s).depth > 0 && i < lines.length) value = Mapped.cat(value, " ", lines[i++].trim());
    }
    if (fields.length) fields.push(", ");
    fields.push(l.slice(m[1].length, m[1].length + m[2].length), " = ", value);
  }
  return Mapped.cat("struct(", ...fields, ")");
}

// Whether standard input's message about an update (after its position)
// says it found something that isn't a literal where a value goes, e.g.
// `want ,, got "if"` for `acked: True if ...`: the REPL sent what was
// typed as a new value, which can't hold an expression.
const notLiteral = (rest) => /^: (want (?!a value here$|: after ).*, got .*|unexpected character .*)$/.test(rest);

// The message for that, with what was typed at line l, column c of update
// u: up to the end of that value (an unmatched closing bracket, or a ","
// or ";" outside brackets), its first two words and "etc" if it has more
// than three.
function literalsOnly(u, l, c) {
  const text = stripComment(u.typed.split("\n")[l - 1].slice(c - 1)) ?? "";
  let depth = 0, quote = null, end = text.length;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch) && --depth < 0 || depth === 0 && ",;".includes(ch)) {
      end = i;
      break;
    }
  }
  const words = text.slice(0, end).trim().split(/\s+/);
  const shown = words.length > 3 ? words.slice(0, 2).join(" ") + "` etc" : words.join(" ") + "`";
  return `sending as a reactive update to \`${nameOf(u.src)}\`, so only literals allowed, not \`${shown}`;
}

const nameOf = (line) => /^[A-Za-z_]\w*/.exec(line)[0];
// standard input's "x is computed from other reactive variables (...): it
// can't be given a new value" (x's definition reads others: never updated)
// An accepted input as typed (an update's src is the line sent; a
// snapshot's, what it holds).
const src0 = (c) => (c.update ? c.typed ?? c.src : c.snapshot ? snapshotNote(c) : c.src);
const snapshotNote = (c) => `# snapshot: the state after ${c.lines} update${c.lines === 1 ? "" : "s"} (.snapshot)`;

// What a split run (Session.run) prints after each input.
const ENTRY_END = "\u241e raisin: end of input \u241e";

// Standard input for a replay of entries: each update is due at the first
// sync point past the code entered before it (read_line's `before` in
// wasmhost.mjs), and so is a snapshot's state, as a command to restore it.
function inputQueue(entries) {
  // (first, the change feed: what the session echoes, replHost)
  const queue = [{ src: "\0changes", after: -1, echo: [...echoedNames(entries)] }];
  let lines = 0; // lines of code so far
  for (const c of entries) {
    if (c.update) queue.push({ src: c.src, after: lines });
    else if (c.snapshot) queue.push({ src: "\0restore " + c.snapshot, after: lines });
    else lines += c.code.split("\n").length;
  }
  return queue;
}

// Run a program on queue, here, as runDetached would in another thread
// (see Session): {status, stdout, err}.
export function runApart(bytes, queue, readFile) {
  const out = [];
  let err = "";
  queue = queue.slice();
  const h = replHost(queue, (t) => out.push(encoder.encode(t)));
  const status = runModule(loadModule(bytes), {
    stdout: (b) => out.push(b.slice()),
    stderr: (t) => (err += t),
    host: h.host,
    readFile,
    writeFile: () => {}, // (the session wrote them)
    readLine: (before) => {
      if (!(queue.length && (before === 0 || queue[0].after < before))) return h.read(null), null;
      const q = queue.shift();
      if (q.mark) out.push(encoder.encode(ENTRY_END + "\n"));
      const line = encoder.encode(q.src);
      h.read(line);
      return line;
    },
  });
  return { status, stdout: concatText(out), err };
}

const isDerived = (err, name) => err.includes(`${name} is computed from other reactive variables (`);

// The code for a mutating call: evaluate into `_`, print its repr unless None.
function echoCode(src) {
  // (a conditional expression: no `if` at top level in the default dialect)
  return { code: `_ = (\n${src}\n)\nprint(repr(_)) if (type(_) ?? "NoneType") != "NoneType" else None`, offset: 1 };
}

// ---- types (the type checker: typecheck/, EXTENSIONS.md "Static types")

// The session as the type checker sees it: what was typed, without the
// code added to print values. An expression is `_ = (expr)`, so that `_`
// has its type. Updates of reactive variables are left out. Returns
// entries {num, code, offset} as mapPositions wants them.
function typedEntries(entries) {
  return codeOf(entries).map((c) => {
    const expr = c.offset > 0; // compiled by echoCode or printedCode
    return expr ? { num: c.num, code: `_ = (\n${c.expr ?? c.src}\n)`, offset: 1 }
      : { num: c.num, code: c.src.replace(/\s+$/, ""), offset: 0 };
  });
}

// ---- where a diagnostic is (the checker gives the position only)

const OPERATOR = /[-+*\/%<>=!&|^~]/;
// The end of the string literal that starts at line[i].
function stringEnd(line, i) {
  const q = line.startsWith(line[i].repeat(3), i) ? line[i].repeat(3) : line[i];
  for (let j = i + q.length; j < line.length; j++) {
    if (line[j] === "\\") j++;
    else if (line.startsWith(q, j)) return j + q.length;
  }
  return line.length;
}
// The end of the bracket opened at line[i] (strings in it skipped).
function bracketEnd(line, i) {
  let depth = 0;
  for (let j = i; j < line.length; j++) {
    if (line[j] === '"' || line[j] === "'") j = stringEnd(line, j) - 1;
    else if ("([{".includes(line[j])) depth++;
    else if (")]}".includes(line[j]) && --depth === 0) return j + 1;
  }
  return line.length;
}
// The entries of a dict's repr, text: [[key's text, value's text], ...]
// (the values as they are written; strings and brackets in them skipped).
function dictEntries(text) {
  const out = [];
  let i = text.indexOf("{") + 1, key = null, start = i;
  for (let depth = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'") i = stringEnd(text, i) - 1;
    else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch) && depth > 0) depth--;
    else if (depth === 0 && ch === ":" && key === null) { key = text.slice(start, i).trim(); start = i + 1; }
    else if (depth === 0 && (ch === "," || ch === "}")) {
      if (key !== null) out.push([key, text.slice(start, i).trim()]);
      key = null;
      start = i + 1;
      if (ch === "}") break;
    }
  }
  return out;
}

// The reactive values in a snapshot's state (compiler/ext/reactive.ray,
// "snapshots"), as lines "name = value": a relation as its list of members,
// its errors (x_error) only if it has some, not the runtime's own entries. (A value a link stands for in a
// second place, a list shared, shows as None there.)
function stateLines(state) {
  const values = dictEntries(state).find(([k]) => k === '"values"');
  if (!values) return [];
  const vs = new Map(dictEntries(values[1]).map(([k, v]) => [JSON.parse(k), v]));
  const lines = [];
  for (const [k, v] of vs) {
    if (!/^[A-Za-z_]\w*(\[\])?$/.test(k)) continue; // (the runtime's own: order{}, the hidden fields)
    if (/^_why\d+_/.test(k)) continue; // (the session's own: statementCode)
    if (k.endsWith("[]")) {
      const name = k.slice(0, -2);
      if (!(name.endsWith("_error") && v === "[]")) lines.push(`${name} = ${v}`);
    } else if (!vs.has(k + "[]")) lines.push(`${k} = ${v}`);
  }
  return lines;
}

// The end of the operand that starts at or after line[i]: a name, number,
// string or bracket, after its unary operators, with what is applied to
// it (.name, calls, indexes).
function operandEnd(line, i) {
  const skip = (re) => (i += re.exec(line.slice(i))[0].length);
  skip(/^(?:\s|[-+~]|not\b)*/);
  if (line[i] === '"' || line[i] === "'") i = stringEnd(line, i);
  else if ("([{".includes(line[i] ?? " ")) i = bracketEnd(line, i);
  else if (!/^\w/.test(line.slice(i))) return i;
  else skip(/^[\w.]*/);
  for (;;) {
    if (line[i] === "(" || line[i] === "[") i = bracketEnd(line, i);
    else if (/^\.\w/.test(line.slice(i))) skip(/^\.\w+/);
    else return i;
  }
}
// The start of the operand that ends before line[i] (the same, backwards;
// a quote is taken as the end of a string that has no quote in it).
function operandStart(line, i) {
  while (i > 0 && line[i - 1] === " ") i--;
  for (;;) {
    const c = line[i - 1] ?? " ";
    if (")]}".includes(c)) {
      let depth = 0;
      for (; i > 0; i--) {
        if (")]}".includes(line[i - 1])) depth++;
        else if ("([{".includes(line[i - 1]) && --depth === 0) break;
      }
      i = Math.max(0, i - 1);
    } else if (c === '"' || c === "'") {
      i = Math.max(0, line.lastIndexOf(c, i - 2));
      while (line[i - 1] === c) i--; // (triple-quoted)
      return i;
    } else if (/[\w.]/.test(c)) {
      while (i > 0 && /[\w.]/.test(line[i - 1])) i--;
      return i;
    } else return i;
  }
}

/**
 * What a diagnostic at column `col` (from 0) of `line` is about, as
 * [from, to): at an operator, it and its operands (1 + "one"); at a ".",
 * the attribute (.name); else the name, number, string or bracket there.
 */
export function diagnosticRange(line, col) {
  col = Math.max(0, Math.min(col, line.length - 1));
  const c = line[col] ?? "";
  let from = col, to = col + 1;
  if (c === '"' || c === "'") to = stringEnd(line, col);
  else if ("([{".includes(c) && c !== "") to = bracketEnd(line, col);
  else if (c === ".") to = col + /^\.\w*/.exec(line.slice(col))[0].length;
  else if (/\w/.test(c)) to = col + /^\w+/.exec(line.slice(col))[0].length;
  else if (OPERATOR.test(c)) {
    while (OPERATOR.test(line[to] ?? "")) to++;
    from = operandStart(line, col);
    to = operandEnd(line, to);
  }
  return [from, Math.max(to, from + 1)];
}

// ---- completion

const KEYWORDS = ["and", "break", "continue", "def", "elif", "else", "for", "if", "in", "lambda", "load", "not", "or",
  "pass", "return", "while", "None", "True", "False"];
// Builtins left out of completion (they can still be typed).
const HIDDEN = new Set(["read_file", "write_file"]);
const COMMANDS = [".help", ".history", ".type", ".types", ".check", ".snapshot", ".reset", ".quit"];

// Is line a command (".help" ...)? A "." then a letter starts no Starlark
// statement (".5" is a float: not one).
// (`.name(x)` is an expression: a case value)
const isCommand = (line) => /^\s*\.[A-Za-z]\w*(?![\w(])/.test(line);

// The expression that ends s (the text before a "."), to complete its
// attributes: names, attributes, calls, indexes, brackets and string
// literals, back to the first character that can't be part of one ("" if
// there is none).
function receiverBefore(s) {
  let i = s.length;
  while (i > 0) {
    const c = s[i - 1];
    if (/[\w.]/.test(c)) i--;
    else if (")]}".includes(c)) {
      let depth = 0, j = i - 1;
      for (; j >= 0; j--) {
        if (")]}".includes(s[j])) depth++;
        else if ("([{".includes(s[j]) && --depth === 0) break;
      }
      if (j < 0) return "";
      i = j;
    } else if (c === '"' || c === "'") {
      let j = i - 2;
      while (j >= 0 && (s[j] !== c || s[j - 1] === "\\")) j--;
      if (j < 0) return "";
      i = j;
    } else break;
  }
  const r = s.slice(i);
  return /^[.\d]/.test(r) && !/^\d+$/.test(r) ? "" : r;
}

// If position `at` of s is where an argument of a call starts (after the
// call's "(" or a "," of it): {callee, given, positional}: the expression
// called, the keyword arguments given so far, and how many arguments are
// given by position. Else null.
function callAt(s, at) {
  let depth = 0, open = -1;
  for (let j = at - 1; j >= 0; j--) {
    const c = s[j];
    if (c === '"' || c === "'") { // skip a string literal
      let k = j - 1;
      while (k >= 0 && (s[k] !== c || s[k - 1] === "\\")) k--;
      if (k < 0) return null;
      j = k;
    } else if (")]}".includes(c)) depth++;
    else if ("([{".includes(c)) {
      if (depth === 0) {
        open = c === "(" ? j : -1;
        break;
      }
      depth--;
    }
  }
  if (open < 0) return null;
  // the arguments so far, without what is nested in them
  let args = "", d = 0, quote = null;
  for (let j = open + 1; j < at; j++) {
    const c = s[j];
    if (quote) {
      if (c === "\\") j++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if ("([{".includes(c)) d++;
    else if (")]}".includes(c)) d--;
    else if (d === 0) args += c;
  }
  if (!/(^|,)\s*$/.test(args)) return null; // not at the start of an argument
  const callee = receiverBefore(s.slice(0, open).replace(/[ \t]+$/, ""));
  if (callee === "" || KEYWORDS.includes(callee)) return null;
  const given = [];
  let positional = 0; // arguments given by position
  for (const a of args.split(",").slice(0, -1)) {
    const m = /^\s*([A-Za-z_]\w*)\s*=(?!=)/.exec(a);
    if (m) given.push(m[1]);
    else if (!/^\s*\*/.test(a)) positional++;
  }
  return { callee, given, positional };
}

// ---- the session

/**
 * A REPL session.
 *   compiler      the compiler (a WebAssembly.Module)
 *   dialectFlags  compiler options (--globalreassign, --globalredefine, --recursion, --starlarkcompat)
 *   descriptorSet (optional): the path of a binary FileDescriptorSet (read
 *                 with readFile): the .proto files of the proto module,
 *                 for the compiler and the type checker
 *   sessionPath   the file the session is compiled from (load() paths are
 *                 relative to it); wasmPath: where the compiler writes
 *   readFile(path) -> Uint8Array, writeFile(path, bytes): file access, for
 *                 the compiler and the session's program
 *   out(text), err(text): the session's standard output and error
 *   startProgram(bytes, queue) (optional): run a program with reactive
 *                 variables so that it stays alive at its end, waiting for
 *                 input (host/repl.mjs). Without it, such a program runs to
 *                 its end like any other, and each update replays the
 *                 session.
 *   runDetached(bytes, queue) (optional): run a program apart, in another
 *                 thread, so that this one goes on meanwhile (.snapshot):
 *                 with standard input from queue as run() gives it to
 *                 startProgram ({src, after, mark}: when an entry with
 *                 mark is given to the program, ENTRY_END and "\n" go to
 *                 its stdout first), files read with readFile and none
 *                 written. A promise of {status, stdout, err}. Without it,
 *                 the program runs here, before .snapshot returns.
 *   onHeld(typed, held) (optional): called before an input runs as other
 *                 text than was typed (an expression with no effect,
 *                 `x`, runs as `print(x)`), to show that instead
 *   onChange()    (optional): called when the inputs accepted change, e.g.
 *                 to save journal() (web/: in the browser's localStorage)
 *   checker()     (optional): the type checker (typecheck/main.ray
 *                 compiled; a WebAssembly.Module, or a promise of one), for
 *                 .type, .types and .check; loaded when first needed
 */
export class Session {
  constructor(opts) {
    Object.assign(this, opts);
    this.dialectFlags ??= [];
    this.history = []; // accepted inputs (see below)
    this.printed = ""; // stdout of the session so far
    this.live = null; // the program of the session, alive (see startProgram)
    this.inputNum = 0;
    this.buffer = []; // lines of an unfinished input
    // .check: true (on), false (off) or "defs" (only inputs that define a
    // function: a def's body doesn't run when it is entered, so its type
    // errors would otherwise wait for a call)
    this.checking ??= false;
    this.checkerModule = null;
    this.compiled = null; // the last session compiled: {code, bytes}
    this.snapshots = Promise.resolve(); // the snapshots asked for, done in turn
    this.mutex = Promise.resolve(); // (exclusive)
  }

  // Run fn when what runs exclusively before it is done: what changes
  // the inputs accepted (submit, edit, restore) and a snapshot taking the
  // place of some of them, which mustn't come in the middle of one.
  async exclusive(fn) {
    const before = this.mutex;
    let release;
    this.mutex = new Promise((resolve) => (release = resolve));
    await before;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  protoFlags() {
    return this.descriptorSet ? [`--descriptor_set=${this.descriptorSet}`] : [];
  }

  // Run the type checker on entries (accepted inputs, plus `extra`: more
  // text, e.g. an expression to type). args: more options for it. Returns
  // {ok, stdout, error, warning}: error is the diagnostics (or why it
  // can't run), with positions as "<input N>:line:col"; warning, when ok,
  // the warnings (the checker's comments after the types' header).
  async typecheck(entries, args = [], extra = null) {
    if (!this.checker) return { ok: false, stdout: "", error: "the type checker is not available here\n" };
    try {
      this.checkerModule ??= await this.checker();
    } catch (e) {
      return { ok: false, stdout: "", error: `can't load the type checker: ${e.message}\n` };
    }
    const typed = typedEntries(entries);
    if (extra) typed.push(extra);
    // the checker reads the session from a file that only it sees
    const path = this.sessionPath.replace(/(\.ray)?$/, ".types.ray");
    const code = encoder.encode(typed.map((c) => c.code).join("\n") + "\n");
    const out = [];
    let err = "";
    const status = runModule(this.checkerModule, {
      // (the dialect's None: the checker types for contagious None unless
      // --starlarkcompat, as the compiler compiles)
      progArgs: ["--repl", "--print", "--start=*", ...this.dialectFlags.filter((f) => f === "--starlarkcompat"), ...this.protoFlags(), ...args, path],
      stdout: (b) => out.push(b.slice()),
      stderr: (t) => (err += t),
      readFile: (p) => {
        if (p === path) return code;
        try {
          return this.readFile(p);
        } catch (e) {
          if (p.endsWith(".ray_t")) return new Uint8Array(0); // no annotations for that module
          throw e;
        }
      },
    });
    const stdout = concatText(out);
    if (status === 0) {
      // (the header's comment lines, then the warnings')
      const comments = [];
      for (const l of stdout.split("\n")) {
        if (!l.startsWith("#")) break;
        if (comments.length || /^# \S+:\d+:\d+: warning: /.test(l)) comments.push(l);
      }
      return { ok: true, stdout, error: "", warning: comments.length ? this.mapPositions(comments.map((l) => l.slice(2)).join("\n") + "\n", typed, path) : "" };
    }
    // diagnostics on stdout, then fail("typecheck: N type errors in ...");
    // a syntax error is a fail("file:line:col: message") alone
    const m = /Error(?: in fail)?: (?:fail: )?(.*)$/.exec(err.trimEnd().split("\n").pop() ?? "");
    const text = status === 1 && m ? (/^typecheck: \d+ type error/.test(m[1]) ? stdout : stdout + m[1] + "\n") : stdout + err;
    // (a position past the last input, e.g. an unclosed bracket: at its end)
    const last = typed[typed.length - 1];
    const mapped = this.mapPositions(text, typed, path).replace(/<repl>:\d+:(\d+)/g,
      (all, col) => last ? `<input ${last.num}>:${last.code.split("\n").length - last.offset}:${col}` : all);
    return { ok: false, stdout: "", error: mapped };
  }

  /**
   * The type errors in the input that `line` would continue (the lines of
   * the unfinished input, then it), found by the type checker without
   * running anything: [{line, from, to, message, warning}], the characters
   * [from, to) of that line of the input (from 0) and the checker's
   * message, with its notes (warning: true for a warning, which isn't an
   * error): none ([]) if it has no type errors or warnings; null if
   * that can't be told (an input that doesn't parse yet, or no checker),
   * so that marks made before are kept rather than cleared.
   */
  async diagnose(line) {
    if (!this.checker) return null;
    if (this.buffer.length === 0 && isCommand(line)) return [];
    const lines = [...this.buffer, line];
    const src = lines.join("\n");
    if (src.trim() === "") return [];
    const r = await this.typecheck(this.history, [], checkedCode(src, "?"));
    if (r.ok && !r.warning) return [];
    const found = [];
    let at = null; // the diagnostic that notes belong to, if it is in this input
    let checked = r.ok; // (else it didn't parse: the checker said only that)
    for (const l of (r.ok ? r.warning : r.error).split("\n")) {
      const m = /^<input ([^>]*)>:(\d+):(\d+): (error|warning|note): (.*)$/.exec(l);
      if (!m) continue;
      checked = true;
      if (m[4] === "note") {
        if (at) at.message += `\nnote: ${m[5]}` + (m[1] === "?" ? "" : ` (input ${m[1]}, line ${m[2]})`);
        continue;
      }
      at = null;
      const n = Number(m[2]) - 1;
      if (m[1] !== "?" || n >= lines.length) continue;
      const [from, to] = diagnosticRange(lines[n], Number(m[3]) - 1);
      found.push(at = { line: n, from, to, message: m[5], ...(m[4] === "warning" ? { warning: true } : {}) });
    }
    return checked ? found : null;
  }

  /**
   * Completions for the input line `text` at `cursor`: {from, to, items},
   * where each item {name, detail} may replace text[from:to]. After a "."
   * they are the fields or methods of the type of the expression before
   * it (from the type checker, without evaluating anything; detail: their
   * types); else the names in scope, keywords, the names in the lines of
   * the input being typed, and at the start of a line the commands; where
   * an argument of a call starts, first the parameters the call can name,
   * as "name = " (label: how to list it, "name =", before its type).
   * at (optional): to complete in an earlier input being edited,
   * {num, lines}: its number (the inputs before it are the session the
   * line is in) and its lines before this one (in place of the unfinished
   * input's).
   */
  async complete(text, cursor = text.length, at = null) {
    const buffer = at ? at.lines : this.buffer;
    const history = at ? this.history.filter((c) => c.num < at.num) : this.history;
    const before = text.slice(0, cursor);
    const none = { from: cursor, to: cursor, items: [] };
    const pick = (from, word, items) => {
      const seen = new Set();
      items = items.filter((it) => it.name.startsWith(word) && it.name !== word && !seen.has(it.name) && seen.add(it.name));
      return { from, to: cursor, items };
    };
    if (!at && buffer.length === 0 && /^\s*\.[A-Za-z]*$/.test(before)) {
      const from = before.indexOf(".");
      return pick(from, before.slice(from), COMMANDS.map((name) => ({ name, detail: "" })));
    }
    const word = /[A-Za-z_]\w*$/.exec(before)?.[0] ?? "";
    const from = cursor - word.length;
    const head = before.slice(0, from);
    // Ask the checker about the type of expression expr where the line
    // stands (what: "attrs" or "params"): [{name, detail}].
    const ask = async (what, expr) => {
      let r = { ok: false };
      if (buffer.length > 0) {
        // in a block being typed: its lines so far, then in place of this
        // line a call that tells the checker to note the expression's
        // type there (so loop variables and locals have their types)
        const indent = /^[ \t]*/.exec(text)[0];
        const code = [...buffer, `${indent}_complete_probe_(${expr})`].join("\n");
        r = await this.typecheck(history, [`--${what}-probe`], { num: "?", code, offset: 0 });
      }
      // (else, or if those lines don't parse yet, e.g. an open bracket)
      if (!r.ok) r = await this.typecheck(history, [`--${what}=_`], { num: "?", code: `_ = (\n${expr}\n)`, offset: 1 });
      if (!r.ok) return [];
      return r.stdout.split("\n").filter((l) => l !== "").map((l) => {
        const [name, detail = "", flag = ""] = l.split("\t");
        return { name, detail, flag };
      });
    };
    if (head.endsWith(".")) {
      const recv = receiverBefore(head.slice(0, -1));
      if (recv === "") return none;
      return pick(from, word, await ask("attrs", recv));
    }
    // at the start of an argument of a call: the parameters it can name
    // (the lines before count: a call may go on over several)
    const lead = buffer.map((l) => l + "\n").join("");
    const call = callAt(lead + head, lead.length + head.length);
    let kwargs = [];
    if (call) {
      // (not those given already, by name or by position)
      let left = call.positional;
      kwargs = (await ask("params", call.callee)).filter((p) => !(p.flag !== "kw" && left-- > 0) && !call.given.includes(p.name))
        .map((p) => ({ name: p.name + " = ", label: p.name + " =", detail: p.detail }));
    }
    if (word === "") return pick(from, word, kwargs);
    const r = await this.typecheck(history, ["--names"]);
    const typed = [...buffer, text].join("\n").match(/[A-Za-z_]\w*/g) ?? [];
    const names = [...(r.ok ? r.stdout.split("\n").filter((n) => n !== "" && !HIDDEN.has(n) && (!n.startsWith("_") || word.startsWith("_"))) : []),
      ...typed, ...KEYWORDS];
    return pick(from, word, [...kwargs, ...names.sort().map((name) => ({ name, detail: "" }))]);
  }

  // .type <expr>: the type of an expression (or the declaration of a name).
  async showType(expr) {
    if (expr === "") return this.out("usage: .type <expression>\n");
    const name = /^[A-Za-z_]\w*$/.test(expr) && expr !== "_" ? expr : null;
    const num = "?"; // (not an input of the session: errors say "<input ?>")
    const r = name
      ? await this.typecheck(this.history, [`--only=${name}`])
      : await this.typecheck(this.history, ["--only=_"], { num, code: `_ = (\n${expr}\n)`, offset: 1 });
    if (!r.ok) return this.err(r.error);
    const decl = r.stdout.replace(/\n$/, "");
    if (name && decl === "") {
      // not defined in the session: a builtin, or undefined (says the checker)
      const b = await this.typecheck(this.history, ["--only=_"], { num, code: `_ = (\n${expr}\n)`, offset: 1 });
      return b.ok ? this.out(b.stdout.replace(/^_: /, "")) : this.err(b.error);
    }
    this.out((name ? decl : decl.replace(/^_: /, "")) + "\n");
  }

  // Accepted inputs: code {src: as typed, code: as compiled, offset: line in
  // `code` where the user's text starts}, or updates of reactive variables
  // {src: the line sent as standard input, typed: as typed, update: true},
  // or snapshots, which replace the updates before them back to the last
  // input of code {snapshot: the state after them, as the program printed
  // it (compiler/ext/reactive.ray, "snapshots"), lines: how many lines of
  // standard input it stands for, names: the reactive variables they
  // updated, num: the last one's number} (see snapshot()).

  // Map a position in the session file back to "<input N>:line:col".
  mapPositions(text, entries, path = this.sessionPath) {
    const chunks = codeOf(entries);
    // (lines of standard input that a snapshot replaced: no input)
    const updates = entries.flatMap((c) => (c.update ? [c] : c.snapshot ? Array(c.lines).fill(null) : []));
    // (a message about a whole line has no column: "<stdin>:3: ..."; the
    // column of one that has is in the line sent, a block's joined:
    // mapped back to where it is in what was typed)
    // (rest: the rest of the line, which may have other positions)
    const stdin = (text) => text.replace(/<stdin>:(\d+)(?::(\d+))?(.*)/g, (all, n, col, rest) => {
      const u = updates[n - 1];
      if (!u) return `<stdin>:${n}` + (col ? `:${col}` : "") + stdin(rest);
      const sent = u.typed === undefined ? null : updateLineMapped(u.typed);
      if (sent === null || sent.s !== u.src) return `<input ${u.num}>:1` + (col ? `:${col}` : "") + stdin(rest);
      if (!col) return `<input ${u.num}>:${sent.at[0]?.[0] ?? 1}` + stdin(rest);
      const [l, c] = sent.posAtByte(Number(col) - 1);
      return `<input ${u.num}>:${l}:${c}` + (notLiteral(rest) ? `: ${literalsOnly(u, l, c)}` : stdin(rest));
    });
    text = stdin(text);
    const re = new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(\\d+)(?::(\\d+))?`, "g");
    return text.replace(re, (_, ln, colNum) => {
      const col = colNum ?? "";
      let line = Number(ln);
      for (let i = 0; i < chunks.length; i++) {
        const n = chunks[i].code.split("\n").length;
        if (line <= n) {
          const userLine = Math.max(1, line - chunks[i].offset);
          return `<input ${chunks[i].num}>:${userLine}` + (col ? `:${col}` : "");
        }
        line -= n;
      }
      return `<repl>:${ln}` + (col ? `:${col}` : "");
    });
  }

  // mapPositions for what the session prints: also the positions values
  // hold, as their repr shows them (provenance(x)'s `"file", line, col`):
  // in the session file, or a line of standard input, as `"<input N>",
  // line, col` (col 0: not known).
  mapValues(text, entries, path = this.sessionPath) {
    const file = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    text = text.replace(new RegExp(`"(<stdin>|${file})", (\\d+), (\\d+)`, "g"), (all, f, n, col) => {
      const known = col !== "0";
      const m = /^(<input [^>]*>):(\d+)(?::(\d+))?$/.exec(this.mapPositions(`${f}:${n}` + (known ? `:${col}` : ""), entries, path));
      return m ? `"${m[1]}", ${m[2]}, ${known ? m[3] : 0}` : all;
    });
    text = this.mapPositions(text, entries, path);
    return text.replace(/^#why\t(.*)$/gm, (all, rest) => whyComment(rest, entries) ?? all);
  }

  // Compile and run chunks; returns {ok, stdout, error}, and prog: the live
  // program if the session has reactive variables (and the host can keep it
  // alive; else the program has run to its end).
  //
  // split: also outputs, what each entry of chunks printed (Session.edit
  // shows them input by input): each code entry ends with a print of
  // ENTRY_END, and the host writes one when the program asks for the line
  // after an update (the program has handled it then), so the output cut
  // at ENTRY_END is one piece per entry, in order. That run is a different
  // program, so if it fails (say, `print` was rebound) the session is run
  // as it is, without outputs.
  async run(chunks, split = false) {
    if (split === true) {
      const marked = chunks.map((c) => (c.update || c.snapshot ? c : { ...c, code: c.code + `\nprint(${JSON.stringify(ENTRY_END)})` }));
      const r = await this.run(marked, "marked");
      if (!r.ok) return this.run(chunks);
      const pieces = r.stdout.split(ENTRY_END + "\n");
      // (nothing is printed after the last entry's end)
      if (pieces.length !== chunks.length + 1 || pieces[chunks.length] !== "") return this.run(chunks);
      return { ...r, stdout: pieces.join(""), outputs: pieces.slice(0, -1) };
    }
    const compiled = this.compile(chunks);
    if (compiled.error !== undefined) return { ok: false, compile: true, stdout: "", error: compiled.error };
    const queue = inputQueue(chunks);
    const bytes = compiled.bytes;
    if (this.startProgram && !split && reactiveNames(chunks).size > 0) {
      const prog = this.startProgram(bytes, queue);
      const r = await prog.pending;
      const [rerr, warning] = splitWarnings(r.err);
      const ok = (r.idle || r.status === 0) && rerr === "";
      if (!ok || !r.idle) prog.terminate();
      return { ok, compile: false, stdout: this.mapValues(r.stdout, chunks), error: this.mapPositions(rerr, chunks), warning: this.mapPositions(warning, chunks), prog: ok && r.idle ? prog : null };
    }
    const out = [];
    let err = "";
    let updating = false; // (split) an update was handed to the program
    const h = replHost(queue, (t) => out.push(encoder.encode(t)));
    const rs = runModule(loadModule(bytes), {
      stdout: (b) => out.push(b.slice()),
      stderr: (t) => (err += t),
      host: h.host,
      readFile: this.readFile,
      writeFile: this.writeFile,
      readLine: (before) => {
        if (updating) out.push(encoder.encode(ENTRY_END + "\n"));
        updating = false;
        if (!(queue.length && (before === 0 || queue[0].after < before))) return h.read(null), null;
        const q = queue.shift();
        updating = split === "marked" && !q.echo;
        const line = encoder.encode(q.src);
        h.read(line);
        return line;
      },
    });
    // an update that fails is reported on stderr while the program goes on;
    // an accepted session writes nothing there (but warnings)
    const [rerr, warning] = splitWarnings(err);
    return { ok: rs === 0 && rerr === "", compile: false, stdout: this.mapValues(concatText(out), chunks), error: this.mapPositions(rerr, chunks), warning: this.mapPositions(warning, chunks) };
  }

  // Compile the code of entries: {bytes} or {error}. reuse: the bytes of
  // the last compile, if it was of the same code (else the compiler runs
  // again: a file that the session load()s may have changed since).
  compile(entries, reuse = false) {
    const code = codeOf(entries).map((c) => c.code).join("\n") + "\n";
    if (reuse && this.compiled?.code === code) return this.compiled;
    this.writeFile(this.sessionPath, encoder.encode(code));
    let cerr = "";
    const status = runModule(this.compiler, {
      progArgs: ["--repl", ...this.dialectFlags, ...this.protoFlags(), this.sessionPath, this.wasmPath], // --repl: `_` may be rebound
      stderr: (t) => (cerr += t),
      readFile: this.readFile,
      writeFile: this.writeFile,
    });
    if (status !== 0) {
      // The compiler reports "Error in fail: fail: <file>:L:C: msg" after a
      // traceback through its own source; show just the message.
      const m = /Error in fail: fail: (.*)/.exec(cerr);
      return { error: this.mapPositions(m ? m[1] : cerr.trim(), entries) + "\n" };
    }
    this.compiled = { code, bytes: this.readFile(this.wasmPath) };
    return this.compiled;
  }

  dropLive() {
    if (this.live) this.live.terminate();
    this.live = null;
  }

  /**
   * .snapshot: replace the updates at the end of the session (back to the
   * last input of code) with the state they leave, a snapshot, so that
   * replaying the session no longer replays them (nor what they printed),
   * and journal() (the browser's localStorage) holds it instead of them.
   * The state is the program's own (compiler/ext/reactive.ray,
   * "snapshots"): the session up to here is run apart (runDetached, in
   * another thread), meanwhile the session goes on; then the snapshot
   * takes the place of those updates, unless the session before it
   * changed meanwhile (an input edited, .reset). Updates before an input
   * of code stay: that input saw the state they left, which a later
   * snapshot doesn't hold. Snapshots are taken one at a time, in the order
   * asked for; each one replaces any before it at the end of the
   * session. An input before a snapshot can't be edited any more (its
   * effects are in it).
   */
  snapshot() {
    this.snapshots = this.snapshots.then(() => this.takeSnapshot()).catch((e) => this.err(`snapshot failed: ${e.message}\n`));
    return this.snapshots;
  }

  async takeSnapshot() {
    const upto = this.history.slice();
    let start = upto.length;
    while (start > 0 && (upto[start - 1].update || upto[start - 1].snapshot)) start--;
    const replaced = upto.slice(start);
    if (!replaced.some((c) => c.update)) {
      this.out("nothing to snapshot: no updates since the last input of code" + (replaced.length ? " or snapshot" : "") + "\n");
      return;
    }
    const compiled = this.compile(upto, true);
    if (compiled.error !== undefined) throw new Error(compiled.error.trim());
    // the session up to here, the first input replaced marked, then the
    // state printed
    const queue = inputQueue(upto);
    const first = upto.slice(0, start).reduce((n, c) => n + (c.update || c.snapshot ? 1 : 0), 0);
    queue[first + 1] = { ...queue[first + 1], mark: true }; // (+ 1: after the queue's \0changes)
    queue.push({ src: "\0dump", after: Infinity });
    const r = this.runDetached ? await this.runDetached(compiled.bytes, queue) : runApart(compiled.bytes, queue, this.readFile);
    const at = r.stdout.lastIndexOf("\0snapshot ");
    if (r.status !== 0 || at < 0 || !r.stdout.endsWith("\n")) {
      throw new Error(this.mapPositions(r.err.trim().split("\n").pop() || `the session's program ended (exit status ${r.status}) before its state was printed`, upto));
    }
    const state = r.stdout.slice(at + "\0snapshot ".length, -1);
    await this.exclusive(() => this.putSnapshot(upto, start, replaced, state, r.stdout.slice(0, at)));
  }

  // The snapshot (takeSnapshot) takes the place of the inputs replaced, at
  // start in upto: if the session still begins with upto. printed: what
  // the session up to there printed, with ENTRY_END where those inputs
  // start.
  putSnapshot(upto, start, replaced, state, printed) {
    if (upto.some((c, i) => this.history[i] !== c)) {
      this.err("snapshot dropped: the session changed meanwhile\n");
      return;
    }
    // what the session prints now: without what those updates printed
    const [before, after] = this.mapValues(printed, upto).split(ENTRY_END + "\n");
    if (this.printed.startsWith(before + after)) this.printed = before + this.printed.slice(before.length + after.length);
    const entry = {
      snapshot: state,
      lines: replaced.reduce((n, c) => n + (c.snapshot ? c.lines : 1), 0),
      names: [...new Set(replaced.flatMap((c) => (c.snapshot ? c.names : [nameOf(c.src)])))],
      num: replaced[replaced.length - 1].num,
    };
    this.history.splice(start, replaced.length, entry);
    this.onChange?.();
    this.out(`snapshot: ${entry.lines} update${entry.lines === 1 ? "" : "s"} replaced by the state after ${entry.lines === 1 ? "it" : "them"}:\n` +
             stateLines(state).map((l) => "  " + l + "\n").join(""));
  }

  // Is an input src after `history` type checked? With .check on; with
  // .check defs, if it defines a function (def); and always in a session
  // with reactive variables, or for an input that defines one: the run
  // time relies on what the checker proves (a reactive variable's value is
  // data; definitions don't mutate reactive values), as host/run.mjs's does,
  // and there is no way around it.
  // (Updates, `x : value`, are literals: the program checks them.)
  checksAll(history, src = "") {
    return this.checking === true || (this.checking === "defs" && scan(src).defines) ||
      reactiveNames(history).size > 0 || reactiveDefs(src).length > 0;
  }

  /** Run one complete input (src: its lines joined by "\n"). */
  submit(src) {
    return this.exclusive(() => this.submitNow(src));
  }

  async submitNow(src) {
    // (nothing but blank lines and comments: as an empty line, nothing
    // to run; as an expression it would be `()`)
    if (src.split("\n").every((l) => stripComment(l)?.trim() === "")) return;
    const num = ++this.inputNum;
    const history = this.history;
    // (an update of a reactive variable: see candidates())
    const line = updateLine(src);
    const redefine = this.dialectFlags.includes("--globalreassign");
    let asUpdate = line !== null && reactiveNames(history).has(nameOf(line));
    if (asUpdate && this.live) {
      // the program is waiting for input: just send it the line
      const c = { src: line, typed: src, num, update: true };
      const r = await this.live.send(c.src);
      const stdout = this.mapValues(r.stdout, [...history, c]);
      this.out(stdout);
      if (r.idle && r.err === "") {
        history.push(c);
        this.printed += stdout;
        this.onChange?.();
        return;
      }
      if (!(redefine && r.idle && isDerived(r.err, nameOf(line)))) {
        this.err(this.mapPositions(r.err, [...history, c]));
        this.dropLive(); // its state may differ from the session's now
        return;
      }
      asUpdate = false; // (the program ignored the line) a redefinition
    }
    const candidates = this.candidates(src, num, history, asUpdate);
    if (!candidates[0].update && candidates[0].src !== src) this.onHeld?.(src, candidates[0].src);

    if (this.checksAll(history, src) && !candidates[0].update) {
      // .check on (or reactive variables): an input with type errors is
      // not run
      const t = await this.typecheck(history, [], checkedCode(src, num));
      if (!t.ok) return this.err(t.error);
    }

    const { result, accepted } = await this.attempt(candidates, history, [], num, line);
    if (accepted) history.push(accepted);
    const printed = this.printed;
    this.out(result.stdout.startsWith(printed) ? result.stdout.slice(printed.length) : result.stdout);
    if (result.ok) {
      // warnings about this input (the replay repeats the earlier ones)
      const mine = (result.warning ?? "").split("\n").filter((l) => l.startsWith(`<input ${num}>:`));
      if (mine.length) this.err(mine.join("\n") + "\n");
      this.printed = result.stdout;
      this.dropLive(); // it ran the session without this input
      this.live = result.prog ?? null;
      this.onChange?.();
    } else this.err(result.error);
  }

  // The forms that input src (number num, after the inputs `history`) may
  // be compiled as, in the order to try them (attempt): `x : value` (or a
  // struct block `x:`), x reactive (asUpdate): if x's definition reads no
  // other reactive variable, always a new value, sent to the program as
  // standard input. If it reads others, never: with --globalreassign it is
  // a redefinition of x, else an error (standard input's, which says why).
  // Else an expression with no effect (no call in it): `print(expr)`,
  // which is then the input as the session holds it (.history shows it);
  // another expression (printed, and saved in `_`), an expression reading
  // reactive variables (printed once), or statements.
  candidates(src, num, history, asUpdate) {
    const line = updateLine(src);
    const redefine = this.dialectFlags.includes("--globalreassign");
    const why = !this.dialectFlags.includes("--starlarkcompat");
    const candidates = [];
    if (asUpdate) candidates.push({ src: line, typed: src, num, update: true });
    if (asUpdate && !redefine) {
      // (only the update)
    } else if (!asUpdate && !looksLikeStatement(src) && !reactiveDefs(src).length && !isEffect(src)) {
      if (isMutation(src)) candidates.push({ src, num, ...echoCode(src) });
      else {
        // (reading reactive variables, it can't be saved in `_`: then it is
        // the statement print(expr), evaluated once, where the session is)
        const printed = printCode(src);
        return [{ src: printed, expr: src, num, ...printedCode(src) },
          { src: printed, num, ...statementCode(printed, num, reactiveNames(history), echoedNames(history), why) }];
      }
    }
    if (!candidates.length || !candidates[0].update || redefine) candidates.push({ src, num, ...statementCode(src, num, reactiveNames(history), echoedNames(history), why) });
    return candidates;
  }

  // Run the session with the first of candidates that works between the
  // inputs `before` and `after`: {result (run's; split: with per-input
  // outputs), accepted: the candidate, or null}.
  async attempt(candidates, before, after, num, line, split = false) {
    let result, accepted = null;
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      result = await this.run([...before, c, ...after], split);
      // `x: 5` with x reactive but not known as such here (an implicit
      // relation, which the compiler knows): send it to the program as
      // standard input (only when that error is in this input: one about an
      // earlier input means this input is wrong some other way, e.g. `a: 2`
      // after `a = 1`)
      if (!result.ok && result.compile && i === candidates.length - 1 && line !== null && !c.update &&
          result.error.includes(`<input ${num}>:`) && result.error.includes("cannot assign to reactive variable " + nameOf(line) + " ")) {
        candidates.push({ src: line, typed: src0(c), num, update: true });
        continue;
      }
      // a new value for a variable computed from others: with
      // --globalreassign, a redefinition (the next candidate)
      if (!result.ok && c.update && i < candidates.length - 1 && isDerived(result.error, nameOf(line))) continue;
      // An expression wrapper that doesn't compile: try the next form.
      if (!result.ok && result.compile && i < candidates.length - 1) continue;
      if (result.ok) accepted = c;
      break;
    }
    return { result, accepted };
  }

  /**
   * Edit an accepted input: replace input `num` with src (lines joined by
   * "\n"; nothing but blanks and comments removes the input), and replay
   * the session with it. Any input may be changed this way, a definition
   * included, since it replaces the old one rather than rebinding names.
   * The inputs after it stay as they are, so they must still run.
   * Returns {ok: true, transcript} (see transcript()), or {ok: false,
   * error}: the session is left as it was.
   */
  edit(num, src) {
    return this.exclusive(() => this.editNow(num, src));
  }

  async editNow(num, src) {
    const at = this.history.findIndex((c) => c.num === num);
    if (at < 0) return { ok: false, error: `there is no input ${num} in the session (.history lists them)\n` };
    if (this.buffer.length) return { ok: false, error: "an input is being typed: finish it first\n" };
    if (this.history.slice(at).some((c) => c.snapshot)) {
      return { ok: false, error: `input ${num} is in a snapshot, or before one, which holds the state it left: it can't be changed\n` };
    }
    return this.replaceNow(at, 1, num, src);
  }

  /**
   * Add an input that the session refused (a def with type errors, say),
   * fixed: src (as edit's) as input num, the number it had when it was
   * refused, in its place among the accepted inputs (after those numbered
   * below it), and replay the session with it, as edit does: the inputs
   * after it must still run. (A number the session has, or hasn't given
   * out, as after .reset: a new one, at the end.)
   * Returns {ok: true, num, transcript}, or {ok: false, error}: the
   * session is left as it was.
   */
  insert(num, src) {
    return this.exclusive(() => this.insertNow(num, src));
  }

  async insertNow(num, src) {
    if (this.buffer.length) return { ok: false, error: "an input is being typed: finish it first\n" };
    if (src.split("\n").every((l) => stripComment(l)?.trim() === "")) return { ok: false, error: "there is nothing to run\n" };
    if (!Number.isInteger(num) || num < 1 || num > this.inputNum || this.history.some((c) => c.num === num)) num = ++this.inputNum;
    let at = this.history.findIndex((c) => c.num > num);
    if (at < 0) at = this.history.length;
    if (this.history.slice(at).some((c) => c.snapshot)) {
      return { ok: false, error: `input ${num} would come before a snapshot, which holds the state the inputs before it left: run it as a new input\n` };
    }
    const r = await this.replaceNow(at, 0, num, src);
    return r.ok ? { ...r, num } : r;
  }

  // edit and insert: replace the `drop` inputs at history[at] with src, as
  // input num.
  async replaceNow(at, drop, num, src) {
    const before = this.history.slice(0, at), after = this.history.slice(at + drop);
    src = src.replace(/\s+$/, "");
    let result, accepted = null;
    if (src.split("\n").every((l) => stripComment(l)?.trim() === "")) {
      result = await this.run([...before, ...after], true);
    } else {
      const line = updateLine(src);
      const asUpdate = line !== null && reactiveNames(before).has(nameOf(line));
      const candidates = this.candidates(src, num, before, asUpdate);
      if (this.checksAll(before, src) && !candidates[0].update) {
        // checked as if typed after the inputs before it (as submit does)
        const t = await this.typecheck(before, [], checkedCode(src, num));
        if (!t.ok) return { ok: false, error: t.error };
      }
      ({ result, accepted } = await this.attempt(candidates, before, after, num, line, true));
      if (!accepted) return { ok: false, error: result.error || "the session failed\n" };
    }
    if (!result.ok) return { ok: false, error: result.error || "the session failed\n" };
    this.history = accepted ? [...before, accepted, ...after] : [...before, ...after];
    this.printed = result.stdout;
    this.dropLive(); // (a split run leaves none: the next update replays)
    this.onChange?.();
    return { ok: true, transcript: this.transcript(result.outputs) };
  }

  /**
   * The session as it would have looked typed in from the start: for each
   * accepted input {num, src: as typed, out: what it printed}. outputs:
   * what each input printed (run's, split); without them, all the output
   * goes with the last input.
   */
  transcript(outputs) {
    return this.history.map((c, i) => ({
      num: c.num,
      src: src0(c),
      out: outputs?.[i] ?? (i === this.history.length - 1 ? this.printed : ""),
    }));
  }

  /** The text of accepted input num as typed, or null. */
  source(num) {
    const c = this.history.find((c) => c.num === num);
    return c ? src0(c) : null;
  }

  /**
   * The session as data (JSON-able), for restore(): the inputs accepted, as
   * compiled. Replaying them reproduces the session's state (and the files
   * it wrote), as run.mjs --journal replays a program's input.
   */
  journal() {
    return { inputNum: this.inputNum, history: this.history };
  }

  /**
   * Restore a session from journal() (into an empty one): one run of all of
   * its inputs, whose output is not shown (it was, when they were typed).
   * Returns null, or the error if the session no longer runs (say, after a
   * change of the compiler), leaving this session empty.
   */
  restore(j) {
    return this.exclusive(() => this.restoreNow(j));
  }

  async restoreNow(j) {
    const ok = (c) => c && Number.isInteger(c.num) && (typeof c.snapshot === "string"
      ? Number.isInteger(c.lines) && Array.isArray(c.names) && c.names.every((n) => typeof n === "string")
      : typeof c.src === "string" && (c.update === true || (typeof c.code === "string" && Number.isInteger(c.offset))));
    if (!j || !Array.isArray(j.history) || !j.history.every(ok) || !Number.isInteger(j.inputNum)) return "not a journal\n";
    if (j.history.length === 0) return null;
    const r = await this.run(j.history);
    if (!r.ok) {
      r.prog?.terminate();
      return r.error || "the session failed\n";
    }
    this.history = j.history;
    this.inputNum = j.inputNum;
    this.printed = r.stdout;
    this.dropLive();
    this.live = r.prog ?? null;
    return null;
  }

  /**
   * Start an empty session with the inputs of a file, as web/github/file.js
   * splits it: [{src} (code), {src, update: true} (a new value for a
   * reactive variable) or a snapshot {snapshot, lines, names}], numbered
   * from 1; one run of all of them. The code runs as it is, as statements
   * of a program. Returns {ok: true, transcript}, or {ok: false, error}:
   * the session stays empty.
   */
  start(inputs) {
    return this.exclusive(() => this.startNow(inputs));
  }

  async startNow(inputs) {
    const why = !this.dialectFlags.includes("--starlarkcompat");
    const history = [];
    for (const [i, c] of inputs.entries()) {
      const num = i + 1;
      if (c.snapshot !== undefined) history.push({ ...c, num });
      else if (c.update) {
        const line = updateLine(c.src);
        if (line === null) return { ok: false, error: `<input ${num}>: not a new value for a reactive variable: ${c.src}\n` };
        history.push({ src: line, typed: c.src, num, update: true });
      } else history.push({ src: c.src, num, ...statementCode(c.src, num, reactiveNames(history), echoedNames(history), why) });
    }
    if (history.length) {
      const r = await this.run(history, true);
      if (!r.ok) return { ok: false, error: r.error || "the session failed\n" };
      this.history = history;
      this.inputNum = history.length;
      this.printed = r.stdout;
      this.dropLive();
      if (r.warning) this.err(r.warning);
      this.onChange?.();
      return { ok: true, transcript: this.transcript(r.outputs) };
    }
    return { ok: true, transcript: [] };
  }

  /** A command (".help" ...); returns "quit" for .quit. */
  command(line) {
    const cmd = line.trim();
    if (cmd === ".quit" || cmd === ".q") return "quit";
    if (cmd === ".reset") {
      this.dropLive();
      this.history = [];
      this.inputNum = 0;
      this.printed = "";
      this.onChange?.();
      this.out("session cleared\n");
    } else if (cmd === ".types") {
      return this.typecheck(this.history).then((r) =>
        r.ok ? this.out(r.stdout.replace(/^(#.*\n|\n)*/, "")) : this.err(r.error)).then(() => null);
    } else if (/^\.type(\s|$)/.test(cmd)) {
      return this.showType(cmd.slice(5).trim()).then(() => null);
    } else if (/^\.check(\s|$)/.test(cmd)) {
      const arg = cmd.slice(6).trim();
      if (arg === "on" || arg === "off" || arg === "defs") this.checking = arg === "defs" ? "defs" : arg === "on";
      const always = this.checking !== true && reactiveNames(this.history).size > 0;
      const state = this.checking === true || always ? "on" : this.checking === "defs" ? "on for functions (inputs with a def)" : "off";
      this.out(arg === "on" || arg === "off" || arg === "defs" || arg === ""
        ? `type checking of inputs is ${state}${always ? " (always, with reactive variables)" : ""}\n` : "usage: .check on|defs|off\n");
    } else if (cmd === ".history") {
      for (const c of this.history) {
        if (c.snapshot) this.out(`# <input ${c.num}> ${snapshotNote(c).slice(2)}\n`);
        else this.out(`# <input ${c.num}>${c.update ? " (update)" : ""}\n${c.src.replace(/\s+$/, "")}\n`);
      }
    } else if (cmd === ".snapshot") {
      // (in the background: what is typed meanwhile runs meanwhile)
      this.snapshot();
    } else {
      this.out(this.help ?? HELP);
    }
    return null;
  }

  /**
   * One line typed. Returns "more" if the input continues on the next line
   * (prompt "..."), "quit" for .quit, else null (prompt ">>>").
   */
  async feed(line) {
    if (this.buffer.length === 0 && isCommand(line)) return this.command(line);
    this.buffer.push(line);
    const text = this.buffer.join("\n");
    if (needsMore(text)) return "more";
    this.buffer = [];
    await this.submit(text);
    return null;
  }

  /** The indentation to start the next line with (of an unfinished input). */
  indent() {
    return this.buffer.length ? nextIndent(this.buffer.join("\n")) : "";
  }

  /** The end of input: run what is left of an unfinished input. */
  async finish() {
    if (this.buffer.length) await this.submit(this.buffer.join("\n"));
    this.buffer = [];
  }
}
