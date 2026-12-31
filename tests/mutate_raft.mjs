// mutate_raft.mjs — does the simulation (tests/raft.ray) find mistakes in cluster/raft.ray?
// Puts one in at a time, each a known way to get Raft wrong, and runs worlds until one
// goes wrong. Not run by test.sh: a mistake that is only found by luck takes minutes.
//
//   node tests/mutate_raft.mjs [--worlds=1500] [--jobs=4] [part of a name...]
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, or) => Number(process.argv.find((x) => x.startsWith(`--${name}=`))?.split("=")[1] ?? or);
const names = process.argv.slice(2).filter((x) => !x.startsWith("--"));
const raft = "cluster/raft.ray", world = "tests/raft.ray";
const MISTAKES = [
  ["a second vote in a term", raft, `r["vote"] in ("", who)`, "True"],
  ["a vote for an older log", raft, `return last_term > mine or last_term == mine and last >= r["last"]`, "return True"],
  ["a read by one that no longer leads", raft, "if n >= round]):", "if True]):"],
  ["a read before the leader's first entry", raft, `    if r["commit"] < r["first"]:\n        return\n    for _`, "    for _"],
  ["half is most", raft, "> len(voters)", ">= len(voters)"],
  ["what the leader hasn't on disk counts", raft, `r["written"] if m == r["me"]`, `r["last"] if m == r["me"]`],
  ["a vote that isn't saved", world, `x["term"], x["vote"] = n, who`, `x["term"] = n`],
  ["two changes of the members at once", raft, `(not ms or ms[len(ms) - 1][0] <= r["commit"])`, "True"],
  ["a change before the leader's first entry counts", raft, `r["commit"] >= r["first"] and (not`, "(not"],
  ["the members stay when the log is cut", raft, `    r["members"] = [x for x in r["members"] if x[0] <= last]\n    _out(`, "    _out("],
  ["the term of what is before isn't looked at", raft, `elif term_of(r, first - 1) != m["at"]:`, "elif term_of(r, first - 1) == -1:"],
  ["another entry of that number stays", raft, `if term_of(r, n) != _in_runs(m["runs"], n):`, "if False:"],
  ["a new leader is silent at first", raft, `    r["due"] = r["now"] + r["silence"] // 5  # (not`, "    # (not"],
  // (In 1,500 worlds this one wasn't found. The leader's first entry goes out with those before it, so it
  // needs a leader that stops in the moment before that is on its own disk, and an older log that then wins.)
  ["entries of an older term count by themselves", raft, `if n > r["commit"] and n >= r["first"]:`, `if n > r["commit"]:`],
];

const run = (dir, first, count) => new Promise((ok) => {
  const p = spawn(join(ROOT, "bin/raisin"), ["--recursion", join(dir, world), "--", String(first), String(count)], { stdio: ["ignore", "ignore", "pipe"] });
  let err = "";
  p.stderr.on("data", (x) => (err += x));
  p.on("close", (code) => ok(code === 0 ? null : err.trim().split("\n").pop()));
});
const left = MISTAKES.map((m, i) => [...m, i]).filter(([name]) => names.length === 0 || names.some((n) => name.includes(n)));
let missed = 0;
await Promise.all(Array.from({ length: arg("jobs", 4) }, async () => {
  for (let m; (m = left.shift()); ) {
    const [name, file, from, to, i] = m;
    const dir = join(ROOT, "out/mutate_raft", String(i));
    for (const f of [raft, world]) {
      const text = readFileSync(join(ROOT, f), "utf8");
      if (f === file && text.split(from).length !== 2) throw new Error(`${name}: not once in ${f}: ${from}`);
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), f === file ? text.replace(from, () => to) : text);
    }
    let found = null;
    for (let at = 1; at <= arg("worlds", 1500) && !found; at += 50) found = await run(dir, at, 50);
    if (!found) missed++;
    console.log(`${name}: ${found ?? "NOT FOUND"}`);
  }
}));
process.exit(missed ? 1 : 0);
