// journal_files.mjs — what keeps a journal's files (journal/main.ray), on
// tests/disk.mjs's pretend disk: its power is cut at every step of a backup and
// of a restore, and at some steps of what comes after. tests/backup.sh is about
// what they do on a real one.
// node tests/journal_files.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Programs, Raisin } from "../host/system.mjs";
import { compileJournal, compileKeeper } from "../tools/wasmcache.mjs";
import { loadModule } from "../host/wasmhost.mjs";
import { Disk } from "./disk.mjs";

const module = loadModule(compileJournal());
const keepers = { releases: loadModule(compileKeeper("releases")), parts: loadModule(compileKeeper("parts")) };
const on = (files) => {
  const programs = new Programs({ named: (name) => keepers[name] });
  return new Raisin(module, { files, answer: (q, arg) => programs.answer(q, arg) ?? null });
};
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
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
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

// ---- a release that begins, and a rollback's or an upgrade's switch to one:
// all of it is so, or nothing
const DATE = "2026-12-26T10:00:00.000Z";
const BEGUN = {
  "d/j": "c\n", "d/j.1": "a\n", "d/j.2": "b\n", "d/j.snapshot": "raisin snapshot 1 2\nab\n", "d/j.times": "raisin times 1 1\n0 500\n",
  "d/j.releases/current": "2\n", "d/j.releases/1/release.json": "one", "d/j.releases/1/state": "s", "d/j.releases/2/release.json": "two", "d/j.releases/2/files/f": "f",
  "d/j.releases/events-0-x/1": "z\n", "d/j.releases/3/files/half": "h",
};
const GIVEN = { ".releases/3/program.wasm": "wasm", ".releases/3/files/g": "g", ".releases/2/state": "end" };
const begun = (extra = {}) => new Disk({ ...BEGUN, ...extra });
// (between: other states that it may leave, each whole)
const cutEverywhere = (what, before, act, after, put = (disk) => disk, between = []) => {
  const run = (disk) => act(put(disk));
  const none = JSON.stringify(of(before(), "d"));
  const whole = before();
  run(whole);
  const all = JSON.stringify(of(whole, "d"));
  assert.deepEqual(of(whole, "d"), after, what);
  assert.equal(JSON.stringify(of(whole.afterCut(random), "d")), all, `${what} isn't on disk`);
  for (let k = 1; k <= whole.asked; k++) {
    for (let way = 0; way < WAYS; way++) {
      let disk = before();
      disk[way % 3 === 2 ? "failAt" : "cutAt"] = k;
      try {
        run(disk);
      } catch {}
      disk = stopped(disk);
      on(disk).call("finish", "d/j");
      const got = JSON.stringify(of(disk, "d"));
      assert([all, none, ...between.map((b) => JSON.stringify(b))].includes(got), `${what} cut at ${k}: a mixture: ${got}`);
      if (got !== all) run(disk);
      assert.equal(JSON.stringify(of(disk, "d")), all, `${what} after one cut at ${k}`);
      cuts++;
    }
  }
};
{
  const { "j.1": _1, "j.2": _2, "j.releases/1/release.json": _3, "j.releases/1/state": _4, "j.releases/3/files/half": _5, ...rest } = files(BEGUN);
  const common = {
    ...rest, "j.releases/current": "3\n", "j.releases/2/state": "end", "j.releases/3/release.json": "three\n",
    "j.releases/3/program.wasm": "wasm", "j.releases/3/files/g": "g",
  };
  const sorted = (o) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
  // (the host has contents by their hashes: here these are called by their own names)
  const HASHES = Object.fromEntries(Object.keys(GIVEN).map((name) => [name, name]));
  const giving = (more) => (disk) => Object.assign(disk, { given: { ...GIVEN, ...more } });
  cutEverywhere("a release that begins", begun, (disk) => on(disk).call("begin_release", "d/j", 3, "three\n", HASHES, 2, DATE), sorted({
    ...common, "j.releases/3/start": BEGUN["d/j.snapshot"], "j.releases/2/release.json": "two",
  }), giving({}));
  const START = "raisin snapshot 1 3\nnew\n";
  const aside = "j.releases/events-2-20261226T100000000";
  const { "j.times": times, ...others } = common;
  const switched = sorted({
    ...others, j: "", "j.snapshot": START, "j.releases/3/start": START,
    [`${aside}/1`]: "a\n", [`${aside}/2`]: "b\n", [`${aside}/3`]: "c\n", [`${aside}/times`]: times,
  });
  cutEverywhere("a switch", begun, (disk) => on(disk).call("begin_release", "d/j", 3, "three\n", HASHES, 3, DATE, "state"), switched, giving({ state: "new\n" }));

  // An older raisin's release began, and then its switch was cut short, after
  // any of its steps.
  const { "j.times": _t, ...begunRest } = common;
  const half = { ...begunRest, "j.releases/3/start": START };
  const at = (files) => () => new Disk(Object.fromEntries(Object.entries(files).filter(([, text]) => text !== undefined).map(([p, text]) => [`d/${p}`, text])));
  const steps = [
    { ...half, "j.1": "a\n", "j.2": "b\n", "j.times": times },
    { ...half, j: undefined, "j.1": "a\n", "j.2": "b\n", "j.3": "c\n", "j.times": times },
    { ...half, j: undefined, "j.1": "a\n", "j.2": "b\n", "j.3": "c\n", [`${aside}/times`]: times, "j.snapshot": START },
    { ...half, j: "", "j.2": "b\n", "j.3": "c\n", [`${aside}/1`]: "a\n", [`${aside}/times`]: times, "j.snapshot": START },
  ];
  for (const [i, step] of steps.entries()) {
    cutEverywhere(`an older switch cut short after step ${i}`, at(step), (disk) => on(disk).call("finish_switch", "d/j", 3, "three\n", 3, DATE), switched);
  }
  // Once it is done, doing it again changes nothing, also when events have come.
  const went = at({ ...switched, j: "d\n" })();
  on(went).call("finish_switch", "d/j", 3, "three\n", 3, DATE);
  assert.equal(of(went, "d").j, "d\n");
}

