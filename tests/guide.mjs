// Runs the examples of ON.md: each ```raisin block is a program, which must
// type check and run; a ```text block after it has events for it ("> name :
// value") and, after each, lines of what `run.mjs --changes` says it changed
// (some of them, in order; an event with none changes no relation shown in
// the block). web/pages/tests.js's checkGuide does it, as it does on the web
// page of ON.md.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { checkGuide } from "../web/pages/tests.js";
import { RAISIN } from "./raisin.mjs";

mkdirSync("out/guide", { recursive: true });
const blocks = checkGuide(readFileSync("ON.md", "utf8"), (n, program, input) => {
  const file = `out/guide/on${n}.ray`;
  writeFileSync(file, program);
  try {
    return execFileSync(RAISIN[0], [...RAISIN.slice(1), "--changes", file], { input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
  } catch (e) {
    throw new Error(e.stderr);
  }
});
let programs = 0, events = 0, failed = 0;
for (const { kind, events: n, wrong } of blocks) {
  if (kind === "raisin") programs++;
  events += n;
  for (const { title, want, got } of wrong) {
    failed++;
    console.log(`guide out/guide/on${programs}.ray: MISMATCH: ${title}\n--- want\n${want ?? ""}\n--- got\n${got}`);
  }
}
if (!failed) console.log(`guide: ok (${programs} programs, ${events} events)`);
process.exit(failed ? 1 : 0);
