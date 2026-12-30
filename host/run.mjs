// run.mjs — run an export of a compiled module from the command line.
//
//   node host/run.mjs <file.wasm> [export [int args...]] [-- program args...]
//   node host/run.mjs [options] <file.ray> [export [int args...]] [-- program args...]
//
// A .ray program is compiled first, but only if needed, the way Python
// reuses __pycache__/*.pyc: see wasmcache.mjs (the Wasm is cached in
// __wasmcache__/ next to the source). A compile error is printed as
// "file:line:col: msg", with exit status 1. Options, before the file:
//   --globalreassign, --recursion, --test, --descriptor_set=FILE,
//   --starlarkcompat
//                   the compiler's (compiler/main.ray)
//   --compiler=FILE.wasm
//                   compile with this compiler (e.g. out/stage2.wasm);
//                   default: compiler/main.ray, itself compiled when needed
//   --compile       only compile (if needed), don't run: as python -m py_compile
//   --optimize      compile it with the type checker's hints (NOTES.md,
//                   "Hints"): faster code, but more of it, and a compile
//                   that takes longer (the program is type checked first,
//                   if it isn't anyway: for its hints only, whatever its
//                   type errors)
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
// backstops: freezing, the snapshot's own check.) It is checked before it
// is compiled (with --optimize, below, the check gives the compiler its
// hints).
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
//   --savestate[=SECONDS]
//                   with --journal, saves the program's state in
//                   FILE.state now and then, in the background, so that a
//                   restart needn't replay the whole journal; the journal
//                   keeps every line (see "Saved states" below).
//                   bin/raisinserve gives it
//
//   --releases      with --journal, keeps in FILE.releases what going back to
//                   the program's last release needs (see "Releases"
//                   below). bin/raisinserve gives it
//   --release_with=FILE
//                   (any number of times) with --releases, FILE is part of
//                   the release, as the program is: a server's template
//
//   --copy          with --journal, this is one of several copies of the
//                   program that are given the same lines
//                   (host/serve/copies.go): a file that can't be written
//                   here isn't told to the program, which would have a line
//                   that the others' haven't. Without it, the journal of
//                   such a copy (it has FILE.copies) isn't touched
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
//   --backup=DIR    with --journal alone: back up the journal, and what is
//                   beside it, to DIR, while the program runs or not
//                   (journal/backup.ray). --backup=check:DIR (no journal): is the
//                   backup there whole, and does the program come to its saved
//                   state again?
//   --restore=DIR   with --journal alone: make the journal, which isn't there,
//                   from the backup in DIR; with --until=TIME or
//                   --until=NUMBER, only its events before that time, or its
//                   first so many
//   --live          with --rollback, though the program runs: what runs it
//                   (bin/raisinserve) pauses and stops it when asked to, by
//                   a line on file descriptor 3 (`pause`, `stop`), and says
//                   when that is done by a line on standard input
//   --into=FILE     with --live, for one of several copies: FILE, which `stop`
//                   makes a copy of the journal, is rolled back instead, and
//                   the program isn't stopped (host/serve/copyback.go)
//   --upgrade --live  with --journal --releases and a program: don't run it, but
//                   have what runs the journal's program (asked as with
//                   --rollback) go on with this one, once it has caught up
//                   (upgrade.mjs)
//   --upgrade=check --live  ... or only say whether it could, and how
//   --mode=play|releasable|safe
//                   what a program that isn't the one that was released last
//                   has to meet (EXTENSIONS.md, "Checking a release";
//                   release/). releasable, the default: it can go on from the
//                   state of the last release (of the journal, with
//                   --releases, else of PROGRAM.release beside it:
//                   releasefile.mjs). safe: also, it does the same as that with
//                   all events that it could have been given. play: nothing; it
//                   is given all events again, on a copy of the journal if that
//                   is a real one (play.mjs), which --fresh makes anew
//   --replay        with --releases: have the program given work out all events
//                   again, instead of going on from the state
//   --play_on       with --journal and --mode=play: don't run, but print where
//                   it would play, {path, copy}, a JSON object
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
//
// A line `.ask orders_of(who = "ann", least = 5)` asks the program's
// component orders_of (EXTENSIONS.md, "Asking a component"): its answer is printed on standard
// output, `%orders_of = [...]`, or `%orders_of !` if it fails (why: on
// standard error). It changes nothing, and isn't journaled. With ` as
// "ann"` (or ` as None`) after it, the component sees only the members that a
// page shows that user: those with a field owner, or user, only if it is
// theirs.
//
// A line `.changes a,b` has --changes, below, go on with those variables only,
// or `.changes` with all, after their values. It isn't journaled either.
//
//   --changes       (also for .wasm files) a program with reactive variables
//                   says on standard output what each update changed, a
//                   line each (`%x = 5`, `%order + struct(...)`, `%order -
//                   3`; first, every variable's value: changes() below);
//                   the program's own lines that start with "%" get
//                   another "%" in front, so a reader can tell them apart
//   --changes=live  the same, but nothing of the journal's replay: every
//                   variable's value after it, then each update's changes
//   --changes_of=a,b   ... of those variables only (*_error: every relation
//                   of errors)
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
import { existsSync, readFileSync, readSync, statSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { callable, loadModule, runModule } from "./wasmhost.mjs";
import { CompileError, compileStar, readHeader } from "./wasmcache.mjs";
import { checkOptions, checkProgram, formOptions, hintsPath } from "./check.mjs";
import { changes, hostLines } from "./changes.mjs";
import { journalLines, readFrom, readSnapshot, readState, restoreLine, segments, stateAfter, validLines } from "./journal.mjs";
import { Recording, Replacing, capturing, contentsKey, isProgram, programKey, readSources } from "./recording.mjs";
import {
  currentRelease, finishSwitch, materialize, readFiles, recordedInputs, recordedKey, releaseId, releaseProgram, runningNow, sameJournal,
} from "./release.mjs";
import { runApart } from "./apart.mjs";
import { SAVE_SECONDS, SavedStates } from "./savestate.mjs";
import { askJournal, finishChange, giveJournal, tellJournal } from "./askjournal.mjs";
import { backUp, check, restore } from "./backup.mjs";
import { rollback } from "./rollback.mjs";
import { RECURSIVE, Refused, atStart, upgrade } from "./upgrade.mjs";
import { playOn, played, refusePlayed } from "./play.mjs";
import { checkRelease, writeReleaseFile, written } from "./releasefile.mjs";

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

// What to give bin/raisinserve to upgrade the server on journal to program: the
// journal too, if it isn't the program's own (host/serve/journal.go).
const upgradeOf = (journal, program) => `${journal === `${program.replace(/\.ray$/, "")}.journal` ? "" : `--journal=${journal} `}--upgrade ${program}`;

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
// A caller that knows when something leaves this process (called.mjs's,
// given as late: {settle}) has the lines written at once, and synced by
// another thread while the program works on them (diskfiles.mjs). late.settle()
// waits for that, then writes and syncs what is noted as sent since. So one
// sync is waited for, not two. What a crash before that loses, nobody was told
// of. journal/running.ray keeps these files. The program's files, a snapshot and a saved state wait for it too. If it fails, the
// journal is cut back to its last synced line, and the program has to stop.
//
// Of one of several copies of a server, late has agreed() too: it waits until the
// other copies have agreed on the lines given so far, and returns how many of
// them, the last ones, they didn't (host/serve/copies.go). The journal gets the
// lines only then, in late.settle(), so it never has one that doesn't count, and they
// aren't synced each: the copies' own log has them, and gives those again
// that the journal lacks after a crash. If some don't count, the program has gone
// too far: late.lost is set, and it has to be started again.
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
// by a crash: FILE.snapshot says which segments it holds
// (journal/states.ray puts it there whole), so one it holds but not yet
// removed is ignored (and removed) on start. A line of readLine's that
// starts with a NUL byte is dropped (with a message on stderr): such lines
// are the host's commands to the program (but for those of isOfGroup).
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
// One is made whenever the program has taken SECONDS (10 by default) for
// the lines after the last one, and as long as loading and writing that one
// took: so a restart takes about as long as loading a state, and at most
// about that much more, and the states cost a constant factor, however long
// the journal. A worker thread makes it, which runs the program apart, as
// for a snapshot, from the last one (savestate.mjs). One that fails is
// reported on stderr, and no more are made in this run. After a `.snapshot`
// none are made in the same run either.
//
// Times: when a line is appended in another second than the one before it,
// FILE.times gets the second and where the line is (journal/times.ray): restoring a
// backup up to a time goes by it, and nothing else does.
//
// Releases (--releases): a program run on the journal that isn't the one
// run on it before (another program, as compiled, other arguments, or
// other files of --release_with) is a new release. Another program goes on from
// the state that the release before it ended with (upgrade.mjs's atStart(),
// before it is run: the journal then goes on, empty, from that state). If the
// program itself is the same, or with --replay, it replays the journal. When it has done so,
// and before it takes its first new line, FILE.releases gets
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
// One of several copies of a server (--copy) runs the journal's current
// release, as recorded, whenever the program given is another
// one: the copies go over to a program together (--upgrade,
// host/serve/copyback.go), and so none does by itself.
//
// snap: {bytes, progArgs, stderr, save, releases}, the program (and
// --savestate's SECONDS, or null without it, and with --releases {files: those
// of --release_with, reads, clock: what the top level read (capturing()
// below), publishes, site}), and resume: the recorded release that is run,
// or null), for the snapshots' worker thread. The reader has a close():
// when the program is done, the worker finishes the snapshots asked for,
// then ends.
const NUL = 0;


// `.ask orders_of(who = "ann")`: a component of the program's to ask, as
// the command it is given, else null
const askCommand = (line) => (ASKS.test(line?.subarray(0, 9).toString("latin1") ?? "") ? Buffer.concat([Buffer.from("\0"), line.subarray(1)]) : null);
const ASKS = /^\.(ask |divides |tops$)/;
// (also `.divides {...}`, could the program be divided so, and `.tops`, the
// largest keys that it has given: bin/raisinserve's, host/serve/divide.go)

// The host's commands that are events of the program, of one group of several, and so
// lines of the journal: which keys the groups go by, and that this one is
// divided (compiler/ext/reactive.ray, "whose row it is"). Only bin/raisinserve
// gives them, which calls the program.
const isOfGroup = (line) => /^\0(owns|divide) /.test(line.subarray(0, 9).toString("latin1"));

// The command that asks a program for its change feed (of the variables
// named in of, "a,b", or all).
const changesCommand = (of) => (of ? `\0changes ${of}` : "\0changes");

// `.changes a,b`: with --changes, from now on the changes of those variables
// only, as --changes_of has it (`.changes`: of all), after their values: the
// command the program is given, else null
function changesLine(line) {
  if (!line?.subarray(0, 8).equals(Buffer.from(".changes"))) return null;
  const m = /^\.changes(?: ([A-Za-z0-9_,*]+))?$/.exec(line.toString());
  return m && Buffer.from(changesCommand(m[1]));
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
      const ask = askCommand(line) ?? changesLine(line);
      if (ask) return ask;
      if (line !== null && isSnapshotCommand(line)) stderr("run.mjs: .snapshot needs a journal to keep it in (--journal=FILE): ignored\n");
      else if (line !== null && line[0] === NUL) stderr("run.mjs: a line of standard input starting with a NUL byte: ignored\n");
      else return line;
    }
  };
}

