// apart.mjs — running a recorded release's program again (release.mjs),
// apart from the journal: with what its top level read then, and nothing
// printed, written or sent. rollback.mjs works a rollback out with it.
import { hostLines } from "./changes.mjs";
import { restoreLine } from "./journal.mjs";
import { recordedInputs, releaseProgram } from "./release.mjs";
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
  const run = runOnce(program, base, events.map(messages));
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

// The state (a Buffer, a "\n" at its end) of any program ({module, args}),
// after lines from the state base (as runApart's), as {state, writes: what it
// wrote, path -> contents, if writes is true}. opts: what its top level reads
// (runModule's). spent: as stateAfter()'s.
// own: is base a state of this program's (then what it writes at startup is
// older than what it wrote on the way to base).
export function stateOf({ module, args }, base, lines, opts, { spent = { ms: 0 }, writes = false, own = base !== null } = {}) {
  const program = { rel: { args }, module, count: lines.length, own, stateOnly: { opts, spent, writes } };
  const events = lines.map((line) => ({ line, given: null, sent: null }));
  const run = runOnce(program, base, events.map(messages));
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

// What a program is sent for an event: the lines of its own (its event, and
// commands), and what was sent to other systems of its variables.
const around = (sent, own) => (sent?.size ? [sentLine(sent), ...own, command("settle")] : own);
const messages = ({ line, given, sent }) => around(sent, [...(given ? givenLine(given) : []), ...(line ? [line] : [])]);

// Run a program from base, on what each event sends it ([[Buffer]]). As
// runApart returns, but for all events: crash is the event (or
// events.length: after the last; -1: before the first), and last, what it
// wrote last on standard error.
function runOnce({ rel, module, count, own, stateOnly = null }, base, events) {
  const START = -1;
  const VALUES = -2;
  const END = events.length;
  const DUMP = END + 1;
  const queue = base ? [[START, restoreLine(base)]] : [];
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
    // (as when it runs: not startup's, if a state of its own comes next)
    beforeWrite: (paths, update) => (!stateOnly || stateOnly.writes) && !(update && own && next === 0),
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
