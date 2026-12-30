// rollback.mjs — going back to the release before the current one
// (host/run.mjs --journal=FILE --rollback; EXTENSIONS.md, "Rolling back").
//
// The old release goes on from its own state, as it was when the current
// one began, and is given the events that the current one accepted since,
// with the keys it gave them. That is worked out apart, from what
// release.mjs keeps, with nothing printed, written or sent:
//
// 1. The current release's program is run again on its events, which gives
//    what became of each (runApart(), with "\0results": compiler/ext/reactive.ray,
//    "snapshots", says what these commands are), and which of them produced
//    each value that was sent to another system (FILE.releases/<n>/sent).
// 2. The old release's program is run from its state on the accepted ones.
//    A value that was sent takes the place of its own, in the update that
//    computes it.
//
// What the old release can't take, or would have sent otherwise, is a
// problem: with one, nothing is changed, unless the caller accepts the very
// list of them. What else differs is listed. Then the switch: a release
// that begins with the old one's program and that state (release.mjs's
// switchTo() does the rest).
//
// This runs the programs, and reads and writes the files; release/rollback.ray
// works out from what they said what it comes to.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { reason, runApart } from "./apart.mjs";
import { askRelease as ask } from "./compare.mjs";
import { parseSnapshot, segments, validLines } from "./journal.mjs";
import {
  contentOf, contentsNow, currentRelease, endStatePath, finishSwitch, notRunning, nowRunning, readReplaced, readSent, releaseAt,
  releaseProgram, runningNow, switchTo,
} from "./release.mjs";
import { callable, loadModule } from "./wasmhost.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const MAX_CRASHES = 20;
const MAX_STEPS = 5; // while the program runs

