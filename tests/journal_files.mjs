// journal_files.mjs — what keeps a journal's files (journal/main.ray), on
// tests/disk.mjs's pretend disk: its power is cut at every step of a backup and
// of a restore, and at some steps of what comes after. tests/backup.sh is about
// what they do on a real one.
// node tests/journal_files.mjs
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { finishChange } from "../host/askjournal.mjs";
import { Raisin } from "../host/system.mjs";
import { compileJournal } from "../host/wasmcache.mjs";
import { loadModule } from "../host/wasmhost.mjs";
import { Disk } from "./disk.mjs";

const module = loadModule(compileJournal());
const on = (files) => new Raisin(module, { files });
let seed = 11;
const random = (n) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return Math.floor(seed / 65536) % n;
};
let process = 1;
/** The disk after a program was stopped: by a power cut, or only itself. */
const stopped = (disk) => {
  const next = random(3) ? disk.afterCut(random) : disk.afterKill();
  next.process = ++process; // (another process from here on)
  return next;
};
const WAYS = Number(globalThis.process.env.WAYS ?? 3);
const of = (disk, dir) => Object.fromEntries(Object.entries(disk.tree()).filter(([p, text]) => p.startsWith(`${dir}/`) && text !== null).map(([p, text]) => [p.slice(dir.length + 1), text]));

const release = (n, offset) => JSON.stringify({ number: n, date: "2026-12-25T10:00:00.000Z", start: { segment: 1, offset } });
const JOURNAL = {
  "d/j": "ask : 3\nask : 4\n", "d/j.snapshot": "raisin snapshot 1 1\nstate\n", "d/j.times": "raisin times 1 1\n0 500\n8 600\n", "d/j.history": '{"time":550}\n',
  "d/j.calls": '{"known":"a","at":8}\n{"known":"b","at":16}\n', "d/j.state": 'raisin state 2 {"segment":1,"offset":16}\nx\n',
  "d/j.releases/current": "2\n", "d/j.releases/1/release.json": release(1, 0), "d/j.releases/1/files/f": "f", "d/j.releases/2/release.json": release(2, 8),
  "d/j.releases/2/sent": '{"segment":1,"offset":8,"sent":{}}\n{"segment":1,"offset":16,"sent":{}}\n',
};
const MORE = { ...JOURNAL, "d/j": `${JOURNAL["d/j"]}ask : 5\nask : 6\n`, "d/j.times": `${JOURNAL["d/j.times"]}16 700\n` };
const files = (journal) => Object.fromEntries(Object.entries(journal).map(([p, text]) => [p.slice(2), text]));

/** The journal that the backup in b restores to. */
const restored = (disk, until = null) => {
  const next = new Disk({ ...disk.contents(), "e/none": "" });
  next.process = ++process;
  on(next).call("restore", "e/j", "b", until);
  const out = of(next, "e");
  delete out.none;
  return out;
};

// ---- a backup that was made is whole, and one that is cut short leaves the one before
let cuts = 0;
{
  const first = new Disk(JOURNAL);
  on(first).call("back_up", "d/j", "b");
  assert.deepEqual(restored(first), files(JOURNAL));
  assert.deepEqual(restored(first.afterCut(random)), files(JOURNAL), "a backup that was made isn't on disk");
  assert.equal(restored(first, "1").j, "ask : 3\n");
  assert.equal(restored(first, "1")["j.calls"], '{"known":"a","at":8}\n');
  assert.equal(restored(first, "1")["j.releases/current"], "2\n");
  const backup = Object.fromEntries(Object.entries(first.contents()).filter(([p]) => p.startsWith("b/")));
  const again = () => new Disk({ ...MORE, ...backup });
  const whole = again();
  on(whole).call("back_up", "d/j", "b");
  assert.deepEqual(restored(whole), files(MORE));
  assert(!Object.keys(whole.tree()).some((p) => p.includes(".change") || p.includes("tmp") || p.endsWith("lock")));
  for (let k = 1; k <= whole.asked; k++) {
    for (let way = 0; way < WAYS; way++) {
      let disk = again();
      disk[way % 3 === 2 ? "failAt" : "cutAt"] = k;
      try {
        on(disk).call("back_up", "d/j", "b");
      } catch {}
      disk = stopped(disk);
      const got = restored(disk);
      assert([JOURNAL, MORE].some((j) => isDeepStrictEqual(got, files(j))), `a backup cut at ${k} restores to a mixture: ${JSON.stringify(got)}`);
      on(disk).call("back_up", "d/j", "b");
      assert.deepEqual(restored(disk), files(MORE), `the backup after one cut at ${k}`);
      cuts++;
    }
  }
}

