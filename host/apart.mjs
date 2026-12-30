// apart.mjs — runs a program apart from all that it does (system/apart.ray's
// question): nothing it prints, writes or sends gets anywhere, but it is told
// what that was.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { hostLines } from "./changes.mjs";
import { readFrom, validLines } from "./lines.mjs";
import { loadModule, runModule } from "./wasmhost.mjs";

export const sha256 = (data) => createHash("sha256").update(data).digest("hex");

const modules = new Map(); // what a program is, as JSON -> its module

/** What ref stands for (system/apart.ray), given: DiskFiles's. */
export function contentsOf(ref, given) {
  if (ref.given === undefined) return readFrom(ref.file, ref.start ?? 0, ref.end ?? Infinity);
  const data = given.get(ref.given);
  if (!data) throw new Error(`nothing was given as ${ref.given}`);
  return data;
}

/** The answer to the question. named(name): the module of one of raisin's own programs. */
export function runApart({ program, args, parts, reads, disk, capture, optional, clock }, text, given, named) {
  const id = JSON.stringify(program);
  if (!modules.has(id)) {
    const bytes = program.named ? null : contentsOf(program, given);
    if (bytes?.subarray(0, 4).equals(Buffer.from("\x7fELF", "latin1"))) throw new Error("that release is a native program (raisin build), which bin/raisin runs");
    modules.set(id, bytes ? loadModule(bytes) : named(program.named));
  }
  const keep = (data) => {
    const key = sha256(data);
    given.set(key, Buffer.from(data));
    return key;
  };

  const rest = validLines(text);
  let taken = 0;
  let part = -1; // the one that its last line was of,
  let n = 0; // ... and which of its lines
  let left = [];
  const counts = parts.map(() => 0);
  const next = () => {
    while (left.length === 0) {
      if (++part >= parts.length) return null;
      const p = parts[part];
      if (p.rest !== undefined) left = rest.slice(taken, (taken += p.rest));
      else if (p.lines) left = validLines(contentsOf(p.lines, given));
      else if (p.then) {
        const data = contentsOf(p.then, given);
        left = [Buffer.concat([Buffer.from(p.text), data.at(-1) === 10 ? data.subarray(0, -1) : data])];
      } else left = [Buffer.from(p.text)];
      left.reverse();
      n = -1;
    }
    n++;
    counts[part]++;
    return left.pop();
  };

  const out = [];
  const rows = []; // {said, err}: of each line of a part that isn't quiet
  let row = null;
  let why = "";
  let ended = false;
  let state = null;
  const writes = new Map(); // "PATH\0WHEN" -> [path, hash, when]
  const read = new Map();
  const times = [];
  let updating = false; // are the files written next an update's, or startup's?
  const status = runModule(modules.get(id), {
    progArgs: args,
    readFile: (p) => {
      const ref = Object.hasOwn(reads, p) ? reads[p] : reads[resolve(p)];
      if (ref) return contentsOf(ref, given);
      let data = null;
      try {
        if (ref === null || !disk) throw new Error(`${p}: it wasn't read then`);
        return (data = readFileSync(p));
      } catch (e) {
        if (optional.some((end) => p.endsWith(end))) return new Uint8Array(0);
        throw e;
      } finally {
        if (capture) read.set(p, data && keep(data));
      }
    },
    clock: (t) => (clock.length > 0 ? clock[Math.min(times.push(t) - 1, clock.length - 1)] : void times.push(t)),
    stdout: (b) => program.named && out.push(Buffer.from(b)),
    stderr: (t) => {
      why += t;
      if (row) row.err += t;
    },
    host: hostLines((l) => {
      if (l.startsWith("snapshot ")) state = keep(Buffer.from(l.slice("snapshot ".length) + "\n"));
      else row?.said.push(l);
    }),
    writeFile: (p, data) => {
      const when = part >= 0 ? "later" : updating ? "startup" : "before";
      writes.set(`${p}\0${when}`, [p, keep(data), when]);
    },
    beforeWrite: (paths, update) => {
      updating = !!update;
    },
    readLine: (before) => {
      if (before !== 0) return null;
      const line = next();
      why = "";
      ended = line === null;
      row = null;
      if (!ended && !parts[part].quiet) rows.push((row = { said: [], err: "" }));
      return line;
    },
  });
  const head = Buffer.concat(out);
  return Buffer.concat([
    Buffer.from(JSON.stringify({ status, ended, part, n, why, writes: [...writes.values()], reads: [...read], clock: times, counts, state, out: head.length }) + "\0"),
    head,
    Buffer.from(rows.map(({ said, err }) => `${said.join("\n")}\x01${err.replaceAll("\0", " ")}`).join("\0")),
  ]);
}
