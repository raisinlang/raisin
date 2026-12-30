// files.mjs — system/files.ray: that a change of several files is made whole
// or not at all, and that what a log says is on disk is there, wherever the
// power is cut, or a step fails (on tests/disk.mjs's pretend disk); and that
// the real disk (host/zig/disk.zig) answers as the pretend one does.
// node tests/files.mjs
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Programs, Raisin } from "../host/system.mjs";
import { SYSTEM_FLAGS, compileStar } from "../tools/wasmcache.mjs";
import { loadModule } from "../host/wasmhost.mjs";
import { Disk } from "./disk.mjs";

const module = loadModule(compileStar(new URL("files/main.ray", import.meta.url).pathname, SYSTEM_FLAGS));
const rotate = loadModule(compileStar(new URL("files/rotate.ray", import.meta.url).pathname, []));
const on = (files) => {
  const programs = new Programs({ named: (name) => (name === "rotate" ? rotate : null) });
  return new Raisin(module, { files, answer: (q, arg) => programs.answer(q, arg) ?? null });
};
let seed = 7;
const random = (n) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return Math.floor(seed / 65536) % n;
};

/** The disk after a program was stopped: by a power cut, or only itself. */
const stopped = (disk) => (random(3) ? disk.afterCut(random) : disk.afterKill());
const WAYS = Number(process.env.WAYS ?? 12); // how often each cut is tried

// ---- changes: path -> text before, the steps, and what is there after
const BEFORE = { "d/j": "a\nb\n", "d/j.snapshot": "old", "d/j.1": "1\n", "d/j.releases/1/state": "s1", "d/j.releases/1/files/x": "x", "d/j.releases/current": "1", "d/other": "o" };
const CHANGES = [
  ["a snapshot", [["put", ".snapshot", "new"], ["drop", ".1"]], { "d/j.snapshot": "new", "d/j.1": undefined }],
  ["a rotation", [["move", "", ".2"], ["put", "", ""]], { "d/j.2": "a\nb\n", "d/j": "" }],
  ["a release", [["put", ".releases/2/release.json", "{}"], ["copy", ".releases/2/start", "d/j.snapshot"], ["put", ".releases/current", "2"], ["drop", ".releases/1"]],
    { "d/j.releases/2/release.json": "{}", "d/j.releases/2/start": "old", "d/j.releases/current": "2", "d/j.releases/2": null, "d/j.releases/1": undefined, "d/j.releases/1/state": undefined, "d/j.releases/1/files": undefined, "d/j.releases/1/files/x": undefined }],
  ["a switch", [["move", "", ".releases/events/1/2"], ["move", ".1", ".releases/events/1/1"], ["put", "", ""], ["put", ".snapshot", "s"], ["drop", ".none"]],
    { "d/j.releases/events": null, "d/j.releases/events/1": null, "d/j.releases/events/1/2": "a\nb\n", "d/j.releases/events/1/1": "1\n", "d/j.1": undefined, "d/j": "", "d/j.snapshot": "s" }],
  ["a cycle", [["move", "", ".snapshot"], ["move", ".snapshot", ".1"], ["move", ".1", ""]], { "d/j.snapshot": "a\nb\n", "d/j.1": "old", "d/j": "1\n" }],
];
let cuts = 0;
for (const [name, steps, differs] of CHANGES) {
  const before = new Disk(BEFORE).tree();
  const after = Object.fromEntries(Object.entries({ ...before, ...differs }).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)));
  const whole = new Disk(BEFORE);
  on(whole).call("change", "d/j", steps);
  assert.deepEqual(whole.tree(), after, name);
  assert.deepEqual(whole.afterCut(random).tree(), after, `${name}: once made, it is on disk`);
  for (let k = 1; k <= whole.asked; k++) {
    for (let way = 0; way < WAYS; way++) {
      let disk = new Disk(BEFORE);
      disk.cutAt = k;
      assert.throws(() => on(disk).call("change", "d/j", steps));
      disk = stopped(disk);
      for (let more = random(4); more > 0; more--) { // (while it is finished, too)
        disk[random(4) ? "cutAt" : "failAt"] = 1 + random(20);
        try {
          on(disk).call("finish", "d/j");
        } catch {}
        disk = stopped(disk);
      }
      on(disk).call("finish", "d/j");
      const got = JSON.stringify(disk.tree());
      assert(got === JSON.stringify(before) || got === JSON.stringify(after), `${name}, cut at ${k}: a mixture: ${got}`);
      disk = disk.afterCut(random);
      on(disk).call("finish", "d/j"); // (a directory that was removed may be back, without a plan)
      assert.equal(JSON.stringify(disk.tree()), got, `${name}, cut at ${k}: finished, but not on disk`);
      cuts++;
    }
    // ... and a step that fails: said so, and finished or taken back later
    const disk = new Disk(BEFORE);
    disk.failAt = k;
    assert.throws(() => on(disk).call("change", "d/j", steps), /no space left/, `${name}, step ${k} fails`);
    on(disk).call("finish", "d/j");
    const got = JSON.stringify(disk.tree());
    assert(got === JSON.stringify(before) || got === JSON.stringify(after), `${name}, step ${k} fails: a mixture: ${got}`);
  }
}
console.log(`files: ${CHANGES.length} changes, whole or not at all after ${cuts} power cuts`);

