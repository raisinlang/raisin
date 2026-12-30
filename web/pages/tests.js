// tests.js — runs the repository's tests in a browser: one at a time, on
// the files as env gives them (with the changes of a pull request), and as
// test.sh's scripts do it, which say what each kind of test is
// (tests/extensions.sh, frp.sh, types.sh, compile.sh, compile_errors.sh).
// No page here: test_worker.js runs it, and test/tests_test.mjs in Node.
//
// env: {
//   read(path)   a file's bytes, or null if there is none
//   list(dir)    the names of the files in a directory
//   compiler, checker   WebAssembly.Modules of compiler/main.ray and
//                typecheck/main.ray, compiled from the same files
// }
import { changes, hostLines } from "../../host/changes.mjs";
import { warningsIn } from "../../host/warnings.mjs";
import { against, callers, loadModule, namesOf, runModule } from "../../host/wasmhost.mjs";
import { checkCases, compileErrorCases, errorCases, outputCases, traceChecks, typeCases, typeErrorCases, untraced } from "./cases.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

// ---- which files are tests

const DIRS = ["extensions", "frp", "types", "compile", "errors", "compile_errors"];
// What belongs to tests/<dir>/<name>.ray, by its ending.
const PARTS = [".ray", ".in", ".out", ".err", ".ray_t", ".ray_it.expected"];

/**
 * The test that a file is, or is part of (its expected output, say): {kind,
 * src}, or null. exists(path): whether there is such a file.
 */
export function testOf(path, exists) {
  if (path === "ON.md") return { kind: "guide", src: path };
  if (/^tests\/\w+_test\.ray$/.test(path)) return { kind: "unit", src: path };
  const m = /^tests\/(\w+)\/([^/.]+)(\..+)$/.exec(path);
  if (!m || !DIRS.includes(m[1]) || !PARTS.includes(m[3])) return null;
  const src = `tests/${m[1]}/${m[2]}.ray`;
  return exists(src) ? { kind: m[1], src } : null;
}

/** The files that a test is made of, of those there are. */
export const filesOf = ({ kind, src }, exists) =>
  DIRS.includes(kind) ? PARTS.map((end) => src.replace(/\.ray$/, end)).filter(exists) : [src];

/** What passing means, for the page. */
export const ABOUT = {
  guide: "each example must type check and run, and each event change what is shown (tests/guide.mjs)",
  unit: "it must run without an error (test.sh)",
  extensions: "it must print exactly its .out file, or fail to compile as its first line says (tests/extensions.sh)",
  frp: "it must type check, and its changes be exactly its .out file (tests/frp.sh)",
  types: "the types inferred must be exactly its .ray_it.expected file, or the errors its .err file (tests/types.sh)",
  compile: "it must print exactly its .out file (tests/compile.sh)",
  errors: "it must fail with exactly its .err file, a traceback (tests/compile.sh)",
  compile_errors: "it must fail to compile as its first line says, and with its .err file's message, if there is one (tests/compile_errors.sh)",
};

// ---- the dialect

const hasOption = (text, name) => new RegExp(`^# option:${name}`, "m").test(text);
const optionsOf = (text, names) => names.filter((n) => hasOption(text, n)).map((n) => `--${n}`);
const DIALECT = ["globalreassign", "recursion"];

