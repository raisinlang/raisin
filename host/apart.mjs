// apart.mjs — running a recorded release's program again (release.mjs),
// apart from the journal: with what its top level read then, and nothing
// printed, written or sent. rollback.mjs works a rollback out with it.
//
// A release that ran partitioned (--shards: shards.mjs) is run as many
// copies again, but one after another: the shards first, each on all the
// lines, then copy 0, which gets what they said of their events. As no
// shard needs anything of another copy, that gives each copy what it got
// then, in the same order.
import { hostLines } from "./changes.mjs";
import { restoreLine } from "./journal.mjs";
import { recordedInputs, releaseProgram } from "./release.mjs";
import { Router } from "./router.mjs";
import { field, listed } from "./values.mjs";
import { loadModule, runModule } from "./wasmhost.mjs";

export const reason = (text) => (text.trim().split("\n").pop() ?? "").replace(/^<stdin>:\d+(:\d+)?: /, "").replace(/^update not applied: /, "");

const command = (text) => Buffer.from(`\0${text}`);

/**
 * Run release rel's program from the state base (a Buffer, without its last
 * "\n"; null: from none) on lines, then on steps: [{line (or null), given,
 * sent}]. given, if not null, says what became of the line's event in
 * another release: {keys: {relation: the key it was given}, repeated:
 * the repr of the names left out, or null, refused: it didn't stand}; sent,
 * if not null, what was sent to other systems for it: a Map, name ->
 * [value]. (compiler/ext/reactive.ray, "snapshots", has the commands that
 * say so to the program.) Values are source text.
 *
 * Returns {said: for each step, the lines the program told its host, errors:
 * for each, what it wrote on standard error, values: the variables at the
 * start of the steps and end: at their end (name -> text), state (a Buffer,
 * a "\n" at its end), writes: path -> contents, of all files written (but,
 * if there is a base, not at startup), crash: the number of the step that
 * the program didn't get through, or null, and why}.
 */
export function runApart(rel, base, lines, steps = [], own = base !== null) {
  const events = [...lines.map((line) => ({ line, given: null, sent: null })), ...steps];
  const program = { rel, module: loadModule(releaseProgram(rel)), count: lines.length, own };
  const run = rel.shards ? runCopies(program, base, events) : runCopy(program, 0, base, events.map(messages), []);
  const crash = run.crash === null ? null : run.crash - lines.length;
  if (run.last.includes("unknown command from the host")) {
    throw new Error(`release ${rel.number} was recorded by a raisin that couldn't roll back yet`);
  }
  if (crash !== null && (crash < 0 || crash >= steps.length)) {
    throw new Error(`release ${rel.number}'s program can't be run on its own state: ${run.why}`);
  }
  if (crash === null && !run.state) throw new Error(`release ${rel.number}'s state can't be written: ${run.why}`);
  const { said, errors, values, end, writes, state, why } = run;
  return { said: said.slice(lines.length), errors: errors.slice(lines.length), values, end, writes, state, crash, why };
}

// The state (a Buffer, a "\n" at its end) of a program run in shards
// (router.mjs's shardsOf()), after lines from the state base (as runApart's).
// opts: what its top level reads (runModule's), for each copy anew. spent: as
// stateAfter()'s, for all copies.
export function shardsState(module, progArgs, sharded, base, lines, opts, spent = { ms: 0 }) {
  return stateOf({ module, args: progArgs, shards: sharded }, base, lines, opts, { spent }).state;
}

// The same of any program ({module, args, shards: as shardsOf() says, or
// null}): {state, writes: what it wrote, path -> contents, if writes is true}.
// own: is base a state of this program's (then what it writes at startup is
// older than what it wrote on the way to base).
export function stateOf({ module, args, shards }, base, lines, opts, { spent = { ms: 0 }, writes = false, own = base !== null } = {}) {
  const program = { rel: { args, shards }, module, count: lines.length, own, stateOnly: { opts, spent, writes } };
  const events = lines.map((line) => ({ line, given: null, sent: null }));
  const run = shards ? runCopies(program, base, events) : runCopy(program, 0, base, events.map(messages), []);
  if (run.crash !== null || !run.state) throw new Error(run.why);
  return { state: run.state, writes: run.writes };
}

const givenLine = ({ keys, repeated, refused }) => {
  const what = refused ? ['"refused": True'] : [
    Object.keys(keys).length > 0 && `"keys": {${Object.entries(keys).map(([n, k]) => `"${n}": ${k}`).join(", ")}}`,
    repeated && `"repeated": ${repeated}`,
  ].filter(Boolean);
  return what.length ? [command(`given {${what.join(", ")}}`)] : [];
};
const sentLine = (sent) => command(`sent {${[...sent].map(([n, ts]) => `"${n}": [${ts.join(", ")}]`).join(", ")}}`);

