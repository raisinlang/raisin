// compare.mjs — what changed between two releases of a program: release/
// compares them (release/compare.ray, release/safe.ray), in raisin. For
// tests. A program is given as what it defines (check.mjs's definitionsOf).
import { askRelease } from "./askjournal.mjs";

const ask = (fn, ...args) => askRelease(() => {}, fn, ...args);
const messages = (list) => list.map(([at, text]) => ({ at, text }));

/**
 * How `next` goes on from the state of `old`. sent: the names of the
 * relations and variables that are sent to other systems. Returns {plan (for
 * "\0upgrade"), errors: [{at, text}]: why it can't be sure to, notes: [{at,
 * text}], lost: those of the notes that say what of the state it drops}.
 * safe: must it also do just what old did (unsafe)?
 */
export function compare(old, next, sent = new Set(), { safe = false } = {}) {
  const { plan, errors, notes, lost } = ask("compare", old, next, [...sent], safe);
  return { plan, errors: messages(errors), notes: messages(notes), lost: messages(lost) };
}

/** Why it can't be told that `next` does what `old` did for all that old could receive: [{at, text}]. */
export const unsafe = (old, next, sent = new Set()) => messages(ask("unsafe", old, next, [...sent]));
