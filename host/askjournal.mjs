// askjournal.mjs — calls journal/main.ray, which keeps the files of a journal
// (design/journal.md), and release/main.ray, which goes on from one release of
// its program to another.
import { existsSync } from "node:fs";
import { DiskFiles } from "./diskfiles.mjs";
import { checker } from "./check.mjs";
import { Programs, Raisin } from "./system.mjs";
import { compileJournal, compileKeeper, compileRelease } from "./wasmcache.mjs";
import { loadModule } from "./wasmhost.mjs";

const programsOf = { journal: compileJournal, release: compileRelease };
const running = {}; // those that were asked something: name -> Raisin
/** What both are answered by: they share the contents that they are given. */
export const disk = new DiskFiles((name) => (name === "checker" ? checker() : null));
const keepers = new Map(); // the programs that journal/main.ray runs: name -> module
const programs = new Programs({
  named: (name) => {
    if (!keepers.has(name)) keepers.set(name, loadModule(compileKeeper(name)));
    return keepers.get(name);
  },
});

/** journal/main.ray's function fn. An Error has only what went wrong as its
 *  message, if the program says so itself (fail). */
export const askJournal = (fn, ...args) => asked("journal", (j) => j.call(fn, ...args));

/** The same of release/main.ray. print(text): is given what it says meanwhile. */
export function askRelease(print, fn, ...args) {
  disk.print = print ?? (() => {});
  const had = new Set(disk.given.keys());
  try {
    return asked("release", (r) => r.call(fn, ...args));
  } finally {
    for (const key of disk.given.keys()) if (!had.has(key)) disk.given.delete(key); // (they may be many MB)
  }
}

/** The same with two texts, of which the second may be bytes. */
export const tellJournal = (fn, one, two) => asked("journal", (j) => j.tell(fn, one, two));

function asked(name, ask) {
  running[name] ??= new Raisin(loadModule(programsOf[name]()), { files: disk, answer: (q, arg) => programs.answer(q, arg) ?? null });
  try {
    return ask(running[name]);
  } catch (e) {
    const said = /\nError in fail: fail: ([^]*)$/.exec(e.message);
    if (said && !process.env.RAISIN_TRACE) throw new Error(said[1]);
    throw e;
  }
}

/** Has the journal's programs know data (bytes) by its hash, which is returned
 *  (system/apart.ray), until forget(it), or forget() of all. */
export const give = (data) => disk._give({}, data);
export const forget = (key) => (key === undefined ? disk.given.clear() : disk.given.delete(key));

/** Finishes a change of the journal at path's files that was cut short, or
 *  takes it back if it hadn't begun. If that leaves no journal, it was a restore:
 *  an Error says so, once, for else the program would begin a new one. */
export function finishChange(path) {
  const begun = ["", ".snapshot", ".state", ".times"].some((of) => existsSync(`${path}${of}.change`)); // (journal/states.ray's finish_all)
  if (begun && askJournal("finish", path) === "taken back" && !existsSync(path)) {
    throw new Error("restoring it was cut short, and nothing is there yet: restore it again (or start once more, for a new journal)");
  }
}
