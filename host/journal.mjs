// journal.mjs — reading a journal's files (host/run.mjs --journal: see
// journaled() there), and running a program apart on its lines.
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { askJournal } from "./askjournal.mjs";
import { runModule } from "./wasmhost.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

// The valid lines (each ended by "\n") of data, without their "\n"s.
export function validLines(data) {
  const lines = [];
  const end = data.lastIndexOf(10) + 1;
  for (let at = 0; at < end; ) {
    const nl = data.indexOf(10, at);
    lines.push(Buffer.from(data.subarray(at, nl)));
    at = nl + 1;
  }
  return lines;
}

// The file at path, a snapshot: {through, shards, text: the state (a
// Buffer): what the program's "\0dump" printed, or, of one in shards, a
// line for the router and one for each copy}, or null if there is none.
export function parseSnapshot(path) {
  const s = askJournal("read_snapshot", path);
  return s && { through: s.through, shards: s.shards, text: readFrom(path, s.start, s.end - 1) };
}

// The journal at path's snapshot (as parseSnapshot()), or null if there is
// none. shards: how the program that is to go on from it is run.
export function readSnapshot(path, shards = 0) {
  const snapshot = parseSnapshot(`${path}.snapshot`);
  if (!snapshot) return null;
  if (snapshot.shards !== shards) {
    throw new Error(`journal ${path}: its snapshot was taken ${snapshot.shards ? `with --shards=${snapshot.shards}` : "by a run as one (without --shards)"}: run it so`);
  }
  return snapshot;
}

// The last segment that the journal at path's snapshot holds, or 0.
export const snapshotThrough = (path) => askJournal("snapshot_through", path);

// The journal at path's segments: their numbers, ascending.
export const segments = (path) => askJournal("segments", path);

export const restoreLine = (text) => Buffer.concat([Buffer.from("\0restore "), text]);

// What a saved state notes of how the program is partitioned (sharded:
// router.mjs's shardsOf(), or null).
export const shardsKey = (sharded) => (sharded ? sha256(JSON.stringify(sharded)) : null);

// The hash of the file at path as it is now, or null if it can't be read.
export function fileKey(path) {
  try {
    return sha256(readFileSync(path));
  } catch {
    return null;
  }
}

// The journal at path's saved state, if it can stand for a replay (see
// run.mjs's "Saved states"): {offset: how much of the journal it holds,
// reads: the files the program's top level read, [[path, hash]], text: the state (a
// Buffer; in shards, as a snapshot's)}; else null. seq: the last segment's
// number; key: programKey; keyOf: the hash of what the program would read
// from a file; sharded: how it is partitioned, or null.
export function readState(path, seq, key, keyOf = fileKey, sharded = null) {
  const s = askJournal("read_state", path, seq, key, shardsKey(sharded));
  if (!s || s.reads.some(([f, k]) => keyOf(f) !== k)) return null;
  return { offset: s.offset, reads: s.reads, text: readFrom(`${path}.state`, s.start, s.end - 1) };
}

// What gives the state that the journal's file FILE goes on from: its
// snapshot, and the lines of the segments after it.
export function linesBefore(path) {
  const base = readSnapshot(path);
  const lines = base ? [restoreLine(base.text)] : [];
  for (const line of journalLines(path, base?.through ?? 0)) lines.push(line);
  return lines;
}

// The lines of the journal at path's segments after segment `through`.
export function journalLines(path, through) {
  return segments(path).filter((k) => k > through).flatMap((k) => validLines(readFileSync(`${path}.${k}`)));
}

// The bytes of the whole lines in the file at path; 0 if there is none.
export function wholeSize(path) {
  let size;
  try {
    size = statSync(path).size;
  } catch (e) {
    if (e.code === "ENOENT") return 0;
    throw e;
  }
  for (let step = 1 << 16; ; step *= 16) {
    const from = Math.max(0, size - step);
    const nl = readFrom(path, from, size).lastIndexOf(10);
    if (nl >= 0) return from + nl + 1;
    if (from === 0) return 0;
  }
}

// The file at path from offset on (a Buffer), up to the offset `to`, or its
// end.
export function readFrom(path, offset, to = Infinity) {
  const fd = openSync(path, "r");
  try {
    const data = Buffer.alloc(Math.max(0, Math.min(to, fstatSync(fd).size) - offset));
    for (let off = 0; off < data.length; ) {
      const n = readSync(fd, data, off, data.length - off, offset + off);
      if (n === 0) throw new Error(`${path} is shorter than it was`);
      off += n;
    }
    return data;
  } finally {
    closeSync(fd);
  }
}

// The state (a line, with its "\n") of the program after lines, run apart:
// its output dropped, no files written. opts: more of runModule's. How long
// the lines took, without restoring a state and writing it, is added to
// spent.ms.
export function stateAfter(module, progArgs, lines, opts = {}, spent = { ms: 0 }) {
  lines.push(Buffer.from("\0dump"));
  lines.reverse();
  let dumping = false;
  let applying = false;
  let since = 0;
  const out = [];
  let err = "";
  const status = runModule(module, {
    ...opts,
    progArgs,
    host: (t) => dumping && out.push(Buffer.from(t)),
    stderr: (t) => dumping && (err += t),
    writeFile: () => {}, // (the program did that already)
    readLine: (before) => {
      if (before !== 0 || lines.length === 0) return null;
      const now = performance.now();
      if (applying) spent.ms += now - since;
      since = now;
      const line = lines.pop();
      applying = line[0] !== 0; // (a command, as "\0restore", isn't one of the journal's)
      dumping = lines.length === 0;
      return line;
    },
  });
  const dump = Buffer.concat(out);
  const prefix = Buffer.from("snapshot "); // (on the host's channel: "\0dump" answers there)
  if (status !== 0 || !dump.subarray(0, prefix.length).equals(prefix) || dump.indexOf(10) !== dump.length - 1) {
    throw new Error(err.trim().split("\n").pop() || `the program ended (exit status ${status}) before its state was printed`);
  }
  return dump.subarray(prefix.length);
}
