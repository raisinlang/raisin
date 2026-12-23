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
  closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, readSync, readdirSync, renameSync,
  unlinkSync, writeSync,
} from "node:fs";
import { basename, dirname } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { loadModule, runModule } from "./wasmhost.mjs";
import { CompileError, compileStar } from "./wasmcache.mjs";
import { checkProgram } from "./check.mjs";
import { partitionPlan } from "./partition.mjs";
import { runSharded } from "./shards.mjs";
import { changes, hostLines } from "./changes.mjs";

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
// snap: {bytes, progArgs, stderr}, the program, for the snapshots' worker
// thread. The reader has a close(): when the program is done, the worker
// finishes the snapshots asked for, then ends.
const SNAPSHOT_HEADER = "raisin snapshot 1 ";
const NUL = 0;

function syncFd(what) {
  try {
    fsyncSync(what);
  } catch (e) {
    if (e.code !== "EINVAL" && e.code !== "EISDIR" && e.code !== "EBADF") throw e;
  }
}

// make a change to the directory holding path durable (a file created,
// renamed or removed)
function syncDir(path) {
  let dir = -1;
  try {
    dir = openSync(dirname(path), "r");
    syncFd(dir);
  } catch (e) {
    if (e.code !== "EISDIR" && e.code !== "EPERM" && e.code !== "EACCES") throw e;
  } finally {
    if (dir >= 0) closeSync(dir);
  }
}

// The valid lines (each ended by "\n") of data, without their "\n"s.
function validLines(data) {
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
function readSnapshot(path) {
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
function segments(path) {
  const base = basename(path) + ".";
  return readdirSync(dirname(path))
    .filter((f) => f.startsWith(base) && /^[1-9][0-9]*$/.test(f.slice(base.length)))
    .map((f) => Number(f.slice(base.length)))
    .sort((a, b) => a - b);
}

const restoreLine = (text) => Buffer.concat([Buffer.from("\0restore "), text]);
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
  const open = () => {
    const snapshot = readSnapshot(path);
    const through = snapshot?.through ?? 0;
    if (snapshot) replay.push(restoreLine(snapshot.text));
    seq = through;
    for (const n of segments(path)) {
      const seg = `${path}.${n}`;
      if (n <= through) {
        unlinkSync(seg); // (in the snapshot already: a crash came before its removal)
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
    replay.push(...validLines(data.subarray(0, size)));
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
      workerData: { role: "snapshot", path, bytes: snap.bytes, progArgs: snap.progArgs },
      resourceLimits: { stackSizeMb: 256 }, // as the program's own thread
    });
    worker.postMessage(seq);
  };
  const reader = (before) => {
    if (before !== 0) return null; // nothing due at sync points
    if (fd < 0) open();
    if (replay.length > 0) return replay.pop();
    for (;;) {
      const line = readLine(before);
      if (line !== null && isSnapshotCommand(line)) {
        snapshot();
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
  reader.close = () => worker?.postMessage(null);
  reader.replaying = () => replay.length > 0;
  return reader;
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
  const { path, bytes, progArgs } = workerData;
  const module = loadModule(bytes);
  parentPort.on("message", (n) => {
    if (n === null) {
      parentPort.close();
      return;
    }
    try {
      takeSnapshot(module, path, progArgs, n);
    } catch (e) {
      writeSync(2, `run.mjs: snapshot of ${path} failed: ${e.message}\n`);
    }
  });
}

function takeSnapshot(module, path, progArgs, n) {
  const old = readSnapshot(path);
  const through = old?.through ?? 0;
  if (through >= n) return; // (taken in already)
  const segs = segments(path).filter((k) => k > through && k <= n);
  const lines = old ? [restoreLine(old.text)] : [];
  for (const k of segs) lines.push(...validLines(readFileSync(`${path}.${k}`)));
  lines.push(Buffer.from("\0dump"));
  lines.reverse();
  let dumping = false;
  const out = [];
  let err = "";
  const status = runModule(module, {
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
  const tmp = `${path}.snapshot.tmp`;
  const fd = openSync(tmp, "w");
  try {
    const rec = Buffer.concat([Buffer.from(`${SNAPSHOT_HEADER}${n}\n`), dump.subarray(prefix.length)]);
    for (let off = 0; off < rec.length; ) off += writeSync(fd, rec, off, rec.length - off, off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, `${path}.snapshot`);
  syncDir(path);
  for (const k of segs) unlinkSync(`${path}.${k}`);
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

const USAGE = `usage: node host/run.mjs [--journal=FILE] <file.wasm> [export [args...]] [-- program args...]
       node host/run.mjs [--journal=FILE] [--shards=N] [--globalreassign] [--globalredefine] [--recursion] [--test] [--descriptor_set=FILE]
                         [--starlarkcompat] [--compiler=FILE.wasm] [--compile] [--forms=DIR] <file.ray> [export [args...]] [-- program args...]
`;

function main() {
  const cli = process.argv.slice(2);
  const dash = cli.indexOf("--");
  const progArgs = dash >= 0 ? cli.slice(dash + 1) : [];
  const before = dash >= 0 ? cli.slice(0, dash) : cli;
  const flags = []; // the compiler's options
  let compiler = null;
  let compileOnly = false;
  let forms = null;
  let journal = null;
  let shards = 0;
  let feed = false;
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
    else {
      writeSync(2, `run.mjs: unknown option ${a}\n${USAGE}`);
      return 2;
    }
  }
  const [file, exportName = "main", ...rawArgs] = before.slice(i);
  // (Starlark source: raisin's .ray, or plain Starlark's .star, e.g.
  // starlark-go's own test files in tests/upstream)
  const star = file?.endsWith(".ray") || file?.endsWith(".star");
  if (!file || (!star && (flags.length || compiler || compileOnly || forms != null || shards))) {
    writeSync(2, file ? `run.mjs: options are for .ray (or .star) files\n${USAGE}` : USAGE);
    return 2;
  }
  let module, bytes;
  try {
    bytes = star ? compileStar(file, flags, compiler && readFileSync(compiler)) : readFileSync(file);
    if (compileOnly) return 0;
    if (star) {
      const res = checkProgram(file, bytes, flags, forms);
      if (res) {
        writeSync(2, res.text);
        writeSync(2, res.status === 1 ? "run.mjs: not run: it has type errors\n" : "run.mjs: the type checker failed\n");
        return res.status;
      }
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
  const reader = journal ? journaled(journal, input, { bytes, progArgs, stderr }) : unjournaled(input, stderr);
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
