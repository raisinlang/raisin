// node tests/build.mjs: compiles, once, what most parts of ./test.sh run
// (tests/parts.txt): the compiler, the base that programs are compiled
// against, the type checker, and the programs of
// raisin's own that the hosts run (serve/, session/, release/, journal/).
// Each is cached in __wasmcache__/ beside it (host/wasmcache.mjs), so the
// parts that run side by side find them compiled. Without this, on the
// first run after the compiler changed, each part compiles them itself, at
// the same time, and a machine with 16 GB runs out of memory.
import { CHECKER } from "../host/check.mjs";
import { TOOL_FLAGS, compileBase, compileJournal, compileRelease, compileServe, compileSession, compileStar, defaultCompiler } from "../host/wasmcache.mjs";

const steps = [
  ["the compiler", defaultCompiler],
  ["the base of programs", () => ["", "--starlarkcompat"].forEach((f) => compileBase([f]))],
  ["the type checker", () => compileStar(CHECKER, TOOL_FLAGS)],
  ["serve/", compileServe],
  ["session/", compileSession],
  ["release/", compileRelease],
  ["journal/", compileJournal],
];
for (const [what, compile] of steps) {
  const start = Date.now();
  try {
    compile();
  } catch (e) {
    console.log(`build: compiling ${what} failed: ${e.message}`);
    process.exit(1);
  }
  const s = (Date.now() - start) / 1000;
  if (s >= 1) console.log(`build: ${what} compiled (${s.toFixed(0)} s)`);
}
console.log("build: ok");
