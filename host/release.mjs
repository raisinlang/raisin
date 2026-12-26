// release.mjs — the releases of a program that a journal has seen
// (host/run.mjs --journal=FILE --releases): what going back to the
// release before the current one needs, kept beside the journal.
//
// FILE.releases/current        the current release's number, <n>
// FILE.releases/<n>/release.json  what release n is (record() below)
// FILE.releases/<n>/program.wasm  the program, as compiled
// FILE.releases/<n>/files/<sha256>  the contents of the files it is made
//                              of (--release_with: a server's templates),
//                              of those its top level read, and of its source
// FILE.releases/<n>/start      FILE.snapshot as it was when release n
//                              began, if there was one
// FILE.releases/<n>/sent       what Raisin sent to other systems from the
//                              program's state in release n, a JSON object
//                              a line (`.sent`: SentLog below)
// FILE.releases/<n>/state      the state release n ended with, once the
//                              next one has begun (as FILE.snapshot, but
//                              without its first line)
//
// FILE.releases/<n>/replaced   what the files that release n wrote held
//                              before it first did, a JSON object a line:
//                              {path, key: the sha256 of the contents (in
//                              files/), or null if there was no such file}
// FILE.releases/<n>/writes     of a release that a rollback or an upgrade
//                              began: the files that are to be written then,
//                              [[path, sha256]]
// FILE.releases/<n>/aside      of a release that a rollback began: the
//                              events it couldn't apply, as the journal had
//                              them
// FILE.releases/<n>/site/      of such a release: the files a server serves
//                              it from (materialize())
// FILE.releases/events-<n>-<date>/  the journal's segments up to when release
//                              n was rolled back, or upgraded from its state,
//                              and their FILE.times (`times`): only a backup
//                              (journal/backup.ray) and a replay of all that ever came
//                              (history()) read them, and nothing removes them
// FILE.releases/server         where the server that runs it can be asked for
//                              a rollback: a Unix socket's path
//                              (host/serve/rollback.go)
// FILE.releases/running        the process that runs the journal's program,
//                              or rolls it back, now: which of the two ("run",
//                              "rollback"), its number and when it started
//
// The current release and the one before it are kept. release.json:
//   number, date   (when it was first run)
//   id             tells releases apart: a hash of the program, its
//                  arguments and the files of --release_with
//   program, args  recording.mjs's programKey, and the arguments
//   shards         how it was partitioned (--shards: router.mjs's shardsOf()),
//                  if it was; a run partitioned otherwise is a new release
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
//   cwd            the directory that relative paths are from
//   publishes      the variables whose members Raisin sends to other
//                  systems: "M_call", and "M_response:FIELD", FIELD being
//                  the one that names the request answered
//   site           what bin/raisinserve serves it from: {program,
//                  templates, descriptor}, paths among files (or null)
//   rolledBack     of a release that a rollback began (rollback.mjs): the
//                  release that was rolled back, {number, id}, whose
//                  program isn't run again by itself; as is that this one
//                  runs the program of release `of`
//   upgraded       true if an upgrade began it, with the state that the
//                  release before it had, carried over (upgrade.mjs)
//   pending        true until the last steps of the rollback, or of the
//                  upgrade, are done (finishSwitch())
//   sources        the program's source, which the next upgrade compares with
//                  the new one: {file, options: the type checker's, files:
//                  [[path, sha256]]}, or null (it was run compiled)
import { createHash } from "node:crypto";
import {
  closeSync, copyFileSync, existsSync, fstatSync, fsyncSync, ftruncateSync, linkSync, mkdirSync, openSync,
  readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { replaceFile, syncDir } from "./files.mjs";
import { segments, snapshotHeader, snapshotThrough } from "./journal.mjs";
import { writeFiles } from "./wasmhost.mjs";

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
  return releaseAt(path, n);
}