/** The compiler's options that a file of the repository is compiled with. */
export function flagsOf(path, text) {
  // (the tools, and their unit tests)
  if (/^(compiler|lib|typecheck|template)\//.test(path) || /^tests\/\w+_test\.ray$/.test(path)) return ["--recursion", "--starlarkcompat"];
  const flags = optionsOf(text, [...DIALECT, "starlarkcompat"]);
  if (/^tests\/(compile|errors|compile_errors)\//.test(path) && !flags.includes("--starlarkcompat")) flags.push("--starlarkcompat");
  return flags;
}

// ---- running programs, as bin/raisin does

/** What this browser can't run, so that the test may pass or not. */
class CantTell extends Error {}
// (test.sh gives programs a stack of 256 MB; a browser's is about 1)
const DEEP = "it needs a deeper stack than a browser gives";

function concat(parts) {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return decoder.decode(all);
}

// runModule, with the output as text; feed: and the changes (raisin's
// --changes); lines: its input. The files it writes, it reads back. writes:
// a list to put what cases.js's outputCases wants in.
function run(env, module, { progArgs = [], feed = false, lines = [], writes = null } = {}) {
  const out = [];
  let frames = null; // where the program is, while it prints
  const write = (b) => {
    out.push(b);
    writes?.push({ text: decoder.decode(b), frames });
  };
  const print = feed ? changes(write) : null;
  let stderr = "";
  const written = new Map();
  const status = runModule(module, {
    progArgs,
    stdout(b) {
      if (writes) frames = callers(module);
      (print ? print.stdout : write)(b);
      frames = null;
    },
    readFile(path) {
      const data = written.get(path) ?? env.read(path);
      if (data === null) throw Object.assign(new Error(`ENOENT: no such file or directory, open '${path}'`), { code: "ENOENT" });
      return data;
    },
    writeFile: (path, data) => written.set(path, data.slice()),
    stderr: (t) => (stderr += t),
    // (`.ask ...` asks a component, as in raisin)
    readLine: (before) => (before === 0 && lines.length ? encoder.encode(lines.shift().replace(/^\.ask /, "\0ask ")) : null),
    // (files that couldn't be written: a line of input, as in raisin)
    host: hostLines((line) => {
      if (line.startsWith("write_failed ")) lines.unshift(line.replace(" ", " : "));
      else if (line.startsWith("answer ")) (print?.line ?? ((l) => write(encoder.encode(l + "\n"))))(`%${line.slice("answer ".length)}`);
      else print?.line(line);
    }),
  });
  if (/internal error: .*(call stack|recursion)/i.test(stderr)) throw new CantTell(DEEP);
  return { status, stdout: concat(out), stderr, written };
}

/** Compile src, against env.base or in one module: {bytes, error}, one of them null. */
export function compile(env, src, flags, whole = false) {
  const read = (p) => (p === "<names>" ? namesOf(env.base) : env.read(p));
  const { status, stderr, written } = run({ ...env, read }, env.compiler, { progArgs: [...(whole ? [] : ["--base=<names>"]), ...flags, src, "<output>"] });
  if (status === 0) return { bytes: written.get("<output>"), error: null };
  return { bytes: null, error: (/Error in fail: fail: (.*)/.exec(stderr)?.[1] ?? stderr.trim()) + "\n" };
}

// host/zig/tools.zig's runChecker: {status, out, text}.
function check(env, src, options) {
  const { status, stdout, stderr } = run({ ...env, read: (p) => env.read(p) ?? (p.endsWith(".ray_t") ? new Uint8Array(0) : null) },
    env.checker, { progArgs: [...options, "--start=*", src] });
  if (status === 0) return { status, out: stdout, text: "" };
  const m = /^Error(?: in fail)?: (?:fail: )?(.*)$/.exec(stderr.trimEnd().split("\n").pop() ?? "");
  if (status === 1 && m && /^typecheck: \d+ type error/.test(m[1])) return { status, out: "", text: stdout + m[1].replace(/^typecheck: /, "") + "\n" };
  if (status === 1 && m && /^[^ ]+:\d+(:\d+)?: /.test(m[1])) return { status, out: "", text: stdout + m[1] + "\n" };
  return { status: 3, out: "", text: stdout + stderr };
}

/**
 * `raisin [flags] [--changes] src < input`: {status, stdout, stderr}.
 * unchecked: without the type check (as it runs a .wasm). bytes: src
 * compiled, if it is. writes: run()'s.
 */
export function runProgram(env, src, flags, { input = "", feed = false, unchecked = false, bytes = null, writes = null } = {}) {
  let error = null;
  let warnings = "";
  if (!bytes) ({ bytes, error } = compile(env, src, flags));
  if (error !== null) return { status: 1, stdout: "", stderr: error };
  if (!unchecked) {
    const r = check(env, src, ["--print", "--reactive_only", ...flags.filter((f) => f.startsWith("--descriptor_set=") || f.startsWith("--form=") || f === "--starlarkcompat")]);
    if (r.status !== 0) return { status: r.status, stdout: "", stderr: `${r.text}raisin: ${r.status === 1 ? "not run: it has type errors" : "the type checker failed"}\n` };
    warnings = warningsIn(r.out);
  }
  const lines = input === "" ? [] : input.replace(/\n$/, "").split("\n").map((l) => l.replace(/\r$/, ""));
  if (feed) lines.unshift("\0changes");
  const ran = run(env, against(loadModule(bytes), env.base), { feed, lines, writes });
  return { ...ran, stderr: warnings + ran.stderr };
}

// ---- the kinds

const pass = (note = "") => ({ state: "pass", note, diffs: [] });
const fail = (note, diffs = []) => ({ state: "fail", note, diffs });
// (path: the file with what is expected, if a file has it)
const diff = (title, want, got, path = null) => ({ title, want, got, path });

/**
 * Run a test (testOf's): a promise of {state: "pass" | "fail" | "unknown",
 * note, diffs: [{title, want, got, path}], blocks (the guide's), cases}.
 * cases: the individual tests in it (cases.js), if the test has detail: true
 * (which its page wants).
 */
export async function runTest(env, { kind, src, detail = false }) {
  const text = (path) => {
    const data = env.read(path);
    return data === null ? null : decoder.decode(data);
  };
  const source = text(src);
  if (source === null) return fail(`there is no ${src}`);
  const beside = (end) => src.replace(/\.ray$/, end);
  try {
    return await { guide, unit, extensions, frp, types, compile: compiled, errors: compiled, compile_errors: compileErrors }[kind]({ env, src, source, text, beside, detail });
  } catch (e) {
    if (e instanceof CantTell) return { state: "unknown", note: `not run: ${e.message}`, diffs: [] };
    throw e;
  }
}

function unit({ env, src, source, detail }) {
  const plain = (text = source) => runProgram({ ...env, read: (p) => (p === src ? encoder.encode(text) : env.read(p)) }, src, TOOL_FLAGS, { unchecked: true });
  const traced = detail ? traceChecks(src, source) : null;
  if (!traced) return unitResult(plain());
  const r = plain(traced.text);
  const cases = checkCases(traced.sites, r.stdout);
  // (what a failure says is of the test's own text, with its lines)
  return { ...unitResult(r.status === 0 ? { ...r, stdout: untraced(r.stdout) } : plain()), cases };
}
function unitResult(r) {
  return r.status === 0 ? pass(r.stdout.trim()) : fail(`exit status ${r.status}`, [diff("what it says", null, r.stdout + r.stderr)]);
}

const wantedError = (source) => /^# error: (.*)/.exec(source)?.[1] ?? null;
function wrongError(want, error) {
  if (error === null) return fail("it compiled", [diff("the error expected", want, "")]);
  return error.includes(want) ? null : fail("another error", [diff("the error", want, error)]);
}

function output(r, want, wantErr, beside) {
  if (r.stdout !== want) return fail("other output", [diff("output", want, r.stdout, beside(".out")), ...(r.stderr !== wantErr ? [diff("standard error", wantErr, r.stderr, beside(".err"))] : [])]);
  if (r.stderr !== wantErr) return fail("other output on standard error", [diff("standard error", wantErr, r.stderr, beside(".err"))]);
  return null;
}

function extensions({ env, src, source, text, beside, detail }) {
  // (# option:forms=DIR: the templates that it is served with, each a --form=FILE, as raisin compiles it)
  const forms = /^# option:forms=(.*)/m.exec(source)?.[1];
  const flags = [...optionsOf(source, [...DIALECT, "starlarkcompat"]), ...[...source.matchAll(/^# option:(descriptor_set=.*)/gm)].map((m) => `--${m[1]}`),
    ...(forms ? env.list(forms).filter((n) => n.endsWith(".html")).sort().map((n) => `--form=${forms}/${n}`) : [])];
  const want = wantedError(source);
  const { bytes, error } = compile(env, src, flags);
  if (want !== null) return { ...(wrongError(want, error) ?? pass("the error expected")), cases: compileErrorCases(src, want, error) };
  if (error !== null) return fail("it doesn't compile", [diff("the error", null, error)]);
  const writes = detail ? [] : null;
  const r = runProgram(env, src, flags, { input: text(beside(".in")) ?? "", feed: hasOption(source, "changes"), unchecked: hasOption(source, "unchecked"), bytes, writes });
  const cases = programCases({ src, source, text, beside }, r, writes);
  const status = Number(/^# status: (.*)/m.exec(source)?.[1] ?? 0);
  if (r.status !== status) return { ...fail(`exit status ${r.status}, not ${status}`, [diff("standard error", text(beside(".err")) ?? "", r.stderr, beside(".err"))]), cases };
  return { ...(output(r, text(beside(".out")) ?? "", text(beside(".err")) ?? "", beside) ?? pass(`${r.stdout.split("\n").length - 1} lines`)), cases };
}

function programCases({ src, source, text, beside }, r, writes) {
  if (!writes) return [];
  const [out, err] = [text(beside(".out")), text(beside(".err"))];
  return [...outputCases(src, source, out ?? "", writes, out === null ? null : beside(".out")), ...errorCases(src, source, err ?? "", r.stderr, err === null ? null : beside(".err"))];
}

function frp({ env, src, source, text, beside, detail }) {
  const verdict = /^# frp: [^ ]* ([a-z/]*)/m.exec(source)?.[1];
  if (!["direct", "workaround", "gap", "n/a"].includes(verdict)) return fail("no \"# frp: <section> direct|workaround|gap|n/a\" line");
  const want = wantedError(source);
  if (want !== null) {
    const { error } = compile(env, src, []);
    return { ...(wrongError(want, error) ?? pass(`${verdict}; the error expected`)), cases: compileErrorCases(src, want, error) };
  }
  const typeError = /^# typecheck: (.*)/m.exec(source)?.[1] ?? null;
  const types = check(env, src, ["--print"]);
  if (types.status === 0 ? typeError !== null : typeError === null || !types.text.includes(typeError)) return fail("type errors", [diff("the type checker", typeError ?? "", types.text)]);
  const writes = detail ? [] : null;
  const r = runProgram(env, src, [], { input: text(beside(".in")) ?? "", feed: true, unchecked: typeError !== null, writes });
  const cases = programCases({ src, source, text, beside }, r, writes);
  if (r.status !== 0) return { ...fail(`exit status ${r.status}`, [diff("standard error", text(beside(".err")) ?? "", r.stderr, beside(".err"))]), cases };
  return { ...(output(r, text(beside(".out")) ?? "", text(beside(".err")) ?? "", beside) ?? pass(verdict)), cases };
}

// (tests/types.sh also takes the types inferred as annotations)
function types({ env, src, source, text, beside }) {
  const forms = source.split("\n").slice(0, 3).map((l) => /^# forms: (.*)/.exec(l)?.[1]).find(Boolean);
  const r = check(env, src, ["--print", ...(hasOption(source, "starlarkcompat") ? ["--starlarkcompat"] : []),
    `--descriptor_set=${/^# descriptor_set: (.*)/.exec(source)?.[1] ?? "tests/proto/test.binpb"}`,
    ...(forms ? env.list(forms).filter((n) => n.endsWith(".html")).sort().map((n) => `--form=${forms}/${n}`) : [])]);
  const errors = text(beside(".err"));
  const [want, path] = errors !== null ? [errors, beside(".err")] : [text(beside(".ray_it.expected")) ?? "", beside(".ray_it.expected")];
  const got = r.status === 0 ? r.out : r.text;
  const ok = got === want && r.status === (errors !== null ? 1 : 0);
  const cases = errors !== null || r.status !== 0 ? typeErrorCases(errors ?? "", r.text, path) : typeCases(src, source, want, got, path);
  return { cases, ...(ok ? pass(errors !== null ? "the errors expected" : "the types expected") : fail(r.status === 0 ? "other types" : "other errors", [diff(errors !== null ? "errors" : "types", want, got, path)])) };
}

const GO_OPTIONS = (source) => optionsOf(source, DIALECT);

function compiled({ env, src, source, text, beside, detail }) {
  const flags = [...GO_OPTIONS(source), "--descriptor_set=tests/proto/test.binpb"];
  const [out, err] = [text(beside(".out")), text(beside(".err"))];
  const want = { status: err === null ? 0 : 1, stdout: out ?? "", stderr: err ?? "" };
  if (/ \[\d+ times\]$/m.test(want.stderr)) throw new CantTell(DEEP);
  const mayFail = src.startsWith("tests/errors/") || /\/err_[^/]*$/.test(src);
  const { bytes, error } = compile(env, src, [...flags, "--starlarkcompat"]);
  if (error !== null) return fail("it doesn't compile", [diff("the error", null, error)]);
  const writes = detail ? [] : null;
  const got = runProgram(env, src, [...flags, "--starlarkcompat"], { bytes, writes });
  const cases = detail ? [...outputCases(src, source, want.stdout, writes, out === null ? null : beside(".out")), ...errorCases(src, source, want.stderr, got.stderr, err === null ? null : beside(".err"))] : [];
  const diffs = [];
  if (got.stdout !== want.stdout) diffs.push(diff("output", want.stdout, got.stdout, beside(".out")));
  if ((got.status === 0) !== (want.status === 0) || (want.status !== 0 && got.stderr !== want.stderr)) diffs.push(diff("standard error", want.stderr, got.stderr, beside(".err")));
  if (diffs.length) {
    // (the .out file is of a machine whose time is UTC: tests/compile.sh)
    if (/time_basic/.test(src) && new Date(0).getTimezoneOffset() !== 0) throw new CantTell("it needs a computer whose time zone is UTC");
    return { ...fail("other output", diffs), cases };
  }
  if (mayFail && want.status === 0) return { ...fail("it was expected to fail"), cases };
  return { ...pass(mayFail ? "the same traceback" : "the same output"), cases };
}

function compileErrors({ env, src, source, text, beside }) {
  const flags = GO_OPTIONS(source);
  const { error } = compile(env, src, ["--starlarkcompat", ...flags]);
  const want = /^(?:# error: )?(.*)/.exec(source)[1];
  const cases = compileErrorCases(src, want, error);
  const wrong = wrongError(want, error);
  if (wrong) return { ...wrong, cases };
  const theirs = text(beside(".err"));
  if (theirs !== null && theirs.trimEnd() !== error.trimEnd().split("\n").pop()) return fail("another error", [diff("the error", theirs, error, beside(".err"))]);
  return { ...pass("the error expected"), cases };
}

// ---- ON.md (tests/guide.mjs runs this too)

/**
 * Check the examples of a guide's text: each ```raisin block is a program,
 * which must type check and run; a ```text block after it has events for it
 * ("> name : value") and, after each, lines of what `raisin --changes` says
 * it changed (some of them, in order; an event with none changes no relation
 * shown in the block). run(n, program, input): the output of the n-th
 * program (from 1), or an Error thrown saying what is wrong. Returns, for
 * each of these blocks, {kind, body, events, wrong: [{title, want, got}]}.
 */
export function checkGuide(doc, run) {
  const blocks = [];
  let program = null, n = 0;
  for (const [, kind, body] of doc.matchAll(/^```(raisin|text)\n(.*?)^```$/gms)) {
    const block = { kind, body, events: 0, wrong: [] };
    blocks.push(block);
    const lines = (input) => run(n, program, input).split("\n").slice(0, -1);
    try {
      if (kind === "raisin") {
        program = body;
        n++;
        lines("");
        continue;
      }
      if (program === null) continue;
      // Each event is run with those before it: what it adds to the output is its.
      const steps = body.split(/^> /m).slice(1).map((s) => s.trimEnd().split("\n"));
      const shown = new Set(steps.flatMap((s) => s.slice(1)).map((l) => l.split(" ")[0]));
      let input = "";
      let before = lines("").length;
      for (const [event, ...want] of steps) {
        input += event + "\n";
        const out = lines(input);
        const got = out.slice(before).filter((l) => shown.has(l.split(" ")[0]));
        before = out.length;
        block.events++;
        if (got.join("\n") !== want.join("\n")) block.wrong.push({ title: event, want: want.join("\n"), got: got.join("\n") });
      }
    } catch (e) {
      if (e instanceof CantTell) throw e;
      block.wrong.push({ title: "the error", want: null, got: e.message });
    }
  }
  return blocks;
}

function guide({ env, source }) {
  const blocks = checkGuide(source, (n, program, input) => {
    const src = `out/guide/on${n}.ray`;
    const r = runProgram({ ...env, read: (p) => (p === src ? encoder.encode(program) : env.read(p)) }, src, [], { input, feed: true });
    if (r.status !== 0) throw new Error(r.stderr);
    return r.stdout;
  });
  const wrong = blocks.filter((b) => b.wrong.length);
  const said = `${blocks.filter((b) => b.kind === "raisin").length} programs, ${blocks.reduce((k, b) => k + b.events, 0)} events`;
  return { ...(wrong.length ? fail(`${wrong.length} of ${blocks.length} examples: ${said}`, wrong.flatMap((b) => b.wrong)) : pass(said)), blocks };
}

// ---- the tools, from the repository's files

export const TOOL_FLAGS = ["--recursion", "--starlarkcompat"];
/** Compile one of raisin's tools, or its base, in one module: its Wasm, or an Error thrown. */
export function buildTool(env, src) {
  const { bytes, error } = compile(env, src, src === "lib/base.ray" ? [] : TOOL_FLAGS, true);
  if (error !== null) throw new Error(error);
  return bytes;
}
