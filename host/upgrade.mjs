// upgrade.mjs — another program in place of the one that a journal was made
// with (host/run.mjs --releases; EXTENSIONS.md, "Upgrading a server"), at a
// start (atStart()), or without a stop (upgrade(): host/run.mjs --upgrade, which
// bin/raisinserve --upgrade has its server run: host/serve/rollback.go).
//
// The new program goes on from the state that the old one ended with, as
// it was: what the two define is compared (compare.mjs), which gives a plan
// of what to keep and what to work out again, and the new program carries the
// state over by it (carry(); "\0upgrade" in compiler/ext/reactive.ray). The
// events aren't needed. The journal then goes on, empty, from that state, and
// what was in it is put aside (release.mjs's switchTo(), as for a rollback).
//
// With --replay (and --mode=play) the new program is given all events that
// ever came instead (Candidate). So is a program that is the same but for its
// compilation, or whose old release was recorded without its source.
//
// Without a stop, all that is done apart first, while the old program goes on.
// It is paused for the lines that came meanwhile, and to carry the state over
// once more. Then it is stopped, and all that a start would have made is
// written: the new release (recording.mjs), with the state that the old one
// ended with, the files that the new program wrote, and its state. Until the
// old one is stopped nothing is changed, and nothing the new one does is seen.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runApart, splitLines, stateOf } from "./apart.mjs";
import { hostLines } from "./changes.mjs";
import { definitionsOf } from "./check.mjs";
import { Program, compare, located } from "./compare.mjs";
import { replaceFile } from "./files.mjs";
import { fileKey, journalLines, readFrom, readSnapshot, readState, segments, snapshotThrough, validLines, wholeSize } from "./journal.mjs";
import { Recording, capturing, programKey, releaseFields, sourceReader } from "./recording.mjs";
import {
  addReplaced, contentsNow, currentRelease, endStatePath, history, notRunning, nowRunning, readReplaced, runningNow, switchTo,
} from "./release.mjs";
import { Router } from "./router.mjs";
import { writeState } from "./savestate.mjs";
import { loadModule, runModule, writeFiles } from "./wasmhost.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const HELD_BACK = 100; // lines: few enough to be left for the pause
const text = (n) => n.toLocaleString("en-US");
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Why an upgrade is refused: message has a line for each reason. */
export class Refused extends Error {}

const PLAY = "(--mode=play tries it on a copy of the journal, and --replay works out again what would have happened if it had always run)";

/**
 * What release cur defines, and the program to come ({sources: readSources()'s,
 * publishes: --publishes's, mode, recursion}), compared: {plan, notes}, or
 * throws Refused. sharded, args: how it is to run.
 */
function planned(cur, { sources, publishes, recursion, sharded, mode }) {
  const names = (list) => (list ?? []).map((p) => p.split(":")[0]);
  const at = (o) => o.replace(/^(--(?:form|descriptor_set)=)(.*)$/s, (_, k, p) => k + resolve(cur.cwd ?? ".", p));
  const old = new Program(definitionsOf(resolve(cur.cwd ?? ".", cur.sources.file), cur.sources.options.map(at), sourceReader(cur)));
  const next = new Program(definitionsOf(sources.file, sources.options));
  const { plan, errors, notes } = compare(old, next, new Set([...names(cur.publishes), ...names(publishes)]), { recursion, safe: mode === "safe" });
  if (errors.length > 0) throw new Refused([...errors.map((e) => located(sources.file, e)), `The program can't take the place of release ${cur.number} ${PLAY}`].join("\n"));
  parted(cur, sharded, old, next);
  return { plan, notes: notes.map((n) => located(sources.file, n)) };
}

