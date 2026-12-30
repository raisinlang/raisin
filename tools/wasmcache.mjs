// wasmcache.mjs — compile a .ray program to .wasm only when needed, the
// way CPython caches bytecode: prog.ray's Wasm is kept in
// __wasmcache__/prog[.<options>].wasm next to it (as foo.py's bytecode in
// __pycache__/foo.cpython-312[.opt-1].pyc), and a header inside the cached
// file says what it was compiled from. It is reused only while all of that
// is unchanged, else recompiled (and rewritten, atomically: written to a
// temporary file, then renamed). If the cache can't be written (read-only
// directory) the program is just compiled in memory, as Python does.
//
// The header (a custom section "raisin.cache", as JSON) holds, like a
// .pyc's magic number + source mtime and size:
//   compiler  a hash of the compiler's Wasm (Python: the magic number,
//             i.e. which interpreter version wrote it)
//   name      the source path as given: compiled into the module for
//             tracebacks, so another spelling of the path recompiles
//   flags     the compiler options (dialect, --test, --descriptor_set)
//   deps      [absolute path, mtime (ms), size] of every file the compiler
//             read: the program, the modules it load()s (all compiled into
//             the one module, unlike Python's one .pyc per module) and the
//             descriptor set
//
// The compiler is a .ray program too: by default it is
// compiler/__wasmcache__/main.recursion.wasm, compiled from
// compiler/main.ray by compiler/stored.wasm (tools/stored_compiler.mjs) when any
// .ray file under compiler/ or lib/ changed (or was added or removed).
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadModule, runModule } from "../host/wasmhost.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const SECTION = "raisin.cache";
const VERSION = 1; // of the header's format
const CACHE_DIR = "__wasmcache__";

/** A compile error; message is the compiler's ("file:line:col: msg"). */
export class CompileError extends Error {}

// ---- the header: a custom section appended to the module

function uleb(n) {
  const out = [];
  do {
    let b = n & 0x7f;
    n >>>= 7;
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return Buffer.from(out);
}

function withSection(wasm, name, data) {
  const body = Buffer.concat([uleb(name.length), Buffer.from(name), data]);
  return Buffer.concat([wasm, Buffer.from([0]), uleb(body.length), body]);
}
const withHeader = (wasm, header) => withSection(wasm, SECTION, Buffer.from(JSON.stringify(header)));

// The custom section of that name in Wasm bytes: [where it starts, what it
// has], or null.
function findSection(bytes, name) {
  const uint = (p) => {
    let n = 0, shift = 0, b;
    do {
      b = bytes[p.at++];
      n += (b & 0x7f) * 2 ** shift;
      shift += 7;
    } while (b & 0x80);
    return n;
  };
  const p = { at: 8 }; // past magic and version
  while (p.at < bytes.length) {
    const start = p.at;
    const id = bytes[p.at++];
    const size = uint(p);
    const end = p.at + size;
    if (id === 0) {
      const n = uint(p);
      if (bytes.toString("utf8", p.at, p.at + n) === name) return [start, bytes.subarray(p.at + n, end)];
    }
    p.at = end;
  }
  return null;
}

/** The header of cached Wasm bytes, or null. */
function readHeader(bytes) {
  try {
    return JSON.parse(findSection(bytes, SECTION)?.[1].toString() ?? "null");
  } catch {
    return null;
  }
}

/** Cached Wasm bytes as compiled, without the header (which has the times of
 *  the files: it differs when nothing in them does). */
export function withoutHeader(bytes) {
  const found = findSection(bytes, SECTION);
  return found ? bytes.subarray(0, found[0]) : bytes;
}

// A program's file is compiled against a base, a module that has the runtime
// and the prelude (compiler/link.ray). It is kept without it, but given with
// it, in a last section, raisin.base (host/zig/wasm.zig's joined).
const BASE = "raisin.base";
const NAMES = "<names>"; // what the base has, as a file for the compiler

/** A program's bytes without its base (for web/build.mjs, whose programs share one). */
export function withoutBase(bytes) {
  const found = findSection(bytes, BASE);
  return found ? bytes.subarray(0, found[0]) : bytes;
}

// ---- freshness

function stamp(path) {
  try {
    const st = statSync(path);
    return [path, st.mtimeMs, st.size];
  } catch {
    return [path, null, null];
  }
}

const sameStamps = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Cached bytes at path if their header matches want (deps re-stat'ed), else null. */
function cached(path, want) {
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch {
    return null;
  }
  const h = readHeader(bytes);
  if (!h || h.version !== VERSION || h.compiler !== want.compiler || h.name !== want.name ||
      !sameStamps(h.flags, want.flags) || !Array.isArray(h.deps)) return null;
  if (want.deps ? !sameStamps(h.deps, want.deps) : !sameStamps(h.deps, h.deps.map(([p]) => stamp(p)))) return null;
  return bytes;
}

/** Write bytes to path atomically; false if the cache isn't writable. */
function store(path, bytes) {
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tmp, bytes);
    renameSync(tmp, path);
    return true;
  } catch {
    try { unlinkSync(tmp); } catch {}
    return false;
  }
}

