// Native programs built by one process that stays (bin/raisin build --quick, host/zig/quick.zig): the programs of
// tests/compile, errors, extensions and frp print what those tests expect, and how long each step took.
//   node tests/quick.mjs [N [FROM]]   every Nth program (1: all), from the FROMth
//   node tests/quick.mjs N --v8       the same by V8, in such a process too: only the times
//   node tests/quick.mjs 1 --fresh=K  all, and every Kth built again by a Zig that starts anew too, which must print the same: Zig's
//                                     incremental compilation (0.17.1) is young. Before a release, say (tests/native.sh 1 does it).
//   node tests/quick.mjs ... --jobs=J     J processes that build at once, each with Zigs of its own (default: as many as there are
//                                     processors); each program is built and run by one of them, so the times are of one at a time
// Not here: programs that must not compile, those that need other options of the checker, and the warnings that it prints.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { createInterface } from "node:readline";

process.chdir(new URL("..", import.meta.url).pathname);
process.env.TZ = "UTC";
mkdirSync("out", { recursive: true }); // (some write there)
const v8 = process.argv.includes("--v8");
const [every = 1, from = 0] = process.argv.slice(2).filter((x) => !x.startsWith("--")).map(Number);
const fresh = Number(process.argv.find((x) => x.startsWith("--fresh="))?.slice("--fresh=".length) ?? 0);
const all = ["compile", "errors", "extensions", "frp"].flatMap((d) => readdirSync(`tests/${d}`).filter((f) => f.endsWith(".ray")).map((f) => `tests/${d}/${f}`));
const jobs = Math.max(1, Number(process.argv.find((x) => x.startsWith("--jobs="))?.slice("--jobs=".length) ?? availableParallelism()));
const builder = () => {
  const child = spawn("bin/raisin", ["build", "--quick"], { stdio: ["pipe", "pipe", "inherit"] });
  return { child, answers: createInterface({ input: child.stdout })[Symbol.asyncIterator]() };
};
const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : "");

// As tests/compile_one.sh: a line that comes over a thousand times in a row, once, and how often.
function short(text) {
  if (text.length <= 100000) return text;
  const lines = [];
  for (const l of text.trimEnd().split("\n")) lines.at(-1)?.[0] === l ? lines.at(-1)[1]++ : lines.push([l, 1]);
  return lines.map(([l, n]) => (n < 1000 ? l : `${l} [${n} times]`)).join("\n") + "\n";
}

// Builds it (as an edit of the last one, or anew) and runs it: {wrong} or what it printed {got}, and how long each step took.
async function built({ child, answers }, file, flags, plain, text, anew) {
  child.stdin.write(JSON.stringify({ file, flags, check: !plain, v8, fresh: anew }) + "\n");
  const { value, done } = await answers.next();
  if (done) throw new Error("raisin build --quick ended");
  const { error, made, out, copy, ...took } = JSON.parse(value);
  if (error || v8) return { wrong: error, took };
  const began = performance.now();
  const args = file.startsWith("tests/frp/") || /^# option:changes/m.test(text) ? ["--changes"] : [];
  const got = await ran(made, args, read(file.slice(0, -4) + ".in"));
  took.run = performance.now() - began;
  return { got, took };
}

// What the program at made printed, as spawnSync says it, without waiting here meanwhile (the other builders go on).
function ran(made, args, input) {
  return new Promise((resolve) => {
    const p = spawn(made, args, { stdio: ["pipe", "pipe", "pipe"], timeout: 60000 });
    const out = [], err = [];
    let size = 0;
    const keep = (to) => (b) => {
      if ((size += b.length) <= 1 << 28) to.push(b);
    };
    p.stdout.on("data", keep(out));
    p.stderr.on("data", keep(err));
    p.stdin.on("error", () => {});
    p.stdin.end(input);
    p.on("close", (status, signal) => resolve({ status, signal, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
  });
}

const times = {};
let ok = 0, failed = 0, n = 0;
const files = all.filter((_, i) => i % every === from);

// Builds the next of files that is left and checks what it prints, until none is left.
async function work(b) {
  while (files.length > 0) {
    const file = files.shift();
    const text = read(file), base = file.slice(0, -4), plain = /^tests\/(compile|errors)\//.test(file);
    if (!plain && /^# (error: |typecheck: |option:unchecked|option:forms)/m.test(text)) continue;
    const flags = ["globalreassign", "recursion", ...(plain ? [] : ["starlarkcompat"])].filter((o) => new RegExp(`^# option:${o}`, "m").test(text)).map((o) => "--" + o);
    if (plain) flags.push("--starlarkcompat", "--descriptor_set=tests/proto/test.binpb");
    for (const m of text.matchAll(/^# option:descriptor_set=(.*)$/gm)) flags.push("--descriptor_set=" + m[1]);
    let { wrong, got, took } = await built(b, file, flags, plain, text, false);
    if (got && fresh && n++ % fresh === 0) {
      const again = await built(b, file, flags, plain, text, true);
      if (again.wrong) wrong = `built anew: ${again.wrong}`;
      else if (again.got.status !== got.status || again.got.stdout !== got.stdout || again.got.stderr !== got.stderr) wrong = "built anew, it prints another thing";
    }
    if (!wrong && got) {
      const want = plain ? existsSync(base + ".err") : Number(/^# status: (.*)$/m.exec(text)?.[1] ?? 0);
      if ((plain ? got.status !== 0 : got.status) !== want) wrong = `exit status ${got.status}\n${got.stderr}`;
      else if (got.stdout !== read(base + ".out")) wrong = "other output";
      else if (short(got.stderr) !== read(base + ".err") && !read(base + ".err").includes(": warning: ")) wrong = got.stderr;
    }
    if (wrong) failed++, console.log(`${base}: FAILED\n    ${wrong.slice(0, 1000).replaceAll("\n", "\n    ")}`);
    else {
      ok++;
      took.all = Object.values(took).reduce((x, y) => x + y);
      for (const k in took) ((times[plain ? "plain" : "reactive or checked"] ??= {})[k] ??= []).push(took[k]);
    }
    if (b.first) {
      // (the others start once the first built one: what all programs are linked with is compiled and kept then)
      b.first();
      b.first = null;
    }
  }
}

const builders = [builder()];
const began = performance.now();
const working = [];
builders[0].first = () => {
  for (let i = 1; i < jobs; i++) builders.push(builder()), working.push(work(builders[i]));
};
working.push(work(builders[0]));
await working[0]; // (by then the others were started)
await Promise.all(working);
for (const b of builders) b.child.stdin.end();
for (const kind in times)
  console.log(`quick: ${kind}, ms a program (mean, median, most): ` + Object.entries(times[kind]).map(([k, ts]) => {
    ts = ts.slice(1).sort((x, y) => x - y); // (not the first, with which Zig starts)
    return ts.length === 0 ? "" : `${k} ${(ts.reduce((x, y) => x + y) / ts.length).toFixed(0)}, ${ts[ts.length >> 1].toFixed(0)}, ${ts.at(-1).toFixed(0)}`;
  }).join("; "));
console.log(`quick: ${ok} programs ok${failed ? `, ${failed} FAILED` : ""}, in ${((performance.now() - began) / 1000).toFixed(0)} s by ${builders.length}`);
process.exit(failed || !ok ? 1 : 0);
