// journal.mjs — reading a journal's files (host/run.mjs --journal: see
// journaled() there), and running a program apart on its lines.
import { readFileSync, readdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { runModule } from "./wasmhost.mjs";

export const SNAPSHOT_HEADER = "raisin snapshot 1 ";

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

// The journal at path's snapshot: {through: the last segment it holds,
// text: the state, as the program's "\0dump" printed it (a Buffer)}, or
// null if there is none.
export function readSnapshot(path) {
  let data;
  try {
    data = readFileSync(`${path}.snapshot`);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  const nl = data.indexOf(10);
  const head = nl < 0 ? "" : data.subarray(0, nl).toString();
  const through = Number(head.slice(SNAPSHOT_HEADER.length));
  if (head.startsWith("raisin shards snapshot ")) {
    throw new Error(`journal ${path}: its snapshot was taken with --shards=${head.split(" ")[5]}: run it so`);
  }
  if (!head.startsWith(SNAPSHOT_HEADER) || !Number.isInteger(through) || data[data.length - 1] !== 10) {
    throw new Error(`journal ${path}: ${path}.snapshot is not a snapshot`);
  }
  return { through, text: data.subarray(nl + 1, data.length - 1) };
}

// The journal at path's segments: their numbers, ascending.
export function segments(path) {
  const base = basename(path) + ".";
  return readdirSync(dirname(path))
    .filter((f) => f.startsWith(base) && /^[1-9][0-9]*$/.test(f.slice(base.length)))
    .map((f) => Number(f.slice(base.length)))
    .sort((a, b) => a - b);
}

export const restoreLine = (text) => Buffer.concat([Buffer.from("\0restore "), text]);

// What gives the state that the journal's file FILE goes on from: its
// snapshot, and the lines of the segments after it.
export function linesBefore(path) {
  const base = readSnapshot(path);
  const lines = base ? [restoreLine(base.text)] : [];
  for (const k of segments(path)) {
    if (k > (base?.through ?? 0)) for (const line of validLines(readFileSync(`${path}.${k}`))) lines.push(line);
  }
  return lines;
}

// The state (a line, with its "\n") of the program after lines, run apart:
// its output dropped, no files written. opts: more of runModule's.
export function stateAfter(module, progArgs, lines, opts = {}) {
  lines.push(Buffer.from("\0dump"));
  lines.reverse();
  let dumping = false;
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
      const line = lines.pop();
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
