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
// finishRollback() does the rest).
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { reason, runApart } from "./apart.mjs";
import { replaceFile } from "./files.mjs";
import { parseSnapshot, segments, snapshotHeader, validLines } from "./journal.mjs";
import {
  beginRelease, contentOf, contentsNow, currentRelease, endStatePath, finishRollback, notRunning, nowRunning, readReplaced,
  readSent, releaseAt, releaseProgram, runningNow,
} from "./release.mjs";
import { field, listed, parts } from "./values.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const MAX_CRASHES = 20;
const MAX_STEPS = 5; // while the program runs
const MAX_LISTED = 50; // of a kind, in the report
const PUT = /^%(\S+) [+=] (.*)$/s; // (what "\0changes" says: name, value)

// The journal's lines since release rel began: [{line, segment, offset}],
// where each ends (as sentLog counts); and before: what the journal had
// before those, {base: a state (a Buffer) or null, lines: those after it}.
function eventsOf(path, rel) {
  const { start } = rel;
  const events = [];
  const before = { base: rel.through > 0 ? parseSnapshot(join(rel.dir, "start")).text : null, lines: [] };
  const lastSegment = () => Math.max(rel.through, ...segments(path));
  const last = lastSegment();
  for (let k = rel.through + 1; k <= last + 1; k++) {
    let data;
    try {
      data = readFileSync(k <= last ? `${path}.${k}` : path);
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      if (lastSegment() !== last) return eventsOf(path, rel); // (as below)
      throw new Error(`${k <= last ? `${path}.${k}` : path} is missing: the events since the release aren't all there`);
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

// What became of a line's event, from what the program said of it.
function outcome(said) {
  const out = { applied: null, keys: Object.create(null), repeated: null };
  for (const l of said) {
    if (l.startsWith("applied ")) out.applied = l.slice("applied ".length);
    else if (l.startsWith("repeated ")) out.repeated = l.slice("repeated ".length);
    else if (l.startsWith("key ")) {
      const [, name, ...key] = l.split(" ");
      out.keys[name] = key.join(" ");
    }
  }
  return out;
}

// The members sent of the variables that are sent (publish(): --publishes's
// NAME or NAME:FIELD), at first those in values. Two with the same key are
// one.
class Sent {
  constructor(values) {
    this.fields = new Map();
    this.values = values;
    this.seen = new Set();
  }
  publish(publishes) {
    for (const p of publishes) {
      const [name, f] = p.split(":");
      const known = this.fields.has(name);
      this.fields.set(name, f);
      const text = this.values.get(name);
      if (known) continue;
      if (text === undefined || text === "None") continue;
      for (const m of text.startsWith("[") ? parts(text.slice(1, -1)) : [text]) this.add(name, m);
    }
  }
  // (as serve/grpc.ray tells them apart: _seen, and an answer by its request)
  key(name, text) {
    return `${name} ${field(text, this.fields.get(name) ?? "id") ?? field(text, "id") ?? text}`;
  }
  add(name, text) {
    this.seen.add(this.key(name, text));
  }
  has(name, text) {
    return this.seen.has(this.key(name, text));
  }
}

const short = (text, n = 100) => (text.length > n ? `${text.slice(0, n - 3)}...` : text);

// What `.sent` said is known to be complete for all events but the last few,
// of a program that runs: those are left for later.
const HELD_BACK = 20;
const AGAIN = Symbol("again");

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
    this.dead = null; // the event that ended the current release's program
    this.now = this.old = null; // the last run() of each program
    this.values = null; // the old one's variables before the first event
    this.writes = { now: new Map(), old: new Map() };
    this.publishes = [...new Set([...(this.cur.publishes ?? []), ...(this.prev.publishes ?? [])])];
    this.placed = new Set(); // `NAME TEXT` of what was sent, once each
    this.told = new Set(); // ... and of what the current release's program made
    this.failures = []; // the failures that were answered: [{event, name, text}]
    this.sent = this.unsent = null; // Sent, below
    this.extras = []; // what the old release would send besides: [{event, name, text}]
    this.problems = []; // [[event, text]]
    this.notes = [];
    this.aside = [];
    this.inputs = new Set();
    this.ignored = new Map(); // `NAME.FIELD` -> how many events give it, and only the current release reads it
    this.counts = { applies: 0, refused: 0, repeated: 0, different: 0, missing: 0 };
  }

  // Take in the events that came since, but the last `hold`. Returns how many.
  step(hold = 0) {
    for (;;) {
      const { before, events, last } = eventsOf(this.path, this.cur);
      const from = this.events.length;
      const to = Math.max(from, events.length - hold);
      this.last = last;
      if (this.now && to === from && hold > 0) return 0;
      try {
        this.take(before, events, from, to);
        return to - from;
      } catch (e) {
        if (e !== AGAIN) throw e;
        this.begin(); // (something was sent since for an event taken in before)
      }
    }
  }

  event(i) {
    const e = this.events[i];
    return `event ${i + 1}${e ? ` (${short(e.line.toString(), 80)})` : ""}`;
  }

  problem(i, text) {
    this.problems.push([i, text]);
  }

  // Which event produced each value that was sent since the last step: for
  // each event from `from` on, {name -> [text]}, and from - 1 for those
  // before the first event of all. (A value sent again, to a request that
  // was repeated, is one.) all: the events, those not taken in yet too;
  // said: of the events from `from` on.
  placeSent(all, from, said) {
    const { placed } = this;
    const taken = this.events.length;
    const by = new Map(); // event -> name -> [text]
    const position = ({ segment, offset }) => {
      let i = all.length - 1;
      while (i >= 0 && (all[i].segment > segment || (all[i].segment === segment && all[i].offset > offset))) i--;
      return i;
    };
    for (const rec of readSent(this.cur)) {
      const last = position(rec);
      if (last >= taken) continue;
      for (const [name, texts] of Object.entries(rec.sent)) {
        for (const text of texts) {
          const id = `${name} ${text}`;
          if (placed.has(id)) continue;
          if (last < from - 1 || (from > 0 && this.told.has(id))) throw AGAIN;
          placed.add(id);
          if (name.endsWith("_response_error") && field(text, "code")) {
            this.failures.push({ event: last, name, text });
            continue;
          }
          let i = last;
          const told = [`%${name} + ${text}`, `%${name} = ${text}`];
          while (i >= from && !said[i - from].some((l) => told.includes(l))) i--;
          if (i < from) i = last;
          if (!by.has(i)) by.set(i, new Map());
          const names = by.get(i);
          names.set(name, [...(names.get(name) ?? []), text]);
        }
      }
    }
    return by;
  }

  // Take in the events of all from `from` up to `to`: both programs run on
  // them.
  take(before, all, from, to) {
    const { cur, prev, publishes, counts } = this;
    this.events = all.slice(0, to);
    const fresh = all.slice(from, to);
    let said = fresh.map(() => []);
    let known = 0;
    if (this.dead === null) {
      const { base, lines } = this.now ? { base: this.now.state.subarray(0, -1), lines: [] } : before;
      const now = runApart(cur, base, lines, fresh.map((e) => ({ line: e.line, given: null, sent: null })), !!this.now || !!cur.rolledBack);
      said = now.said;
      known = now.crash ?? fresh.length;
      if (now.crash !== null) this.dead = from + now.crash;
      this.now = now;
      for (const [p, data] of now.writes) this.writes.now.set(p, data);
    }
    const { now } = this;
    const became = said.map(outcome);
    const by = this.placeSent(all, from, said);
    for (const names of by.values()) {
      for (const n of names.keys()) if (!publishes.some((p) => p.split(":")[0] === n)) publishes.push(n);
    }

    const steps = [];
    const given = []; // for each step: {event, taken}
    const step = (i, line, what, taken) => {
      steps.push({ line, given: what, sent: by.get(i) ?? null });
      given.push({ event: i, taken });
    };
    if (by.has(from - 1)) step(from - 1, null, null, false);
    for (let k = 0; k < known; k++) {
      const i = from + k;
      const { applied, keys, repeated: again } = became[k];
      if (applied === null && again === null && !by.has(i)) {
        if (now.errors[k]) counts.refused++; // (not a line the program could read)
        continue;
      }
      const taken = applied === "1" || applied === "part";
      if (!taken) again ? counts.repeated++ : counts.refused++;
      // (a line that is no event to the current release isn't given: only
      // what was sent for it is put in place)
      if (applied === null && again === null) step(i, null, null, taken);
      else step(i, fresh[k].line, taken ? { keys, repeated: again, refused: false } : { keys: {}, repeated: null, refused: true }, taken);
    }
    // (an event that ends the old release's program is left out, and it is
    // run again without it)
    const ends = new Map(); // step -> why
    const base = (this.old ? this.old.state : readFileSync(endStatePath(prev))).subarray(0, -1);
    let old;
    for (;;) {
      old = runApart(prev, base, [], steps.map((s, i) => (ends.has(i) ? { ...s, line: null, given: null } : s)), true);
      if (old.crash === null) break;
      if (ends.has(old.crash) || ends.size === MAX_CRASHES) throw new Error(`release ${prev.number}'s program ends at ${this.event(given[old.crash].event)}: ${old.why}`);
      ends.set(old.crash, old.why);
    }
    this.old = old;
    for (const [p, data] of old.writes) this.writes.old.set(p, data);
    this.values ??= old.values;
    this.sent ??= new Sent(this.values);
    this.unsent ??= new Sent(new Map());
    const { sent, unsent } = this;
    sent.publish(publishes);
    unsent.publish(publishes);
    for (const l of said.flat()) {
      const f = PUT.exec(l);
      if (!f || !sent.fields.has(f[1])) continue;
      unsent.add(f[1], f[2]);
      this.told.add(`${f[1]} ${f[2]}`);
    }

    steps.forEach((s, k) => {
      const { event, taken } = given[k];
      this.compare(given[k], old.said[k], old.errors[k], ends.get(k), by);
      const { applied } = outcome(old.said[k]);
      if (!taken || (applied !== "1" && applied !== "part")) return;
      for (const l of old.said[k]) {
        if (!l.startsWith("unread ") || said[event - from].includes(l)) continue;
        const f = l.split(" ").slice(1).join(".");
        this.ignored.set(f, (this.ignored.get(f) ?? 0) + 1);
      }
    });
    for (let k = known; k < fresh.length; k++) {
      const i = from + k;
      this.problem(i, i === this.dead ? `${this.event(i)} ends the current release's program, so what became of it isn't known: ${now.why}`
        : `${this.event(i)} comes after one that ends the current release's program`);
      this.aside.push(fresh[k].line);
    }
    for (const l of [...old.said, ...said].flat()) if (l.startsWith("key ")) this.inputs.add(l.split(" ")[1]);
  }

  // What the old release did with an event, and with what was sent for it.
  compare({ event: i, taken }, said, errors, ended, by) {
    const { sent, counts } = this;
    const { applied, repeated: again } = outcome(said);
    const event = this.event(i);
    if (taken) {
      if (ended !== undefined) this.problem(i, `${event} ends the program: ${ended}`);
      else if (applied === "part") this.problem(i, `${event} is applied in part only: ${reason(errors)}`);
      else if (applied === null && again !== null) this.notes.push(`${event} repeats one that came before, and is ignored`);
      else if (applied !== "1") this.problem(i, `${event} can't be applied: ${reason(errors) || "it isn't an event of the program"}`);
      if (ended !== undefined || (applied !== "1" && applied !== "part" && again === null)) this.aside.push(this.events[i].line);
      else counts.applies++;
    }
    for (const [name, texts] of by.get(i) ?? []) for (const t of texts) sent.add(name, t);
    for (const l of said) {
      const m = /^sent (\S+) (.*?) (same|missing|refused|differs (.*))$/s.exec(l);
      if (m) {
        const [, name, key, how, own] = m;
        const what = `${name}${key === "None" ? "" : ` ${key}`}, sent at ${event}`;
        if (how === "refused") {
          this.problem(i, `${what}, can't be kept: ${this.values.has(name) ? reason(errors) : `the release has no ${name}`}`);
        } else if (how === "missing") {
          if (taken) this.problem(i, `${what}, would not have been sent`);
          else this.notes.push(`${what}, answers an event that was refused: it is kept`);
          counts.missing += taken;
        } else if (own) {
          this.problem(i, `${what}, would have been ${short(own)}`);
          counts.different++;
        }
        continue;
      }
      const f = PUT.exec(l);
      if (f && sent.fields.has(f[1]) && f[2] !== "None" && !sent.has(f[1], f[2])) {
        sent.add(f[1], f[2]);
        this.extras.push({ event: i, name: f[1], text: f[2] });
      }
    }
  }

  // {events: how many, last: the journal's last segment, problems ([text]),
  // notes ([text]), counts, ignored ([text]: the fields that the old release
  // doesn't read), differs ([text]), aside ([line]), state (the old
  // release's), theirs (the current one's, or null), writes ([[path,
  // contents]])}
  result() {
    const { old, now, sent } = this;
    const problems = [...this.problems];
    const notes = [...this.notes];
    const counts = { ...this.counts, extra: 0 };
    const request = (name, text) => field(text, sent.fields.get(name) ?? "id");
    for (const { event: i, name, text } of this.extras) {
      // (what the current release would have sent, too, had it been waited
      // for, say: that it wasn't has nothing to do with the rollback)
      if (this.unsent.has(name, text)) continue;
      if (this.failures.some((x) => x.name === `${name}_error` && field(x.text, "request_id") === request(name, text))) continue; // (below)
      problems.push([i, `${name}, not sent, would have been sent at ${this.event(i)}: ${short(text)}`]);
      counts.extra++;
    }
    for (const f of this.failures) {
      // (an answer that was a failure: the old release's must be one, too)
      const name = f.name.slice(0, -"_error".length);
      const rid = field(f.text, "request_id");
      if (old.end.has(name) && listed(old.end.get(name)).some((m) => request(name, m) === rid)) {
        problems.push([f.event, `${name} to request ${rid}, a failure at ${this.event(f.event)}, would have been an answer`]);
        counts.different++;
      }
    }
    // (in an order that doesn't depend on the steps: they are named by it)
    problems.sort(([i, a], [j, b]) => i - j || (a < b ? -1 : a > b ? 1 : 0));

    const differs = [];
    for (const [name, text] of old.end) {
      if (name.endsWith("_error") || this.inputs.has(name) || !now.end.has(name) || now.end.get(name) === text) continue;
      const theirs = now.end.get(name);
      if (!text.startsWith("[") || !theirs.startsWith("[")) differs.push(`${name} ${short(theirs, 40)} -> ${short(text, 40)}`);
      else {
        const mine = new Set(listed(text));
        const have = new Set(listed(theirs));
        const keys = new Set([...[...mine].filter((m) => !have.has(m)), ...[...have].filter((m) => !mine.has(m))].map((m) => field(m, "id") ?? m));
        if (keys.size) differs.push(`${keys.size} of ${name}`);
      }
    }
    const writes = filesOf(this.cur, this.writes.now, this.writes.old, notes);
    return { events: this.events.length, last: this.last, problems: problems.map(([, text]) => text), notes, counts, differs,
      ignored: [...this.ignored].sort(([a], [b]) => (a < b ? -1 : 1)).map(([f, n]) => `${f} (${some(n, "event")})`),
      aside: this.aside, state: old.state, theirs: now.state, writes };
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

const day = (rel) => `release ${rel.number} (${rel.date.slice(0, 16).replace("T", " ")} UTC)`;
const some = (n, one, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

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
  const cur = currentRelease(path);
  if (!cur) throw new Error(`${path}.releases has no release: only what ran with --releases can be rolled back`);
  if (cur.pending) {
    if (mode === "check") throw new Error("the last rollback was cut short: start the program, or run --rollback again, to finish it");
    const why = finishRollback(path, cur);
    say(`The last rollback was cut short, and is finished now: ${day(cur)} is current.${why ? ` Files not written: ${why}` : ""}`);
    return why ? 1 : 0;
  }
  const running = runningNow(path);
  if (mode === "check") {
    const r = new Rehearsal(path, cur, releaseBefore(path, cur));
    r.step();
    return report(r, mode, say, running ? "the program is still running" : null).passed ? 0 : 1;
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
      const { passed, result } = report(r, mode, say);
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
    report(r, mode, say, "the program goes on");
    return 1;
  }
  server.pause();
  r.step();
  const { passed, result } = report(r, mode, say, "the program goes on");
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
  if (!existsSync(endStatePath(prev))) throw new Error(`${day(prev)} has no saved state to go back to`);
  if (cur.site && !prev.site) throw new Error(`${day(prev)} was recorded without what bin/raisinserve serves it from`);
  return prev;
}

const listId = (cur, problems) => sha256(JSON.stringify([cur.id, cur.number, problems])).slice(0, 8);

// Say what the rollback comes to. going: what the program does, if it runs.
// Returns {passed: does it go ahead (or, for mode "check", could it), result}.
function report(r, mode, say, going = null) {
  const { cur, prev } = r;
  const result = r.result();
  const { counts, aside, writes, problems, notes, differs, ignored } = result;
  say(`Roll back ${day(cur)} to ${prev.rolledBack ? `${day(prev)}, itself a rollback` : day(prev)}. ${some(result.events, "event")} since then.`);
  say(`  ${some(counts.applies, "applies", "apply")}`);
  if (counts.refused) say(`  ${counts.refused.toLocaleString("en-US")} refused, and ${counts.refused === 1 ? "stays" : "stay"} so`);
  if (counts.repeated) say(`  ${counts.repeated.toLocaleString("en-US")} repeated, and ignored`);
  if (aside.length) say(`  ${aside.length.toLocaleString("en-US")} set aside`);
  say(`Sent to other systems: ${counts.different} different, ${counts.extra} extra, ${counts.missing} missing`);
  if (ignored.length) say(`Fields that release ${prev.rolledBack?.of ?? prev.number} doesn't read, and ignores: ${ignored.join(", ")}`);
  if (differs.length) say(`State that will differ: ${differs.join(", ")}`);
  if (writes.length) say(`Files that will change: ${short(writes.map(([p]) => p).join(", "), 1000)}`);
  const list = (texts, before) => {
    for (const t of texts.slice(0, MAX_LISTED)) say(`${before}${t}`);
    if (texts.length > MAX_LISTED) say(`${before}... and ${texts.length - MAX_LISTED} more`);
  };
  list(notes, "Note: ");
  const id = listId(cur, problems);
  const failed = problems.length > 0;
  if (failed) {
    say("");
    list(problems, "  ");
    say(`Check failed: ${some(problems.length, "problem")} (list ${id}).`);
  } else say("Check passed.");
  // (a list accepted again, by mistake, mustn't undo the rollback)
  const accepting = mode.startsWith("accept:");
  const passed = accepting ? failed && mode === `accept:${id}` : !failed;
  if (mode === "check" || !passed) {
    if (accepting && !failed) say("There is no problem to accept: --rollback alone does it.");
    if (failed && accepting) say(`That isn't the list you accepted (${mode.slice("accept:".length)}).`);
    say("Nothing was changed.");
    if (going) say(`Checked up to event ${result.events.toLocaleString("en-US")}; ${going}, and later events aren't covered.`);
    if (failed) say(`To roll back all the same: --rollback=accept:${id}`);
  }
  return { passed, result };
}

// The switch, to the state that the rehearsal ended with (r: its
// result()). The state of the release that goes is kept, so that the
// rollback can be rolled back. write: also write files as it says.
function change(path, cur, r, say, write = true) {
  const prev = releaseBefore(path, cur);
  if (r.theirs) replaceFile(endStatePath(cur), r.theirs);
  const through = r.last + 1;
  const contents = new Map();
  for (const [, key] of [...prev.files, ...prev.reads]) if (key !== null) contents.set(key, contentOf(prev, key));
  const writes = r.writes.map(([p, data]) => [p, sha256(data)]);
  const { dir, number, start, rolledBack, pending, ...rec } = prev;
  const held = r.writes.map(([p]) => [p, contentsNow(resolve(cur.cwd ?? ".", p))]);
  const next = beginRelease(path, cur, {
    ...rec, date: new Date().toISOString(), start: { segment: through, offset: 0, check: sha256("") }, through,
    cwd: cur.cwd, rolledBack: { number: cur.number, id: cur.id, of: rolledBack?.of ?? prev.number }, pending: true,
  }, releaseProgram(prev), contents, {
    start: Buffer.concat([Buffer.from(snapshotHeader(through, prev.shards?.n)), r.state]),
    writes: Buffer.from(JSON.stringify(writes)),
    aside: Buffer.concat(r.aside.flatMap((l) => [l, Buffer.from("\n")])),
    replaced: Buffer.from(held.map(([p, d]) => JSON.stringify({ path: p, key: d && sha256(d) }) + "\n").join("")),
    ...Object.fromEntries([...r.writes, ...held].filter(([, d]) => d).map(([, d]) => [`files/${sha256(d)}`, d])),
  });
  const why = finishRollback(path, next, write);
  say(`Rolled back: ${day(next)} is release ${next.rolledBack.of}'s program. Starting release ${next.rolledBack.number}'s runs this one instead, until the program is changed (--release runs it as it is).`);
  if (r.aside.length) say(`The events set aside are in ${join(next.dir, "aside")}`);
  if (why) say(`Files not written: ${why}`);
  return why ? 1 : 0;
}