// Refuses to go on from the states of cur's copies if the new program's
// have other rows (--shards: router.mjs's shardsOf()).
function parted(cur, sharded, old, next) {
  const [a, b] = [cur.shards ?? null, sharded ?? null];
  if (a === null && b === null) return;
  const why = (t) => new Refused(`${t}, and the state isn't divided anew ${PLAY}`);
  if (a?.n !== b?.n) throw why(`release ${cur.number} ran ${a ? `with --shards=${a.n}` : "as one"}, and this program ${b ? `with --shards=${b.n}` : "as one"}`);
  const [was, is] = [new Router(a), new Router(b)];
  const both = (n) => (old.defs.has(n) || old.inputs.has(n)) && (next.defs.has(n) || next.inputs.has(n));
  for (const n of new Set([...Object.keys(was.keys), ...Object.keys(is.keys)])) {
    if (both(n) && (n in was.keys !== n in is.keys || was.roots[n] !== is.roots[n])) throw why(`with --shards, the rows of ${n} are in other copies than before`);
  }
}

/**
 * The state old (a Buffer, a "\n" at its end) of the release before, carried
 * over by plan (compare()'s) to program ({module, args, shards}): {state,
 * writes: Map, path -> contents, said: [text]}. opts: what its top level reads
 * (runModule's).
 */
export function carry({ module, args, shards }, plan, old, opts) {
  const states = shards ? splitLines(old.subarray(0, -1)) : [null, old.subarray(0, -1)];
  const writes = new Map();
  const counts = new Map(); // what is said of each -> [numbers]
  const router = shards && new Router(shards);
  const out = states.slice(1).map((state, k) => {
    const first = router && k > 0 ? [Buffer.from(router.keysOf(k))] : [];
    const queue = [...first, Buffer.concat([Buffer.from(`\0upgrade ${JSON.stringify(plan)}\0`), state]), Buffer.from("\0dump")];
    let got = null;
    let err = "";
    let begun = false;
    const status = runModule(module, {
      ...opts,
      progArgs: args,
      stderr: (t) => (err += t),
      host: hostLines((l) => {
        const [kind, name, ...n] = l.split(" ");
        if (kind === "snapshot") got = Buffer.from(l.slice("snapshot ".length) + "\n");
        else if (kind === "unmatched" || kind === "count") {
          const key = `${kind} ${name}`;
          counts.set(key, n.map((v, i) => Number(v) + (counts.get(key)?.[i] ?? 0)));
        }
      }),
      writeFile: (p, data) => writes.set(p, Buffer.from(data)),
      beforeWrite: () => k === 0 && begun,
      readLine: (before) => {
        if (before !== 0) return null;
        begun = true;
        return queue.shift() ?? null;
      },
    });
    if (status !== 0 || !got) {
      const why = err.trim().split("\n").filter((l) => l.startsWith("not upgraded: ")).map((l) => l.slice("not upgraded: ".length));
      throw new Error(why.join("\n") || err.trim().split("\n").pop() || `the program ended with status ${status}`);
    }
    return got;
  });
  const said = [];
  for (const [key, [n, of]] of counts) {
    const [kind, name] = key.split(" ");
    if (n === 0) continue;
    if (kind === "count") {
      const v = plan.defaults.find(([r, f]) => `${r}.${f}` === name)?.[2];
      said.push(`${name}: ${v} in ${text(n)} of ${text(of)} rows`);
    } else said.push(`${name}: its \`on\` takes none of ${text(n)} of the rows that are there`);
  }
  return { state: shards ? Buffer.concat([states[0], Buffer.from("\n"), ...out]) : out[0], writes, said };
}

