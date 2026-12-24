// upgrade.mjs — another program in place of the one that is run on a journal,
// without a stop (host/run.mjs --upgrade, which bin/raisinserve --upgrade has
// its server run: host/serve/rollback.go; EXTENSIONS.md, "Upgrading a
// server").
//
// A start of a changed program replays the journal, however long that takes.
// Here that is done apart first, while the old program goes on: the new one
// is run on the lines that are there, then on those that came meanwhile, and
// so on. For the last few the old one is paused. Then it is stopped, and all
// that a start would have made is written: the new release (recording.mjs),
// with the state that the old one ended with, the files that the new program
// wrote, and its state as the journal's saved state, so that the start that
// follows has nothing to replay. Until the old one is stopped nothing is
// changed, and nothing the new one does is seen.
import { createHash } from "node:crypto";
import { runApart, stateOf } from "./apart.mjs";
import { fileKey, journalLines, readFrom, readSnapshot, readState, segments, snapshotThrough, validLines, wholeSize } from "./journal.mjs";
import { Recording, capturing, programKey } from "./recording.mjs";
import { addReplaced, contentsNow, currentRelease, notRunning, nowRunning, readReplaced } from "./release.mjs";
import { writeState } from "./savestate.mjs";
import { loadModule, writeFiles } from "./wasmhost.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const HELD_BACK = 100; // lines: few enough to be left for the pause
const text = (n) => n.toLocaleString("en-US");

/**
 * Upgrade what runs on the journal at path to the program given: {path,
 * bytes, progArgs, sharded: as router.mjs's shardsOf(), or null, releases:
 * {files, publishes, site}, as run.mjs's, anew: although it was rolled back,
 * endState(release, segment, size): the state a release has there}. server:
 * {pause(), stop()}, as rollback()'s. Returns the exit status; if it is 0 and
 * the program was stopped, the new release is the current one.
 */
export function upgrade({ path, bytes, progArgs, sharded, releases, anew, endState }, server, print) {
  const say = (t) => print(`${t}\n`);
  const cur = currentRelease(path);
  if (!cur || cur.pending) throw new Error(`${path}.releases has no current release`);
  const recording = new Recording(path, { bytes, progArgs, shards: sharded, stderr: print, releases });
  const given = recording.given();
  recording.release = cur;
  if (recording.isCurrent(given)) {
    say(`Release ${cur.number} is this program already. Nothing was changed.`);
    return 0;
  }
  if (cur.rolledBack?.id === given.id && !anew) throw new Error(`this is release ${cur.rolledBack.number}, which was rolled back: change it, or give --release too`);

  const segment = Math.max(snapshotThrough(path), ...segments(path));
  const next = new Candidate(path, segment, { bytes, progArgs, sharded });
  const old = { size: 0, state: null };
  const catchUp = () => {
    const size = wholeSize(path);
    const lines = next.step(size);
    if (!old.state) old.state = endState(cur, segment, size);
    else if (size > old.size) old.state = runApart(cur, old.state.subarray(0, -1), validLines(readFrom(path, old.size, size))).state;
    old.size = size;
    return lines;
  };
  const began = performance.now();
  const events = catchUp();
  say(`The new version is through ${text(events)} event${events === 1 ? "" : "s"}, after ${((performance.now() - began) / 1000).toFixed(1)} s.`);
  // (until a step leaves few, or as many as the one before it: a step takes a
  // while, whatever came)
  for (let last = Infinity, n; (n = catchUp()) > HELD_BACK && n < last / 2; last = n);
  next.check();
  server.pause();
  catchUp();
  next.check();
  server.stop();
  nowRunning(path, "rollback"); // (as good as one: no program may start)
  try {
    if (wholeSize(path) !== old.size) throw new Error("the program took an event while it was paused");
    Object.assign(recording.run, { given, endState: () => old.state });
    Object.assign(releases, { reads: next.reads, clock: [] });
    recording.record(segment, old.size);
  } finally {
    notRunning(path);
  }
  // From here on the new release is the current one. What fails now costs its
  // start a replay, or a file.
  const { release } = recording;
  try {
    writeState(path, { offset: old.size, seq: segment, key: programKey(bytes, progArgs), sharded, reads: next.readKeys(), text: next.state });
  } catch (e) {
    say(`The state wasn't saved, so the journal is replayed: ${e.message}`);
  }
  try {
    const known = readReplaced(release);
    const files = [...next.writes].map(([p, data]) => [p, data, contentsNow(p)]).filter(([, data, have]) => !have?.equals(data));
    addReplaced(release, files.filter(([p, , have]) => have !== undefined && !known.has(p)).map(([p, , have]) => [p, have]));
    const why = writeFiles(files.map(([p, data]) => [p, data]));
    if (why) say(`Files not written: ${why}`);
  } catch (e) {
    say(`Files not written: ${e.message}`);
  }
  say(`Upgraded: release ${release.number} takes the place of release ${cur.number}. --rollback goes back to it.`);
  return 0;
}

// The new program, on the journal's lines so far.
class Candidate {
  constructor(path, segment, { bytes, progArgs, sharded }) {
    this.path = path;
    this.program = { module: loadModule(bytes), args: progArgs, shards: sharded };
    this.reads = new Map(); // what its top level reads: path -> contents, or null
    this.captured = false; // is `reads` complete?
    this.writes = new Map();
    this.size = 0;
    this.state = null;
    // (the same program, with other pages, has a state already)
    const saved = readState(path, segment, programKey(bytes, progArgs), fileKey, sharded);
    if (saved) {
      this.size = saved.offset;
      this.state = Buffer.concat([saved.text, Buffer.from("\n")]);
    }
  }

  // Goes on to the journal's first `size` bytes. Returns how many lines that
  // were.
  step(size) {
    if (this.captured && size === this.size) return 0;
    const { path, program, reads } = this;
    let base = this.state?.subarray(0, -1) ?? null;
    let lines = [];
    if (!this.state) {
      const snapshot = readSnapshot(path, program.shards?.n ?? 0);
      base = snapshot?.text ?? null;
      lines = journalLines(path, snapshot?.through ?? 0);
    }
    for (const line of validLines(readFrom(path, this.size, size))) lines.push(line);
    const first = this.captured ? null : capturing();
    const opts = first?.opts ?? {
      readFile: (f) => {
        if (!reads.get(f)) throw new Error(`${f}: not read at first`);
        return reads.get(f);
      },
    };
    const got = stateOf(program, base, lines, opts, { writes: true, own: this.state !== null });
    if (first) {
      first.done();
      if (first.clock.length > 0) throw new Error("the program reads the clock when it starts, and so would come to another state at each start: stop the server, and start it with this program (or give it a source `time`)");
      this.reads = first.reads;
      this.captured = true;
    }
    this.state = got.state;
    for (const [p, data] of got.writes) this.writes.set(p, data);
    this.size = size;
    return lines.length;
  }

  readKeys() {
    return [...this.reads].map(([f, data]) => [f, data && sha256(data)]);
  }

  // Would a start read what the program was run with?
  check() {
    for (const [f, key] of this.readKeys()) {
      const now = this.writes.has(f) ? sha256(this.writes.get(f)) : fileKey(f);
      if (now !== key) throw new Error(`${f}, which the program reads when it starts, ${this.writes.has(f) ? "is written by it" : "was changed meanwhile"}: ${this.writes.has(f) ? "stop the server, and start it with this program" : "try again"}`);
    }
  }
}
