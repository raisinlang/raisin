// rollback.mjs — going back to the release before the current one
// (host/run.mjs --journal=FILE --rollback; EXTENSIONS.md, "Rolling back").
//
// The old release goes on from its own state, as it was when the current
// one began, and is given the events that the current one accepted since,
// with the keys it gave them. That is worked out apart, from what
// release.mjs keeps, with nothing printed, written or sent:
//
// 1. The current release's program is run again on its events, which gives
//    what became of each (run(), with "\0results": compiler/ext/reactive.ray,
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
import { hostLines } from "./changes.mjs";
import { replaceFile } from "./files.mjs";
import { SNAPSHOT_HEADER, restoreLine, segments, validLines } from "./journal.mjs";
import {
  beginRelease, contentOf, contentsNow, currentRelease, endStatePath, finishRollback, notRunning, nowRunning, readReplaced,
  readSent, recordedInputs, releaseAt, releaseProgram, runningNow,
} from "./release.mjs";
import { loadModule, runModule } from "./wasmhost.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const MAX_CRASHES = 20;
const MAX_LISTED = 50; // of a kind, in the report
const PUT = /^%(\S+) [+=] (.*)$/s; // (what "\0changes" says: name, value)

// The parts of text between its commas that are in no bracket or string
// (text: what is inside a list, or struct(...), as repr writes it).
export function parts(text) {
  const out = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
    } else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "," && depth === 0) {
      out.push(text.slice(from, i).trim());
      from = i + 1;
    }
  }
  const last = text.slice(from).trim();
  if (last) out.push(last);
  return out;
}

// Field f of the struct that text writes, as text, or undefined.
export function field(text, f) {
  if (!text.startsWith("struct(")) return undefined;
  const p = parts(text.slice("struct(".length, -1)).find((x) => x.startsWith(`${f} = `));
  return p?.slice(f.length + 3);
}

// The journal's lines since release rel began: [{line, segment, offset}],
// where each ends (as sentLog counts); and before: the lines, and state,
// that the journal had before those.
function eventsOf(path, rel) {
  const { start } = rel;
  const events = [];
  const before = [];
  if (rel.through > 0) before.push(restoreLine(readState(join(rel.dir, "start"))));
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
      if (k <= start.segment || (k === start.segment + 1 && offset <= start.offset)) before.push(line);
      else events.push({ line, segment: k - 1, offset });
    }
  }
  // (a program that runs took a snapshot meanwhile: FILE isn't what it was)
  return lastSegment() === last ? { before, events, last } : eventsOf(path, rel);
}

// The state in a file that starts with a line about it (a snapshot).
function readState(file) {
  const data = readFileSync(file);
  return data.subarray(data.indexOf(10) + 1, data.length - 1);
}

// Run release rel's program apart: on the lines of before, then on steps,
// [{commands, line or null, after}] (commands and after: the host's, without
// their NUL byte). Returns {said: for each step, the lines the program told
// its host, errors: for each, what it wrote on standard error, values: the
// variables at the start of the steps and end: at their end (name -> text),
// state (a Buffer; own: before starts with a state of the program's own),
// writes: path -> contents, all of them, crash: the number
// of the step that it didn't get through, or null, and why}.
function run(rel, before, steps, own) {
  const queue = [];
  for (const line of before) queue.push([-2, line]);
  const command = (i, text) => queue.push([i, Buffer.from(`\0${text}`)]);
  command(-2, "results");
  command(-1, "changes");
  steps.forEach((s, i) => {
    for (const c of s.commands) command(i, c);
    if (s.line) queue.push([i, s.line]);
    for (const c of s.after) command(i, c);
  });
  command(steps.length, "changes");
  command(steps.length + 1, "dump");
  const said = steps.map(() => []);
  const errors = steps.map(() => "");
  const values = new Map();
  const end = new Map();
  const writes = new Map();
  let state = null;
  let at = -2;
  let next = 0;
  let last = "";
  let ended = false;
  const status = runModule(loadModule(releaseProgram(rel)), {
    ...recordedInputs(rel),
    progArgs: rel.args,
    stderr: (t) => {
      last += t;
      if (at >= 0 && at < steps.length) errors[at] += t;
    },
    host: hostLines((l) => {
      if (at === steps.length + 1) state = Buffer.from(l.slice("snapshot ".length) + "\n");
      else if (at >= 0 && at < steps.length) said[at].push(l);
      else if (at !== -2) {
        const m = /^%(\S+) = (.*)$/s.exec(l);
        if (m) (at === -1 ? values : end).set(m[1], m[2]);
      }
    }),
    writeFile: (p, data) => writes.set(p, Buffer.from(data)),
    // (as host/run.mjs: not startup's, if a state of its own comes next)
    beforeWrite: (paths, update) => !(update && own && next === 0),
    readLine: (b) => {
      if (b !== 0) return null;
      if (next === queue.length) {
        ended = true;
        return null;
      }
      const [i, line] = queue[next++];
      queue[next - 1] = null;
      at = i;
      last = "";
      return line;
    },
  });
  const crash = ended && status === 0 ? null : at;
  if (last.includes("unknown command from the host")) {
    throw new Error(`release ${rel.number} was recorded by a raisin that couldn't roll back yet`);
  }
  if (crash !== null && (crash < 0 || crash >= steps.length)) {
    throw new Error(`release ${rel.number}'s program can't be run on its own state: ${reason(last) || `exit status ${status}`}`);
  }
  if (crash === null && !state) throw new Error(`release ${rel.number}'s state can't be written: ${reason(last)}`);
  return { said, errors, values, end, writes, state, crash, why: reason(last) || `it ended with status ${status}` };
}