// ---- restoring gives all the files, or none
{
  const made = new Disk(MORE);
  on(made).call("back_up", "d/j", "b");
  const backup = Object.fromEntries(Object.entries(made.contents()).filter(([p]) => p.startsWith("b/")));
  const before = () => new Disk({ ...backup, "e/other": "o" });
  const whole = before();
  on(whole).call("restore", "e/j", "b", null);
  const all = JSON.stringify(of(whole, "e"));
  const none = JSON.stringify({ other: "o" });
  assert.equal(JSON.stringify(of(whole.afterCut(random), "e")), all, "what was restored isn't on disk");
  for (let k = 1; k <= whole.asked; k++) {
    for (let way = 0; way < WAYS; way++) {
      let disk = before();
      disk[way % 3 === 2 ? "failAt" : "cutAt"] = k;
      try {
        on(disk).call("restore", "e/j", "b", null);
      } catch {}
      disk = stopped(disk);
      on(disk).call("finish", "e/j"); // (what starts the program does so)
      const got = JSON.stringify(of(disk, "e"));
      assert([all, none].includes(got), `a restore cut at ${k}: a mixture: ${got}`);
      if (got === none) on(disk).call("restore", "e/j", "b", null);
      assert.equal(JSON.stringify(of(disk, "e")), all, `the restore after one cut at ${k}`);
      cuts++;
    }
  }
}

// ---- a copy to play on: of all events that ever came, in place of an older one
{
  const parts = { "d/j": "c\n", "d/j.2": "b\n", "d/j.releases/events-1-x/1": "a\n", "d/j.releases/current": "1\n", "d/j.releases/1/release.json": "{}", "d/j.play": "old\n", "d/j.play.state": "old", "d/j.play.mode": "play j\n" };
  const disk = new Disk(parts);
  on(disk).call("copy_journal", "d/j", "d/j.play");
  const got = of(disk, "d");
  assert.deepEqual(Object.fromEntries(Object.entries(got).filter(([p]) => p.startsWith("j.play"))), { "j.play": "a\nb\nc\n", "j.play.mode": "play j\n" });
  const snapshot = new Disk({ "d/j": "c\n", "d/j.2": "b\n", "d/j.snapshot": "raisin snapshot 1 1\ns\n" });
  on(snapshot).call("copy_journal", "d/j", "d/j.play");
  assert.deepEqual([of(snapshot, "d")["j.play"], of(snapshot, "d")["j.play.snapshot"]], ["b\nc\n", "raisin snapshot 1 1\ns\n"]);
}
// ---- a program that starts after a restore was cut short isn't given an empty
// journal without a word
{
  const dir = mkdtempSync(join(tmpdir(), "raisin-journal-"));
  try {
    mkdirSync(join(dir, "j.change"));
    writeFileSync(join(dir, "j.change/0"), "half");
    assert.throws(() => finishChange(join(dir, "j")), /cut short, and nothing is there yet/);
    assert(!existsSync(join(dir, "j.change")));
    finishChange(join(dir, "j"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log(`journal files: ok (${cuts} power cuts and failures)`);