// Upgrading what runs on the journal at path (or ran, at a start) to a program: {path,
// bytes, progArgs, sharded: as router.mjs's shardsOf(), or null, releases:
// {files, publishes, site, sources}, as run.mjs's, anew: although it was rolled back,
// replay: from all events, mode: "releasable" or "safe", recursion: --recursion was given,
// endState(release, segment, size): the state a release has there}.
class Upgrade {
  constructor(run, print) {
    const { path, bytes, progArgs, sharded, releases, replay } = run;
    Object.assign(this, { path, run, print });
    this.cur = currentRelease(path);
    this.recording = new Recording(path, { bytes, progArgs, shards: sharded, stderr: print, releases });
    this.recording.release = this.cur;
    this.given = this.recording.given();
    this.segment = Math.max(snapshotThrough(path), ...segments(path));
    this.unchanged = this.given.program === this.cur.program && same(this.cur.shards, sharded);
    this.old = { size: 0, state: null }; // the old release's
    this.plan = null;
    this.next = null; // a Candidate, or carried's
    this.said = [];
    const candidate = (anew) => new Candidate(path, this.segment, { bytes, progArgs, sharded }, anew);
    if (this.unchanged) this.next = candidate(false);
    else if (replay) this.next = candidate(true);
    else if (!this.cur.sources || !releases.sources) {
      this.said.push(`Release ${this.cur.number} was recorded without its source, so the new version works out all events again.`);
      this.next = candidate(true);
    } else {
      const { plan, notes } = planned(this.cur, { ...releases, recursion: run.recursion, mode: run.mode, sharded });
      this.plan = plan;
      this.said.push(...notes);
      this.program = { module: loadModule(bytes), args: progArgs, shards: sharded };
      this.captured = null;
    }
  }

  // The state of the old release, at the journal's end now. Returns how many
  // lines came since the last time.
  follow() {
    const { cur, old, path, segment } = this;
    const size = wholeSize(path);
    if (old.state && size === old.size) return 0;
    const lines = old.state ? validLines(readFrom(path, old.size, size)) : [];
    try {
      old.state = old.state ? runApart(cur, old.state.subarray(0, -1), lines).state : this.run.endState(cur, segment, size);
    } catch (e) {
      throw new Error(`release ${cur.number} couldn't be rolled back to: the state it ended with can't be saved: ${e.message} (to run the program all the same, remove ${path}.releases)`);
    }
    const n = lines.length || validLines(readFrom(path, old.size, size)).length;
    old.size = size;
    return n;
  }

  // Goes on to what the journal has now. Returns how many lines came.
  step() {
    const from = this.old.size;
    const n = this.follow();
    if (this.next instanceof Candidate) return this.next.step(this.old.size);
    if (n > 0 || !this.next || from !== this.old.size) this.carried();
    return n;
  }

  carried() {
    const first = this.captured ? null : capturing();
    const reads = this.captured;
    const got = carry(this.program, this.plan, this.old.state, first?.opts ?? {
      readFile: (f) => {
        if (!reads.get(f)) throw new Error(`${f}: not read at first`);
        return reads.get(f);
      },
    });
    if (first) {
      first.done();
      if (first.clock.length > 0) throw new Refused(`the program reads the clock when it starts, and so would come to other values at each start: give it a source \`time\` (or start it with --replay)`);
      this.captured = first.reads;
      // (it can go on from there: a start will)
      const again = stateOf(this.program, got.state.subarray(0, -1), [], first.opts).state;
      if (!again.equals(got.state)) throw new Error("the state carried over isn't the same once it is restored");
    }
    this.next = { state: got.state, writes: got.writes, reads: this.captured, said: got.said };
  }

  // Would a start read what the program was run with?
  check() {
    const { reads, writes } = this.next;
    for (const [f, data] of reads) {
      const key = data && sha256(data);
      const now = writes.has(f) ? sha256(writes.get(f)) : fileKey(f);
      if (now !== key) throw new Error(`${f}, which the program reads when it starts, ${writes.has(f) ? "is written by it: start it with --replay" : "was changed meanwhile: try again"}`);
    }
  }

