// compare.mjs — what changed between two releases of a program: release/
// compares them (release/compare.ray, release/safe.ray), in raisin. A program
// is given as what it defines (check.mjs's definitionsOf).
import { Raisin } from "./system.mjs";
import { compileRelease } from "./wasmcache.mjs";
import { loadModule } from "./wasmhost.mjs";

let release = null;
const program = () => (release ??= new Raisin(loadModule(compileRelease())));

/** release/main.ray's functions (system.mjs's Raisin). */
export const askRelease = { call: (fn, ...args) => program().call(fn, ...args), tell: (fn, one, two) => program().tell(fn, one, two) };

const messages = (list) => list.map(([at, text]) => ({ at, text }));

/** A message of compare()'s, with its place in file (as the program is written: serve/serve.ray adds to its end). */
export const located = (file, { at, text: t }) => `${file.replace(/\.serve\.ray$/, ".ray")}${at ? `:${at[0]}:${at[1]}` : ""}: ${t}`;

/**
 * How `next` goes on from the state of `old`. sent: the names of the
 * relations and variables that are sent to other systems. Returns {plan (for
 * "\0upgrade"), errors: [{at, text}]: why it can't be sure to, notes: [{at,
 * text}], lost: those of the notes that say what of the state it drops}.
 * safe: must it also do just what old did (unsafe)?
 */
export function compare(old, next, sent = new Set(), { recursion = false, safe = false } = {}) {
  const { plan, errors, notes, lost } = askRelease.call("compare", old, next, [...sent], recursion, safe);
  return { plan, errors: messages(errors), notes: messages(notes), lost: messages(lost) };
}

/** Why it can't be told that `next` does what `old` did for all that old could receive: [{at, text}]. */
export const unsafe = (old, next, sent = new Set()) => messages(askRelease.call("unsafe", old, next, [...sent]));
