// Programs compiled against a base (compiler/link.ray) do what they do when
// compiled whole: the same output, errors, tracebacks and exit status. All of
// tests/compile/, a sample of tests/errors/ and tests/extensions/ (--all: all of them).
//   node tests/base.mjs [--all[=I/N]]  (I/N: only every Nth, from the Ith on)
import { readdirSync, readFileSync } from "node:fs";
import { loadModule, runModule } from "../host/wasmhost.mjs";
import { compileBase, defaultCompiler } from "../tools/wasmcache.mjs";

const all = process.argv.find((a) => a.startsWith("--all"));
const [from, step] = (all?.slice("--all=".length) || "1/1").split("/").map(Number);
const compiler = loadModule(defaultCompiler());
const names = (base) => new Uint8Array(WebAssembly.Module.customSections(base, "raisin.names")[0]);
const NAMES = "%names";

function run(module, opts) {
  const text = new TextDecoder();
  const r = { status: 0, out: "", err: "" };
  r.status = runModule(module, { stdout: (b) => (r.out += text.decode(b, { stream: true })), stderr: (t) => (r.err += t), ...opts });
  return r;
}

function compile(args, base) {
  let wasm = null;
  const r = run(compiler, {
    progArgs: [...(base ? [`--base=${NAMES}`] : []), ...args, "%out"],
    readFile: (p) => (p === NAMES ? names(base) : readFileSync(p)),
    writeFile: (p, data) => (wasm = data.slice()),
  });
  // (of a compile error, the message only: the compiler's own frames differ)
  return r.status !== 0 ? r.err.trim().split("\n").at(-1) : run(loadModule(wasm), { base });
}

let failed = 0;
let n = 0;
for (const [dir, flags, every] of [["compile", ["--starlarkcompat"], 1], ["errors", ["--starlarkcompat"], 12], ["extensions", [], 12]]) {
  const base = loadModule(compileBase(flags));
  const files = readdirSync(`tests/${dir}`).filter((f) => f.endsWith(".ray")).sort();
  for (const f of files.filter((_, i) => (all ? i % step === from - 1 : i % every === 0))) {
    const path = `tests/${dir}/${f}`;
    const src = readFileSync(path, "utf8");
    const args = [...flags, "--descriptor_set=tests/proto/test.binpb",
      ...["globalreassign", "recursion"].filter((o) => src.includes(`# option:${o}`)).map((o) => `--${o}`), path];
    const [whole, based] = [compile(args, null), compile(args, base)].map((r) => JSON.stringify(r, null, 1));
    n++;
    if (whole === based) continue;
    failed++;
    console.log(`base: ${path} differs: compiled whole\n${whole}\nand against a base\n${based}`);
  }
}
console.log(failed ? `base: ${failed} of ${n} programs FAILED` : `base: ok (${n} programs)`);
process.exit(failed ? 1 : 0);