function journaled(path, readLine, snap, late = null) {
  let open = false;
  let size = 0; // bytes of valid lines in the journal
  let settled = true; // are they, and what was noted as sent, on disk for sure?
  let replay = [];
  let seq = 0; // the last segment's number
  let worker = null; // the snapshots' thread, once one is asked for
  const states = (snap?.save ?? null) === null ? null : new SavedStates(snap.save, { path, ...snap });
  let handed = null; // when the program was given the line it is at, if that counts
  const releases = snap?.releases ?? null;
  const recording = releases && new Recording(path, { ...snap, endState: (rel, segment, bytes) => endState(path, rel, segment, bytes) });
  const replacing = new Replacing();
  let released = false; // is this run's program recorded as the current release?
  const resume = snap?.resume ?? null; // (run as recorded)
  let begun = false; // has it asked for its first line?
  let restoring = false; // does this program go on from a state of its own?
  // (journal/running.ray keeps the files; what goes wrong there is an Error
  // that begins with the file's path)
  const failing = (what, why) => {
    try {
      return what();
    } catch (e) {
      settled = true; // (it takes no more)
      throw new Error(`journal ${e.message} (${why})`);
    }
  };
  const begin = () => {
    open = true;
    const snapshot = readSnapshot(path);
    recording?.open();
    if (snapshot) replay.push(restoreLine(snapshot.text));
    const found = askJournal("open", path, !!recording?.release);
    ({ size, segment: seq } = found);
    for (const n of found.later) for (const line of validLines(readFileSync(`${path}.${n}`))) replay.push(line);
    const state = states?.read(seq);
    if (state) replay = [restoreLine(state.text)]; // (in place of the lines it holds)
    restoring = !!state || (!!snapshot && !!recording?.continues());
    for (const line of validLines(readFrom(path, state?.offset ?? 0, size))) replay.push(line);
    replay.reverse(); // pop() takes the first
  };
  const unwritten = []; // (late.agreed) what it was given since: {line, second}, or {sent}
  const write = () => {
    const given = unwritten.splice(0);
    let left = given.filter((x) => x.line).length;
    const lost = late.agreed();
    let sent = false;
    for (const x of given) {
      if (x.line && left-- === lost) break;
      if (x.line) failing(() => tellJournal("add_kept", x.second, x.line), "the line was not kept");
      else failing(() => tellJournal("sent", recording.release.dir, x.sent), "it was not noted as sent");
      sent ||= !x.line;
    }
    if (sent) failing(() => tellJournal("settle_sent", "", ""), "it was not noted as sent");
    late.lost = lost > 0;
  };
  const append = (line) => {
    if (late?.agreed) {
      unwritten.push({ line, second: Math.floor(Date.now() / 1000) });
      size += line.length + 1;
      settled = false;
      return;
    }
    size = failing(() => tellJournal(late ? "add_waits" : "add", Math.floor(Date.now() / 1000), line), "the line was not applied");
    if (late) settled = false;
  };
  const settle = () => {
    if (settled) return;
    settled = true;
    if (late?.agreed) write();
    else synced();
  };
  const synced = () => {
    failing(() => tellJournal("settle", "", ""), "its last lines are not kept, and were not answered");
  };
  if (late) late.settle = settle;
  // .snapshot: the journal so far becomes segment seq + 1, and the
  // snapshots' thread is asked for a snapshot up to it
  const snapshot = () => {
    const n = askJournal("rotate");
    if (n === null) return; // (nothing since the last one)
    seq = n;
    size = 0;
    settled = true;
    worker ??= new Worker(new URL(import.meta.url), {
      workerData: { role: "snapshot", path, bytes: snap.bytes, progArgs: snap.progArgs, releases: !!releases, resume },
      resourceLimits: { stackSizeMb: 256 }, // as the program's own thread
    });
    worker.postMessage(seq);
  };
  const reader = (before) => {
    if (before !== 0) return null; // nothing due at sync points
    if (!open) begin();
    begun = true;
    if (states && handed !== null) states.spent += performance.now() - handed;
    handed = null;
    if (replay.length > 0) {
      const line = replay.pop();
      if (line[0] !== NUL) handed = performance.now();
      return line;
    }
    if (recording && !released) {
      released = true;
      releases.done();
      recording.begin(seq, size);
      replacing.begin(recording.release);
    }
    if (!worker) states?.save(size, seq, late && (() => (settle(), synced())));
    for (;;) {
      const line = readLine(before);
      const ask = askCommand(line) ?? changesLine(line);
      if (ask) return ask; // (it changes nothing: not journaled)
      if (line !== null && isSnapshotCommand(line)) {
        snapshot();
        continue;
      }
      if (releases && line !== null && line.subarray(0, 6).equals(Buffer.from(".sent "))) {
        if (late?.agreed) unwritten.push({ sent: line.subarray(6) });
        else tellJournal("sent", recording.release.dir, line.subarray(6));
        settled = false;
        if (!late) settle();
        continue;
      }
      if (line !== null && line[0] === NUL && !(late && isOfGroup(line))) {
        snap?.stderr("run.mjs: a line of standard input starting with a NUL byte: ignored\n");
        continue;
      }
      if (line !== null) {
        append(line);
        handed = performance.now();
      }
      return line;
    }
  };
  reader.close = () => {
    try {
      settle();
      if (open) askJournal("close");
    } finally {
      close();
    }
  };
  const close = () => {
    worker?.postMessage(null);
    states?.close();
    recording?.close();
  };
  reader.beforeWrite = (paths, update) => {
    // What startup's values wrote: a state restored next has others, whose
    // files were written when they were computed.
    if (update && !open) begin();
    if (update && restoring && !begun) return false;
    if (late) settle();
    if (recording) replacing.before(paths);
  };
  reader.replaying = () => replay.length > 0;
  reader.toReplay = () => { // (as replaying, before the first line too)
    if (!open) begin();
    return replay.length > 0;
  };
  return reader;
}