// What a copy is sent for an event: the lines of its own (its event, and
// commands), and what was sent to other systems of its variables.
const around = (sent, own) => (sent?.size ? [sentLine(sent), ...own, command("settle")] : own);
const messages = ({ line, given, sent }) => around(sent, [...(given ? givenLine(given) : []), ...(line ? [line] : [])]);

// Run one copy (k; 0: the only one, or the global one) from base, on what
// each event sends it ([[Buffer]]), after the commands first. As runApart
// returns, but for all events: crash is the event (or events.length: after
// the last; -1: before the first), and last, what it wrote last on standard
// error.
function runCopy({ rel, module, count, own, stateOnly = null }, k, base, events, first) {
  const START = -1;
  const VALUES = -2;
  const END = events.length;
  const DUMP = END + 1;
  const queue = [...first, ...(base ? [restoreLine(base)] : [])].map((m) => [START, m]);
  events.forEach((ms, i) => {
    if (i === count && !stateOnly) queue.push([VALUES, command("results")], [VALUES, command("changes")]);
    for (const m of ms) queue.push([i, m]);
  });
  if (stateOnly) queue.push([DUMP, command("dump")]);
  else {
    if (events.length === count) queue.push([VALUES, command("results")], [VALUES, command("changes")]);
    queue.push([END, command("changes")], [DUMP, command("dump")]);
  }
  const said = events.map(() => []);
  const errors = events.map(() => "");
  const values = new Map();
  const end = new Map();
  const writes = new Map();
  let state = null;
  let at = START;
  let next = 0;
  let last = "";
  let ended = false;
  let since = 0;
  const status = runModule(module, {
    ...(stateOnly ? stateOnly.opts : recordedInputs(rel)),
    progArgs: rel.args,
    stderr: (t) => {
      last += t;
      if (at >= 0 && at < END) errors[at] += t;
    },
    host: hostLines((l) => {
      if (at === DUMP) state = Buffer.from(l.slice("snapshot ".length) + "\n");
      else if (at >= 0 && at < END) said[at].push(l);
      else if (at === VALUES || at === END) {
        const m = /^%(\S+) = (.*)$/s.exec(l);
        if (m) (at === VALUES ? values : end).set(m[1], m[2]);
      }
    }),
    writeFile: (p, data) => writes.set(p, Buffer.from(data)),
    // (as when it runs: not startup's, if a state of its own comes next; nor
    // a shard's)
    beforeWrite: (paths, update) => (!stateOnly || stateOnly.writes) && k === 0 && !(update && own && next === 0),
    readLine: (before) => {
      if (before !== 0) return null;
      if (stateOnly) {
        const now = performance.now();
        if (at >= 0 && at < END) stateOnly.spent.ms += now - since;
        since = now;
      }
      if (next === queue.length) {
        ended = true;
        return null;
      }
      const [i, line] = queue[next];
      queue[next++] = null;
      at = i;
      last = "";
      return line;
    },
  });
  const crash = ended && status === 0 ? null : at === VALUES ? count - 1 : at;
  return { said, errors, values, end, writes, state, crash, last, why: reason(last) || `it ended with status ${status}` };
}

