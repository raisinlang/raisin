// play.mjs — running a program on a journal to try things out (host/run.mjs
// --mode=play; EXTENSIONS.md, "Trying things out"). A journal that was ever run
// so is marked, by a file FILE.mode that says so, and no release can be made
// from it. A real one isn't touched: the program runs on a copy beside it,
// FILE.play, which is marked.
import { copyFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { phase } from "./backup.mjs";
import { replaceFile } from "./files.mjs";
import { readFrom, segments, snapshotThrough, wholeSize } from "./journal.mjs";
import { currentRelease, history, runningNow } from "./release.mjs";

const markOf = (path) => `${path}.mode`;
const there = (path) => existsSync(path) || existsSync(`${path}.snapshot`);
export const played = (path) => existsSync(markOf(path)) && there(path);
const copyOf = (path) => `${path}.play`;

const mark = (path, from) => writeFileSync(markOf(path), `play ${from}\n`);

/**
 * The journal that a program given the one at path plays on: path itself if it
 * is new, or marked; else its copy, made now if there is none, or if fresh.
 * say(text) tells which. Returns {path, copy: is it one of a real journal}.
 */
export function playOn(path, fresh, say) {
  if (played(path)) {
    const from = readFileSync(markOf(path), "utf8").slice("play ".length).trim();
    if (fresh) throw new Error(`--fresh is for a copy of a real journal, and ${path} was made in play mode: remove it to begin again`);
    return { path, copy: from !== "" };
  }
  if (!there(path)) {
    mark(path, "");
    return { path, copy: false };
  }
  const to = copyOf(path);
  if (played(to) && !fresh) {
    const copy = readFileSync(markOf(to), "utf8").trim() !== "play"; // (or else made before there was one to copy)
    say(`Playing on ${to}, ${copy ? `the copy of ${path} that was made before (--fresh makes a new one)` : `as before (--fresh makes a copy of ${path})`}\n`);
    return { path: to, copy };
  }
  if (existsSync(to) && runningNow(to)) throw new Error(`a program plays on ${to} (process ${runningNow(to).pid}): stop it first`);
  copyJournal(path, to);
  mark(to, basename(path));
  say(`Playing on ${to}, a copy of ${path}, which stays as it is\n`);
  return { path: to, copy: true };
}

// Copy the journal at path, whose program may be running: all the events
// that ever came if they are there, else what it goes on from, and those since.
function copyJournal(path, to) {
  for (const f of readdirSync(dirname(to))) if (f === basename(to) || f.startsWith(`${basename(to)}.`)) rmSync(join(dirname(to), f), { recursive: true });
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let tries = 0; ; tries++) {
    if (tries > 50) throw new Error(`${path} is being rolled back or upgraded, or that was cut short`);
    if (tries > 0) Atomics.wait(pause, 0, 0, 200);
    const before = phase(path);
    if (!before.settled) continue;
    try {
      const files = history(path);
      const parts = files ?? [...segments(path).filter((n) => n > snapshotThrough(path)).map((n) => `${path}.${n}`), path];
      if (!files) copyFileSync(`${path}.snapshot`, `${to}.snapshot`);
      const data = Buffer.concat(parts.map((f) => readFrom(f, 0, wholeSize(f))));
      if (existsSync(`${path}.history`)) copyFileSync(`${path}.history`, `${to}.history`);
      if (phase(path).is !== before.is) continue;
      replaceFile(to, data);
      return;
    } catch (e) {
      if (e.code !== "ENOENT") throw e; // (a file that was moved meanwhile)
    }
  }
}

/** Refuses a journal that was run in play mode. */
export function refusePlayed(path) {
  if (played(path)) throw new Error(`${path} was run in play mode, and no release can be made from it: go on with --mode=play, or start with another journal`);
  rmSync(markOf(path), { force: true }); // (of one that was removed, or never made)
}