/** The cache file for src compiled with flags (paths in flags left out). */
export function cachePath(src, flags = []) {
  const tag = [...new Set(flags.map((f) => f.replace(/^--/, "").replace(/=.*/, "")))].sort().join("-");
  return join(dirname(resolve(src)), CACHE_DIR, basename(src, ".ray") + (tag ? `.${tag}` : "") + ".wasm");
}

// ---- the compiler

function starFiles(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (e.isDirectory() && e.name !== CACHE_DIR) starFiles(join(dir, e.name), out);
    else if (e.isFile() && e.name.endsWith(".ray")) out.push(join(dir, e.name));
  }
  return out;
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * The compiler options of raisin's own tools (the compiler, the type
 * checker): recursive, and plain Starlark (any Starlark interpreter runs the compiler too, and
 * they compare with None), so without contagious None.
 */
export const TOOL_FLAGS = ["--recursion", "--starlarkcompat"];

/**
 * The default compiler's Wasm bytes: compiler/main.ray compiled with
 * TOOL_FLAGS by the stored compiler, cached as above. Concurrent callers (tests
 * run in parallel) wait for one of them to build it.
 */
export const STORED = join(ROOT, "compiler/stored.wasm");
export function defaultCompiler() {
  const path = join(ROOT, "compiler", CACHE_DIR, "main.recursion.starlarkcompat.wasm");
  const want = () => ({
    compiler: "compiler/stored.wasm",
    name: "compiler/main.ray",
    flags: TOOL_FLAGS,
    deps: [...starFiles(join(ROOT, "compiler")), ...starFiles(join(ROOT, "lib")), STORED].map(stamp),
  });
  let w = want();
  let bytes = cached(path, w);
  if (bytes) return bytes;
  const lock = path + ".lock";
  for (const start = Date.now(); ;) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      closeSync(openSync(lock, "wx"));
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    sleep(100);
    if ((bytes = cached(path, (w = want())))) return bytes;
    if (Date.now() - start > 300000) { // a builder that died: take over
      try { unlinkSync(lock); } catch {}
    }
  }
  try {
    w = want(); // stamped before compiling, so an edit meanwhile recompiles next time
    if ((bytes = cached(path, w))) return bytes;
    try {
      bytes = withHeader(compileWith("stored", readFileSync(STORED), "compiler/main.ray", TOOL_FLAGS, (p) => readFileSync(join(ROOT, p))), { version: VERSION, ...w });
    } catch (e) {
      throw new Error(`compiling the compiler failed (${e.message})`);
    }
    store(path, bytes);
    return bytes;
  } finally {
    try { unlinkSync(lock); } catch {}
  }
}

// ---- programs

const compilers = new Map(); // compiler bytes' hash -> WebAssembly.Module

