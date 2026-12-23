// release.mjs — the releases of a program that a journal has seen
// (host/run.mjs --journal=FILE --releases): what going back to the
// release before the current one needs, kept beside the journal.
//
// FILE.releases/current        the current release's number, <n>
// FILE.releases/<n>/release.json  what release n is (record() below)
// FILE.releases/<n>/program.wasm  the program, as compiled
// FILE.releases/<n>/files/<sha256>  the contents of the files it is made
//                              of (--release_with: a server's templates)
//                              and of those its top level read
// FILE.releases/<n>/start      FILE.snapshot as it was when release n
//                              began, if there was one
// FILE.releases/<n>/sent       what Raisin sent to other systems from the
//                              program's state in release n, a JSON object
//                              a line (`.sent`: SentLog below)
// FILE.releases/<n>/state      the state release n ended with, once the
//                              next one has begun (as FILE.snapshot, but
//                              without its first line)
//
// The current release and the one before it are kept. release.json:
//   number, date   (when it was first run)
//   id             tells releases apart: a hash of the program, its
//                  arguments and the files of --release_with
//   program, args  run.mjs's programKey, and the arguments
//   files, reads   [[path, sha256 or null if it couldn't be read]]: those
//                  of --release_with, and those the top level read, as of
//                  the release's last start (another content of the latter
//                  makes no new release: a program may read what it wrote)
//   clock          what the clock said when the top level read it, then
//   start          where the release's events begin: {segment, offset,
//                  check: a hash of what is just before it, by which a
//                  journal put in place of this one is known}: after
//                  offset bytes of FILE's segment `segment` + 1 (which is
//                  FILE itself until the next `.snapshot`)
//   through        the last segment that `start` (the snapshot) holds
import { createHash } from "node:crypto";
import {
  closeSync, copyFileSync, fstatSync, fsyncSync, ftruncateSync, linkSync, mkdirSync, openSync, readFileSync,
  readSync, readdirSync, rmSync, writeSync,
} from "node:fs";
import { join } from "node:path";
import { replaceFile, syncDir } from "./files.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const rootOf = (path) => `${path}.releases`;
const dirOf = (path, n) => join(rootOf(path), String(n));

// The files at paths: [[path, sha256 or null]] and the contents by hash.
export function readFiles(paths) {
  const contents = new Map();
  const files = paths.map((p) => {
    let data;
    try {
      data = readFileSync(p);
    } catch {
      return [p, null];
    }
    const key = sha256(data);
    contents.set(key, data);
    return [p, key];
  });
  return { files, contents };
}

export const releaseId = (program, files) => sha256(JSON.stringify([program, files]));

// The current release of the journal at path (its release.json, and dir),
// or null if none is recorded.
export function currentRelease(path) {
  let n;
  try {
    n = Number(readFileSync(join(rootOf(path), "current"), "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  const dir = dirOf(path, n);
  return { ...JSON.parse(readFileSync(join(dir, "release.json"), "utf8")), dir };
}

// Forget the releases of the journal at path (it isn't the one they saw).
export function forgetReleases(path) {
  rmSync(join(rootOf(path), "current"), { force: true }); // (first: without it the rest is nothing)
  rmSync(rootOf(path), { recursive: true, force: true });
}

// A hash of the last bytes (64 KiB at most) of the first offset ones of
// the file at path, or null if it is shorter than offset (or isn't there).
export function checkAt(path, offset) {
  const data = Buffer.alloc(Math.min(offset, 1 << 16));
  let fd;
  try {
    fd = openSync(path, "r");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  try {
    for (let off = 0; off < data.length; ) {
      const n = readSync(fd, data, off, data.length - off, offset - data.length + off);
      if (n === 0) return null;
      off += n;
    }
  } finally {
    closeSync(fd);
  }
  return sha256(data);
}

function writeContents(dir, files, contents) {
  mkdirSync(join(dir, "files"), { recursive: true });
  const have = new Set(readdirSync(join(dir, "files")));
  for (const [, key] of files) {
    if (key === null || have.has(key)) continue;
    replaceFile(join(dir, "files", key), contents.get(key));
    have.add(key);
  }
}

const writeJson = (dir, rec) => replaceFile(join(dir, "release.json"), Buffer.from(JSON.stringify(rec, null, 1) + "\n"));

// Record that a release of the journal at path begins: rec, release.json's
// fields but the number, bytes, the program, and contents, those of its
// files by hash. It is the current one once "current" says so, the last
// step; a crash before that leaves the one before it.
export function beginRelease(path, before, rec, bytes, contents) {
  const number = (before?.number ?? 0) + 1;
  const dir = dirOf(path, number);
  rmSync(dir, { recursive: true, force: true }); // (one cut short)
  mkdirSync(dir, { recursive: true });
  replaceFile(join(dir, "program.wasm"), bytes);
  writeContents(dir, [...rec.files, ...rec.reads], contents);
  if (rec.through > 0) {
    // (a link will do: FILE.snapshot is replaced, never changed)
    try {
      linkSync(`${path}.snapshot`, join(dir, "start"));
    } catch {
      copyFileSync(`${path}.snapshot`, join(dir, "start"));
    }
  }
  writeJson(dir, { number, ...rec });
  syncDir(dir);
  syncDir(rootOf(path));
  replaceFile(join(rootOf(path), "current"), Buffer.from(`${number}\n`));
  for (const d of readdirSync(rootOf(path))) {
    if (/^[0-9]+$/.test(d) && Number(d) < number - 1) rmSync(join(rootOf(path), d), { recursive: true, force: true });
  }
  return { number, ...rec, dir };
}

// The current release was started again, and its top level read other
// files, or another time: note them.
export function updateRelease(rel, reads, clock, contents) {
  const { dir, ...rec } = rel;
  writeContents(dir, reads, contents);
  writeJson(dir, { ...rec, reads, clock });
}

// What the release's top level read, for running it again apart
// (runModule's options): the same files and times.
export function recordedInputs(rel) {
  const reads = new Map(rel.reads);
  let at = 0;
  return {
    readFile: (f) => {
      const key = reads.get(f) ?? null;
      if (key === null) throw new Error(`${f}: not read by the release`);
      return readFileSync(join(rel.dir, "files", key));
    },
    clock: () => rel.clock[Math.min(at++, rel.clock.length - 1)],
  };
}

export const releaseProgram = (rel) => readFileSync(join(rel.dir, "program.wasm"));
export const endStatePath = (rel) => join(rel.dir, "state");

// What release rel sent, to add to: add(segment, offset, text) notes that
// what text says (a JSON object: {variable: [value]}, each value as source
// text) is about to be sent, the journal being offset bytes into segment
// `segment` + 1; it returns once that is on disk.
export function sentLog(rel) {
  const path = join(rel.dir, "sent");
  const fd = openSync(path, "a+");
  syncDir(path);
  const data = readFileSync(path);
  let size = data.lastIndexOf(10) + 1;
  if (size < data.length) ftruncateSync(fd, size); // (a line cut short by a crash: it wasn't sent)
  size = fstatSync(fd).size;
  return {
    add(segment, offset, text) {
      const sent = JSON.parse(text);
      const rec = Buffer.from(JSON.stringify({ segment, offset, sent }) + "\n");
      try {
        for (let off = 0; off < rec.length; ) off += writeSync(fd, rec, off, rec.length - off);
        fsyncSync(fd);
      } catch (e) {
        try {
          ftruncateSync(fd, size);
        } catch {} // (the next start drops it, unless it's complete)
        throw new Error(`${path}: ${e.message} (it was not sent)`);
      }
      size += rec.length;
    },
    close: () => closeSync(fd),
  };
}