// The current release of the journal at path, or null if there is none, or
// it isn't of this journal. If a rollback or an upgrade was cut short, it is
// done first.
function theirRelease(path) {
  let rel = currentRelease(path);
  if (rel?.pending) {
    const why = finishSwitch(path, rel);
    if (why) writeSync(2, `run.mjs: ${rel.rolledBack ? "rolling back" : "upgrading"} ${path}: ${why}\n`);
    rel = currentRelease(path);
  }
  return rel && sameJournal(path, rel) ? rel : null;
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

// The state that release rel of the journal at path has at its end, size
// bytes into the file after segment seq, as FILE.releases keeps it.
function endState(path, rel, seq, size) {
  const saved = readState(path, seq, rel.program, recordedKey(rel));
  const snapshot = saved ? null : readSnapshot(path);
  const lines = saved ? [] : journalLines(path, snapshot?.through ?? 0);
  for (const line of validLines(readFrom(path, saved?.offset ?? 0, size))) lines.push(line);
  const { state } = runApart(rel, (saved ?? snapshot)?.text ?? null, lines);
  // (and it can be restored: a rollback will)
  if (!runApart(rel, state.subarray(0, -1), []).state.equals(state)) throw new Error("restoring it gives another state");
  return state;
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

function takeSnapshot(module, path, progArgs, n, releases, inputs) {
  const old = readSnapshot(path);
  const through = old?.through ?? 0;
  if (through >= n) return; // (taken in already)
  const segs = segments(path).filter((k) => k > through && k <= n);
  const lines = old ? [restoreLine(old.text)] : [];
  for (const k of segs) for (const line of validLines(readFileSync(`${path}.${k}`))) lines.push(line);
  const text = stateAfter(module, progArgs, lines, inputs);
  giveJournal(new Map([["state", text]]), "take_snapshot", path, n, releases);
}

// Write all of data to fd. A pipe whose reader is slow (raisinserve, while
// it reads a long value) takes only part of a write, or none (EAGAIN): one
// writeSync would lose the rest of the line, so wait and go on.
function writeAll(fd, data) {
  const buf = typeof data === "string" ? Buffer.from(data) : data;
  let pause = null;
  let ms = 0.05; // (short at first: a reader that is there takes it at once)
  for (let off = 0; off < buf.length; ) {
    try {
      off += writeSync(fd, buf, off, buf.length - off);
      ms = 0.05;
    } catch (e) {
      if (e.code !== "EAGAIN") throw e;
      pause ??= new Int32Array(new SharedArrayBuffer(4));
      Atomics.wait(pause, 0, 0, ms);
      ms = Math.min(2 * ms, 10);
    }
  }
}

const USAGE = `usage: node host/run.mjs [--journal=FILE [--savestate] [--releases [--release_with=FILE]...]] <file.wasm> [export [args...]] [-- program args...]
       node host/run.mjs [--journal=FILE [--savestate] [--releases [--release_with=FILE]...] [--replay]] [--mode=play|releasable|safe [--fresh]] [--globalreassign] [--recursion] [--test] [--descriptor_set=FILE]
                         [--starlarkcompat] [--compiler=FILE.wasm] [--compile] [--optimize] [--forms=DIR] <file.ray> [export [args...]] [-- program args...]
       node host/run.mjs --journal=FILE --rollback[=check|=accept:LIST]
       node host/run.mjs --journal=FILE --backup=DIR
       node host/run.mjs --journal=FILE --restore=DIR [--until=TIME|--until=NUMBER]
       node host/run.mjs --backup=check:DIR
`;

// What the command line cli asks for; the exit status. With called, the
// program isn't run to its end, but started, and kept to be called
// (host/called.mjs, bin/raisinserve's server; not the options that only do
// something to a journal). called is
//   write(fd, data)      takes what goes to standard output (1) and error (2)
//   told(module)         where its change feed's values go, or null: as text
//                        (runModule's told)
//   line()               the next line of input, or null if there is none now
//   keep(call, close)    is given what applies the lines there are, and
//                        what ends the program (once; then 0 is returned)
// APART, before anything of the program is run: it can't be called.
export const APART = "apart";
export function main(cli, called = null) {
  const write = called?.write ?? writeAll;
  const dash = cli.indexOf("--");
  let progArgs = dash >= 0 ? cli.slice(dash + 1) : [];
  const before = dash >= 0 ? cli.slice(0, dash) : cli;
  const flags = []; // the compiler's options
  let compiler = null;
  let compileOnly = false;
  let optimize = false; // (compile with the type checker's hints)
  let forms = null;
  let journal = null;
  let feed = null; // changes, changes=live
  let feedOf = null; // the variables that it is of, if not all
  let save = null;
  let releases = false;
  let copy = false;
  const releaseWith = [];
  const publishes = [];
  let site = null;
  let back = null;
  let backup = null;
  let restoring = null;
  let until = null;
  let live = false;
  let into = null;
  let anew = false;
  let resuming = false;
  let which = false;
  let keys = null;
  let upgrading = false;
  let checking = false; // (whether it could be upgraded)
  let keyOnly = false; // (say what the program is)
  let expected = null; // (its key is to be that)
  let mode = "releasable";
  let replay = false;
  let fresh = false;
  let playing = false; // only say where
  let finishing = false; // (a change of the journal's files that was cut short, and no more)
  let i = 0;
  for (; i < before.length && before[i].startsWith("--"); i++) {
    const a = before[i];
    if (a === "--globalreassign" || a === "--recursion" || a === "--test" || a === "--starlarkcompat" || a.startsWith("--descriptor_set=")) {
      if (!flags.includes(a)) flags.push(a);
    }
    else if (a.startsWith("--compiler=")) compiler = a.slice("--compiler=".length);
    else if (a === "--compile") compileOnly = true;
    else if (a === "--optimize") optimize = true;
    else if (a.startsWith("--forms=") && a.length > "--forms=".length) forms = a.slice("--forms=".length);
    else if (a.startsWith("--journal=") && a.length > "--journal=".length) journal = a.slice("--journal=".length);
    else if (a === "--changes" || a === "--changes=live") feed = a.slice("--".length);
    else if (/^--changes_of=[A-Za-z0-9_,*]+$/.test(a)) feedOf = a.slice("--changes_of=".length);
    else if (a === "--releases") releases = true;
    else if (a === "--copy") copy = true;
    else if (a.startsWith("--release_with=")) releaseWith.push(a.slice("--release_with=".length));
    else if (a.startsWith("--publishes=")) publishes.push(a.slice("--publishes=".length));
    else if (a.startsWith("--release_site=")) site = JSON.parse(a.slice("--release_site=".length));
    else if (a === "--rollback") back = "";
    else if (/^--rollback=(check|accept:[0-9a-f]+)$/.test(a)) back = a.slice("--rollback=".length);
    else if (a.startsWith("--backup=") && a.length > "--backup=".length) backup = a.slice("--backup=".length);
    else if (a.startsWith("--restore=") && a.length > "--restore=".length) restoring = a.slice("--restore=".length);
    else if (a.startsWith("--until=")) until = a.slice("--until=".length);
    else if (a === "--live") live = true;
    else if (a.startsWith("--into=")) into = a.slice("--into=".length);
    else if (/^--keys=[0-9]+\/[1-9][0-9]*$/.test(a)) keys = a;
    else if (a === "--release") anew = true;
    else if (a === "--resume") resuming = true;
    else if (a === "--which") which = true;
    else if (a === "--upgrade") upgrading = true;
    else if (a === "--upgrade=check") upgrading = checking = true;
    else if (a === "--upgrade=key") upgrading = keyOnly = true;
    else if (a.startsWith("--expect=")) expected = JSON.parse(a.slice("--expect=".length));
    else if (/^--mode=(play|releasable|safe)$/.test(a)) mode = a.slice("--mode=".length);
    else if (a === "--replay") replay = true;
    else if (a === "--fresh") fresh = true;
    else if (a === "--play_on") playing = true;
    else if (a === "--finish") finishing = true;
    else if (a === "--savestate") save = SAVE_SECONDS;
    else if (/^--savestate=[0-9]+$/.test(a)) save = Number(a.slice("--savestate=".length));
    else {
      write(2, `run.mjs: unknown option ${a}\n${USAGE}`);
      return 2;
    }
  }
  if (backup !== null || restoring !== null || until !== null) {
    const checking = backup?.startsWith("check:") ? backup.slice("check:".length) : null;
    if ((backup === null) === (restoring === null) || i < before.length || back !== null || (until !== null && restoring === null) || (journal === null) !== (checking !== null)) {
      write(2, `run.mjs: --backup=DIR and --restore=DIR [--until=...] need a journal (--journal=FILE), --backup=check:DIR none, and each no program\n${USAGE}`);
      return 2;
    }
    const print = (text) => write(1, text);
    try {
      return checking !== null ? check(checking, print) : backup !== null ? backUp(journal, backup, print) : restore(journal, restoring, until, print);
    } catch (e) {
      write(2, `run.mjs: ${checking !== null ? `can't check ${checking}` : backup !== null ? `can't back up ${journal}` : `can't restore ${journal}`}: ${e.message}\n`);
      return 1;
    }
  }
  if (journal && !copy && existsSync(`${journal}.copies`)) {
    write(2, `run.mjs: ${journal} is that of one of several copies of a server (raisinserve --join): a line more here would make it differ from the others'. To go on with this one alone, stop them all and remove ${journal}.copies and ${journal}.cluster\n`);
    return 1;
  }
  // A change of its files that was cut short, unless a program that runs makes it.
  if (journal && !runningNow(journal)) {
    try {
      finishChange(journal);
    } catch (e) {
      write(2, `run.mjs: can't use ${journal}: ${e.message}\n`);
      return 1;
    }
  }
  if (finishing) return 0;
  if (back !== null) {
    if (!journal || i < before.length) {
      write(2, `run.mjs: --rollback needs a journal (--journal=FILE), and no program\n${USAGE}`);
      return 2;
    }
    try {
      const status = rollback(journal, back, (text) => write(1, text), live ? caller() : null, into);
      if (status === 0 && back !== "check" && !into && !played(journal)) writeReleaseFile(currentRelease(journal), (text) => write(2, `run.mjs: ${text}`));
      return status;
    } catch (e) {
      write(2, `run.mjs: can't roll back ${journal}: ${e.message}\n`);
      return 1;
    }
  }
  if ((fresh || playing) && !(journal && mode === "play")) {
    write(2, `run.mjs: --fresh is for --mode=play on a journal (--journal=FILE)\n${USAGE}`);
    return 2;
  }
  if (journal && mode === "play" && !upgrading) {
    try {
      const on = playOn(journal, fresh, (text) => write(2, text));
      if (playing) {
        write(1, JSON.stringify(on) + "\n");
        return 0;
      }
      journal = on.path;
    } catch (e) {
      write(2, `run.mjs: can't play on ${journal}: ${e.message}\n`);
      return 1;
    }
  }
  if (keys) progArgs.push(`%${keys.slice(2)}`); // (part of the program from here on: wasmhost.mjs)
  const recording = journal && releases;
  if (upgrading && (!recording || !live || resuming)) {
    write(2, "run.mjs: --upgrade is for bin/raisinserve --upgrade, whose server it asks\n");
    return 2;
  }
  if (resuming && (!recording || i < before.length)) {
    write(2, `run.mjs: --resume needs --journal=FILE and --releases, and no program\n${USAGE}`);
    return 2;
  }
  const [file, exportName = "main", ...rawArgs] = before.slice(i);
  // (Starlark source: raisin's .ray, or plain Starlark's .star, e.g.
  // starlark-go's own test files in tests/upstream)
  const star = file?.endsWith(".ray") || file?.endsWith(".star");
  if ((!file && !resuming) || (file && !star && (flags.length || compiler || compileOnly || optimize || forms != null))) {
    write(2, file ? `run.mjs: options are for .ray (or .star) files\n${USAGE}` : USAGE);
    return 2;
  }
  let module, bytes;
  let resume = null;
  let current;
  let sources = null;
  try {
    if (recording && mode !== "play") refusePlayed(journal);
    current = recording ? theirRelease(journal) : null;
    if (recording && mode !== "play" && !current && flags.includes("--recursion")) throw new Error(RECURSIVE);
    if (resuming && !current) throw new Error(`${journal}.releases has no release to run`);
    const compilerBytes = compiler && readFileSync(compiler);
    // (and with its pages, which say what is no file that it writes:
    // compiler/ext/files.ray)
    const compiled = star && forms != null ? [...flags, ...formOptions(forms)] : flags;
    // checked before it is compiled, so that it is compiled once: with
    // --optimize, with the checker's hints, into code as fast as its types
    // allow (NOTES.md, "Hints")
    let warnings = "";
    let checked = false;
    if (star && (!compileOnly || optimize)) {
      statSync(file); // (a missing file: ENOENT, as compileStar has it)
      const res = checkProgram(file, flags, forms, (text) => (warnings += text), optimize);
      if (res && !compileOnly) {
        compileStar(file, compiled, compilerBytes); // (a compile error is told first)
        write(2, warnings + res.text);
        write(2, res.status === 1 ? "run.mjs: not run: it has type errors\n" : "run.mjs: the type checker failed\n");
        return res.status;
      }
      checked = !res; // (else, with --compile: compiled as it is, unchecked, without hints)
      if (res) warnings = "";
    }
    const hints = checked && optimize ? hintsPath(file, flags) : null;
    bytes = resuming ? null : star ? compileStar(file, hints && existsSync(hints) ? [...compiled, `--hints=${hints}`] : compiled, compilerBytes) : readFileSync(file);
    if (warnings) write(2, warnings); // (once it compiles, as before)
    if (compileOnly) return 0;
    if (star) {
      const options = checkOptions(flags, forms);
      if (recording) sources = readSources(file, options, (readHeader(bytes)?.deps.map(([p]) => p) ?? []).filter((p) => !hints || p !== resolve(hints)));
      // (a journal's last release says more than the file; and without one
      // there is no state to drop, so what the check warns of isn't said)
      const why = mode === "play" || replay || current?.sources ? null : checkRelease(file, options, mode, publishes).errors;
      if (why) {
        write(2, why);
        return 1;
      }
    }
    // (several copies go over to another program together: --upgrade)
    const other = copy && current && !resuming && !upgrading && !isProgram(current, programKey(bytes, progArgs));
    if (resuming || other || (!upgrading && !anew && current?.rolledBack && releaseId(programKey(bytes, progArgs), readFiles(releaseWith).files) === current.rolledBack.id)) {
      resume = current;
      if (resume.shards) throw new Error(`release ${resume.number} ran with --shards, which there is no more: start a program with --replay`);
      if (other && contentsKey(current) !== contentsKey({ sources, files: readFiles(releaseWith).files, args: progArgs })) {
        writeSync(2, `run.mjs: the copies run release ${current.number}, not the program given: \`raisinserve ${upgradeOf(keys ? journal.replace(/\.group[0-9]+$/, "") : journal, site?.program ?? written(file))}\`, beside one of them, has all go over to it\n`);
      }
      bytes = releaseProgram(resume);
      progArgs = resume.args;
    }
    if (which) {
      if (resume) write(1, JSON.stringify(resume.site ? materialize(resume) : {}) + "\n");
      return 0;
    }
    module = loadModule(bytes);
    if (called && !callable(module)) return APART;
    if (resume?.rolledBack) {
      const { number, rolledBack, date } = resume;
      write(2, `run.mjs: running release ${number}${resuming ? "" : ", not the program given"}: release ${rolledBack.number} was rolled back on ${date.slice(0, 16).replace("T", " ")} UTC (change the program, or give --release, to go on from there)\n`);
    }
  } catch (e) {
    write(2, (e instanceof CompileError ? e.message : `run.mjs: ${e.message}`) + "\n");
    return 1;
  }
  const stderr = (text) => write(2, text);
  const began = mode === "play" ? null : (rel) => writeReleaseFile(rel, (text) => stderr(`run.mjs: ${text}`));
  const recorded = recording ? { files: releaseWith, publishes, site, sources, began } : null;
  if (keyOnly) {
    writeAll(1, contentsKey({ sources, files: readFiles(releaseWith).files, args: progArgs }) + "\n");
    return 0;
  }
  if (upgrading || (current && !resume)) {
    const run = { path: journal, bytes, progArgs, releases: recorded, anew, replay: replay || mode === "play", mode, recursion: flags.includes("--recursion"),
      endState: (rel, segment, size) => endState(journal, rel, segment, size) };
    try {
      if (upgrading && expected && expected.key !== contentsKey({ sources, files: readFiles(releaseWith).files, args: progArgs })) {
        throw new Refused(`${site?.program ?? file} (or what it loads, or its pages) isn't the same on ${expected.leads}, which leads, as on ${expected.asked}: put the new version there too`);
      }
      if (upgrading) return upgrade(run, caller(), (text) => write(1, text), checking, into);
      if (!copy) atStart(run, current, (text) => stderr(text.startsWith("run.mjs: ") ? text : `run.mjs: ${text}`));
    } catch (e) {
      stderr(e instanceof Refused ? `${e.message}\n` : `run.mjs: not upgraded: ${e.message}\n`);
      return 1;
    }
  }
  // Files of an update that couldn't be written: a program that wants to
  // know asks its host ("write_failed struct(...)": _r_unwritten in
  // compiler/ext/reactive.ray) for a line that says so, its next one,
  // journaled as if it came on standard input. Not while the journal is
  // replayed, which has the line already; but the journal's last line may
  // have been cut off from it by a crash, so that one counts.
  const told = [];
  const stdin = echoing(called ? (before) => (before === 0 ? called.line() : null) : stdinLines(), (bytes) => write(1, bytes));
  const input = (before) => (before === 0 && told.length > 0 ? told.shift() : stdin(before));
  const capture = recorded && { ...recorded, ...capturing() };
  const reader = journal ? journaled(journal, input, { bytes, progArgs, stderr, save, releases: capture, resume }, called?.late) : unjournaled(input, stderr);
  const out = feed ? changes((bytes) => write(1, bytes)) : null;
  let asked = !feed;
  // A program that takes names reads their files, if there are any, once its
  // journal is replayed ("files" from it, "\0files" to it), and what it reads
  // comes back as lines of input ("give ..."), journaled: compiler/ext/reactive.ray,
  // _r_read_files. (Not by one of several copies, which would then have lines
  // that the others haven't.)
  let files = "no";
  const readLine = (before) => {
    if (!asked && before === 0 && !(feed === "changes=live" && reader.toReplay?.())) {
      asked = true;
      return Buffer.from(changesCommand(feedOf));
    }
    if (files === "wanted" && before === 0 && !reader.toReplay?.()) {
      files = "asked";
      return Buffer.from("\0files");
    }
    return reader(before);
  };
  let call = null; // (for called)
  const status = runModule(module, {
    ...(resume ? recordedInputs(resume) : capture?.opts),
    beforeWrite: reader.beforeWrite,
    exportName,
    rawArgs,
    progArgs,
    stdout: out ? out.stdout : (bytes) => write(1, bytes),
    stderr,
    readLine,
    keep: called && ((c) => (call = c)),
    told: called?.told(module),
    host: hostLines((line) => {
      if (line.startsWith("write_failed ")) {
        if (!reader.replaying?.() && !copy) told.push(Buffer.from(line.replace(" ", " : ")));
      } else if (line === "files") {
        if (!copy && files === "no") files = "wanted";
      } else if (line.startsWith("give ")) {
        if (!reader.replaying?.() && !copy) told.push(Buffer.from(line.slice("give ".length)));
      } else if (line.startsWith("answer ")) (out?.line ?? ((l) => write(1, Buffer.from(l + "\n"))))(`%${line.slice("answer ".length)}`);
      else out?.line(line);
    }),
  });
  const close = () => reader.close?.();
  if (call && status === 0) called.keep(call, close);
  else close();
  return status;
}

if (workerData?.role === "snapshot") {
  snapshotter();
} else if (isMainThread) {
  const w = new Worker(new URL(import.meta.url), { argv: process.argv.slice(2), resourceLimits: { stackSizeMb: 256 } });
  w.on("message", (code) => (process.exitCode = code));
  w.on("error", (e) => {
    writeSync(2, `${e.stack || e}\n`);
    process.exitCode = 3;
  });
} else if (!workerData?.role) { // (else it is only loaded there: called.mjs)
  Promise.resolve(main(process.argv.slice(2))).then((code) => parentPort.postMessage(code));
}