/**
 * The Wasm bytes of src (a .ray path, as the user gave it) compiled with
 * the compiler options flags (--test, --globalreassign, --recursion,
 * --starlarkcompat, --descriptor_set=FILE): from the cache if fresh, else compiled (by the
 * compiler Wasm compilerBytes, default defaultCompiler()) and cached.
 * Throws CompileError on a compile error.
 */
export function compileStar(src, flags = [], compilerBytes = null) {
  statSync(src); // a missing file: ENOENT, before building any compiler
  const base = compileBase(compilerBytes);
  const own = withoutHeader(compileCached(src, flags, compilerBytes ?? defaultCompiler(), cachePath(src, flags), findSection(base, "raisin.names")[1]));
  return withSection(own, BASE, base);
}

// names: what the base has that src is compiled against; none: it is to have all itself.
function compileCached(src, flags, compilerBytes, path, names = null) {
  const id = createHash("sha256").update(compilerBytes).digest("hex").slice(0, 16);
  const want = { compiler: id, name: src, flags };
  let bytes = cached(path, want);
  if (bytes) return bytes;

  const deps = new Map(); // stamped before reading, as want's freshness check
  const out = compileWith(id, compilerBytes, src, names ? [`--base=${NAMES}`, ...flags] : flags, (p) => {
    if (p === NAMES) return names;
    const s = stamp(resolve(p));
    const data = readFileSync(p); // throws for a missing file: the compiler reports it
    deps.set(s[0], s);
    return data;
  });
  bytes = withHeader(out, { version: VERSION, ...want, deps: [...deps.values()] });
  store(path, bytes);
  return bytes;
}

/** src compiled by a compiler's Wasm bytes, which id names. */
export function compileWith(id, compilerBytes, src, flags, readFile) {
  if (!compilers.has(id)) compilers.set(id, loadModule(compilerBytes));
  let out = null;
  let err = "";
  const status = runModule(compilers.get(id), {
    progArgs: [...flags, src, "<output>"],
    readFile,
    writeFile: (p, data) => (out = data),
    stderr: (t) => (err += t),
  });
  if (status !== 0 || out === null) {
    // "Error in fail: fail: <file>:L:C: msg" after a traceback through the
    // compiler's own source: keep just the message
    const m = /Error in fail: fail: (.*)/.exec(err);
    throw new CompileError(m ? m[1] : err.trim() || `compiler exited with status ${status}`);
  }
  return out;
}

/**
 * The Wasm of main.ray in directory dir, a part of raisin whose functions a
 * host calls by name (system/host.ray's entry). In raisin's own dialect, with
 * --test for test_catch, which hands the host the entry.
 */
export const SYSTEM_FLAGS = ["--test", "--recursion"];
const compileSystem = (dir) => compileStar(join(ROOT, dir, "main.ray"), SYSTEM_FLAGS);

/** serve/serve.ray and serve/grpc.ray, which bin/raisin serve runs
 *  (host/zig/serve.zig's as its own), and a browser (host/serve_web.mjs). */
export const compileServe = () => compileSystem("serve");

/** What programs are compiled against (compiler/link.ray): lib/base.ray, in
 *  one module. compilerBytes: as compileStar's; the
 *  bases of other compilers than the default one are kept in a file of their
 *  own, so that tests of both at the same time don't compile them in turns. */
export function compileBase(compilerBytes = null) {
  const src = join(ROOT, "lib/base.ray");
  return withoutHeader(compileCached(src, [], compilerBytes ?? defaultCompiler(), cachePath(src, [compilerBytes ? "--whole-other" : "--whole"])));
}

/** The REPL's session (host/repl_core.mjs). */
export const compileSession = () => compileSystem("session");

/** What compares the releases of a program (tests/check.mjs). */
export const compileRelease = () => compileSystem("release");

/** What keeps the files of a journal (host/zig/system.zig). */
export const compileJournal = () => compileSystem("journal");

/** A program that it runs: journal/NAME.ray. */
export const compileKeeper = (name) => compileStar(join(ROOT, "journal", `${name}.ray`));