  // The switch, once nothing else uses the journal.
  finish() {
    const { path, run, next, old, given, recording, segment, cur } = this;
    const { bytes, progArgs, sharded, releases } = run;
    const fields = { ...releases, reads: next.reads, clock: [] };
    if (next instanceof Candidate && (!next.anew || snapshotThrough(path) === 0)) {
      // (its state is that of a replay of the journal, as it is)
      Object.assign(recording.run, { given, releases: fields, endState: () => old.state });
      recording.record(segment, old.size);
      return this.settle(recording.release);
    }
    replaceFile(endStatePath(cur), old.state);
    const contents = new Map(given.contents);
    const now = releaseFields(fields, contents);
    const writes = [...next.writes].filter(([p, data]) => !contentsNow(p)?.equals(data));
    const { release, why } = switchTo(path, cur, {
      date: new Date().toISOString(), id: given.id, program: given.program, args: progArgs, ...(sharded && { shards: sharded }), files: given.files, ...now, upgraded: true,
    }, bytes, contents, { last: segment, state: next.state, shards: sharded?.n, writes });
    recording.warn(cur, release);
    releases.began?.(release);
    if (why) this.say(`Files not written: ${why}`);
    return release;
  }

  // What a start would do of itself. What fails now costs its start a
  // replay, or a file.
  settle(release) {
    const { path, run, next, old, segment } = this;
    try {
      writeState(path, { offset: old.size, seq: segment, key: programKey(run.bytes, run.progArgs), sharded: run.sharded, reads: next.readKeys(), text: next.state });
    } catch (e) {
      this.say(`The state wasn't saved, so the journal is replayed: ${e.message}`);
    }
    try {
      const known = readReplaced(release);
      const files = [...next.writes].map(([p, data]) => [p, data, contentsNow(p)]).filter(([, data, have]) => !have?.equals(data));
      addReplaced(release, files.filter(([p, , have]) => have !== undefined && !known.has(p)).map(([p, , have]) => [p, have]));
      const why = writeFiles(files.map(([p, data]) => [p, data]));
      if (why) this.say(`Files not written: ${why}`);
    } catch (e) {
      this.say(`Files not written: ${e.message}`);
    }
    return release;
  }

  say(t) {
    this.print(`${t}\n`);
  }

  // What there is to know of it.
  tell() {
    for (const t of [...this.said, ...(this.next.said ?? [])]) this.say(t);
  }
}

/**
 * Upgrade what runs on run.path (as Upgrade's). server: {pause(), stop()}, as
 * rollback()'s. checking: only say how it would go. Returns the exit status;
 * if it is 0 and the program was stopped, the new release is the current one.
 */
export function upgrade(run, server, print, checking = false) {
  const say = (t) => print(`${t}\n`);
  const { path } = run;
  const cur = currentRelease(path);
  if (!cur || cur.pending) throw new Error(`${path}.releases has no current release`);
  const recording = new Recording(path, { ...run, shards: run.sharded });
  recording.release = cur;
  const given = recording.given();
  if (recording.isCurrent(given)) {
    say(`Release ${cur.number} is this program already. Nothing was changed.`);
    return 0;
  }
  if (cur.rolledBack?.id === given.id && !run.anew) throw new Error(`this is release ${cur.rolledBack.number}, which was rolled back: change it, or give --release too`);

  const began = performance.now();
  const up = new Upgrade(run, print);
  const events = up.step();
  const took = ((performance.now() - began) / 1000).toFixed(1);
  if (up.plan) say(`The new version has the state of release ${cur.number}, after ${took} s.`);
  else say(`The new version is through ${text(events)} event${events === 1 ? "" : "s"}, after ${took} s.`);
  up.check();
  if (checking) {
    up.tell();
    say(`It can take the place of release ${cur.number}. Nothing was changed.`);
    return 0;
  }
  // (until a step leaves few, or as many as the one before it: a step takes a
  // while, whatever came)
  for (let last = Infinity, n; (n = up.step()) > HELD_BACK && n < last / 2; last = n);
  server.pause();
  up.step();
  up.check();
  server.stop();
  nowRunning(path, "rollback"); // (as good as one: no program may start)
  let release;
  try {
    if (wholeSize(path) !== up.old.size) throw new Error("the program took an event while it was paused");
    release = up.finish();
  } finally {
    notRunning(path);
  }
  up.tell();
  say(`Upgraded: release ${release.number} takes the place of release ${cur.number}. --rollback goes back to it.`);
  return 0;
}

