// node tests/settle.mjs — a journal whose program is called (host/called.mjs)
// is on disk, with what is noted as sent, once settle() returns, in that
// order; and if it can't be, the program ends, and the journal is as it was.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, workerData } from "node:worker_threads";

if (isMainThread) {
  process.chdir(fileURLToPath(new URL("..", import.meta.url)));
  // (host/run.mjs is a program of its own in a main thread)
  const w = new Worker(new URL(import.meta.url), { workerData: { role: "test" }, resourceLimits: { stackSizeMb: 256 } });
  w.on("error", (e) => {
    console.log(`settle: FAILED: ${e.stack || e}`);
    process.exitCode = 1;
  });
} else if (workerData.role === "test") {
  const dir = fs.mkdtempSync(join(tmpdir(), "settle"));
  const did = []; // writes and syncs of this thread's, by file
  const nameOf = (fd) => fs.readlinkSync(`/proc/self/fd/${fd}`).split("/").pop();
  let failing = false; // does a sync of the journal fail?
  const { writeSync, fsyncSync } = fs;
  fs.writeSync = (fd, ...rest) => {
    if (fd > 2) did.push(`write ${nameOf(fd)}`);
    return writeSync(fd, ...rest);
  };
  fs.fsyncSync = (fd) => {
    did.push(`sync ${nameOf(fd)}`);
    return fsyncSync(fd);
  };
  syncBuiltinESMExports();
  const { Syncer } = await import("../host/syncer.mjs");
  const { wait } = Syncer.prototype;
  Syncer.prototype.wait = function (fd) {
    did.push(`wait ${nameOf(fd)}`);
    wait.call(this, fd);
    if (failing) throw new Error("no such disk");
  };
  const { start } = await import("../host/called.mjs");

  const same = (what, got, want) => {
    if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
  };
  const prog = join(dir, "double.ray");
  const journal = join(dir, "events");
  fs.writeFileSync(prog, `
amount : 0
double : amount * 2
`);
  const program = start(["--releases", `--journal=${journal}`, prog]);
  if (program.how() !== null) throw new Error(program.converse("", ""));
  const text = () => fs.readFileSync(journal, "utf8");
  const sent = () => {
    try {
      return fs.readFileSync(`${journal}.releases/1/sent`, "utf8").trim().split("\n").map((l) => JSON.parse(l).offset);
    } catch {
      return [];
    }
  };
  const lines = ["amount : 1", "amount : 2"];
  for (const line of lines) {
    program.converse("-", line);
    did.length = 0;
    program.converse("-", '.sent {"double": ["1"]}');
    same("before settling", did, []); // (nothing is noted as sent before its line is on disk)
    same("settled", program.settle(), true);
    // (the first time, the thread may still be starting, and the file `sent` is made)
    same("order", did.filter((d) => /^wait|sent$/.test(d)), ["wait events", ...(line === lines[0] ? ["sync sent"] : []), "write sent", "sync sent"]);
    if (did.indexOf("sync events") > did.indexOf("write sent")) throw new Error(`the journal is synced late: ${did}`);
    did.length = 0;
    same("again", [program.settle(), did.length], [true, 0]);
  }
  same("journal", text(), lines.map((l) => l + "\n").join(""));
  same("sent", sent(), [11, 22]);
  // several lines, before the thread is done with the first
  program.converse("-", "amount : 3\namount : 4\namount : 5");
  same("several", [program.settle(), text().split("\n").length], [true, 6]);

  const kept = text();
  program.converse("-", "amount : 6");
  program.converse("-", '.sent {"double": ["6"]}');
  failing = true;
  same("failed", program.settle(), false);
  same("ended", program.how(), "exit status 3");
  same("cut back", [text(), sent()], [kept, [11, 22]]);
  const why = program.converse("-", "");
  if (!why.includes("no such disk")) throw new Error(`it says: ${why}`);
  fs.rmSync(dir, { recursive: true });
  console.log("settle: ok");
}