// The journal's lines since release rel began: [{line, segment, offset}],
// where each ends (as readSent() counts); and before: what the journal had
// before those, {base: a state (a Buffer) or null, lines: those after it}.
function eventsOf(path, rel) {
  const { start } = rel;
  const events = [];
  const before = { base: rel.through > 0 ? parseSnapshot(join(rel.dir, "start")).text : null, lines: [] };
  const lastSegment = () => Math.max(rel.through, ...segments(path));
  const last = lastSegment();
  for (let k = rel.through + 1; k <= last + 1; k++) {
    const file = k <= last ? `${path}.${k}` : path;
    let data;
    try {
      data = readFileSync(file);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      // (as below; it isn't there for a moment while it is moved)
      if (existsSync(`${path}.change`)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      else if (lastSegment() === last && !existsSync(file)) throw new Error(`${file} is missing: the events since the release aren't all there`);
      return eventsOf(path, rel);
    }
    let offset = 0;
    for (const line of validLines(data)) {
      offset += line.length + 1;
      if (k <= start.segment || (k === start.segment + 1 && offset <= start.offset)) before.lines.push(line);
      else events.push({ line, segment: k - 1, offset });
    }
  }
  // (a program that runs took a snapshot meanwhile: FILE isn't what it was)
  return lastSegment() === last ? { before, events, last } : eventsOf(path, rel);
}

// What was sent is known to be complete for all events but the last few,
// of a program that runs: those are left for later.
const HELD_BACK = 20;

const oneLine = (text) => (text ?? "").replace(/[\0\t\n]/g, " ");
const variables = (map) => [...map].map(([name, text]) => `${name} ${text}`).join("\n");

// Working out the rollback of release cur to release prev, a part of the
// events at a time: step() takes in those that came since the last one, each
// program going on from the state it had then. result() says what it comes
// to so far.
class Rehearsal {
  constructor(path, cur, prev) {
    Object.assign(this, { path, cur, prev });
    this.begin();
  }

  begin() {
    this.events = []; // all those taken in
    this.dead = false; // did an event end the current release's program?
    this.now = this.old = null; // the last run() of each program
    this.writes = { now: new Map(), old: new Map() };
    ask.call("begin", [...new Set([...(this.cur.publishes ?? []), ...(this.prev.publishes ?? [])])]);
  }

  // Is line one of a group's own (host/run.mjs's isOfGroup) that the old
  // release's program, compiled before there were any, doesn't know?
  unknown(line) {
    if (line[0] !== 0) return false;
    this.knows ??= releaseProgram(this.prev).includes("~owns[]");
    if (!this.knows && line.includes("divide ")) throw new Error(`the group was divided since, which release ${this.prev.number}'s program can't be: it was compiled by an older raisin`);
    return !this.knows;
  }

  // Take in the events that came since, but the last `hold`. Returns how many.
  step(hold = 0) {
    for (;;) {
      const { before, events, last } = eventsOf(this.path, this.cur);
      const from = this.events.length;
      const to = Math.max(from, events.length - hold);
      this.last = last;
      if (this.now && to === from && hold > 0) return 0;
      if (this.take(before, events, from, to)) return to - from;
      this.begin(); // (something was sent since for an event taken in before)
    }
  }

  // What was sent for the events of all up to `to`: [the last event that
  // each can be of, name, value].
  sent(all, to) {
    const out = [];
    let i = -1;
    for (const { segment, offset, sent } of readSent(this.cur)) {
      const isBy = (e) => e.segment < segment || (e.segment === segment && e.offset <= offset);
      while (i >= 0 && !isBy(all[i])) i--;
      while (i + 1 < all.length && isBy(all[i + 1])) i++;
      if (i < to) for (const [name, texts] of Object.entries(sent)) for (const text of texts) out.push([i, name, text]);
    }
    return out;
  }

  // Take in the events of all from `from` up to `to`: both programs run on
  // them. False if that must begin again.
  take(before, all, from, to) {
    const { cur, prev } = this;
    this.events = all.slice(0, to);
    const fresh = all.slice(from, to);
    let ended = 0;
    if (!this.dead) {
      const { base, lines } = this.now ? { base: this.now.state.subarray(0, -1), lines: [] } : before;
      this.now = runApart(cur, base, lines, fresh.map((e) => ({ line: e.line, given: null, sent: null })), !!this.now || !!cur.rolledBack || !!cur.upgraded);
      ended = this.now.crash ?? -1;
      this.dead = ended >= 0;
      for (const [p, data] of this.now.writes) this.writes.now.set(p, data);
    }
    const { now } = this;
    const sent = this.sent(all, to);
    ask.tell("records", "", sent.map((r) => r.join(" ")).join("\n"));
    const known = ended < 0 ? fresh.length : ended;
    // (a row can't hold the NUL that a line of the group's own begins with: host/run.mjs's isOfGroup)
    const steps = ask.tell("took", `${ended} ${oneLine(now.why)}`,
      fresh.map(({ line }, k) => [(k < known && now.errors[k] ? "!" : " ") + String(line).replace("\0", "\\0"), ...(k < known ? now.said[k] : [])].join("\n")).join("\0"));
    if (!steps) return false;

    const given = steps.map(([event, line, what, keys, repeated, by]) => ({
      line: line && !this.unknown(all[event].line) ? all[event].line : null,
      given: what && { keys: Object.fromEntries(keys), repeated: repeated || null, refused: what === "refused" },
      sent: by.length > 0 ? new Map(by.map(([name, ns]) => [name, ns.map((n) => sent[n][2])])) : null,
    }));
    // (an event that ends the old release's program is left out, and it is
    // run again without it)
    const ends = {}; // step -> why
    const base = (this.old ? this.old.state : readFileSync(endStatePath(prev))).subarray(0, -1);
    const first = !this.old;
    for (;;) {
      this.old = runApart(prev, base, [], given.map((s, k) => (k in ends ? { ...s, line: null, given: null } : s)), true);
      const { crash, why } = this.old;
      if (crash === null) break;
      if (crash in ends || Object.keys(ends).length === MAX_CRASHES) {
        throw new Error(`release ${prev.number}'s program ends at ${ask.call("event", steps[crash][0])}: ${why}`);
      }
      ends[crash] = why;
    }
    const { old } = this;
    for (const [p, data] of old.writes) this.writes.old.set(p, data);
    if (first) ask.tell("variables", "first", variables(old.values));
    ask.tell("compared", Object.entries(ends).map(([k, why]) => `${k}\n${oneLine(why)}`).join("\0"), old.said.map((said, k) => [oneLine(reason(old.errors[k])), ...said].join("\n")).join("\0"));
    return true;
  }

  // {events: how many, last: the journal's last segment, problems ([text]),
  // notes ([text]: what became of files), aside ([line]), state (the old
  // release's), theirs (the current one's, or null), writes ([[path,
  // contents]])}
  result() {
    const { old, now } = this;
    const matters = ([name, text]) => name.endsWith("_response") || (now.end.has(name) && now.end.get(name) !== text);
    const ends = new Map([...old.end].filter(matters));
    ask.tell("variables", "old", variables(ends));
    ask.tell("variables", "now", variables(new Map([...now.end].filter(([name]) => ends.has(name)))));
    const notes = [];
    const writes = filesOf(this.cur, this.writes.now, this.writes.old, notes);
    const { events, problems, aside } = ask.call("result");
    return { events, last: this.last, problems, notes, aside: aside.map((i) => this.events[i].line), state: old.state, theirs: now.state, writes };
  }
}

// The files the old release is to have written: what it wrote since, else
// what they held before the current one first wrote them. One that holds
// something else than the current release wrote is left alone.
function filesOf(cur, now, old, notes) {
  const replaced = readReplaced(cur);
  const at = (p) => resolve(cur.cwd ?? ".", p);
  const writes = [];
  for (const p of new Set([...old.keys(), ...replaced.keys(), ...now.keys()])) {
    const key = replaced.get(p);
    const want = old.get(p) ?? (key ? contentOf(cur, key) : null);
    const have = contentsNow(at(p));
    if (want === null) {
      if (have) notes.push(`${p}, which only release ${cur.number} wrote, stays`);
      continue;
    }
    if (have === undefined || (have && have.equals(want))) continue; // (undefined: no file, but a device, say)
    const theirs = now.get(p);
    if (have && theirs && !have.equals(theirs)) {
      notes.push(`${p} was changed by something else, and stays as it is`);
      continue;
    }
    writes.push([p, want]);
  }
  return writes;
}

const day = ({ number, date }) => ask.call("day", number, date);

/**
 * Roll back the journal at path, or (mode "check") only say what that would
 * do; mode "accept:<id>" goes ahead though the check fails, if its problems
 * are the list with that id (and there are some). print(text) writes the report. server: how to
 * have the program that runs paused, {pause(), stop()}: pause() returns once
 * it takes no more events, for as long as this runs, and stop() once it has
 * ended; without it the program mustn't be running. into, with server: the
 * switch is made in the journal at that path instead, which stop() makes a
 * copy of this one, and which no program has run yet: the files that it is
 * to have written are left to its first start. Returns the exit
 * status: 0 if the check passed (and, but for mode "check", the journal is
 * rolled back), 1 if not.
 */
export function rollback(path, mode, print, server = null, into = null) {
  const say = (text) => print(`${text}\n`);
  let cur = currentRelease(path);
  if (!cur) throw new Error(`${path}.releases has no release: only what ran with --releases can be rolled back`);
  if (cur.pending) {
    const what = cur.rolledBack ? "rollback" : "upgrade";
    if (mode === "check") throw new Error(`the last ${what} was cut short: start the program${cur.rolledBack ? ", or run --rollback again," : ""} to finish it`);
    const why = finishSwitch(path, cur);
    say(`The last ${what} was cut short, and is finished now: ${day(cur)} is current.${why ? ` Files not written: ${why}` : ""}`);
    if (why || cur.rolledBack) return why ? 1 : 0;
    cur = currentRelease(path);
  }
  const running = runningNow(path);
  if (mode === "check") {
    const r = new Rehearsal(path, cur, releaseBefore(path, cur));
    r.step();
    return report(r, mode, print, running ? "the program is still running" : null).passed ? 0 : 1;
  }
  if (running?.what === "rollback") throw new Error(`it is being rolled back already (process ${running.pid})`);
  if (running && !server) {
    throw new Error(`the program is running (process ${running.pid}): stop it first, then roll back (--rollback=check works while it runs)`);
  }
  const r = new Rehearsal(path, cur, releaseBefore(path, cur));
  if (!server) {
    nowRunning(path, "rollback");
    try {
      r.step();
      const { passed, result } = report(r, mode, print);
      return passed ? change(path, cur, result, say) : 1;
    } finally {
      notRunning(path);
    }
  }
  // Most of the work is done while the program goes on taking events; it
  // is paused for the last of them only.
  r.step(HELD_BACK);
  for (let k = 0; k < MAX_STEPS && r.step(HELD_BACK) > HELD_BACK; k++);
  // (with a list to accept, all the events are needed to know)
  if (!mode.startsWith("accept:") && r.result().problems.length > 0) {
    report(r, mode, print, "the program goes on");
    return 1;
  }
  server.pause();
  r.step();
  const { passed, result } = report(r, mode, print, "the program goes on");
  if (!passed) return 1;
  server.stop();
  if (into) {
    const copy = currentRelease(into);
    if (copy?.number !== cur.number || eventsOf(into, copy).events.length !== result.events) throw new Error(`${into} isn't a copy of ${path}`);
    return change(into, copy, result, say, false);
  }
  nowRunning(path, "rollback");
  try {
    if (eventsOf(path, cur).events.length !== result.events) throw new Error("the program took an event while it was paused");
    return change(path, cur, result, say);
  } finally {
    notRunning(path);
  }
}

// The release before cur, which it can be rolled back to.
function releaseBefore(path, cur) {
  const prev = releaseAt(path, cur.number - 1);
  if (!prev) throw new Error(`${day(cur)} is the first one kept: there is none to go back to`);
  const old = [cur, prev].find((r) => r.shards);
  if (old) throw new Error(`${day(old)} ran with --shards, which there is no more`);
  if (!existsSync(endStatePath(prev))) throw new Error(`${day(prev)} has no saved state to go back to`);
  if (cur.site && !callable(loadModule(releaseProgram(prev)))) throw new Error(`${day(prev)} was compiled before December 25, 2026: bin/raisinserve can't serve it any more`);
  if (cur.site && !prev.site) throw new Error(`${day(prev)} was recorded without what bin/raisinserve serves it from`);
  return prev;
}

const listId = (cur, problems) => sha256(JSON.stringify([cur.id, cur.number, problems])).slice(0, 8);

// Say what the rollback comes to. going: what the program does, if it runs.
// Returns {passed: does it go ahead (or, for mode "check", could it), result}.
function report(r, mode, print, going = null) {
  const { cur, prev } = r;
  const result = r.result();
  const [passed, text] = ask.call("report", { number: cur.number, date: cur.date }, { number: prev.number, date: prev.date, of: prev.rolledBack?.of ?? 0 },
    result.notes, result.writes.map(([p]) => p), mode, going ?? "", listId(cur, result.problems));
  print(text);
  return { passed, result };
}

// The switch, to the state that the rehearsal ended with (r: its
// result()). The state of the release that goes is kept, so that the
// rollback can be rolled back. write: also write files as it says.
function change(path, cur, r, say, write = true) {
  const prev = releaseBefore(path, cur);
  const contents = new Map();
  for (const [, key] of [...prev.files, ...prev.reads, ...(prev.sources?.files ?? [])]) if (key !== null) contents.set(key, contentOf(prev, key));
  const { dir, number, start, through, rolledBack, upgraded, pending, ...rec } = prev;
  const { release: next, why } = switchTo(path, cur, {
    ...rec, date: new Date().toISOString(), cwd: cur.cwd, rolledBack: { number: cur.number, id: cur.id, of: rolledBack?.of ?? prev.number },
  }, releaseProgram(prev), contents, {
    last: r.last, state: r.state, endState: r.theirs, writes: r.writes,
    more: { aside: Buffer.concat(r.aside.flatMap((l) => [l, Buffer.from("\n")])) },
  }, write);
  say(`Rolled back: ${day(next)} is release ${next.rolledBack.of}'s program. Starting release ${next.rolledBack.number}'s runs this one instead, until the program is changed (--release runs it as it is).`);
  if (r.aside.length) say(`The events set aside are in ${join(next.dir, "aside")}`);
  if (why) say(`Files not written: ${why}`);
  return why ? 1 : 0;
}
