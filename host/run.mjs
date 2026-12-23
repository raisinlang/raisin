// run.mjs — run an export of a compiled module from the command line.
//
//   node host/run.mjs <file.wasm> [export [int args...]] [-- program args...]
//   node host/run.mjs [options] <file.ray> [export [int args...]] [-- program args...]
//
// A .ray program is compiled first, but only if needed, the way Python
// reuses __pycache__/*.pyc: see wasmcache.mjs (the Wasm is cached in
// __wasmcache__/ next to the source). A compile error is printed as
// "file:line:col: msg", with exit status 1. Options, before the file:
//   --globalreassign, --globalredefine, --recursion, --test, --descriptor_set=FILE,
//   --starlarkcompat
//                   the compiler's (compiler/main.ray)
//   --compiler=FILE.wasm
//                   compile with this compiler (e.g. out/stage2.wasm);
//                   default: compiler/main.ray, itself compiled when needed
//   --compile       only compile (if needed), don't run: as python -m py_compile
//   --forms=DIR     type-check it with the forms of DIR's templates (as
//                   bin/raisinserve serves it: host/typecheck.mjs's --forms)
//
// A .ray program with reactive variables is type checked first
// (typecheck/, as host/typecheck.mjs does), and not run if it has type
// errors (exit status 1); a check that passed is cached (check.mjs).
// There is no way around it (as there is none around contagious None):
// the run time relies on what the checker proves (a reactive variable's
// value is data, no function in it; definitions don't mutate reactive
// values) and doesn't check it again. (A .wasm file is run as it is: one
// compiled from a program with type errors, by `--compile` or the
// compiler itself, is unchecked, and what it does then is the run time's
// backstops: freezing, the snapshot's own check.)
//   --journal=FILE  (also for .wasm files) a program with reactive variables
//                   appends each line of standard input to FILE before
//                   applying it, and on start replays FILE's lines first,
//                   so a restarted program gets back its state (see
//                   journaled() below). A line `.snapshot` of standard
//                   input (not passed on to the program) records the
//                   program's state in FILE.snapshot, in the background,
//                   and the journal goes on from there: a restart restores
//                   the snapshot, then replays the lines after it (see
//                   "Snapshots" below)
//
//   --savestate[=BYTES]
//                   with --journal, saves the program's state in
//                   FILE.state now and then, in the background, so that a
//                   restart needn't replay the whole journal; the journal
//                   keeps every line (see "Saved states" below).
//                   bin/raisinserve gives it
//
//   --releases      with --journal, keeps in FILE.releases what going back to
//                   the program's last release needs (see "Releases"
//                   below). bin/raisinserve gives it, but with --shards,
//                   where it is ignored
//   --release_with=FILE
//                   (any number of times) with --releases, FILE is part of
//                   the release, as the program is: a server's template
//
//   --publishes=NAME[:FIELD]
//                   (any number of times) with --releases, the members of the
//                   variable NAME are sent to other systems (`.sent`); FIELD
//                   tells them apart, if not id
//   --release_site=JSON
//                   with --releases, what bin/raisinserve serves the release
//                   from: {program, templates, descriptor}
//   --rollback[=check|=accept:LIST]
//                   with --journal alone (no program): go back to the release
//                   before the current one (rollback.mjs). check: only say
//                   what it would do; accept:LIST: though the check fails with
//                   that list of problems. Exit status 1 if the check fails
//   --live          with --rollback, though the program runs: what runs it
//                   (bin/raisinserve) pauses and stops it when asked to, by
//                   a line on file descriptor 3 (`pause`, `stop`), and says
//                   when that is done by a line on standard input
//   --release       after a rollback, run the program given, though it is the
//                   release that was rolled back ("Releases" below)
//   --resume        with --journal --releases and no program: run the current
//                   release as it is recorded
//   --which         with --journal --releases: don't run, but print, if the
//                   current release, after a rollback, would be run in place
//                   of the program given, what it is served from (a JSON
//                   object: release.mjs's materialize())
//
// A line `.echo TEXT` of standard input isn't passed on to the program
// either (nor journaled): TEXT is printed on standard output when the
// program asks for its next line, after the output of the lines before
// it (echoing() below).
//   --changes       (also for .wasm files) a program with reactive variables
//                   says on standard output what each update changed, a
//                   line each (`%x = 5`, `%order + struct(...)`, `%order -
//                   3`; first, every variable's value: changes() below);
//                   the program's own lines that start with "%" get
//                   another "%" in front, so a reader can tell them apart
//   --shards=N      (for .ray files) run the program partitioned by key, in
//                   N + 1 copies at once, if it has relations that can run
//                   apart (partition/partition.ray; host/shards.mjs); else
//                   as one, with a note on stderr
//
// The export defaults to "main". Int args are passed to the export (as
// Number, or BigInt for i64 params). Arguments after "--" are what the
// program sees as `argv`. Exit status: 0 ok, 1 Starlark error, 3 internal
// error (Wasm trap). See wasmhost.mjs for the host side.
//
// The module runs in a worker thread with a 256 MB stack: starlark-go
// allows 100,000 nested calls (then "Starlark stack overflow", which the
// compiled code checks itself), far more than the main thread's stack holds.
//
// Programs with reactive variables read standard input line by line
// (synchronously, from the worker: the module runs to completion in one call).
import {
  closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, readSync, renameSync, unlinkSync,
  writeSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { loadModule, runModule } from "./wasmhost.mjs";
import { CompileError, compileStar, withoutHeader } from "./wasmcache.mjs";
import { checkProgram } from "./check.mjs";
import { partitionPlan } from "./partition.mjs";
import { runSharded } from "./shards.mjs";
import { changes, hostLines } from "./changes.mjs";
import { replaceFile, syncDir, syncFd } from "./files.mjs";
import { SNAPSHOT_HEADER, linesBefore, readSnapshot, restoreLine, segments, stateAfter, validLines } from "./journal.mjs";
import {
  addReplaced, beginRelease, checkAt, contentsNow, currentRelease, endStatePath, finishRollback, forgetReleases,
  materialize, notRunning, nowRunning, readFiles, readReplaced, recordedInputs, releaseId, releaseProgram,
  runningNow, sentLog, updateRelease,
} from "./release.mjs";
import { rollback } from "./rollback.mjs";

// A reader of standard input's lines (without "\n" or "\r\n"); null at the
// end. Input applies after the program's top level: none at sync points
// (before != 0; see compiler/ext/reactive.ray).
function stdinLines() {
  const buf = Buffer.alloc(65536);
  let pending = Buffer.alloc(0);
  let eof = false;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  return (before) => {
    if (before !== 0) return null;
    for (;;) {
      const nl = pending.indexOf(10);
      if (nl >= 0 || (eof && pending.length > 0)) {
        let line = pending.subarray(0, nl >= 0 ? nl : pending.length);
        pending = pending.subarray(nl >= 0 ? nl + 1 : pending.length);
        if (line.length > 0 && line[line.length - 1] === 13) line = line.subarray(0, line.length - 1);
        return Buffer.from(line);
      }
      if (eof) return null;
      let n;
      try {
        n = readSync(0, buf, 0, buf.length, null);
      } catch (e) {
        if (e.code === "EAGAIN") { // non-blocking stdin with nothing yet
          Atomics.wait(pause, 0, 0, 20);
          continue;
        }
        if (e.code === "EOF") n = 0;
        else throw e;
      }
      if (n === 0) eof = true;
      else pending = Buffer.concat([pending, buf.subarray(0, n)]);
    }
  };
}

// readLine (as from stdinLines) with a journal in the file at path:
// opened (created if needed) at the first line asked for, which happens
// only in programs with reactive variables. First come the journal's
// valid lines, then readLine's, each appended to the journal (with "\n")
// and synced to disk before it's returned, i.e. before it's applied.
// A line is valid only if it ends with "\n": a write is atomic only up
// to a prefix, so a line cut short by a crash (or a failed write) lacks
// its "\n". Such a tail is dropped from the file before anything is
// appended, so it can't join a later line. If a line can't be journaled,
// the journal is cut back to its last valid line and the program stops
// (an internal error) without applying it: an update applied but not
// journaled would be lost on restart.
//
// Snapshots: a line `.snapshot` of readLine's (spaces around it allowed)
// is not passed on, nor journaled. The journal so far becomes a segment,
// FILE.<n> (renamed: n counts snapshots), and a new, empty FILE takes the
// lines after it; a worker thread (snapshotter() below) then runs the
// program's module again, apart from this one, from FILE.snapshot (if
// any) and the segments up to n, has it print its state (the "\0dump"
// command: compiler/ext/reactive.ray, "snapshots"), and writes that as
// the new FILE.snapshot, replacing the old one, then removes those
// segments. Meanwhile this thread goes on reading and applying lines:
// neither waits for the other. `.snapshot` may be given any number of
// times (each is done in turn). On start, the program gets back its
// state from FILE.snapshot (the "\0restore" command), then the segments
// it doesn't hold, in order, then FILE: the same state as with all the
// lines replayed, and as without a restart. Each step can be cut short
// by a crash: FILE.snapshot says which segments it holds (it is written
// to FILE.snapshot.tmp, then renamed), so one it holds but not yet
// removed is ignored (and removed) on start. A line of readLine's that
// starts with a NUL byte is dropped (with a message on stderr): such lines
// are the host's commands to the program.
//
// Saved states (--savestate): unlike a snapshot, FILE.state only saves
// time. The journal keeps every line, and a restart whose program has
// changed (or that has no --savestate) replays them all, as if there were
// no FILE.state; it can be deleted at any time. It holds the state after
// the first so many bytes of FILE, and is used only if replaying them
// would give that state: if FILE still starts with the same bytes (their
// hash), no snapshot was taken since (the number of FILE's segments), and
// the program, its arguments and the files its top level read are the same
// (hashes). A program that reads the clock (at its top level: a
// definition can't) has no saved states, as a replay gives another one.
// One is made whenever the lines after the last one take more bytes than
// it did (and than BYTES, 1 MiB by default), by a worker thread that runs
// the program apart, as for a snapshot (stateSaver() below); so they cost
// a constant factor, however long the journal. One that fails is reported
// on stderr, and no more are made in this run. After a `.snapshot` none
// are made in the same run either.
//
// Releases (--releases): a program run on the journal that isn't the one
// run on it before (another program, as compiled, other arguments, or
// other files of --release_with) is a new release. When it has replayed
// the journal, and before it takes its first new line, FILE.releases gets
// (release.mjs says how it is laid out):
//   - the state the release before it ended with: that release's program,
//     kept there, is run apart on the journal, with the files and times
//     its top level read (or from FILE.state, if it is that program's). If
//     that fails, the new program isn't run: it couldn't be rolled back;
//   - the new release's program and files, and where its events begin.
// A release that fails before that (at its top level, or in the replay)
// leaves no trace. From then on `.snapshot` keeps the segments that hold
// the release's events, until the next release begins: which of them the
// release accepted, and the keys it gave them, isn't noted, as running it
// again on them gives the same. What can't be found again, because it is
// a fact about other systems, is noted as it happens: a line
// `.sent {"NAME": ["VALUE", ...]}` of readLine's says that these values of
// the program's variables are about to be sent to another system
// (bin/raisinserve's gRPC calls and answers). It isn't passed on to the
// program, and is on disk before the next line is read, so that a `.echo`
// after it tells the sender when it may send. If it can't be written the
// program stops, as for the journal. So is what a file held before the
// release first wrote it.
//
// Rolling back (--rollback: rollback.mjs) makes the release before the
// current one a new release, that says which one was rolled back. While the
// program given is still that one, a start runs the current release
// instead, as recorded: its program, and the files its top level read (the
// program given would be the bad one, back again). Another program is a new
// release, as ever, and so is that one with --release.
//
// snap: {bytes, progArgs, stderr, save, releases}, the program (and
// --savestate's BYTES, or 0 without it, and with --releases {files: those
// of --release_with, reads, clock: what the top level read (capturing()
// below), publishes, site}), and resume: the recorded release that is run,
// or null), for the snapshots' worker thread. The reader has a close():
// when the program is done, the worker finishes the snapshots asked for,
// then ends.
const NUL = 0;

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const programKey = (bytes, progArgs) => sha256(Buffer.concat([Buffer.from(sha256(withoutHeader(bytes))), Buffer.from(JSON.stringify(progArgs))]));
const STATE_HEADER = "raisin state 1 ";
const SAVE_MIN = 1 << 20;

// The hash of the file at path as it is now, or null if it can't be read.
function fileKey(path) {
  try {
    return sha256(readFileSync(path));
  } catch {
    return null;
  }
}

// The hash of the first n bytes of the file at path, or null if it is shorter.
function prefixKey(path, n) {
  const hash = createHash("sha256");
  const buf = Buffer.alloc(1 << 20);
  const fd = openSync(path, "r");
  try {
    for (let off = 0; off < n; ) {
      const k = readSync(fd, buf, 0, Math.min(buf.length, n - off), off);
      if (k === 0) return null;
      hash.update(buf.subarray(0, k));
      off += k;
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

// The journal at path's saved state, if it can stand for a replay (see
// "Saved states"): {offset: how much of the journal it holds, reads: the
// files the program's top level read, [[path, hash]], text: the state (a
// Buffer)}; else null. seq: the last segment's number; key: programKey;
// keyOf: the hash of what the program would read from a file.
function readState(path, seq, key, keyOf = fileKey) {
  let data;
  try {
    data = readFileSync(`${path}.state`);
  } catch {
    return null;
  }
  const nl = data.indexOf(10);
  if (nl < 0 || data[data.length - 1] !== 10 || !data.subarray(0, STATE_HEADER.length).equals(Buffer.from(STATE_HEADER))) return null;
  try {
    const { offset, journal, segment, program, reads } = JSON.parse(data.subarray(STATE_HEADER.length, nl).toString());
    if (segment !== seq || program !== key || prefixKey(path, offset) !== journal) return null;
    if (reads.some(([f, k]) => keyOf(f) !== k)) return null;
    return { offset, reads, text: data.subarray(nl + 1, data.length - 1) };
  } catch {
    return null; // (not what this version writes, or no journal)
  }
}

const isSnapshotCommand = (line) => line.toString().trim() === ".snapshot";

// readLine, with a line `.echo TEXT` not passed on (nor journaled): TEXT is
// printed on standard output instead, when the program asks for its next
// line, i.e. once the lines before it are done with, their output printed.
// A caller can tell from it where a line's output ends (bin/raisinserve
// does), without an update of the program's own.
function echoing(readLine, stdout) {
  return (before) => {
    for (;;) {
      const line = readLine(before);
      if (line === null || !line.subarray(0, 6).equals(Buffer.from(".echo ")) && line.toString() !== ".echo") return line;
      stdout(Buffer.concat([line.subarray(6), Buffer.from("\n")]));
    }
  };
}

// readLine, with .snapshot and lines starting with a NUL byte refused
// (there is no journal to keep a snapshot in)
function unjournaled(readLine, stderr) {
  return (before) => {
    for (;;) {
      const line = readLine(before);
      if (line !== null && isSnapshotCommand(line)) stderr("run.mjs: .snapshot needs a journal to keep it in (--journal=FILE): ignored\n");
      else if (line !== null && line[0] === NUL) stderr("run.mjs: a line of standard input starting with a NUL byte: ignored\n");
      else return line;
    }
  };
}

function journaled(path, readLine, snap) {
  let fd = -1;
  let size = 0; // bytes of valid lines in the journal
  let replay = [];
  let seq = 0; // the last segment's number
  let leftover = false; // segments not yet in a snapshot, found on start
  let worker = null; // the snapshots' thread, once one is asked for
  const save = snap?.save ?? 0;
  const key = save ? programKey(snap.bytes, snap.progArgs) : "";
  let saver = null; // the saved states' thread, once one is due
  let saving = false;
  let saved = 0; // how much of the journal the last saved state holds,
  let savedSize = 0; // and its size
  // [is one being made (1), made (2) or failed (3), its offset, its size]:
  // this thread never returns to its event loop, so no message would reach it
  const progress = new BigInt64Array(new SharedArrayBuffer(24));
  const releases = snap?.releases ?? null;
  let release = null; // the current one, as recorded
  let released = false; // is this run's program recorded as the current one?
  let sent = null; // sentLog, once something is sent
  const resume = snap?.resume ?? null; // (run as recorded)
  // what files held before this release wrote them (path -> contents, or
  // null), until it is recorded; then the paths that are noted
  const replaced = new Map();
  let noted = null;
  let begun = false; // has it asked for its first line?
  let restoring = false; // does this program go on from a state of its own?
  const open = () => {
    const snapshot = readSnapshot(path);
    const through = snapshot?.through ?? 0;
    if (releases) {
      const other = runningNow(path);
      if (other?.what === "rollback") throw new Error(`journal ${path}: it is being rolled back (process ${other.pid})`);
      release = currentRelease(path);
      if (release && !sameJournal(path, release, through)) {
        snap.stderr(`run.mjs: ${path} isn't the journal that ${path}.releases was made for: its releases are forgotten\n`);
        forgetReleases(path);
        release = null;
      }
      if (release) nowRunning(path, "run");
    }
    if (snapshot) replay.push(restoreLine(snapshot.text));
    seq = through;
    for (const n of segments(path)) {
      const seg = `${path}.${n}`;
      if (n <= through) {
        if (!release || n <= release.through) unlinkSync(seg); // (in the snapshot already: a crash came before its removal)
        continue;
      }
      replay.push(...validLines(readFileSync(seg)));
      seq = n;
      leftover = true;
    }
    let created = false;
    try {
      fd = openSync(path, "r+");
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      fd = openSync(path, "wx+");
      created = true;
    }
    const data = Buffer.alloc(fstatSync(fd).size);
    for (let off = 0; off < data.length; ) {
      const n = readSync(fd, data, off, data.length - off, off);
      if (n === 0) break;
      off += n;
    }
    size = data.lastIndexOf(10) + 1;
    if (size < data.length) {
      ftruncateSync(fd, size);
      syncFd(fd);
    }
    if (created) syncDir(path); // make the new file's directory entry durable too
    const state = save ? readState(path, seq, key, resume ? recordedKey(resume) : fileKey) : null;
    if (state) {
      saved = state.offset;
      savedSize = state.text.length;
      replay = [restoreLine(state.text)]; // (in place of the lines it holds)
    }
    restoring = !!state || (!!snapshot && (!!resume || (!!release && release.id === given().id)));
    replay.push(...validLines(data.subarray(saved, size)));
    replay.reverse(); // pop() takes the first
  };
  const append = (line) => {
    const rec = Buffer.concat([line, Buffer.from("\n")]);
    try {
      for (let off = 0; off < rec.length; ) off += writeSync(fd, rec, off, rec.length - off, size + off);
      fsyncSync(fd);
    } catch (e) {
      try {
        ftruncateSync(fd, size);
        fsyncSync(fd);
      } catch {} // the restart drops the tail anyway, unless it's complete
      throw new Error(`journal ${path}: ${e.message} (the line was not applied)`);
    }
    size += rec.length;
  };
  // The program given, as a release
  const given = () => {
    const program = programKey(snap.bytes, snap.progArgs);
    const { files, contents } = readFiles(releases.files);
    return { program, files, contents, id: releaseId(program, files) };
  };
  // The journal is replayed: if this program isn't the release it was run
  // with last, a new release begins here (see "Releases").
  const startRelease = () => {
    released = true;
    if (!resume) recordRelease();
    const known = readReplaced(release);
    addReplaced(release, [...replaced].filter(([p]) => !known.has(p)));
    noted = new Set([...known.keys(), ...replaced.keys()]);
    replaced.clear();
    nowRunning(path, "run");
  };
  const recordRelease = () => {
    const { program, files, contents, id } = given();
    releases.done();
    const { clock, publishes, site } = releases;
    const reads = [...releases.reads].map(([f, data]) => {
      if (data === null) return [f, null];
      const k = sha256(data);
      contents.set(k, data);
      return [f, k];
    });
    const now = { reads, clock, cwd: process.cwd(), publishes, site };
    if (release?.id === id) {
      if (Object.entries(now).some(([k, v]) => JSON.stringify(release[k] ?? null) !== JSON.stringify(v))) {
        release = updateRelease(release, now, contents);
      }
      return;
    }
    if (release) {
      try {
        replaceFile(endStatePath(release), endState(path, release, seq, size));
      } catch (e) {
        throw new Error(`journal ${path}: this program is another release, which couldn't be rolled back: the state of the one before it can't be saved: ${e.message} (to run it all the same, remove ${path}.releases)`);
      }
    }
    const through = readSnapshot(path)?.through ?? 0;
    release = beginRelease(path, release, {
      date: new Date().toISOString(), id, program, args: snap.progArgs, files, ...now,
      start: { segment: seq, offset: size, check: checkAt(path, size) }, through,
    }, snap.bytes, contents);
    for (const n of segments(path)) if (n <= through) unlinkSync(`${path}.${n}`); // (the release before it needed them)
    syncDir(path);
  };
  // .snapshot: the journal so far becomes segment seq + 1, and the
  // snapshots' thread is asked for a snapshot up to it
  const snapshot = () => {
    if (size === 0 && !leftover) return; // (nothing since the last one)
    seq++;
    closeSync(fd);
    fd = -1;
    renameSync(path, `${path}.${seq}`);
    fd = openSync(path, "wx+");
    size = 0;
    syncDir(path);
    leftover = false;
    worker ??= new Worker(new URL(import.meta.url), {
      workerData: { role: "snapshot", path, bytes: snap.bytes, progArgs: snap.progArgs, releases: !!releases, resume },
      resourceLimits: { stackSizeMb: 256 }, // as the program's own thread
    });
    worker.postMessage(seq);
  };
  // a saved state, if one is due (see "Saved states")
  const saveState = () => {
    if (saving) {
      const status = Atomics.load(progress, 0);
      if (status === 1n) return;
      saving = false;
      if (status === 3n) saved = Infinity; // (it failed: no more)
      else {
        saved = Number(progress[1]);
        savedSize = Number(progress[2]);
      }
    }
    if (worker || size - saved <= Math.max(save, savedSize)) return;
    saver ??= new Worker(new URL(import.meta.url), {
      workerData: { role: "state", path, bytes: snap.bytes, progArgs: snap.progArgs, key, progress, resume },
      resourceLimits: { stackSizeMb: 256 }, // as the program's own thread
    });
    saver.on("error", () => {}); // (then it stays "being made": no more)
    saving = true;
    Atomics.store(progress, 0, 1n);
    saver.postMessage({ offset: size, seq });
  };
  const reader = (before) => {
    if (before !== 0) return null; // nothing due at sync points
    if (fd < 0) open();
    begun = true;
    if (replay.length > 0) return replay.pop();
    if (releases && !released) startRelease();
    if (save) saveState();
    for (;;) {
      const line = readLine(before);
      if (line !== null && isSnapshotCommand(line)) {
        snapshot();
        continue;
      }
      if (releases && line !== null && line.subarray(0, 6).equals(Buffer.from(".sent "))) {
        sent ??= sentLog(release);
        sent.add(seq, size, line.subarray(6).toString());
        continue;
      }
      if (line !== null && line[0] === NUL) {
        snap?.stderr("run.mjs: a line of standard input starting with a NUL byte: ignored\n");
        continue;
      }
      if (line !== null) {
        if (line.includes(10)) throw new Error(`journal ${path}: a line can't contain "\\n"`);
        append(line);
      }
      return line;
    }
  };
  reader.close = () => {
    sent?.close();
    worker?.postMessage(null);
    saver?.terminate(); // (one not finished isn't missed: the journal has it all)
    if (releases) notRunning(path);
  };
  reader.beforeWrite = (paths, update) => {
    // What startup's values wrote: a state restored next has others, whose
    // files were written when they were computed.
    if (update && fd < 0) open();
    if (update && restoring && !begun) return false;
    if (!releases) return;
    const now = [];
    for (const p of paths) {
      if (noted ? noted.has(p) : replaced.has(p)) continue;
      const held = contentsNow(p);
      if (held === undefined) continue; // (no plain file)
      if (noted) {
        noted.add(p);
        now.push([p, held]);
      } else replaced.set(p, held);
    }
    try {
      addReplaced(release, now);
    } catch (e) {
      throw new Error(`${release.dir}/replaced: ${e.message} (the files were not written)`);
    }
  };
  reader.replaying = () => replay.length > 0;
  return reader;
}

// The current release of the journal at path, or null if there is none, or
// it isn't of this journal. If a rollback was cut short, it is done first.
function theirRelease(path) {
  let rel = currentRelease(path);
  if (rel?.pending) {
    const why = finishRollback(path, rel);
    if (why) writeSync(2, `run.mjs: rolling back ${path}: ${why}\n`);
    rel = currentRelease(path);
  }
  return rel && sameJournal(path, rel, readSnapshot(path)?.through ?? 0) ? rel : null;
}

// What runs the program, for --live (rollback.mjs's server).
function caller() {
  const answers = stdinLines();
  const ask = (what) => {
    writeAll(3, `${what}\n`);
    if (answers(0) === null) throw new Error("what runs the program has gone");
  };
  return { pause: () => ask("pause"), stop: () => ask("stop") };
}

// Is the journal at path the one that release rel began in: does it still
// have the bytes before the release's start? (through: the last segment in
// its snapshot.) (At its very start there are
// none: then it is another if there is no journal at all.)
function sameJournal(path, { start: { segment, offset, check } }, through) {
  const last = Math.max(through, ...segments(path));
  if (last < segment) return false;
  if (last > segment) return checkAt(`${path}.${segment + 1}`, offset) === check;
  return checkAt(path, offset) === check;
}

// The state (as stateAfter's) that release rel of the journal at path has
// at its end, size bytes into the file after segment seq.
function endState(path, rel, seq, size) {
  const module = loadModule(releaseProgram(rel));
  const state = readState(path, seq, rel.program, recordedKey(rel));
  const lines = state ? [restoreLine(state.text)] : linesBefore(path);
  const data = readFileSync(path).subarray(state?.offset ?? 0, size);
  for (const line of validLines(data)) lines.push(line);
  const text = stateAfter(module, rel.args, lines, recordedInputs(rel));
  // (and it can be restored: a rollback will)
  const again = stateAfter(module, rel.args, [restoreLine(text.subarray(0, text.length - 1))], recordedInputs(rel));
  if (!again.equals(text)) throw new Error("restoring it gives another state");
  return text;
}

// The hash of a file as release rel read it, or null (as fileKey).
function recordedKey(rel) {
  const reads = new Map(rel.reads);
  return (f) => reads.get(f) ?? null;
}

// What the program's top level reads, for --releases: files (path ->
// contents, or null for one that can't be read) and the clock's times, and
// runModule's options that note them, until done().
function capturing() {
  const reads = new Map();
  const clock = [];
  let on = true;
  return {
    reads,
    clock,
    done: () => (on = false),
    opts: {
      readFile: (f) => {
        let data = null;
        try {
          return (data = readFileSync(f));
        } finally {
          if (on) reads.set(f, data);
        }
      },
      clock: (t) => {
        if (on) clock.push(t);
      },
    },
  };
}

// The snapshots' worker thread (journaled() above): for each segment
// number n it is sent, it runs the program (a module of its own, its
// output and effects dropped: files are not written) on the lines of
// FILE.snapshot's state and the segments after it up to n, then
// "\0dump", and writes what that prints as FILE.snapshot (through n). A
// snapshot that fails (say, a reactive variable holds a function, which
// has no literal form) is reported on stderr, and nothing is removed: its
// segments stay, replayed on start, and the next snapshot takes them in.
// null: no more; the thread ends.
function snapshotter() {
  const { path, bytes, progArgs, releases, resume } = workerData;
  const module = loadModule(bytes);
  parentPort.on("message", (n) => {
    if (n === null) {
      parentPort.close();
      return;
    }
    try {
      takeSnapshot(module, path, progArgs, n, releases, resume ? recordedInputs(resume) : {});
    } catch (e) {
      writeSync(2, `run.mjs: snapshot of ${path} failed: ${e.message}\n`);
    }
  });
}

// The saved states' worker thread (journaled() above): for each {offset,
// seq} it is sent, it writes FILE.state, the state after the first offset
// bytes of FILE, made from the one before it where that still holds.
function stateSaver() {
  const { path, bytes, progArgs, key, progress, resume } = workerData;
  const module = loadModule(bytes);
  parentPort.on("message", ({ offset, seq }) => {
    try {
      const size = takeState(module, path, progArgs, key, offset, seq, resume);
      progress[1] = BigInt(offset);
      progress[2] = BigInt(size);
      Atomics.store(progress, 0, 2n);
    } catch (e) {
      if (e !== CLOCK) writeSync(2, `run.mjs: the state of ${path} wasn't saved (a restart replays the journal): ${e.message}\n`);
      Atomics.store(progress, 0, 3n);
    }
  });
}

const CLOCK = new Error("the program reads the clock");

function takeState(module, path, progArgs, key, offset, seq, resume) {
  const inputs = resume ? recordedInputs(resume) : { readFile: (f) => readFileSync(f) };
  const run = (old) => {
    const lines = old ? [restoreLine(old.text)] : linesBefore(path);
    const from = old?.offset ?? 0;
    const data = Buffer.alloc(offset - from);
    const fd = openSync(path, "r");
    try {
      for (let off = 0; off < data.length; ) {
        const n = readSync(fd, data, off, data.length - off, from + off);
        if (n === 0) throw new Error("the journal is shorter than it was");
        off += n;
      }
    } finally {
      closeSync(fd);
    }
    lines.push(...validLines(data));
    const reads = new Map();
    let clock = false;
    const opts = {
      readFile: (f) => {
        let data;
        try {
          data = inputs.readFile(f);
        } catch (e) {
          reads.set(f, null);
          throw e;
        }
        reads.set(f, sha256(data));
        return data;
      },
      clock: () => {
        clock = true;
        lines.length = 0; // (no need to go on)
      },
    };
    let text;
    try {
      text = stateAfter(module, progArgs, lines, opts);
    } catch (e) {
      throw clock ? CLOCK : e;
    }
    return { text, reads: [...reads] };
  };
  let old = readState(path, seq, key, resume ? recordedKey(resume) : fileKey);
  let got = run(old);
  // (a file changed since: the old state isn't what a replay gives now)
  if (old && JSON.stringify(old.reads) !== JSON.stringify(got.reads)) got = run(null);
  const head = { offset, journal: prefixKey(path, offset), segment: seq, program: key, reads: got.reads };
  replaceFile(`${path}.state`, Buffer.concat([Buffer.from(`${STATE_HEADER}${JSON.stringify(head)}\n`), got.text]));
  return got.text.length;
}

function takeSnapshot(module, path, progArgs, n, releases, inputs) {
  const old = readSnapshot(path);
  const through = old?.through ?? 0;
  if (through >= n) return; // (taken in already)
  const segs = segments(path).filter((k) => k > through && k <= n);
  const lines = old ? [restoreLine(old.text)] : [];
  for (const k of segs) lines.push(...validLines(readFileSync(`${path}.${k}`)));
  const text = stateAfter(module, progArgs, lines, inputs);
  replaceFile(`${path}.snapshot`, Buffer.concat([Buffer.from(`${SNAPSHOT_HEADER}${n}\n`), text]));
  // (with releases, those since the current one began stay: "Releases")
  const drop = releases ? currentRelease(path)?.through ?? 0 : n;
  for (const k of segs) if (k <= drop) unlinkSync(`${path}.${k}`);
  syncDir(path);
}

// Write all of data to fd. A pipe whose reader is slow (raisinserve, while
// it reads a long value) takes only part of a write, or none (EAGAIN): one
// writeSync would lose the rest of the line, so wait and go on.
function writeAll(fd, data) {
  const buf = typeof data === "string" ? Buffer.from(data) : data;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let off = 0; off < buf.length; ) {
    try {
      off += writeSync(fd, buf, off, buf.length - off);
    } catch (e) {
      if (e.code !== "EAGAIN") throw e;
      Atomics.wait(pause, 0, 0, 10);
    }
  }
}

const USAGE = `usage: node host/run.mjs [--journal=FILE [--savestate] [--releases [--release_with=FILE]...]] <file.wasm> [export [args...]] [-- program args...]
       node host/run.mjs [--journal=FILE [--savestate] [--releases [--release_with=FILE]...]] [--shards=N] [--globalreassign] [--globalredefine] [--recursion] [--test] [--descriptor_set=FILE]
                         [--starlarkcompat] [--compiler=FILE.wasm] [--compile] [--forms=DIR] <file.ray> [export [args...]] [-- program args...]
       node host/run.mjs --journal=FILE --rollback[=check|=accept:LIST]
`;

function main() {
  const cli = process.argv.slice(2);
  const dash = cli.indexOf("--");
  let progArgs = dash >= 0 ? cli.slice(dash + 1) : [];
  const before = dash >= 0 ? cli.slice(0, dash) : cli;
  const flags = []; // the compiler's options
  let compiler = null;
  let compileOnly = false;
  let forms = null;
  let journal = null;
  let shards = 0;
  let feed = false;
  let save = 0;
  let releases = false;
  const releaseWith = [];
  const publishes = [];
  let site = null;
  let back = null;
  let live = false;
  let anew = false;
  let resuming = false;
  let which = false;
  let i = 0;
  for (; i < before.length && before[i].startsWith("--"); i++) {
    const a = before[i];
    if (a === "--globalreassign" || a === "--globalredefine" || a === "--recursion" || a === "--test" || a === "--starlarkcompat" || a.startsWith("--descriptor_set=")) {
      if (!flags.includes(a)) flags.push(a);
    }
    else if (a.startsWith("--compiler=")) compiler = a.slice("--compiler=".length);
    else if (a === "--compile") compileOnly = true;
    else if (a.startsWith("--forms=") && a.length > "--forms=".length) forms = a.slice("--forms=".length);
    else if (a.startsWith("--journal=") && a.length > "--journal=".length) journal = a.slice("--journal=".length);
    else if (/^--shards=[1-9][0-9]*$/.test(a)) shards = Number(a.slice("--shards=".length));
    else if (a === "--changes") feed = true;
    else if (a === "--releases") releases = true;
    else if (a.startsWith("--release_with=")) releaseWith.push(a.slice("--release_with=".length));
    else if (a.startsWith("--publishes=")) publishes.push(a.slice("--publishes=".length));
    else if (a.startsWith("--release_site=")) site = JSON.parse(a.slice("--release_site=".length));
    else if (a === "--rollback") back = "";
    else if (/^--rollback=(check|accept:[0-9a-f]+)$/.test(a)) back = a.slice("--rollback=".length);
    else if (a === "--live") live = true;
    else if (a === "--release") anew = true;
    else if (a === "--resume") resuming = true;
    else if (a === "--which") which = true;
    else if (a === "--savestate") save = SAVE_MIN;
    else if (/^--savestate=[1-9][0-9]*$/.test(a)) save = Number(a.slice("--savestate=".length));
    else {
      writeSync(2, `run.mjs: unknown option ${a}\n${USAGE}`);
      return 2;
    }
  }
  if (back !== null) {
    if (!journal || i < before.length) {
      writeSync(2, `run.mjs: --rollback needs a journal (--journal=FILE), and no program\n${USAGE}`);
      return 2;
    }
    try {
      return rollback(journal, back, (text) => writeAll(1, text), live ? caller() : null);
    } catch (e) {
      writeSync(2, `run.mjs: can't roll back ${journal}: ${e.message}\n`);
      return 1;
    }
  }
  const recording = journal && releases && !shards;
  if (resuming && (!recording || i < before.length)) {
    writeSync(2, `run.mjs: --resume needs --journal=FILE and --releases, and no program\n${USAGE}`);
    return 2;
  }
  const [file, exportName = "main", ...rawArgs] = before.slice(i);
  // (Starlark source: raisin's .ray, or plain Starlark's .star, e.g.
  // starlark-go's own test files in tests/upstream)
  const star = file?.endsWith(".ray") || file?.endsWith(".star");
  if ((!file && !resuming) || (file && !star && (flags.length || compiler || compileOnly || forms != null || shards))) {
    writeSync(2, file ? `run.mjs: options are for .ray (or .star) files\n${USAGE}` : USAGE);
    return 2;
  }
  let module, bytes;
  let resume = null;
  try {
    const current = recording ? theirRelease(journal) : null;
    if (resuming && !current) throw new Error(`${journal}.releases has no release to run`);
    bytes = resuming ? null : star ? compileStar(file, flags, compiler && readFileSync(compiler)) : readFileSync(file);
    if (compileOnly) return 0;
    if (star) {
      const res = checkProgram(file, bytes, flags, forms);
      if (res) {
        writeSync(2, res.text);
        writeSync(2, res.status === 1 ? "run.mjs: not run: it has type errors\n" : "run.mjs: the type checker failed\n");
        return res.status;
      }
    }
    if (resuming || (!anew && current?.rolledBack && releaseId(programKey(bytes, progArgs), readFiles(releaseWith).files) === current.rolledBack.id)) {
      resume = current;
      bytes = releaseProgram(resume);
      progArgs = resume.args;
    }
    if (which) {
      if (resume) writeAll(1, JSON.stringify(resume.site ? materialize(resume) : {}) + "\n");
      return 0;
    }
    if (resume?.rolledBack) {
      const { number, rolledBack, date } = resume;
      writeSync(2, `run.mjs: running release ${number}${resuming ? "" : ", not the program given"}: release ${rolledBack.number} was rolled back on ${date.slice(0, 16).replace("T", " ")} UTC (change the program, or give --release, to go on from there)\n`);
    }
    module = loadModule(bytes);
  } catch (e) {
    writeSync(2, (e instanceof CompileError ? e.message : `run.mjs: ${e.message}`) + "\n");
    return 1;
  }
  const stderr = (text) => writeAll(2, text);
  if (shards) {
    let plan;
    try {
      plan = partitionPlan(file);
    } catch (e) {
      stderr(`run.mjs: --shards: ${e.message}\n`);
      return 1;
    }
    if (plan.partitions.length > 0) {
      return runSharded({ bytes, plan, shards, progArgs, exportName, rawArgs, journal, feed, write: writeAll });
    }
    stderr(`run.mjs: --shards: ${plan.off ?? "nothing to partition"}: run as one\n`);
  }
  // Files of an update that couldn't be written: a program that wants to
  // know asks its host ("write_failed struct(...)": _r_unwritten in
  // compiler/ext/reactive.ray) for a line that says so, its next one,
  // journaled as if it came on standard input. Not while the journal is
  // replayed, which has the line already; but the journal's last line may
  // have been cut off from it by a crash, so that one counts.
  const told = [];
  const stdin = echoing(stdinLines(), (bytes) => writeAll(1, bytes));
  const input = (before) => (before === 0 && told.length > 0 ? told.shift() : stdin(before));
  const capture = recording ? { files: releaseWith, publishes, site, ...capturing() } : null;
  const reader = journal ? journaled(journal, input, { bytes, progArgs, stderr, save, releases: capture, resume }) : unjournaled(input, stderr);
  const out = feed ? changes((bytes) => writeAll(1, bytes)) : null;
  let asked = !feed;
  const readLine = (before) => {
    if (!asked && before === 0) {
      asked = true;
      return Buffer.from("\0changes");
    }
    return reader(before);
  };
  const status = runModule(module, {
    ...(resume ? recordedInputs(resume) : capture?.opts),
    beforeWrite: reader.beforeWrite,
    exportName,
    rawArgs,
    progArgs,
    stdout: out ? out.stdout : (bytes) => writeAll(1, bytes),
    stderr,
    readLine,
    host: hostLines((line) => {
      if (line.startsWith("write_failed ")) {
        if (!reader.replaying?.()) told.push(Buffer.from(line.replace(" ", " : ")));
      } else out?.line(line);
    }),
  });
  reader.close?.();
  return status;
}

if (workerData?.role === "snapshot") {
  snapshotter();
} else if (workerData?.role === "state") {
  stateSaver();
} else if (isMainThread) {
  const w = new Worker(new URL(import.meta.url), { argv: process.argv.slice(2), resourceLimits: { stackSizeMb: 256 } });
  w.on("message", (code) => (process.exitCode = code));
  w.on("error", (e) => {
    writeSync(2, `${e.stack || e}\n`);
    process.exitCode = 3;
  });
} else if (workerData?.role !== "shard") {
  Promise.resolve(main()).then((code) => parentPort.postMessage(code));
}
