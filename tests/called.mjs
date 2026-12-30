// node tests/called.mjs — a program with reactive variables whose host
// calls it, line by line, does what one that asks for its lines does.
//
// The host is given a function to call (wasmhost.mjs's opts.keep) once the
// top level has run. Each scenario of tests/frp/ is run so, with one call
// for each line of its input, and must print its .out and .err, as
// tests/frp.sh has it do with bin/raisin.
//
// And once more, given values in place of their text (opts.told), each
// written here as its text; tests/called_reader.ray, another module, reads
// each too. tests/called_values.ray has values of every kind (its .out is
// what bin/raisin prints when each is compared, and written, by its text).
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileStar } from "../tools/wasmcache.mjs";
import { changes, hostLines } from "../host/changes.mjs";
import { Values, loadModule, runModule } from "../host/wasmhost.mjs";

process.chdir(join(dirname(fileURLToPath(import.meta.url)), ".."));
const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");

const values = new Values();
let said = ""; // called_reader.ray's output
let text = null; // its function
let number = ""; // of the value that it is to read
const reader = loadModule(compileStar("tests/called_reader.ray", ["--test"]));
runModule(reader, {
  stdout: (b) => (said += Buffer.from(b).toString()),
  stderr: (t) => (said += t),
  readFile: () => Buffer.from(number),
  entry: (f) => (text = f),
  values,
});

/** The program's standard output and error, run on input. */
function run(module, input, told) {
  let out = Buffer.alloc(0);
  let err = "";
  let due = []; // what read_line gives
  let call = null;
  const printed = changes((b) => (out = Buffer.concat([out, b])));
  let status = runModule(module, {
    stdout: printed.stdout,
    stderr: (t) => (err += t),
    host: hostLines((line) => {
      const at = line.indexOf("\0");
      if (at < 0) return printed.line(line);
      number = line.slice(at + 1);
      said = "";
      text();
      printed.line(line.slice(0, at) + said.slice(0, -1));
      given++;
    }),
    told,
    readLine: (before) => (before === 0 && due.length ? Buffer.from(due.shift()) : null),
    keep: (f) => (call = f),
  });
  if (!call) return null; // (it has no reactive variables)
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
let given = 0; // values
for (const path of ["tests/called_values.ray", ...readdirSync("tests/frp").filter((f) => f.endsWith(".ray")).sort().map((f) => `tests/frp/${f}`)]) {
  if (read(path).startsWith("# error: ")) continue; // (it doesn't compile)
  const base = path.slice(0, -".ray".length);
  const module = loadModule(compileStar(path));
  if (!Values.shared(module, reader)) throw new Error(`${path} has other types of values than another program`);
  for (const told of [null, values]) {
    const got = run(module, read(`${base}.in`), told);
    if (!got) break;
    if (told) programs++;
    calls += got.calls;
    for (const [what, want] of [["out", read(`${base}.out`)], ["err", read(`${base}.err`)], ["status", 0]]) {
      if (got[what] === want) continue;
      fail = 1;
      console.log(`called: ${path}${told ? ", its values given" : ""}: ${what} differs\n--- want\n${want}\n--- got\n${got[what]}`);
    }
  }
}
if (programs === 0 || given === 0) fail = 1;
console.log(`called: ${fail ? "FAILED" : "ok"} (${programs} programs, ${calls} calls, ${given} values given)`);
process.exit(fail);