// Run a partitioned program's copies: as runCopy(), for them all.
function runCopies(program, base, events) {
  const { shards } = program.rel;
  const router = new Router(shards);
  const states = base ? splitLines(base) : null;
  const before = states ? JSON.parse(states[0]).n : 0;
  if (states) router.restore(JSON.parse(states[0]));
  const first = (k) => [Buffer.from(router.keysOf(k)), ...(router.reports ? [command("report")] : [])];
  let count = before;
  const parts = events.map(({ line, given, sent }) => {
    count += line !== null;
    const to = line && router.route(line.toString(), given?.keys);
    return { line, given, to, sent: sent && sentTo(router, sent) };
  });
  const runs = [];
  for (let k = 1; k <= shards.n; k++) {
    runs[k] = runCopy(program, k, states?.[k + 1], parts.map(({ line, given, to, sent }) => {
      const mine = to && to.owner === k && !given?.refused;
      return around(sent?.[k], [...(mine && given ? givenLine(given) : []), ...(line ? [Buffer.from(mine ? to.own : "")] : [])]);
    }), first(k));
  }
  // (what ends a copy ends the program)
  const crash = Math.min(...runs.slice(1).map((r) => r.crash ?? events.length + 2));
  const global = parts.slice(0, Math.max(0, crash)).map(({ line, given, to, sent }, i) => {
    let own = [];
    if (to && to.owner === 0) own = [...(given ? givenLine(given) : []), Buffer.from(to.refused ? "" : to.out)];
    else if (to) {
      const said = runs[to.owner].said[i];
      const applied = given?.refused ? false : stood(said) ?? (given?.repeated ? true : undefined);
      const { before: first, line: rest, after } = router.forGlobal(to.time, applied,
        said.filter((l) => l.startsWith("transaction ")).map((l) => l.slice("transaction ".length)));
      own = [...first, rest, ...after].map((m) => Buffer.from(m));
    }
    return around(sent?.[0], own);
  });
  runs[0] = runCopy({ ...program, count: Math.min(program.count, global.length) }, 0, states?.[1], global, []);
  const failed = runs.reduce((a, b) => ((b.crash ?? Infinity) < (a.crash ?? Infinity) ? b : a));

  const said = parts.map(({ to }, i) => {
    if (failed.crash !== null && i >= failed.crash) return [];
    const shard = runs.slice(1).flatMap((r) => r.said[i]).filter((l) => !l.startsWith("transaction "));
    // (whether the event stood is the shard's to say)
    const mine = runs[0].said[i] ?? [];
    return [...shard, ...(to?.owner && shard.some((l) => l.startsWith("applied ")) ? mine.filter((l) => !l.startsWith("applied ")) : mine)];
  });
  const errors = parts.map(({ to }, i) => runs.map((r) => r.errors[i] ?? "").join("") + (to?.refused ? to.refused + "\n" : ""));
  const all = (which) => {
    const out = new Map(runs[0][which]);
    for (const name of out.keys()) {
      if (router.isMerged(name)) out.set(name, `[${runs.slice(1).flatMap((r) => listed(r[which].get(name) ?? "[]")).join(", ")}]`);
    }
    return out;
  };
  const whole = failed.crash === null && runs.every((r) => r.state);
  return {
    said, errors, values: all("values"), end: failed.crash === null ? all("end") : new Map(), writes: runs[0].writes,
    state: whole ? Buffer.concat([Buffer.from(JSON.stringify(router.state(count)) + "\n"), ...runs.map((r) => r.state)]) : null,
    crash: failed.crash, last: runs.map((r) => r.last).join(""), why: (runs.find((r) => failed.crash === null && !r.state) ?? failed).why,
  };
}

// The events that release rel's program takes: {ids: the fields that say
// which member an event is for, inputs: Map, a variable's name -> {needs:
// the fields it must have, reads: a Set of those that the program reads, or
// null if that may be any}}; null if the program can't say ("\0inputs" in
// compiler/ext/reactive.ray: one recorded before that was there).
export function inputsOf(rel) {
  const queue = [command("inputs")];
  const ids = new Set();
  const inputs = new Map();
  const status = runModule(loadModule(releaseProgram(rel)), {
    ...recordedInputs(rel),
    progArgs: rel.args,
    stderr: () => {},
    host: hostLines((l) => {
      const [kind, ...rest] = l.split(" ");
      const names = (s) => (s ? s.split(",") : []);
      if (kind === "ids") for (const f of rest) ids.add(f);
      else if (kind === "input") inputs.set(rest[0], { needs: names(rest[1]), reads: rest[2] === "*" ? null : new Set(names(rest[2])) });
    }),
    writeFile: () => {},
    beforeWrite: () => false,
    readLine: (before) => (before === 0 ? queue.shift() ?? null : null),
  });
  return status === 0 && ids.size > 0 ? { ids, inputs } : null;
}

// Whether a line's event stood, by what its shard said: undefined if it was
// none.
function stood(said) {
  const l = said.find((x) => x.startsWith("applied "));
  if (l) return l !== "applied 0";
  return said.some((x) => x.startsWith("repeated ")) ? true : undefined;
}

// What was sent, by copy: a partition's members to the shard that has them.
function sentTo(router, sent) {
  const out = [];
  for (const [name, texts] of sent) {
    for (const text of texts) {
      const k = Object.hasOwn(router.keys, name) ? router.shardFor(field(text, router.keys[name]) ?? "") : 0;
      const names = (out[k] ??= new Map());
      names.set(name, [...(names.get(name) ?? []), text]);
    }
  }
  return out;
}

export function splitLines(data) {
  const out = [];
  for (let at = 0; at <= data.length; ) {
    const nl = data.indexOf(10, at);
    const to = nl < 0 ? data.length : nl;
    out.push(data.subarray(at, to));
    at = to + 1;
  }
  return out;
}