// ---- a running journal's segments, snapshots and saved states
{
  const parts = { "d/j": "c\n", "d/j.1": "a\n", "d/j.2": "b\n", "d/j.snapshot": "raisin snapshot 1 1\na\n", "d/j.state": "old" };
  const there = files(parts);
  const giving = (disk) => Object.assign(disk, { given: { state: "abc\n", [sha256("abc\n")]: "abc\n" } });
  const running = (disk) => {
    const j = on(disk);
    j.call("open", "d/j", false);
    return j;
  };
  const { "d/j.1": _held, ...unheld } = parts;
  cutEverywhere("a segment", () => new Disk(unheld), (disk) => running(disk).call("rotate"), { j: "", "j.2": "b\n", "j.3": "c\n", "j.snapshot": there["j.snapshot"], "j.state": "old" });
  const snapshot = "raisin snapshot 1 2\nabc\n";
  const { "j.1": _1, "j.2": _2, ...rest } = there;
  cutEverywhere("a snapshot", () => new Disk(parts), (disk) => on(disk).call("take_snapshot", "d/j", 2, false, "state"), { ...rest, "j.snapshot": snapshot }, giving, [{ ...there, "j.snapshot": snapshot }]);
  const release = { "d/j.releases/current": "2\n", "d/j.releases/2/release.json": '{"number":2,"through":1}' };
  cutEverywhere("a snapshot, with a release since segment 1", () => new Disk({ ...parts, ...release }), (disk) => on(disk).call("take_snapshot", "d/j", 2, true, "state"),
    { j: "c\n", "j.2": "b\n", "j.releases/2/release.json": release["d/j.releases/2/release.json"], "j.releases/current": "2\n", "j.snapshot": snapshot, "j.state": "old" }, giving,
    [{ j: "c\n", "j.1": "a\n", "j.2": "b\n", "j.releases/2/release.json": release["d/j.releases/2/release.json"], "j.releases/current": "2\n", "j.snapshot": snapshot, "j.state": "old" }]);

  const save = (disk) => on(disk).call("save_state", "d/j", 2, 2, "program", [["f", null]], sha256("abc\n"));
  const saved = giving(new Disk(parts));
  save(saved);
  cutEverywhere("a saved state", () => new Disk(parts), save, of(saved, "d"), giving);
  const read = (disk, ...args) => on(disk).call("read_state", "d/j", ...args);
  const state = read(saved, 2, "program");
  assert.deepEqual([state.offset, state.reads, of(saved, "d")["j.state"].slice(state.start, state.end)], [2, [["f", null]], "abc\n"]);
  for (const args of [[3, "program"], [2, "another"]]) assert.equal(read(saved, ...args), null);
  const other = (name, text) => read(new Disk({ ...saved.contents(), [name]: text }), 2, "program");
  assert(other("d/j", "c\nd\n"));
  assert.equal(other("d/j", "x\n"), null);
  assert.equal(other("d/j", ""), null);
  assert.equal(other("d/j.state", saved.contents()["d/j.state"].toString().replace("abc", "abd")), null);
  assert.equal(other("d/j.state", saved.contents()["d/j.state"].toString().replace('"program":', '"shards":"x","program":')), null);
  assert.equal(other("d/j.state", "raisin state 2 {\nx\n"), null);
  assert.equal(other("d/j.state", "raisin state 1\nx\n"), null);

  // The three are made at the same time, by several threads: one that is cut
  // short is no other's.
  let later;
  for (let k = 1; !later?.at.has("d/j.snapshot.change"); k++) {
    const cut = giving(new Disk(parts));
    cut.cutAt = k;
    assert.throws(() => on(cut).call("take_snapshot", "d/j", 2, false, "state"));
    later = giving(cut.afterKill());
  }
  save(later);
  assert(later.at.has("d/j.snapshot.change"));
  assert.equal(on(later).call("finish", "d/j"), "");
  assert(!later.at.has("d/j.snapshot.change"));

  const read_snapshot = (text) => on(new Disk({ "d/s": text })).call("read_snapshot", "d/s");
  assert.deepEqual(read_snapshot("raisin snapshot 1 12\nx\n"), { through: 12, start: 21, end: 23 });
  assert.throws(() => read_snapshot("raisin shards snapshot 1 12 3\nx\n"), /was taken with --shards/);
  assert.equal(on(new Disk({ "d/x": "" })).call("read_snapshot", "d/s"), null);
  for (const bad of ["", "raisin snapshot 1 2", "raisin snapshot 1 x\n", "raisin snapshot 2 2\n", "raisin snapshot 1 02\n", "raisin shards snapshot 1 2\nx\n"]) {
    assert.throws(() => read_snapshot(bad), /is not a snapshot/, bad);
  }
}

