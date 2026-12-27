// check.mjs — run the type checker (typecheck/main.ray, compiled to Wasm
// and cached as any .ray program: wasmcache.mjs) for host/typecheck.mjs
// and host/run.mjs.
//
// run.mjs checks a program with reactive variables before running it
// (checkProgram): a reactive variable's value must be data (EXTENSIONS.md,
// "Static types"), and a program with type errors isn't run. A check that
// passed is remembered in __wasmcache__/<prog>[.<options>].check.json,
// next to the program's Wasm, with what it depended on: the checker's
// Wasm (a hash), its options, and the files read (those the compiler read,
// which the program's cached Wasm lists, and their .ray_t files), each
// with its mtime and size. A program without reactive variables passes
// (the checker's --reactive_only), and that is remembered too.
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadModule, runModule } from "./wasmhost.mjs";
import { cachePath, compileStar, readHeader, TOOL_FLAGS } from "./wasmcache.mjs";
import { warningsIn } from "./warnings.mjs";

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
 * What program file defines (typecheck/definitions.ray), for compare.mjs (release/).
 * options, readFile: as runChecker's. Throws what is wrong with the program,
 * if anything is.
 */
export function definitionsOf(file, options = [], readFile = readFileSync) {
  const res = runChecker(file, ["--print", "--definitions", ...options], readFile);
  if (res.status !== 0) throw new Error(res.text.trimEnd());
  return JSON.parse(res.out);
}

/**
 * The checker's options for --forms=DIR (bin/raisinserve's templates):
 * --form=FILE for each .html file of DIR, sorted. Throws if DIR can't be
 * read.
 */
export function formOptions(dir) {
  return readdirSync(dir)
    .filter((n) => n.endsWith(".html") && statSync(join(dir, n)).isFile())
    .sort()
    .map((n) => `--form=${join(dir, n)}`);
}

/** The checker's options for a program compiled with flags, and served with the templates in directory forms (or null). */
export const checkOptions = (flags, forms) => [...flags.filter((f) => f.startsWith("--descriptor_set=") || f === "--starlarkcompat"), ...(forms == null ? [] : formOptions(forms))];

function stamp(path) {
  try {
    const st = statSync(path);
    return [path, st.mtimeMs, st.size];
  } catch {
    return [path, null, null];
  }
}

/**
 * run.mjs's check of program file, compiled with the compiler options
 * flags to bytes (its cached Wasm, whose header lists the files the
 * compiler read), and checked with the forms of the templates in
 * directory forms (if not null: as bin/raisinserve serves it): null if it
 * passes (or has no reactive variables), else {status, text} as
 * runChecker's. warn is given the text of its warnings, if it passes with
 * some (each time: they are kept with the cached result).
 */
export function checkProgram(file, bytes, flags, forms = null, warn = () => {}) {
  const options = ["--print", "--reactive_only", ...checkOptions(flags, forms)];
  const header = readHeader(Buffer.from(bytes));
  const path = cachePath(file, flags).replace(/\.wasm$/, ".check.json");
  const want = () => {
    const read = [...(header?.deps ?? []).map(([p]) => p), ...options.filter((o) => o.startsWith("--form=")).map((o) => o.slice("--form=".length))];
    const starts = read.filter((p) => p.endsWith(".ray")).map((p) => p.slice(0, -".ray".length) + ".ray_t");
    return {
      checker: createHash("sha256").update(checkerBytes ?? compileStar(CHECKER, TOOL_FLAGS)).digest("hex").slice(0, 16),
      name: file,
      options,
      deps: [...read, ...starts].map(stamp),
    };
  };
  let w = header ? want() : null;
  if (w) {
    try {
      const { warnings, ...was } = JSON.parse(readFileSync(path, "utf8"));
      if (typeof warnings === "string" && JSON.stringify(was) === JSON.stringify(w)) {
        if (warnings) warn(warnings);
        return null;
      }
    } catch {}
  }
  const res = runChecker(file, options);
  if (res.status !== 0) return res;
  const warnings = warningsIn(res.out);
  if (warnings) warn(warnings);
  if (w) {
    // (atomically; if the cache can't be written, the next run checks again)
    const tmp = `${path}.${process.pid}.tmp`;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(tmp, JSON.stringify({ ...w, warnings }));
      renameSync(tmp, path);
    } catch {
      try { unlinkSync(tmp); } catch {}
    }
  }
  return null;
}