const reason = (text) => (text.trim().split("\n").pop() ?? "").replace(/^<stdin>:\d+(:\d+)?: /, "").replace(/^update not applied: /, "");

// What became of a line's event, from what the program said of it.
function outcome(said) {
  const out = { applied: null, keys: [], repeated: null };
  for (const l of said) {
    if (l.startsWith("applied ")) out.applied = l.slice("applied ".length);
    else if (l.startsWith("repeated ")) out.repeated = l.slice("repeated ".length);
    else if (l.startsWith("key ")) {
      const [, name, ...key] = l.split(" ");
      out.keys.push(`"${name}": ${key.join(" ")}`);
    }
  }
  return out;
}

// Which event produced each value that was sent: for each event, {name ->
// [text]}, and -1 for those before the first; and the failures that were
// answered. (A value sent again, to a request that was repeated, is one.)
function placeSent(log, events, said) {
  const by = new Map(); // event -> name -> [text]
  const failures = [];
  const done = new Set();
  const position = ({ segment, offset }) => {
    let i = events.length - 1;
    while (i >= 0 && (events[i].segment > segment || (events[i].segment === segment && events[i].offset > offset))) i--;
    return i;
  };
  for (const rec of log) {
    const last = position(rec);
    for (const [name, texts] of Object.entries(rec.sent)) {
      for (const text of texts) {
        if (done.has(`${name} ${text}`)) continue;
        done.add(`${name} ${text}`);
        if (name.endsWith("_response_error") && field(text, "code")) {
          failures.push({ event: last, name, text });
          continue;
        }
        let i = last;
        const told = [`%${name} + ${text}`, `%${name} = ${text}`];
        while (i >= 0 && !said[i].some((l) => told.includes(l))) i--;
        if (i < 0) i = last;
        if (!by.has(i)) by.set(i, new Map());
        const names = by.get(i);
        names.set(name, [...(names.get(name) ?? []), text]);
      }
    }
  }
  return { by, failures };
}