// ---- a journal that is added to: what was acknowledged is there after any cut,
// in order and once, and so is what was sent, never without its event
{
  const LINES = ["a : 1", "b : 2", "c : 3", "d : \0\xff", "e : 5", "f : 6"];
  const text = (lines) => lines.map((l) => `${l}\n`).join("");
  const REL = "d/j.releases/1";
  // Adds LINES[from..], with what else there is meanwhile. acked: what is
  // sure to be there, as told.
  const go = (disk, from, waits, acked) => {
    const j = on(disk);
    j.call("open", "d/j", false);
    for (let i = from; i < LINES.length; i++) {
      j.tell(waits ? "add_waits" : "add", 1000000 + i, LINES[i]);
      if (!waits) acked.lines = i + 1;
      j.tell("sent", REL, `{"x":["${i}"]}`);
      if (!waits || i % 2) {
        j.call("settle");
        acked.lines = acked.sent = i + 1;
      }
      if (i % 3 === 1) {
        const segment = j.call("rotate");
        disk.given = { state: text(LINES.slice(0, i + 1)) };
        if (i > 1) j.call("take_snapshot", "d/j", segment, false, "state");
      }
    }
    j.call("close");
    acked.lines = acked.sent = LINES.length;
  };
  const held = (disk) => {
    const j = on(disk);
    j.call("finish", "d/j");
    const { segment, later, size } = j.call("open", "d/j", false);
    const files = disk.contents();
    const snapshot = files["d/j.snapshot"]?.toString("latin1") ?? "\n";
    return { segment, text: snapshot.slice(snapshot.indexOf("\n") + 1) + later.map((n) => files[`d/j.${n}`].toString("latin1")).join("") + files["d/j"].subarray(0, size).toString("latin1") };
  };
  const sentOf = (disk) => (disk.contents()[`${REL}/sent`] ?? Buffer.alloc(0)).toString().split("\n").slice(0, -1).map((l) => Number(JSON.parse(l).sent.x[0]));
  const begin = () => new Disk({ [`${REL}/release.json`]: "{}" });
  for (const waits of [false, true]) {
    const whole = begin();
    go(whole, 0, waits, {});
    assert.equal(held(whole).text, text(LINES).replace("\xff", "\xc3\xbf"));
    assert.deepEqual(sentOf(whole), LINES.map((_, i) => i));
    for (let k = 1; k <= whole.asked; k++) {
      let disk = begin();
      const acked = { lines: 0, sent: 0 };
      disk[k % 4 === 2 ? "failAt" : "cutAt"] = k;
      let from = 0;
      try {
        go(disk, from, waits, acked);
      } catch {}
      disk = stopped(disk);
      const got = held(disk);
      const there = [...LINES.keys(), LINES.length].find((n) => got.text === text(LINES.slice(0, n)).replace("\xff", "\xc3\xbf"));
      assert(there >= acked.lines, `adding cut at ${k}: ${acked.lines} events were acknowledged, and there is ${JSON.stringify(got.text)}`);
      const sent = sentOf(disk);
      assert(sent.length >= acked.sent && sent.length <= there && sent.every((n, i) => n === i), `adding cut at ${k}: ${there} events, ${acked.sent} noted as sent, and there is ${sent}`);
      from = there;
      go(disk, from, waits, acked);
      assert.equal(held(disk).text, text(LINES).replace("\xff", "\xc3\xbf"), `the events after a cut at ${k}`);
      cuts++;
    }
  }
}

