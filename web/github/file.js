// file.js — a REPL session as the text of a .ray file, and back.
//
// The file is an ordinary program: the session's inputs of code, as the
// session holds them (`x` typed is `print(x)`), in order. What a program
// can't say is in comments, which a run of the file ignores and the REPL
// reads back:
//
//   #>>> qty: 5                    an update of a reactive variable
//   #>>> order:                    ... of several lines
//   #...   qty: 3
//   #>>> .snapshot {...}           a snapshot (Session.snapshot)
//
// Splitting a file keeps all of its text: the comments above a statement
// are part of its input, and the blank lines before an input are its gap,
// kept apart (gaps) since the REPL doesn't show them. So a file that is
// loaded, edited in one place and saved differs only there (and in blanks
// at the ends of statements).

const UPDATE = "#>>> ", MORE = "#... ";
const SNAPSHOT = ".snapshot ";

// The offsets where text's top-level statements start (lines at column 0,
// outside brackets and strings, that aren't comments, nor continue an if).
function statementStarts(text) {
  const starts = [];
  let depth = 0, quote = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if ((i === 0 || text[i - 1] === "\n") && depth === 0 && !quote && /[^\s#]/.test(ch) &&
        text.slice(i - 2, i) !== "\\\n" && !/^(else|elif)\b/.test(text.slice(i, i + 5))) starts.push(i);
    if (quote) {
      if (ch === "\\") i++;
      else if (text.startsWith(quote, i)) { i += quote.length - 1; quote = null; }
      else if (quote.length === 1 && ch === "\n") quote = null;
    } else if (ch === "#") {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else if (ch === '"' || ch === "'") {
      quote = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
      i += quote.length - 1;
    } else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth = Math.max(0, depth - 1);
  }
  return starts;
}

/**
 * The inputs of a file: [{src} | {src, update: true} | {snapshot, lines,
 * names}], and gaps: how many blank lines come before each.
 */
export function splitFile(text) {
  text = text.replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  const inputs = [], gaps = [];
  // lines [from, to) are an input (its blank lines first), if not all blank
  const add = (from, to, make = (src) => ({ src })) => {
    let start = from;
    while (start < to && lines[start].trim() === "") start++;
    if (start === to) return;
    inputs.push(make(lines.slice(start, to).join("\n").replace(/\s+$/, "")));
    gaps.push(start - from);
  };
  const update = (src) => {
    const typed = src.split("\n").map((l) => l.slice(UPDATE.length)).join("\n");
    if (!typed.startsWith(SNAPSHOT)) return { src: typed, update: true };
    const { snapshot, lines: count, names } = JSON.parse(typed.slice(SNAPSHOT.length));
    return { snapshot, lines: count, names };
  };
  // The updates in lines [from, to), which hold comments and blanks besides:
  // each an input, as are the comments above it. Returns the line after them.
  const updates = (from, to) => {
    for (let i = from; i < to; i++) {
      if (!lines[i].startsWith(UPDATE)) continue;
      let start = i; // (the blank lines above it are its gap)
      while (start > from && lines[start - 1].trim() === "") start--;
      add(from, start);
      let end = i + 1;
      while (end < to && lines[end].startsWith(MORE.trimEnd())) end++;
      add(start, end, update);
      from = end;
      i = end - 1;
    }
    return from;
  };
  let from = 0; // the first line not in an input yet
  let line = 0, at = 0;
  const starts = statementStarts(text).map((s) => {
    for (; at < s; at++) if (text[at] === "\n") line++;
    return line;
  });
  starts.forEach((start, k) => {
    // (comments above a statement are in its input)
    from = updates(from, start);
    let end = starts[k + 1] ?? lines.length;
    while (/^(#.*|\s*)$/.test(lines[end - 1])) end--;
    add(from, end);
    from = end;
  });
  add(updates(from, lines.length), lines.length);
  return { inputs, gaps };
}

// Whether a session's entry changes a collection (`xs.append(3)`), which
// the session evaluates as `_ = (...)` (repl_core.mjs's echoCode) and a
// program may not have as a statement: there it is `_1 = xs.append(3) ?? 0`
// (a name of its own, since `_` can't be bound twice, and not None, which a
// global can't be).
const isMutation = (c) => c.offset === 1 && c.expr === undefined && typeof c.code === "string" && c.code.startsWith("_ = (\n");

/**
 * The text of the file for a session's history (Session.journal()). gaps:
 * Map of an input's number -> the blank lines before it, for those that
 * came from the file (others: one around an input of several lines).
 */
export function joinFile(history, gaps = new Map()) {
  let text = "", before = null;
  let temp = 0; // the last _N used
  for (const c of history) for (const m of (c.src ?? "").matchAll(/^_(\d+) = /gm)) temp = Math.max(temp, Number(m[1]));
  for (const c of history) {
    let src;
    if (c.snapshot !== undefined) src = UPDATE + SNAPSHOT + JSON.stringify({ snapshot: c.snapshot, lines: c.lines, names: c.names });
    else if (c.update) src = (c.typed ?? c.src).replace(/\s+$/, "").split("\n").map((l, i) => (i ? MORE : UPDATE) + l).join("\n");
    else if (isMutation(c)) src = `_${++temp} = ${c.src.includes("#") ? `(${c.src.trim()}\n)` : c.src.trim()} ?? 0`;
    else src = c.src.replace(/^\n+|\s+$/g, "");
    const long = src.includes("\n") && !c.update;
    const gap = gaps.get(c.num) ?? (before === null ? 0 : long || before.long ? 1 : 0);
    text += "\n".repeat(gap) + src + "\n";
    before = { long };
  }
  return text;
}

// ---- which file: {repo: "owner/name", ref: branch, path}

const REPO = /^[\w.-]+\/[\w.-]+$/;

/** The file that a page's URL names (?repo=&branch=&file=), or null. */
export function fileOfUrl(url) {
  const q = new URL(url).searchParams;
  const f = { repo: q.get("repo") ?? "", ref: q.get("branch") ?? "", path: q.get("file") ?? "" };
  return REPO.test(f.repo) && f.ref && goodPath(f.path) ? f : null;
}
export function urlOfFile(base, f) {
  const u = new URL(base);
  u.hash = "";
  u.search = f ? `?${new URLSearchParams({ repo: f.repo, branch: f.ref, file: f.path })}` : "";
  return u.href;
}
export const goodPath = (p) => p !== "" && !p.split("/").some((s) => s === "" || s === "." || s === "..");
export const idOf = (f) => `${f.repo}:${f.ref}:${f.path}`;

/**
 * What was typed for the repository: "owner/name", or a github.com URL of
 * it or of a file in it: {repo, rest} (rest: "branch/path", undivided, as a
 * branch's name may have slashes; "" without), or null.
 */
export function parseRepo(text) {
  text = text.trim().replace(/^(https?:\/\/)?(www\.)?github\.com\//, "").replace(/[?#].*$/, "").replace(/\/+$/, "");
  const m = /^([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:blob|tree|edit|raw)\/(.+))?$/.exec(text);
  return m ? { repo: `${m[1]}/${m[2]}`, rest: decodeURIComponent(m[3] ?? "") } : null;
}
