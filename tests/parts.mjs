// node tests/parts.mjs [-j N] [--list] [NAME...]: runs the parts of
// ./test.sh that tests/parts.txt lists, several at a time, and says at the
// end which failed and how long each took. ./test.sh builds the hosts and
// runs this with its own arguments.
//
//   NAME...   only these parts (and the parts they need: "after:"), else all
//   -j N      N parts at a time (default: the number of cores)
//   --list    the parts, when they run and how long each took last time
//
// Each part's output (stdout and stderr) goes to out/parts/NAME.txt, and is
// printed when the part ends, so the outputs of parts that run at the same
// time don't mix. How long each took is kept in out/parts/times.json; the
// parts that took longest last time start first, since the slowest bounds
// the whole.
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const LIST = join(ROOT, "tests/parts.txt");
const DIR = join(ROOT, "out/parts");
const TIMES = join(DIR, "times.json");
const WHEN = ["first", "together", "alone", "last"]; // the order of the stages; "after:X" is "together"
const USAGE = "usage: node tests/parts.mjs [-j N] [--list] [NAME...]\n";

function fail(message) {
  process.stderr.write(message);
  process.exit(2);
}

// ---- tests/parts.txt: NAME WHEN COMMAND, one to a line

function readParts() {
  const parts = new Map();
  readFileSync(LIST, "utf8").split("\n").forEach((line, i) => {
    if (/^\s*(#|$)/.test(line)) return;
    const m = /^(\S+)\s+(\S+)\s+(.+)$/.exec(line.trim());
    const where = `tests/parts.txt:${i + 1}`;
    if (!m) fail(`${where}: not NAME WHEN COMMAND\n`);
    const [, name, when, command] = m;
    const after = when.startsWith("after:") ? when.slice("after:".length).split(",") : [];
    if (!after.length && !WHEN.includes(when)) fail(`${where}: ${when} isn't first, together, after:PART, alone or last\n`);
    if (parts.has(name)) fail(`${where}: a second part ${name}\n`);
    parts.set(name, { name, stage: after.length ? "together" : when, after, command, where });
  });
  for (const p of parts.values()) {
    for (const a of p.after) {
      if (!parts.has(a)) fail(`${p.where}: no part ${a}\n`);
      if (parts.get(a).stage !== "together") fail(`${p.where}: ${a} doesn't run together with the others\n`);
    }
  }
  return parts;
}

// ---- the arguments

const parts = readParts();
let jobs = availableParallelism();
let list = false;
const names = [];
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "-j" || a === "--jobs") jobs = Number(args[++i]);
  else if (/^-j\d+$/.test(a)) jobs = Number(a.slice(2));
  else if (a.startsWith("--jobs=")) jobs = Number(a.slice("--jobs=".length));
  else if (a === "--list") list = true;
  else if (a === "-h" || a === "--help") { process.stdout.write(USAGE); process.exit(0); }
  else if (a.startsWith("-")) fail(USAGE);
  else if (!parts.has(a)) fail(`tests/parts.mjs: no part ${a} (node tests/parts.mjs --list)\n`);
  else names.push(a);
}
if (!(Number.isInteger(jobs) && jobs >= 1)) fail(USAGE);

let times = {};
try {
  times = JSON.parse(readFileSync(TIMES, "utf8"));
} catch {}
const secs = (s) => `${s < 10 ? s.toFixed(1) : s.toFixed(0)} s`;

if (list) {
  for (const p of parts.values()) {
    const when = p.after.length ? `after:${p.after.join(",")}` : p.stage;
    process.stdout.write(`${p.name.padEnd(22)} ${when.padEnd(14)} ${p.name in times ? secs(times[p.name]) : ""}\n`);
  }
  process.exit(0);
}

// The parts to run: those named, the ones they need, and the first ones
// (which make what the others need).
const chosen = new Set();
const choose = (name) => {
  if (chosen.has(name)) return;
  chosen.add(name);
  parts.get(name).after.forEach(choose);
};
if (names.length) {
  names.forEach(choose);
  for (const p of parts.values()) if (p.stage === "first") chosen.add(p.name);
} else {
  for (const name of parts.keys()) chosen.add(name);
}
const stage = (s) => [...parts.values()].filter((p) => chosen.has(p.name) && p.stage === s);

// ---- running a part

mkdirSync(DIR, { recursive: true });
const results = new Map(); // name -> { status: "ok" | "FAILED" | "not run", seconds, why }
const running = new Set(); // their processes

function runPart(p) {
  const log = join(DIR, `${p.name}.txt`);
  const fd = openSync(log, "w");
  const start = process.hrtime.bigint();
  return new Promise((done) => {
    // its own process group, so that what it leaves running can be stopped
    const child = spawn("sh", ["-c", p.command], { cwd: ROOT, detached: true, stdio: ["ignore", fd, fd] });
    running.add(child);
    let ended = false;
    const end = (code, signal) => {
      if (ended) return; // ("error", then "exit")
      ended = true;
      running.delete(child);
      closeSync(fd);
      try { process.kill(-child.pid, "SIGTERM"); } catch {} // (servers a part didn't stop)
      const seconds = Number(process.hrtime.bigint() - start) / 1e9;
      const ok = code === 0;
      const result = { status: ok ? "ok" : "FAILED", seconds, why: ok ? "" : signal ? `killed by ${signal}` : `exit status ${code}` };
      results.set(p.name, result);
      times[p.name] = seconds;
      const output = readFileSync(log, "utf8");
      process.stdout.write(`=== ${p.name}: ${result.status}${result.why ? ` (${result.why})` : ""}, ${secs(seconds)}\n${output}${output && !output.endsWith("\n") ? "\n" : ""}`);
      done(result);
    };
    child.on("exit", end);
    child.on("error", (e) => { process.stdout.write(`=== ${p.name}: ${e.message}\n`); end(127, null); });
  });
}

