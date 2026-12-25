// node tests/called.mjs — a program with reactive variables whose host
// calls it, line by line, does what one that asks for its lines does.
//
// The host is given a function to call (wasmhost.mjs's opts.keep) once the
// top level has run. Each scenario of tests/frp/ is run so, with one call
// for each line of its input, and must print its .out and .err, as
// tests/frp.sh has it do with host/run.mjs.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileStar } from "../host/wasmcache.mjs";
import { changes, hostLines } from "../host/changes.mjs";
import { callable, loadModule, runModule } from "../host/wasmhost.mjs";

process.chdir(join(dirname(fileURLToPath(import.meta.url)), ".."));
const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");

/** The program's standard output and error, run on input. */
function run(module, input) {
  let out = Buffer.alloc(0);
  let err = "";
  let due = []; // what read_line gives
  let call = null;
  const printed = changes((b) => (out = Buffer.concat([out, b])));
  let status = runModule(module, {
    stdout: printed.stdout,
    stderr: (t) => (err += t),
    host: hostLines(printed.line),
    readLine: (before) => (before === 0 && due.length ? Buffer.from(due.shift()) : null),
    keep: (f) => (call = f),
  });
  let calls = 0;
  for (const line of ["\0changes", ...input.split("\n").slice(0, input.endsWith("\n") ? -1 : undefined)]) {
    if (status !== 0) break;
    due = [line];
    status = call();
    calls++;
    if (due.length) err += "a line was left\n";
  }
  return { out: out.toString(), err, status, calls };
}

let fail = 0;
let programs = 0;
let calls = 0;
for (const file of readdirSync("tests/frp").sort()) {
  if (!file.endsWith(".ray")) continue;
  const path = `tests/frp/${file}`;
  if (read(path).startsWith("# error: ")) continue; // (it doesn't compile)
  const base = path.slice(0, -".ray".length);
  const module = loadModule(compileStar(path));
  if (!callable(module)) continue; // (it has no reactive variables)
  const got = run(module, read(`${base}.in`));
  programs++;
  calls += got.calls;
  for (const [what, want] of [["out", read(`${base}.out`)], ["err", read(`${base}.err`)], ["status", 0]]) {
    if (got[what] === want) continue;
    fail = 1;
    console.log(`called/${file}: ${what} differs\n--- want\n${want}\n--- got\n${got[what]}`);
  }
}
if (programs === 0) fail = 1;
console.log(`called: ${fail ? "FAILED" : "ok"} (${programs} programs, ${calls} calls)`);
process.exit(fail);
