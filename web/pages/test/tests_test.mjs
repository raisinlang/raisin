// The repository's tests as the pages run them (../tests.js), here in Node:
// each must pass, as it does in test.sh, and must fail when what it tests is
// changed.
//   node web/pages/test/tests_test.mjs [site] [name of a kind, part of a path, or "changed"]...
// ("changed": only the checks that a change to what is tested is noticed.)
// site: web/build.mjs's (its compiler.wasm, typecheck.wasm, raisinhost.wasm).
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { runGo } from "../go_host.js";
import { buildTool, filesOf, runTest, testOf } from "../tests.js";

if (isMainThread) process.chdir(fileURLToPath(new URL("../../..", import.meta.url)));
const site = isMainThread ? process.argv[2] ?? "out/site" : workerData.site;

function environment(edits = {}) {
  const wasm = (name) => new WebAssembly.Module(readFileSync(`${site}/${name}.wasm`));
  if (!globalThis.Go) (0, eval)(readFileSync(`${site}/pages/wasm_exec.js`, "utf8"));
  let go = null;
  const env = {
    read: (path) => (path in edits ? Buffer.from(edits[path]) : existsSync(path) ? new Uint8Array(readFileSync(path)) : null),
    list: (dir) => readdirSync(dir),
    compiler: wasm("compiler"),
    checker: wasm("typecheck"),
    go: (args) => runGo((go ??= wasm("raisinhost")), args, env.read),
  };
  return env;
}

if (isMainThread) {
  const only = process.argv.slice(3);
  const tests = new Map();
  for (const f of ["ON.md", ...readdirSync("tests", { recursive: true }).map((f) => `tests/${f}`).sort()]) {
    const t = testOf(f, existsSync);
    if (t && (!only.length || only.some((o) => t.kind === o || t.src.includes(o)))) tests.set(t.src, t);
  }
  const queue = [...tests.values()];
  const count = {}, bad = [], unknown = [];
  await Promise.all(Array.from({ length: Math.min(availableParallelism(), 8) }, () => new Promise((resolve, reject) => {
    const w = new Worker(fileURLToPath(import.meta.url), { workerData: { site } });
    const next = () => (queue.length ? w.postMessage(queue.shift()) : resolve(w.terminate()));
    w.on("message", ({ test, result }) => {
      count[test.kind] = (count[test.kind] ?? 0) + 1;
      if (result.state === "fail") bad.push([test.src, result]);
      if (result.state === "unknown") unknown.push(`${test.src}: ${result.note}`);
      next();
    });
    w.on("error", reject);
    next();
  })));
  for (const [src, r] of bad) console.log(`${src}: FAILED: ${r.note}`, JSON.stringify(r.diffs).slice(0, 600));
  for (const u of unknown) console.log(u);
  if (!only.length || only.includes("changed")) await changed();
  console.log(`pages' tests: ${bad.length ? `${bad.length} FAILED` : "ok"} (${Object.entries(count).map(([k, n]) => `${n} ${k}`).join(", ")}; ${unknown.length} not run)`);
  process.exitCode = bad.length ? 1 : 0;
} else {
  const env = environment();
  parentPort.on("message", async (test) => parentPort.postMessage({ test, result: await runTest(env, test) }));
}

// What is changed in a pull request is what is tested.
async function changed() {
  const read = (path) => readFileSync(path, "utf8");
  const of = (path) => testOf(path, existsSync);
  assert.equal(of("tests/extensions/coalesce.out").src, "tests/extensions/coalesce.ray");
  assert.equal(of("tests/extensions.sh"), null);
  assert.deepEqual(filesOf(of("tests/extensions/coalesce.ray"), existsSync), ["tests/extensions/coalesce.ray", "tests/extensions/coalesce.out"]);
  // the test's own files, and the guide
  const out = "tests/extensions/coalesce.out";
  const r = await runTest(environment({ [out]: `${read(out)}more\n` }), of(out));
  assert.equal(r.state, "fail");
  assert.deepEqual([r.diffs[0].path, r.diffs[0].got], [out, read(out)]);
  const guide = await runTest(environment({ "ON.md": read("ON.md").replace("qty = 10, status", "qty = 11, status") }), of("ON.md"));
  assert.deepEqual([guide.state, guide.diffs.length], ["fail", 1]);
  // a module that a test loads, in starlark-go
  assert.equal((await runTest(environment({ "compiler/lexer.ray": "def lex(x):\n    return []\n" }), of("tests/lexer_test.ray"))).state, "fail");
  // the compiler, and the type checker: made again from their sources
  const edits = { "lib/prelude.ray": read("lib/prelude.ray").replace("cast: got", "cast: found") };
  assert.notEqual(edits["lib/prelude.ray"], read("lib/prelude.ray"));
  const env = environment(edits);
  env.compiler = new WebAssembly.Module(buildTool(env, "compiler/main.ray"));
  env.checker = new WebAssembly.Module(buildTool(env, "typecheck/main.ray"));
  const cast = await runTest(env, of("tests/extensions/cast_err.ray"));
  assert.equal(cast.state, "fail");
  assert.match(cast.diffs[0].got, /cast: found/);
  assert.equal((await runTest(env, of("tests/extensions/coalesce.ray"))).state, "pass");
  assert.equal((await runTest(env, of("tests/types/cast.ray"))).state, "pass");
}