// ---- which process runs a journal's program
{
  const disk = new Disk({ "d/j.releases/current": "1\n" });
  const j = on(disk);
  assert.equal(j.call("running", "d/j"), null);
  j.call("note_running", "d/j", "run");
  assert.equal(j.call("running", "d/j").what, "run");
  const next = stopped(disk);
  assert.equal(on(next).call("running", "d/j"), null);
  on(next).call("stop_running", "d/j");
  on(next).call("note_running", "d/j", "rollback");
  assert.equal(on(next).call("running", "d/j").what, "rollback");
  on(next).call("stop_running", "d/j");
  assert.equal(on(next).call("running", "d/j"), null);
}

// ---- a copy to play on: of all events that ever came, in place of an older one
{
  const parts = { "d/j": "c\n", "d/j.2": "b\n", "d/j.releases/events-1-x/1": "a\n", "d/j.releases/current": "1\n", "d/j.releases/1/release.json": "{}", "d/j.play": "old\n", "d/j.play.state": "old", "d/j.play.mode": "play j\n" };
  const disk = new Disk(parts);
  on(disk).call("play_on", "d/j", true);
  const got = of(disk, "d");
  assert.deepEqual(Object.fromEntries(Object.entries(got).filter(([p]) => p.startsWith("j.play"))), { "j.play": "a\nb\nc\n", "j.play.mode": "play j\n" });
  const snapshot = new Disk({ "d/j": "c\n", "d/j.2": "b\n", "d/j.snapshot": "raisin snapshot 1 1\ns\n" });
  on(snapshot).call("play_on", "d/j", true);
  assert.deepEqual([of(snapshot, "d")["j.play"], of(snapshot, "d")["j.play.snapshot"]], ["b\nc\n", "raisin snapshot 1 1\ns\n"]);
}
// ---- a program that starts after a restore was cut short isn't given an empty
// journal without a word
{
  const dir = mkdtempSync(join(tmpdir(), "raisin-journal-"));
  try {
    mkdirSync(join(dir, "j.change"));
    writeFileSync(join(dir, "j.change/0"), "half");
    writeFileSync(join(dir, "p.ray"), "take x: 1\ny: x + 1\n");
    const start = () => spawnSync("bin/raisin", [`--journal=${join(dir, "j")}`, join(dir, "p.ray")], { input: "", encoding: "utf8" });
    const first = start();
    assert.equal(first.status, 1, first.stderr);
    assert.match(first.stderr, /cut short, and nothing is there yet/);
    assert(!existsSync(join(dir, "j.change")));
    const second = start();
    assert.equal(second.status, 0, second.stderr);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
console.log(`journal files: ok (${cuts} power cuts and failures)`);
