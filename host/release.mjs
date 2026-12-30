// release.mjs — reading the record of a release of a journal's program
// (journal/recording.ray says what is kept, and keeps it), to run its program
// again.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { askJournal } from "./askjournal.mjs";
import { withoutHeader } from "./wasmcache.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** Tells the program from others: a hash of it, but for how it was compiled, and its arguments. */
export const programKey = (bytes, progArgs) =>
  sha256(Buffer.concat([Buffer.from(sha256(withoutHeader(bytes))), Buffer.from(JSON.stringify(progArgs))]));

/** release.json's fields, with the directory that the release of the journal at path has. */
export const releaseOf = (path, rel) => ({ ...rel, dir: join(`${path}.releases`, String(rel.number)) });

/** The current release of the journal at path (releaseOf), or null if none is recorded. */
export function currentRelease(path) {
  try {
    const n = Number(readFileSync(join(`${path}.releases`, "current"), "utf8"));
    return releaseOf(path, JSON.parse(readFileSync(join(`${path}.releases`, String(n), "release.json"), "utf8")));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

/** Is the journal at path the one that release rel began in? */
export const sameJournal = (path, { start: { segment, offset, check } }) => askJournal("is_same_journal", path, segment, offset, check);

export const contentOf = (rel, key) => readFileSync(join(rel.dir, "files", key));

// What the release's top level read, for running it again apart
// (runModule's options): the same files and times.
export function recordedInputs(rel) {
  const reads = new Map(rel.reads);
  let at = 0;
  return {
    readFile: (f) => {
      const key = reads.get(f) ?? null;
      if (key === null) throw new Error(`${f}: not read by the release`);
      return contentOf(rel, key);
    },
    clock: () => rel.clock[Math.min(at++, rel.clock.length - 1)],
  };
}

// The hash of a file as release rel read it, or null (as fileKey).
export function recordedKey(rel) {
  const reads = new Map(rel.reads);
  return (f) => reads.get(f) ?? null;
}

export const releaseProgram = (rel) => {
  if (rel.native) throw new Error(`release ${rel.number} is a native program (raisin build), which bin/raisin runs`);
  return readFileSync(join(rel.dir, "program.wasm"));
};
