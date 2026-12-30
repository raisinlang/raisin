// node tests/hints.mjs — the type checker's hints (typecheck/hints.ray)
// make compiled code faster, never different (compiler/codegen.ray,
// "Hints"). Each program of tests/hints/ is compiled three ways: without
// hints of its own, with the checker's, and with each of the checker's
// changed to another type, which the code then finds wrong whenever it
// tests one. Each must print what starlark-go prints (bin/raisinhost), its
// errors and traceback too, and the checker must have hints for each. And
// lib/hints.ray, the prelude's, is up to date (tools/gen_hints.mjs), and
// run.mjs compiles with hints with --optimize, and only then.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formOptions, hintsPath } from "../host/check.mjs";
import { cachePath, compileFrom } from "../host/wasmcache.mjs";
import { RAISIN } from "./raisin.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(ROOT);
const OUT = "out/hints";
mkdirSync(OUT, { recursive: true });
let bad = 0;
const fail = (msg) => {
  console.log(`FAIL ${msg}`);
  bad++;
};

const fresh = spawnSync("node", ["tools/gen_hints.mjs", "--check"], { encoding: "utf8" });
if (fresh.status !== 0) fail(`lib/hints.ray: ${fresh.stderr.trim()}`);

// each hint changed to another: every test of one fails
const WRONG = { int: "str", str: "dict", dict: "list", list: "struct", struct: "float", float: "int" };
const wrong = (text) => text.replace(/ (\w+)$/gm, (all, h) => ` ${WRONG[h] ?? h}`);

const FLAGS = ["--starlarkcompat"];
const run = (args) => {
  const r = spawnSync(args[0], args.slice(1), { encoding: "utf8" });
  return { out: r.stdout, err: r.stderr, status: r.status };
};

for (const name of readdirSync("tests/hints").filter((f) => f.endsWith(".ray")).sort()) {
  const src = `tests/hints/${name}`;
  const base = join(OUT, name.slice(0, -".ray".length));
  const want = run(["bin/raisinhost", src]);
  const hints = `${base}.hints`;
  run(["node", "host/typecheck.mjs", ...FLAGS, `--hints=${hints}`, src]);
  const text = readFileSync(hints, "utf8");
  if (!text.split("\n").some((l) => l.startsWith("@" + src))) fail(`${src}: the checker has no hints for it`);
  writeFileSync(`${base}.wrong`, wrong(text));
  const sizes = [];
  for (const [how, more] of [["none", []], ["hints", [`--hints=${hints}`]], ["wrong", [`--hints=${base}.wrong`]]]) {
    const wasm = `${base}.${how}.wasm`;
    const bytes = compileFrom(src, [...FLAGS, ...more], (p) => readFileSync(p));
    writeFileSync(wasm, bytes);
    sizes.push(bytes.length);
    const got = run([...RAISIN, wasm]);
    if (got.out !== want.out || got.err !== want.err || (got.status === 0) !== (want.status === 0)) {
      fail(`${src}, compiled with ${how === "none" ? "no hints" : how === "hints" ? "the checker's hints" : "wrong hints"}, isn't as starlark-go:`);
      console.log(`  starlark-go (${want.status}):\n${(want.out + want.err).replace(/^/gm, "    ")}`);
      console.log(`  compiled (${got.status}):\n${(got.out + got.err).replace(/^/gm, "    ")}`);
    }
  }
  if (sizes[1] === sizes[0]) fail(`${src}: its hints changed nothing in its code`);
  if (!bad) console.log(`hints/${name}: ok (${want.out.split("\n").length - 1} lines${want.status ? ", and its error" : ""})`);
}
// run.mjs --optimize --compile: a program without reactive variables
// (checked for its hints only) and one with them (checked anyway), each
// compiled with the hints of the check, into more code than without (the
// exchange with its page, which its `give def book` is checked against)
for (const [src, flags, forms] of [["tests/hints/typed.ray", FLAGS, []], ["examples/exchange/exchange.ray", ["--descriptor_set=examples/exchange/fix.binpb"], ["--forms=examples/exchange"]]]) {
  const sizes = [];
  for (const more of [[], ["--optimize"]]) {
    const r = run([...RAISIN, ...flags, ...forms, ...more, "--compile", src]);
    if (r.status !== 0) fail(`run.mjs ${more.join(" ")} --compile ${src}: exit status ${r.status}: ${r.err.trim()}`);
    // (compiled with its pages too, each a --form=FILE: compiler/ext/files.ray)
    const compiled = [...flags, ...forms.flatMap((f) => formOptions(f.slice("--forms=".length)))];
    const wasm = cachePath(src, more.length ? [...compiled, `--hints=${hintsPath(src, flags)}`] : compiled);
    sizes.push(readFileSync(wasm).length);
  }
  if (!(sizes[1] > sizes[0])) fail(`run.mjs --optimize --compile ${src}: no more code than without (${sizes.join(" vs ")} bytes)`);
  else if (!bad) console.log(`run.mjs --optimize ${src}: ok (${sizes[0]} bytes without, ${sizes[1]} with)`);
}
process.exit(bad ? 1 : 0);
