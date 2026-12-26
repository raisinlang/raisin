// askjournal.mjs — calls journal/main.ray, which keeps the files of a journal
// (design/journal.md).
import { existsSync } from "node:fs";
import { DiskFiles } from "./diskfiles.mjs";
import { Programs, Raisin } from "./system.mjs";
import { compileJournal, compileKeeper } from "./wasmcache.mjs";
import { loadModule } from "./wasmhost.mjs";

let journal = null;
const disk = new DiskFiles();
const keepers = new Map(); // the programs that journal/main.ray runs: name -> module
const programs = new Programs({
  named: (name) => {
    if (!keepers.has(name)) keepers.set(name, loadModule(compileKeeper(name)));
    return keepers.get(name);
  },
});

/** journal/main.ray's function fn. An Error has only what went wrong as its
 *  message, if the program says so itself (fail). */
export function askJournal(fn, ...args) {
  journal ??= new Raisin(loadModule(compileJournal()), { files: disk, answer: (q, arg) => programs.answer(q, arg) ?? null });
  try {
    return journal.call(fn, ...args);
  } catch (e) {
    const said = /\nError in fail: fail: ([^]*)$/.exec(e.message);
    if (said && !process.env.RAISIN_TRACE) throw new Error(said[1]);
    throw e;
  }
}

/** The same with contents (a Map: name -> Buffer), which it may put in files by
 *  their names. */
export function giveJournal(contents, fn, ...args) {
  disk.given = contents;
  try {
    return askJournal(fn, ...args);
  } finally {
    disk.given = new Map();
  }
}

/** Finishes a change of the journal at path's files that was cut short, or
 *  takes it back if it hadn't begun. If that leaves no journal, it was a restore:
 *  an Error says so, once, for else the program would begin a new one. */
export function finishChange(path) {
  const begun = ["", ".snapshot", ".state"].some((of) => existsSync(`${path}${of}.change`)); // (journal/states.ray's finish_all)
  if (begun && askJournal("finish", path) === "taken back" && !existsSync(path)) {
    throw new Error("restoring it was cut short, and nothing is there yet: restore it again (or start once more, for a new journal)");
  }
}
