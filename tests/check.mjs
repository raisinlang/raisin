// check.mjs — the type checker (typecheck/main.ray), and what compares two
// releases of a program (release/), called by tests that have no command for it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Raisin } from "../host/system.mjs";
import { loadModule, runModule } from "../host/wasmhost.mjs";
import { compileRelease, compileStar, TOOL_FLAGS } from "../tools/wasmcache.mjs";

export const CHECKER = fileURLToPath(new URL("../typecheck/main.ray", import.meta.url));

let checkerBytes = null;
let checkerModule = null;

/** The checker's compiled module (compiled when needed, as wasmcache does). */
export function checker() {
  checkerBytes ??= compileStar(CHECKER, TOOL_FLAGS);
  return (checkerModule ??= loadModule(checkerBytes));
}

/**
 * Check file with the checker's options. Returns {status, out, text}:
 * status 0 (no errors: out is what the checker printed, its types with
 * --print), 1 (type errors, or a syntax error: text is the diagnostics
 * and a summary line) or 3 (the checker failed: text says how). A missing
 * annotations file (<file>_t: foo.ray_t, or foo.star_t for a foo.star)
 * reads as an empty one. readFile: where the files are, if not on disk.
 */
export function runChecker(file, options, readFile = readFileSync, more = {}) {
  const out = [];
  let err = "";
  const code = runModule(checker(), {
    progArgs: [...options, "--start=*", file],
    stdout: (bytes) => out.push(Buffer.from(bytes)),
    stderr: (text) => (err += text),
    readFile: (path) => {
      try {
        return readFile(path);
      } catch (e) {
        if (e.code === "ENOENT" && (path.endsWith(".ray_t") || path.endsWith(".star_t"))) return new Uint8Array(0);
        throw e;
      }
    },
    ...more,
  });
  const text = Buffer.concat(out).toString();
  if (code === 0) return { status: 0, out: text, text: "" };
  // The checker ends with fail("typecheck: N type errors in file") after
  // printing them; a syntax error is a fail("file:line:col: message").
  // Anything else is the checker's own failure: show all of it.
  const last = err.trimEnd().split("\n").pop() ?? "";
  const m = /^Error(?: in fail)?: (?:fail: )?(.*)$/.exec(last);
  if (code === 1 && m && /^typecheck: \d+ type error/.test(m[1])) return { status: 1, out: "", text: text + m[1].replace(/^typecheck: /, "") + "\n" };
  if (code === 1 && m && /^[^ ]+:\d+(:\d+)?: /.test(m[1])) return { status: 1, out: "", text: text + m[1] + "\n" };
  return { status: 3, out: "", text: text + err };
}

/**
 * What program file defines (typecheck/definitions.ray), for compare.
 * options, readFile: as runChecker's. Throws what is wrong with the program,
 * if anything is.
 */
export function definitionsOf(file, options = [], readFile = readFileSync) {
  const res = runChecker(file, ["--print", "--definitions", ...options], readFile);
  if (res.status !== 0) throw new Error(res.text.trimEnd());
  return JSON.parse(res.out);
}

/**
 * The checker's options for --forms=DIR (bin/raisin serve's templates):
 * --form=FILE for each .html file of DIR, sorted. Throws if DIR can't be
 * read.
 */
export function formOptions(dir) {
  return readdirSync(dir)
    .filter((n) => n.endsWith(".html") && statSync(join(dir, n)).isFile())
    .sort()
    .map((n) => `--form=${join(dir, n)}`);
}

let releases = null;
function ask(fn, ...args) {
  releases ??= new Raisin(loadModule(compileRelease()));
  return releases.call(fn, ...args);
}
const messages = (list) => list.map(([at, text]) => ({ at, text }));

/**
 * How `next` goes on from the state of `old`. sent: the names of the
 * relations and variables that are sent to other systems. Returns {plan (for
 * "\0upgrade"), errors: [{at, text}]: why it can't be sure to, notes: [{at,
 * text}], lost: those of the notes that say what of the state it drops}.
 * safe: must it also do just what old did (unsafe)?
 */
export function compare(old, next, sent = new Set(), { safe = false } = {}) {
  const { plan, errors, notes, lost } = ask("compare", old, next, [...sent], safe);
  return { plan, errors: messages(errors), notes: messages(notes), lost: messages(lost) };
}

/** Why it can't be told that `next` does what `old` did for all that old could receive: [{at, text}]. */
export const unsafe = (old, next, sent = new Set()) => messages(ask("unsafe", old, next, [...sent]));