/**
 * At a start, with no program running on run.path: is the program another one
 * than the journal's current release, cur, so that it has to go on from its state?
 * Then it does (or, with run.replay, from all events, if the journal
 * alone hasn't them). Returns whether the journal was changed.
 */
export function atStart(run, cur, print) {
  const recording = new Recording(run.path, { ...run, shards: run.sharded });
  recording.release = cur;
  const given = recording.given();
  const whole = snapshotThrough(run.path) === 0;
  if (recording.isCurrent(given) || (given.program === cur.program && same(cur.shards, run.sharded))) return false;
  // (the journal is replayed as it starts, then)
  if (whole && (run.replay || given.program === cur.program || !cur.sources || !run.releases.sources)) return false;
  const other = runningNow(run.path);
  if (other) throw new Error(`journal ${run.path}: another process (${other.pid}) runs its program`);
  nowRunning(run.path, "rollback");
  try {
    const up = new Upgrade(run, print);
    up.step();
    up.check();
    const release = up.finish();
    up.tell();
    up.say(`Release ${release.number} goes on from ${up.plan ? `the state of release ${cur.number}` : "all the events"}. --rollback goes back to release ${cur.number}.`);
  } finally {
    notRunning(run.path);
  }
  return true;
}

/** At the start of one of several copies, which replays the journal: with mode "safe", throws Refused if it isn't a safe release after cur. */
export function checkCopy(run, cur) {
  if (run.mode === "safe" && cur.sources && run.releases.sources && programKey(run.bytes, run.progArgs) !== cur.program) planned(cur, { ...run.releases, ...run });
}

// The new program, on the journal's lines so far; anew: on all that ever came
// (else from the journal's snapshot, which is of the same program).
class Candidate {
  constructor(path, segment, { bytes, progArgs, sharded }, anew) {
    this.path = path;
    this.anew = anew;
    this.program = { module: loadModule(bytes), args: progArgs, shards: sharded };
    this.reads = new Map(); // what its top level reads: path -> contents, or null
    this.captured = false; // is `reads` complete?
    this.writes = new Map();
    this.size = 0;
    this.state = null;
    // (the same program, with other pages, has a state already)
    const saved = readState(path, segment, programKey(bytes, progArgs), fileKey, sharded);
    if (saved) {
      this.size = saved.offset;
      this.state = Buffer.concat([saved.text, Buffer.from("\n")]);
    }
  }

  // Goes on to the journal's first `size` bytes. Returns how many lines that
  // were.
  step(size) {
    if (this.captured && size === this.size) return 0;
    const { path, program, reads } = this;
    let base = this.state?.subarray(0, -1) ?? null;
    const lines = [];
    if (!this.state && !this.anew) {
      const snapshot = readSnapshot(path, program.shards?.n ?? 0);
      base = snapshot?.text ?? null;
      lines.push(...journalLines(path, snapshot?.through ?? 0));
    } else if (!this.state) {
      const files = history(path);
      if (!files) throw new Error(`not all events that came are there any more to work them out again (a \`.snapshot\` took them out, or ${path} was restored from a backup)`);
      for (const f of files.slice(0, -1)) for (const line of validLines(readFileSync(f))) lines.push(line);
    }
    for (const line of validLines(readFrom(path, this.size, size))) lines.push(line);
    const first = this.captured ? null : capturing();
    const opts = first?.opts ?? {
      readFile: (f) => {
        if (!reads.get(f)) throw new Error(`${f}: not read at first`);
        return reads.get(f);
      },
    };
    const got = stateOf(program, base, lines, opts, { writes: true, own: base !== null });
    if (first) {
      first.done();
      if (first.clock.length > 0) throw new Error("the program reads the clock when it starts, and so would come to another state at each start: stop the server, and start it with this program and --replay (or give it a source `time`)");
      this.reads = first.reads;
      this.captured = true;
    }
    this.state = got.state;
    for (const [p, data] of got.writes) this.writes.set(p, data);
    this.size = size;
    return lines.length;
  }

  readKeys() {
    return [...this.reads].map(([f, data]) => [f, data && sha256(data)]);
  }
}