// ---- the same said by reactive variables (system/wanted.ray): the files of
// tests/files/rotate.ray, an event at a time
const EVENTS = [
  'found : struct(part = 1, name = ".1")', 'found : struct(part = 2, name = "")', "rotated : struct(part = 3)", 'snapshot : struct(through = 2, state = "s2")',
  'released : struct(number = 1, record = "{}")', "rotated : struct(part = 4)", 'released : struct(number = 2, record = "[]")', 'snapshot : struct(through = 3, state = "s3")',
];
const START = { "d/j": "c\n", "d/j.1": "a\nb\n" };
const reactive = (disk) => {
  const program = on(disk);
  return { event: (e) => program.call("tell", "d/j", e) };
};
const trees = []; // after each event
const ends = []; // and how many questions that took so far
{
  const disk = new Disk(START);
  const program = reactive(disk);
  for (const e of EVENTS) {
    program.event(e);
    trees.push(JSON.stringify(disk.tree()));
    ends.push(disk.asked);
  }
  assert.deepEqual(disk.tree(), {
    d: null, "d/j": "", "d/j.releases": null, "d/j.releases/1": null, "d/j.releases/1/release.json": "{}", "d/j.releases/1/start": "s2",
    "d/j.releases/2": null, "d/j.releases/2/release.json": "[]", "d/j.releases/2/start": "s2", "d/j.releases/current": "2\n", "d/j.snapshot": "s3",
  });
  assert.equal(trees[0], trees[1]); // (what was there is left alone)
  assert.equal(JSON.parse(trees[2])["d/j.2"], "c\n");
}
cuts = 0;
for (let k = 1; k <= ends.at(-1); k++) {
  for (let way = 0; way < WAYS / 4; way++) {
    let disk = new Disk(START);
    const program = reactive(disk);
    disk[way % 3 ? "cutAt" : "failAt"] = k;
    const i = ends.findIndex((end) => end >= k);
    for (const e of EVENTS.slice(0, i)) program.event(e);
    assert.throws(() => program.event(EVENTS[i]));
    assert.throws(() => program.event(EVENTS[i + 1] ?? EVENTS[0]), "a program that is ahead of the disk goes on");
    disk = stopped(disk);
    on(disk).call("finish", "d/j");
    assert([trees[i - 1], trees[i]].includes(JSON.stringify(disk.tree())), `${EVENTS[i]}, cut at ${k}: a mixture`);
    cuts++;
  }
}
assert.throws(() => {
  const program = reactive(new Disk(START));
  program.event('found : struct(part = 1, name = "")');
  program.event('found : struct(part = 2, name = "")');
}, /are both the file ""/);
console.log(`files: ${EVENTS.length} events, each whole or not at all on disk after ${cuts} power cuts and failures`);

// ---- logs: a line that sync returned for is there, and none that wasn't added
cuts = 0;
for (let round = 0; round < 600; round++) {
  let disk = new Disk(round % 3 ? { "d/j": "0\n" + (round % 2 ? "cut sho" : "") } : { "d/other": "" });
  const added = round % 3 ? ["0"] : [];
  let acked = added.length;
  let n = 0;
  for (let start = 0; start < 3; start++) {
    if (round % 4) disk.cutAt = 1 + random(25);
    else disk.failAt = 1 + random(25);
    let given = 0;
    try {
      const program = on(disk);
      program.call("open", "d/j");
      for (let i = 0; i < 6; i++) {
        const lines = Array.from({ length: 1 + random(3) }, () => `line ${++n}`);
        const how = ["", "begin", "sync"][random(3)];
        added.push(...lines);
        given += lines.length;
        program.call("add", lines, how);
        if (how === "sync") acked = added.length;
      }
    } catch (e) {
      if (!disk.off) assert.throws(() => on(disk).call("sync"));
    }
    disk = stopped(disk);
    on(disk).call("open", "d/j");
    const got = disk.tree()["d/j"].split("\n").slice(0, -1);
    assert(got.length >= acked, `round ${round}: ${acked} lines were on disk, and ${got.length} are there`);
    assert.deepEqual(got, added.slice(0, got.length), `round ${round}`);
    added.length = acked = got.length;
    cuts++;
  }
}
console.log(`files: no line lost after ${cuts} power cuts and failures`);

// ---- the real disk does as the pretend one does (raisin --%call)
const dir = mkdtempSync(join(tmpdir(), "raisin-files-"));
try {
  const calls = [];
  const said = [];
  const files = on(new Disk({ [`${dir}/none`]: "" }));
  const call = (fn, ...args) => {
    calls.push(JSON.stringify({ fn, args }));
    try {
      said.push(files.call(fn, ...args) ?? null);
    } catch {
      said.push("failed");
    }
  };
  const at = join(dir, "d");
  const j = join(dir, "j");
  const look = (...names) => names.forEach((name) => call("look", join(dir, name)));
  call("open", j);
  call("add", ["one", "two \u00e9"], "begin");
  call("add", ["three"], "sync");
  look("j");
  call("close");
  call("change", j, [["copy", ".copy", j], ["move", "", ".sub/dir/1"], ["put", "", "x\ny"]]);
  look("j", "j.copy", "j.sub", "j.sub/dir", "j.sub/dir/1", "j.change", "nothing");
  call("open", j);
  call("part", j, 1, 5);
  call("part", j, 0, 1);
  call("part", at, 0, 1);
  call("hash", j, 2);
  call("hash", j, 9);
  call("hash", at, 0);
  call("change", j, [["drop", ".sub"], ["drop", ".copy"]]);
  look("j", "j.copy", "j.sub");
  for (const fails of [["change", j, [["move", ".gone", ".x"]]], ["open", join(dir, "no", "j")]]) {
    call(...fails);
    assert.equal(said.at(-1), "failed");
    call("changing", j);
    call("finish", j);
  }
  const real = execFileSync("bin/raisin", ["--%call", "tests/files"], { input: calls.join("\n") + "\n", encoding: "utf8" });
  assert.deepEqual(real.trimEnd().split("\n").map((x) => (x === "failed" ? x : JSON.parse(x))), said);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log("files: ok");