// Release n of the journal at path, or null if it isn't kept.
export function releaseAt(path, n) {
  const dir = dirOf(path, n);
  try {
    return { ...JSON.parse(readFileSync(join(dir, "release.json"), "utf8")), dir };
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

// Forget the releases of the journal at path (it isn't the one they saw).
// Events that a rollback put aside stay.
export function forgetReleases(path) {
  rmSync(join(rootOf(path), "current"), { force: true }); // (first: without it the rest is nothing)
  for (const d of readdirSync(rootOf(path))) {
    if (!d.startsWith("events-")) rmSync(join(rootOf(path), d), { recursive: true, force: true });
  }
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
// files by hash. more: other files of its directory, by name (a rollback's
// `start` among them; else that is FILE.snapshot). It is the current one
// once "current" says so, the last step; a crash before that leaves the one
// before it.
export function beginRelease(path, before, rec, bytes, contents, more = {}) {
  const number = (before?.number ?? 0) + 1;
  const dir = dirOf(path, number);
  rmSync(dir, { recursive: true, force: true }); // (one cut short)
  mkdirSync(dir, { recursive: true });
  replaceFile(join(dir, "program.wasm"), bytes);
  writeContents(dir, [...rec.files, ...rec.reads, ...(rec.sources?.files ?? [])], contents);
  for (const [name, data] of Object.entries(more)) replaceFile(join(dir, name), data);
  if (rec.through > 0 && !more.start) {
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

// Is the journal at path the one that release rel began in: does it still
// have the bytes before the release's start? (through: the last segment in
// its snapshot.) (At its very start there are
// none: then it is another if there is no journal at all.)
export function sameJournal(path, { start: { segment, offset, check } }, through) {
  const last = Math.max(through, ...segments(path));
  if (last < segment) return false;
  if (last > segment) return checkAt(`${path}.${segment + 1}`, offset) === check;
  return checkAt(path, offset) === check;
}

// The current release was started again, and its top level read other
// files, or another time, or it is run otherwise: note those fields.
export function updateRelease(rel, fields, contents) {
  const { dir, ...rec } = rel;
  writeContents(dir, [...(fields.reads ?? []), ...(fields.sources?.files ?? [])], contents);
  writeJson(dir, { ...rec, ...fields });
  return { ...rel, ...fields };
}

// What the files that release rel writes held before (`replaced`): a Map,
// path -> hash or null.
export function readReplaced(rel) {
  const path = join(rel.dir, "replaced");
  if (!existsSync(path)) return new Map();
  return new Map(wholeLines(path).map((l) => JSON.parse(l)).map((r) => [r.path, r.key]));
}

// ... and adding to them: files, [[path, contents or null]].
export function addReplaced(rel, files) {
  if (files.length === 0) return;
  const recs = files.map(([path, data]) => [path, data === null ? null : sha256(data)]);
  writeContents(rel.dir, recs, new Map(files.filter(([, d]) => d !== null).map(([, d]) => [sha256(d), d])));
  const fd = openLog(join(rel.dir, "replaced"));
  try {
    writeSync(fd, recs.map(([path, key]) => JSON.stringify({ path, key }) + "\n").join(""));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// What a file at path that is about to be written holds: its contents,
// null if there is none, or undefined if it isn't a plain file.
export function contentsNow(path) {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) return undefined;
  try {
    return readFileSync(path);
  } catch {
    return undefined;
  }
}

// The lines of the log at path, without one cut short by a crash.
function wholeLines(path) {
  const text = readFileSync(path, "utf8");
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").slice(0, -1);
}

// The log at path, to append to: without a line cut short.
function openLog(path) {
  const fd = openSync(path, "a+");
  syncDir(path);
  const data = readFileSync(path);
  const size = data.lastIndexOf(10) + 1;
  if (size < data.length) ftruncateSync(fd, size);
  return fd;
}

// What release rel sent: [{segment, offset, sent}], as sentLog wrote it.
export function readSent(rel) {
  const path = join(rel.dir, "sent");
  return existsSync(path) ? wholeLines(path).map((l) => JSON.parse(l)) : [];
}

export const contentOf = (rel, key) => readFileSync(join(rel.dir, "files", key));

// Have the journal at path go on, empty, from a state worked out apart, with
// another release than its current one, cur: a rollback's, or an upgrade's.
// rec, bytes, contents: as beginRelease's (but where it starts); last: the
// journal's last segment before FILE; state: a Buffer; shards: how many copies
// it is of (0: one); writes: the files to write then, [[path, contents]]; more:
// other files of the release's directory. Returns the release, and why files
// couldn't be written, or null. write: as finishSwitch's.
export function switchTo(path, cur, rec, bytes, contents, { last, state, shards = 0, writes, more = {} }, write = true) {
  const through = last + 1;
  const held = writes.map(([p]) => [p, contentsNow(resolve(rec.cwd ?? ".", p))]);
  const release = beginRelease(path, cur, { ...rec, start: { segment: through, offset: 0, check: sha256("") }, through, pending: true }, bytes, contents, {
    ...more,
    start: Buffer.concat([Buffer.from(snapshotHeader(through, shards)), state]),
    writes: Buffer.from(JSON.stringify(writes.map(([p, data]) => [p, sha256(data)]))),
    replaced: Buffer.from(held.map(([p, d]) => JSON.stringify({ path: p, key: d && sha256(d) }) + "\n").join("")),
    ...Object.fromEntries([...writes, ...held].filter(([, d]) => d).map(([, d]) => [`files/${sha256(d)}`, d])),
  });
  return { release, why: finishSwitch(path, release, write) };
}

// Its last steps, after `current` names the release that begins
// (rel): the journal goes on, empty, from that release's `start`, what was
// in it is put aside, and the files it is to have written are written.
// Each step can be done again, so a crash between them does no harm: the
// next start (or rollback, or upgrade) does them. Returns why files couldn't be
// written, or null. write: false leaves the files, and so all this, to the
// next start.
export function finishSwitch(path, rel, write = true) {
  const n = rel.through;
  const old = `${path}.${n}`;
  const kept = join(rootOf(path), `events-${rel.number - 1}-${rel.date.replace(/[^0-9T]/g, "")}`);
  mkdirSync(kept, { recursive: true });
  if (!existsSync(old) && !existsSync(join(kept, String(n))) && existsSync(path)) {
    renameSync(path, old);
    syncDir(path);
  }
  if (existsSync(`${path}.times`)) renameSync(`${path}.times`, join(kept, "times")); // (of those events)
  replaceFile(`${path}.snapshot`, readFileSync(join(rel.dir, "start")));
  if (!existsSync(path)) {
    writeFileSync(path, "", { flag: "wx" });
    syncDir(path);
  }
  for (const k of segments(path)) if (k <= n) renameSync(`${path}.${k}`, join(kept, String(k)));
  syncDir(join(kept, "x"));
  syncDir(path);
  if (!write) return null;
  let why = null;
  const files = JSON.parse(readFileSync(join(rel.dir, "writes"), "utf8"));
  if (files.length > 0) {
    why = writeFiles(files.map(([p, key]) => [resolve(rel.cwd ?? ".", p), contentOf(rel, key)]));
  }
  updateRelease(rel, { pending: false });
  return why;
}

// The files that hold all the lines that the journal at path ever had, in
// order, FILE last (it may not be there): also those that a rollback or an
// upgrade put aside. null if some are gone (a `.snapshot` takes them out, and
// a backup of a release that began later hasn't them).
export function history(path) {
  const last = Math.max(snapshotThrough(path), ...segments(path));
  const root = rootOf(path);
  const aside = existsSync(root) ? readdirSync(root).filter((d) => d.startsWith("events-")).map((d) => join(root, d)) : [];
  const out = [];
  for (let k = 1; k <= last; k++) {
    const at = [`${path}.${k}`, ...aside.map((d) => join(d, String(k)))].find((p) => existsSync(p));
    if (!at) return null;
    out.push(at);
  }
  return [...out, path];
}

// The files that a server serves release rel from (rel.site), put where it
// can read them: {program, templates, descriptor}, their paths.
export function materialize(rel) {
  const { program, templates, descriptor } = rel.site;
  const root = join(rel.dir, "site");
  const out = { program: join(root, "program", basename(program)), templates: join(root, "templates"),
    descriptor: descriptor ? join(root, "descriptor.binpb") : null };
  mkdirSync(out.templates, { recursive: true });
  for (const [p, key] of rel.files) {
    if (key === null) continue;
    const to = [];
    if (p === program) to.push(out.program);
    if (p === descriptor) to.push(out.descriptor);
    const under = relative(templates, p);
    if (under && !under.startsWith("..") && !isAbsolute(under)) to.push(join(out.templates, under));
    for (const t of to) {
      mkdirSync(dirname(t), { recursive: true });
      writeFileSync(t, contentOf(rel, key));
    }
  }
  return out;
}

// When process pid started, where the system says (Linux), or "".
export function startOf(pid) {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop().split(" ")[19];
  } catch {
    return "";
  }
}

const runningPath = (path) => join(rootOf(path), "running");

// Note that this process runs the journal's program (what: "run"), or
// rolls it back ("rollback"), until notRunning.
export function nowRunning(path, what) {
  writeFileSync(runningPath(path), `${what} ${process.pid} ${startOf(process.pid)}\n`);
}

export function notRunning(path) {
  if (runningNow(path)?.pid === process.pid) rmSync(runningPath(path), { force: true });
}

// The process that does either now, {what, pid}, or null.
export function runningNow(path) {
  let what, pid, start;
  try {
    [what, pid, start] = readFileSync(runningPath(path), "utf8").trim().split(" ");
  } catch {
    return null;
  }
  try {
    process.kill(Number(pid), 0);
  } catch (e) {
    if (e.code !== "EPERM") return null;
  }
  return (start ?? "") === startOf(pid) ? { what, pid: Number(pid) } : null;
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

// The hash of a file as release rel read it, or null (as fileKey).
export function recordedKey(rel) {
  const reads = new Map(rel.reads);
  return (f) => reads.get(f) ?? null;
}

export const releaseProgram = (rel) => readFileSync(join(rel.dir, "program.wasm"));
export const endStatePath = (rel) => join(rel.dir, "state");

// What release rel sent, to add to: add(segment, offset, text) notes that
// what text says (a JSON object: {variable: [value]}, each value as source
// text) is about to be sent, the journal being offset bytes into segment
// `segment` + 1; it returns once that is on disk.
export function sentLog(rel) {
  const path = join(rel.dir, "sent");
  const fd = openLog(path); // (a line cut short by a crash wasn't sent)
  let size = fstatSync(fd).size;
  return {
    // lines: [segment, offset, text] each
    add(lines) {
      const rec = Buffer.from(lines.map(([segment, offset, text]) => JSON.stringify({ segment, offset, sent: JSON.parse(text) }) + "\n").join(""));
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
