// Runs the examples of ON.md: each ```raisin block is a program, which must
// type check and run; a ```text block after it has events for it ("> name :
// value") and, after each, lines of what `run.mjs --changes` says it changed
// (some of them, in order; an event with none changes no relation shown in
// the block).
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const run = (file, input) =>
  execFileSync("node", ["host/run.mjs", "--changes", file], { input, encoding: "utf8" }).split("\n");

mkdirSync("out/guide", { recursive: true });
let programs = 0;
let events = 0;
let failed = 0;
let file = "";
const fail = (why) => {
  failed++;
  console.log(`guide ${file}: MISMATCH: ${why}`);
};
const doc = readFileSync("ON.md", "utf8");
for (const [, kind, body] of doc.matchAll(/^```(\w+)\n(.*?)^```$/gms)) {
  if (kind === "raisin") {
    file = `out/guide/on${++programs}.ray`;
    writeFileSync(file, body);
    try {
      run(file, "");
    } catch (e) {
      fail(e.stderr);
    }
    continue;
  }
  // Each event is run with those before it: what it adds to the output is its.
  const steps = body.split(/^> /m).slice(1).map((s) => s.trimEnd().split("\n"));
  const shown = new Set(steps.flatMap((s) => s.slice(1)).map((l) => l.split(" ")[0]));
  let input = "";
  let before = run(file, "").length - 1;
  for (const [event, ...want] of steps) {
    input += event + "\n";
    const out = run(file, input).slice(0, -1);
    const got = out.slice(before).filter((l) => shown.has(l.split(" ")[0]));
    before = out.length;
    events++;
    if (got.join("\n") !== want.join("\n")) fail(`${event}\n--- want\n${want.join("\n")}\n--- got\n${got.join("\n")}`);
  }
}
if (!failed) console.log(`guide: ok (${programs} programs, ${events} events)`);
process.exit(failed ? 1 : 0);