const notRun = (p, why) => {
  results.set(p.name, { status: "not run", seconds: 0, why });
  process.stdout.write(`=== ${p.name}: not run (${why})\n`);
};

// One at a time, in order.
async function inTurn(list) {
  for (const p of list) await runPart(p);
}

// jobs at a time; a part with after: once those have passed. First the
// parts that took longest last time, with the parts that wait for them
// (new ones before the rest).
async function together(list) {
  const longest = new Map(); // name -> its time and the longest of those that wait for it
  const chain = (p) => {
    if (!longest.has(p.name)) {
      const after = list.filter((q) => q.after.includes(p.name)).map(chain);
      longest.set(p.name, (times[p.name] ?? Infinity) + Math.max(0, ...after));
    }
    return longest.get(p.name);
  };
  const waiting = [...list].sort((a, b) => (chain(a) === chain(b) ? 0 : chain(a) > chain(b) ? -1 : 1));
  let active = 0;
  await new Promise((allDone) => {
    const next = () => {
      for (let i = 0; i < waiting.length; ) {
        const p = waiting[i];
        const failed = p.after.filter((a) => results.has(a) && results.get(a).status !== "ok");
        if (failed.length) {
          waiting.splice(i, 1);
          notRun(p, `${failed.join(", ")} failed`);
        } else i++;
      }
      while (active < jobs) {
        const i = waiting.findIndex((p) => p.after.every((a) => results.get(a)?.status === "ok"));
        if (i < 0) break;
        const [p] = waiting.splice(i, 1);
        active++;
        runPart(p).then(() => { active--; next(); });
      }
      if (active === 0) {
        for (const p of waiting.splice(0)) notRun(p, `waits for ${p.after.join(", ")}, which didn't run`);
        allDone();
      }
    };
    next();
  });
}

// What the parts run with bin/raisin is done by one that stays, whose compiler and type checker are
// loaded and warm (bin/raisin stay, host/zig/stay.zig), unless RAISIN_STAY says otherwise ("": by none).
let stopStaying = () => {};
function stay() {
  if (process.env.RAISIN_STAY !== undefined || process.platform !== "linux") return;
  const dir = mkdtempSync(join(tmpdir(), "stay."));
  process.env.RAISIN_STAY = join(dir, "socket");
  const child = spawn("bin/raisin", ["stay", process.env.RAISIN_STAY], { cwd: ROOT, stdio: ["ignore", "inherit", "inherit"] });
  child.on("exit", (code) => code !== null && process.stdout.write(`=== bin/raisin stay ended (exit status ${code}): from here on, each command starts cold\n`));
  stopStaying = () => {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  };
}

const stopAll = (signal) => {
  stopStaying();
  for (const child of running) try { process.kill(-child.pid, signal); } catch {}
  process.exit(130);
};
process.on("SIGINT", () => stopAll("SIGINT"));
process.on("SIGTERM", () => stopAll("SIGTERM"));

// ---- the run

const wall = process.hrtime.bigint();
await inTurn(stage("first"));
const broken = stage("first").filter((p) => results.get(p.name).status !== "ok");
if (broken.length) {
  for (const s of ["together", "alone", "last"]) for (const p of stage(s)) notRun(p, `${broken[0].name} failed`);
} else {
  stay();
  await together(stage("together"));
  await inTurn(stage("alone"));
  await inTurn(stage("last"));
}
stopStaying();
const wallSeconds = Number(process.hrtime.bigint() - wall) / 1e9;
writeFileSync(TIMES, JSON.stringify(Object.fromEntries(Object.entries(times).filter(([name]) => parts.has(name))), null, 1) + "\n");

// ---- what came of it

const all = [...results.entries()].map(([name, r]) => ({ name, ...r }));
process.stdout.write(`\n=== times (${jobs} at a time; ${secs(wallSeconds)} in all, ${secs(all.reduce((n, r) => n + r.seconds, 0))} one after another)\n`);
for (const r of [...all].sort((a, b) => b.seconds - a.seconds)) {
  if (r.status === "not run") continue;
  process.stdout.write(`${secs(r.seconds).padStart(8)}  ${r.name}${r.status === "ok" ? "" : `  ${r.status}`}\n`);
}
const bad = all.filter((r) => r.status !== "ok");
if (bad.length) {
  process.stdout.write(`\n=== ${bad.length} of ${all.length} parts failed or didn't run:\n`);
  for (const r of bad) process.stdout.write(`  ${r.name}: ${r.status === "FAILED" ? `out/parts/${r.name}.txt` : r.why}\n`);
} else {
  process.stdout.write(`\n=== all ${all.length} parts ok\n`);
}
process.exit(bad.length ? 1 : 0);