// The members sent of the variables that are sent (publishes: --publishes's
// NAME or NAME:FIELD), at first those in values. Two with the same key are
// one.
class Sent {
  constructor(publishes, values) {
    this.fields = new Map(publishes.map((p) => p.split(":")));
    this.seen = new Set();
    for (const name of this.fields.keys()) {
      const text = values.get(name);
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

// Work out the rollback of release cur to release prev: {events, problems
// ([text]), notes ([text]), counts, state, aside ([line]), writes ([[path,
// contents]]), current: run() of cur}.
function rehearse(path, cur, prev) {
  const { before, events, last } = eventsOf(path, cur);
  const problems = [];
  const notes = [];
  const event = (i) => `event ${i + 1}${events[i] ? ` (${short(events[i].line.toString(), 80)})` : ""}`;
  const now = run(cur, before, events.map((e) => ({ commands: [], line: e.line, after: [] })), !!cur.rolledBack);
  const known = now.crash ?? events.length;
  const became = now.said.map(outcome);
  const { by, failures } = placeSent(readSent(cur), events, now.said);

  const publishes = [...new Set([...(cur.publishes ?? []), ...(prev.publishes ?? [])])];
  for (const names of by.values()) {
    for (const n of names.keys()) if (!publishes.some((p) => p.split(":")[0] === n)) publishes.push(n);
  }
  const steps = [];
  const given = []; // for each step: {event, taken}
  const sentTo = (i) => {
    const names = by.get(i);
    if (!names) return null;
    return `sent {${[...names].map(([n, ts]) => `"${n}": [${ts.join(", ")}]`).join(", ")}}`;
  };
  const step = (i, line, commands, taken) => {
    const sent = sentTo(i);
    steps.push({ commands: sent ? [...commands, sent] : commands, line, after: sent ? ["settle"] : [] });
    given.push({ event: i, taken });
  };
  if (by.has(-1)) step(-1, null, [], false);
  let refused = 0;
  let repeated = 0;
  for (let i = 0; i < known; i++) {
    const { applied, keys, repeated: again } = became[i];
    if (applied === null && again === null && !by.has(i)) {
      if (now.errors[i]) refused++; // (not a line the program could read)
      continue;
    }
    const taken = applied === "1" || applied === "part";
    if (!taken) again ? repeated++ : refused++;
    const what = taken ? [keys.length && `"keys": {${keys.join(", ")}}`, again && `"repeated": ${again}`].filter(Boolean) : ['"refused": True'];
    // (a line that is no event to the current release isn't given: only what
    // was sent for it is put in place)
    step(i, applied === null && again === null ? null : events[i].line, what.length ? [`given {${what.join(", ")}}`] : [], taken);
  }
  // (an event that ends the old release's program is left out, and it is
  // run again without it)
  const ends = new Map(); // step -> why
  let old;
  for (;;) {
    old = run(prev, [restoreLine(readFileSync(endStatePath(prev)).subarray(0, -1))],
      steps.map((s, i) => (ends.has(i) ? { ...s, line: null, commands: s.commands.filter((c) => c.startsWith("sent ")) } : s)), true);
    if (old.crash === null) break;
    if (ends.has(old.crash) || ends.size === MAX_CRASHES) throw new Error(`release ${prev.number}'s program ends at ${event(given[old.crash].event)}: ${old.why}`);
    ends.set(old.crash, old.why);
  }

  const aside = [];
  let applies = 0;
  const sent = new Sent(publishes, old.values);
  // (what the current release would have sent, too, had it been waited for,
  // say: that it wasn't sent has nothing to do with the rollback)
  const unsent = new Sent(publishes, new Map());
  for (const l of now.said.flat()) {
    const f = PUT.exec(l);
    if (f && sent.fields.has(f[1])) unsent.add(f[1], f[2]);
  }
  const count = { different: 0, extra: 0, missing: 0 };
  steps.forEach((s, k) => {
    const { event: i, taken } = given[k];
    const { applied, repeated: again } = outcome(old.said[k]);
    if (taken) {
      if (ends.has(k)) problems.push(`${event(i)} ends the program: ${ends.get(k)}`);
      else if (applied === "part") problems.push(`${event(i)} is applied in part only: ${reason(old.errors[k])}`);
      else if (applied === null && again !== null) notes.push(`${event(i)} repeats one that came before, and is ignored`);
      else if (applied !== "1") problems.push(`${event(i)} can't be applied: ${reason(old.errors[k]) || "it isn't an event of the program"}`);
      if (ends.has(k) || (applied !== "1" && applied !== "part" && again === null)) aside.push(events[i].line);
      else applies++;
    }
    for (const [name, texts] of by.get(i) ?? []) for (const t of texts) sent.add(name, t);
    for (const l of old.said[k]) {
      const m = /^sent (\S+) (.*?) (same|missing|refused|differs (.*))$/s.exec(l);
      if (m) {
        const [, name, key, how, own] = m;
        const what = `${name}${key === "None" ? "" : ` ${key}`}, sent at ${event(i)}`;
        if (how === "refused") {
          problems.push(`${what}, can't be kept: ${old.values.has(name) ? reason(old.errors[k]) : `the release has no ${name}`}`);
        } else if (how === "missing") {
          if (taken) problems.push(`${what}, would not have been sent`);
          else notes.push(`${what}, answers an event that was refused: it is kept`);
          count.missing += taken;
        } else if (own) {
          problems.push(`${what}, would have been ${short(own)}`);
          count.different++;
        }
        continue;
      }
      const f = PUT.exec(l);
      if (f && sent.fields.has(f[1]) && f[2] !== "None" && !sent.has(f[1], f[2])) {
        sent.add(f[1], f[2]);
        if (failures.some((x) => x.name === `${f[1]}_error` && field(x.text, "request_id") === field(f[2], sent.fields.get(f[1]) ?? "id"))) continue; // (below)
        if (unsent.has(f[1], f[2])) continue;
        problems.push(`${f[1]}, not sent, would have been sent at ${event(i)}: ${short(f[2])}`);
        count.extra++;
      }
    }
  });
  for (const f of failures) {
    // (an answer that was a failure: the old release's must be one, too)
    const name = f.name.slice(0, -"_error".length);
    const rid = field(f.text, "request_id");
    const answered = old.end.has(name) && listed(old.end.get(name)).some((m) => field(m, sent.fields.get(name) ?? "id") === rid);
    if (answered) {
      problems.push(`${name} to request ${rid}, a failure at ${event(f.event)}, would have been an answer`);
      count.different++;
    }
  }
  for (let i = known; i < events.length; i++) {
    problems.push(i === known ? `${event(i)} ends the current release's program, so what became of it isn't known: ${now.why}` : `${event(i)} comes after one that ends the current release's program`);
    aside.push(events[i].line);
  }

  const inputs = new Set([...old.said, ...now.said].flat().filter((l) => l.startsWith("key ")).map((l) => l.split(" ")[1]));
  const differs = [];
  for (const [name, text] of old.end) {
    if (name.endsWith("_error") || inputs.has(name) || !now.end.has(name) || now.end.get(name) === text) continue;
    const theirs = now.end.get(name);
    if (!text.startsWith("[") || !theirs.startsWith("[")) differs.push(`${name} ${short(theirs, 40)} -> ${short(text, 40)}`);
    else {
      const have = new Set(listed(theirs));
      const mine = listed(text);
      const keys = new Set([...mine.filter((m) => !have.has(m)), ...[...have].filter((m) => !mine.includes(m))].map((m) => field(m, "id") ?? m));
      if (keys.size) differs.push(`${keys.size} of ${name}`);
    }
  }
  return { events: events.length, last, problems, notes, counts: { applies, refused, repeated, ...count }, differs, aside, state: old.state,
    now, ...filesOf(cur, prev, now, old, notes) };
}

const listed = (text) => (text.startsWith("[") ? parts(text.slice(1, -1)) : [text]);

// The files the old release is to have written: what it wrote since, else
// what they held before the current one first wrote them. One that holds
// something else than the current release wrote is left alone.
function filesOf(cur, prev, now, old, notes) {
  const replaced = readReplaced(cur);
  const at = (p) => resolve(cur.cwd ?? ".", p);
  const writes = [];
  for (const p of new Set([...old.writes.keys(), ...replaced.keys(), ...now.writes.keys()])) {
    const key = replaced.get(p);
    const want = old.writes.get(p) ?? (key ? contentOf(cur, key) : null);
    const have = contentsNow(at(p));
    if (want === null) {
      if (have) notes.push(`${p}, which only release ${cur.number} wrote, stays`);
      continue;
    }
    if (have === undefined || (have && have.equals(want))) continue; // (undefined: no file, but a device, say)
    const theirs = now.writes.get(p);
    if (have && theirs && !have.equals(theirs)) {
      notes.push(`${p} was changed by something else, and stays as it is`);
      continue;
    }
    writes.push([p, want]);
  }
  return { writes };
}

const day = (rel) => `release ${rel.number} (${rel.date.slice(0, 16).replace("T", " ")} UTC)`;
const some = (n, one, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/**
 * Roll back the journal at path, or (mode "check") only say what that would
 * do; mode "accept:<id>" goes ahead though the check fails, if its problems
 * are the list with that id. print(text) writes the report. Returns the
 * exit status: 0 if the check passed (and, but for mode "check", the
 * journal is rolled back), 1 if not.
 */
export function rollback(path, mode, print) {
  const say = (text) => print(`${text}\n`);
  const cur = currentRelease(path);
  if (!cur) throw new Error(`${path}.releases has no release: only what ran with --releases can be rolled back`);
  if (cur.pending) {
    if (mode === "check") throw new Error("the last rollback was cut short: start the program, or run --rollback again, to finish it");
    const why = finishRollback(path, cur);
    say(`The last rollback was cut short, and is finished now: ${day(cur)} is current.${why ? ` Files not written: ${why}` : ""}`);
    return why ? 1 : 0;
  }
  if (mode === "check") return tryRollback(path, mode, say, cur);
  if (runningNow(path)?.what === "rollback") throw new Error(`it is being rolled back already (process ${runningNow(path).pid})`);
  if (runningNow(path)) {
    throw new Error(`the program is running (process ${runningNow(path).pid}): stop it first, then roll back (--rollback=check works while it runs)`);
  }
  nowRunning(path, "rollback");
  try {
    return tryRollback(path, mode, say, cur);
  } finally {
    notRunning(path);
  }
}

function tryRollback(path, mode, say, cur) {
  const running = mode === "check" ? runningNow(path) : null;
  const prev = releaseAt(path, cur.number - 1);
  if (!prev) throw new Error(`${day(cur)} is the first one kept: there is none to go back to`);
  if (!existsSync(endStatePath(prev))) throw new Error(`${day(prev)} has no saved state to go back to`);
  if (cur.site && !prev.site) throw new Error(`${day(prev)} was recorded without what bin/raisinserve serves it from`);
  const r = rehearse(path, cur, prev);
  const { counts } = r;
  say(`Roll back ${day(cur)} to ${prev.rolledBack ? `${day(prev)}, itself a rollback` : day(prev)}. ${some(r.events, "event")} since then.`);
  say(`  ${some(counts.applies, "applies", "apply")}`);
  if (counts.refused) say(`  ${counts.refused.toLocaleString("en-US")} refused, and ${counts.refused === 1 ? "stays" : "stay"} so`);
  if (counts.repeated) say(`  ${counts.repeated.toLocaleString("en-US")} repeated, and ignored`);
  if (r.aside.length) say(`  ${r.aside.length.toLocaleString("en-US")} set aside`);
  say(`Sent to other systems: ${counts.different} different, ${counts.extra} extra, ${counts.missing} missing`);
  if (r.differs.length) say(`State that will differ: ${r.differs.join(", ")}`);
  if (r.writes.length) say(`Files that will change: ${short(r.writes.map(([p]) => p).join(", "), 1000)}`);
  const list = (texts, before) => {
    for (const t of texts.slice(0, MAX_LISTED)) say(`${before}${t}`);
    if (texts.length > MAX_LISTED) say(`${before}... and ${texts.length - MAX_LISTED} more`);
  };
  list(r.notes, "Note: ");
  const id = sha256(JSON.stringify([cur.id, cur.number, r.problems])).slice(0, 8);
  const failed = r.problems.length > 0;
  if (failed) {
    say("");
    list(r.problems, "  ");
    say(`Check failed: ${some(r.problems.length, "problem")} (list ${id}).`);
  } else say("Check passed.");
  if (mode === "check" || (failed && mode !== `accept:${id}`)) {
    if (failed && mode.startsWith("accept:")) say(`That isn't the list you accepted (${mode.slice("accept:".length)}).`);
    say("Nothing was changed.");
    if (running !== null) say(`Checked up to event ${r.events.toLocaleString("en-US")}; the program is still running, and later events aren't covered.`);
    if (failed) say(`To roll back all the same: --rollback=accept:${id}`);
    return failed ? 1 : 0;
  }

  // The switch. The state of the release that goes is kept, so that the
  // rollback can be rolled back.
  if (r.now.state) replaceFile(endStatePath(cur), r.now.state);
  const through = r.last + 1;
  const contents = new Map();
  for (const [, key] of [...prev.files, ...prev.reads]) if (key !== null) contents.set(key, contentOf(prev, key));
  const writes = r.writes.map(([p, data]) => [p, sha256(data)]);
  const { dir, number, start, rolledBack, pending, ...rec } = prev;
  const held = r.writes.map(([p]) => [p, contentsNow(resolve(cur.cwd ?? ".", p))]);
  cur = beginRelease(path, cur, {
    ...rec, date: new Date().toISOString(), start: { segment: through, offset: 0, check: sha256("") }, through,
    cwd: cur.cwd, rolledBack: { number: cur.number, id: cur.id, of: rolledBack?.of ?? prev.number }, pending: true,
  }, releaseProgram(prev), contents, {
    start: Buffer.concat([Buffer.from(`${SNAPSHOT_HEADER}${through}\n`), r.state]),
    writes: Buffer.from(JSON.stringify(writes)),
    aside: Buffer.concat(r.aside.flatMap((l) => [l, Buffer.from("\n")])),
    replaced: Buffer.from(held.map(([p, d]) => JSON.stringify({ path: p, key: d && sha256(d) }) + "\n").join("")),
    ...Object.fromEntries([...r.writes, ...held].filter(([, d]) => d).map(([, d]) => [`files/${sha256(d)}`, d])),
  });
  const why = finishRollback(path, cur);
  say(`Rolled back: ${day(cur)} is release ${cur.rolledBack.of}'s program. Starting release ${cur.rolledBack.number}'s runs this one instead, until the program is changed (--release runs it as it is).`);
  if (r.aside.length) say(`The events set aside are in ${join(cur.dir, "aside")}`);
  if (why) say(`Files not written: ${why}`);
  return why ? 1 : 0;
}
