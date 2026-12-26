// backup.mjs — backing up a journal and restoring it (journal/backup.ray, which
// has what a backup is made of), for host/run.mjs; and checking a backup, whose
// program is run again here.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shardsState } from "./apart.mjs";
import { askJournal } from "./askjournal.mjs";
import { journalLines, linesBefore, readFrom, readSnapshot, readState, restoreLine, stateAfter, validLines } from "./journal.mjs";
import { currentRelease, recordedInputs, recordedKey, releaseProgram } from "./release.mjs";
import { loadModule } from "./wasmhost.mjs";

const text = (n) => n.toLocaleString("en-US");
const events = (n) => `${text(n)} event${n === 1 ? "" : "s"}`;

/** Back up the journal at path to dir. Returns the exit status. */
export function backUp(path, dir, print) {
  print(askJournal("back_up", path, dir));
  return 0;
}

/** Restore the backup in dir as the journal at path. until: --until's text, or null. */
export function restore(path, dir, until, print) {
  print(askJournal("restore", path, dir, until));
  return 0;
}

/** --backup=check:DIR: is the backup whole, and does the program come to the saved state again? */
export function check(dir, print) {
  const tmp = mkdtempSync(join(tmpdir(), "raisin-check-"));
  try {
    const { path, segment, text } = askJournal("check", dir, tmp);
    print(text);
    return replayed(path, segment, print);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function replayed(path, segment, print) {
  const rel = currentRelease(path);
  if (!rel) {
    print("It has no release of the program (--releases), so nothing was run.\n");
    return 0;
  }
  const shards = rel.shards ?? null;
  const saved = readState(path, segment, rel.program, recordedKey(rel), shards);
  const module = loadModule(releaseProgram(rel));
  // The state after the base (null: from the start) and lines
  const stateOf = (base, ls) => {
    if (shards) return shardsState(module, rel.args, shards, base, ls, recordedInputs(rel));
    return stateAfter(module, rel.args, [...(base ? [restoreLine(base)] : []), ...ls], recordedInputs(rel));
  };
  const from = readSnapshot(path, shards?.n ?? 0);
  const before = shards ? journalLines(path, from?.through ?? 0) : linesBefore(path).slice(from ? 1 : 0);
  const upTo = validLines(readFrom(path, 0, saved?.offset ?? Infinity));
  const started = performance.now();
  const took = () => `${((performance.now() - started) / 1000).toFixed(1)} s`;
  let state;
  try {
    state = stateOf(from?.text ?? null, [...before, ...upTo]);
  } catch (e) {
    print(`Release ${rel.number} of the program FAILED on its events: ${e.message}\n`);
    return 1;
  }
  if (!saved) {
    print(`Release ${rel.number} of the program took its ${events(before.length + upTo.length)} (${took()}). There is no saved state yet to compare with.\n`);
    return 0;
  }
  if (!state.subarray(0, -1).equals(saved.text)) {
    print(`Release ${rel.number} of the program came to ANOTHER state after ${events(before.length + upTo.length)} than the one that was saved.\n`);
    return 1;
  }
  const rest = validLines(readFrom(path, saved.offset));
  try {
    stateOf(saved.text, rest);
  } catch (e) {
    print(`Release ${rel.number} of the program FAILED on the events since its saved state: ${e.message}\n`);
    return 1;
  }
  print(`Restored apart, release ${rel.number} of the program came to its saved state again, from ${events(before.length + upTo.length)}, and took the ${text(rest.length)} since (${took()}).\n`);
  return 0;
}
