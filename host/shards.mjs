// shards.mjs — run a reactive program partitioned by key (host/run.mjs's
// --shards=N; EXTENSIONS.md, "Partitions").
//
// partition/partition.ray finds the relations that can run apart: each a
// set made from an input relation (a root) by its key, which nothing else
// reads. The program then runs N + 1 times, each copy in a worker thread
// of its own: copy 0 (the global one) gets every line of standard input
// but those that give a root a member, and copy k (a shard) the lines of
// the keys that hash to it. Each copy gets every line all the same, the
// others as empty lines, so that each counts lines as one program would
// (`<stdin>:N: ...`); an empty line does nothing. Copies of the program
// run at once, each at its own pace; their output is put back in the
// order of the lines (a line's output is its copy's), and startup's is
// copy 0's (each copy prints the same).
//
// The router (router.mjs) also gives each root member without a key its key, one
// more than any it has seen for that root (so a key isn't given twice,
// even if the member it was given to wasn't made: the update failed, or
// it was deleted), and refuses (with a message) what it can't route: a
// line that gives values to variables of different copies (but a time
// with a shard's event), a root's
// member that isn't a struct, or that lacks the field it is routed by
// (when that isn't `id`), or that would move a key to another shard.
//
// With --changes, each copy's change feed (EXTENSIONS.md, "The change
// feed") is printed with the output of the line that caused it, the
// shard's and copy 0's merged in the order the variables are defined in;
// on startup and after a restore, a partition relation's value is every
// copy's members.
//
// transaction (plan.transaction) and time (plan.time) are copy 0's: a
// shard says (the host command \0report: ext/reactive.ray) what
// transaction each of its events gives, and whether the event stood;
// copy 0 then gets the line (only its time, if it gives one with the
// event, and only if the event stood, after the alarms due by then), and
// the transactions, in the order of the lines.
//
// --journal=FILE: each line (as routed: with its key) is appended to FILE
// before it is applied, and FILE's lines are replayed on start.
// `.snapshot` (as run.mjs's: FILE.<n> segments, FILE.snapshot): the
// journal so far becomes a segment, and each copy is sent "\0trydump" at
// that place among its lines (copy 0's after the transactions of the lines
// before), so none waits for the others; once each has printed its state,
// FILE.snapshot holds them all and the router's (the lines counted, the
// keys given, which shard each key routed by another field went to), and
// the segments it holds are removed. A restart
// restores each copy's state ("\0restore"), and the router's, then
// replays the segments after it and FILE. It needs the same --shards=N.
//
// --savestate: as run.mjs's (its "Saved states"; savestate.mjs). FILE.state
// holds what FILE.snapshot would, and the lines that count are those of the
// copy that has taken the longest for its own, as the copies replay them at
// once. With another --shards=N, it isn't used.
//
// --releases: as run.mjs's (its "Releases"; recording.mjs). The release is
// recorded once every copy is done with the journal's lines, and standard
// input is read only then. Copy 0, which writes the files, notes what they
// held (Replacing), and what the top level read. How the program is
// partitioned is part of the record (router.mjs's shardsOf()).
import { closeSync, fsyncSync, ftruncateSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { createReadStream } from "node:fs";
import { MessageChannel, Worker, isMainThread, receiveMessageOnPort, workerData } from "node:worker_threads";
import { replaceFile, syncDir } from "./files.mjs";
import { readFrom, readSnapshot, segments, snapshotHeader, validLines } from "./journal.mjs";
import { Recording, Replacing, capturing } from "./recording.mjs";
import { recordedInputs, sentLog } from "./release.mjs";
import { Router } from "./router.mjs";
import { SavedStates } from "./savestate.mjs";
import { Times } from "./times.mjs";
import { listed } from "./values.mjs";
import { loadModule, runModule } from "./wasmhost.mjs";

// ------------------------------------------------------------ the copies

function shardWorker() {
  const { k, bytes, progArgs, exportName, rawArgs, signal, port, resume, restoring, recording } = workerData;
  const sig = new Int32Array(signal);
  let seen = 0;
  let line = -1; // the line being applied (-1: startup)
  let got = 0; // the messages read (each done when the next is asked for)
  const inputs = recording && !resume ? capturing() : null;
  const replacing = recording ? new Replacing() : null;
  let begun = false; // has it asked for its first line?
  let handed = null; // when it was given the line it is at, if that is one of the journal's
  const readLine = (before) => {
    if (before !== 0) return null;
    const ms = handed === null ? 0 : performance.now() - handed;
    if (!begun && inputs) {
      inputs.done();
      port.postMessage({ t: "inputs", reads: inputs.reads, clock: inputs.clock });
    }
    begun = true;
    port.postMessage({ t: "next", line, got, ms });
    for (;;) {
      const m = receiveMessageOnPort(port);
      if (m) {
        if (m.message.eof) return null;
        if (m.message.release) {
          replacing.begin(m.message.release);
          continue;
        }
        line = m.message.n;
        got++;
        const text = Buffer.from(m.message.text);
        handed = line >= 0 && text.length > 0 ? performance.now() : null;
        return text;
      }
      Atomics.wait(sig, 0, seen, 100);
      seen = Atomics.load(sig, 0);
    }
  };
  let status;
  try {
    status = runModule(loadModule(bytes), {
      exportName,
      rawArgs,
      progArgs,
      stdout: (b) => port.postMessage({ t: "out", fd: 1, data: Buffer.from(b), line, seq: got }),
      host: (text) => port.postMessage({ t: "host", text, line, seq: got }),
      stderr: (s) => port.postMessage({ t: "out", fd: 2, data: Buffer.from(s), line, seq: got }),
      readLine,
      // (every copy runs the startup; copy 0 writes its files, so that a slow
      // shard's don't replace what an update wrote since)
      ...(k > 0 && { writeFile: () => {} }),
      ...(resume ? recordedInputs(resume) : inputs?.opts),
      beforeWrite: (paths, update) => {
        // (startup's, which a state of the program's own supersedes: run.mjs)
        if (update && restoring && !begun) return false;
        replacing?.before(paths);
      },
    });
  } catch (e) {
    port.postMessage({ t: "out", fd: 2, data: Buffer.from(`${e.stack || e}\n`), line });
    status = 3;
  }
  port.postMessage({ t: "exit", status, line });
}

if (!isMainThread && workerData?.role === "shard") shardWorker();

// the line numbers of a copy's messages "\0trydump" and "\0restore"
const DUMP = -3;
const RESTORE = -4;

// --------------------------------------------------------------- journal

// The journal at path, opened (recording: its releases, or null; saved: its
// SavedStates, or null):
// {snapshot: {router, states} or null, lines: those to replay after it,
// segment and size: the segment before FILE, and FILE's bytes,
// append(line), rotate(): the segment the journal so far became (null if it
// has no line since the last), write(through, router, states), close()}.
function journalOpen(path, shards, recording, saved) {
  const held = readSnapshot(path, shards);
  const parts = (text) => {
    const lines = text.toString().split("\n");
    if (lines.length !== shards + 2) throw new Error(`journal ${path}: ${path}.snapshot is not a snapshot`);
    return { router: JSON.parse(lines[0]), states: lines.slice(1) };
  };
  let snapshot = held && parts(held.text);
  let seq = held?.through ?? 0;
  recording?.open(seq);
  // (with releases, the segments since the current one began stay)
  const dropped = (through) => (k) => k <= Math.min(through, recording?.release?.through ?? through);
  let replay = [];
  let leftover = false; // segments no snapshot holds yet (a crash's)
  for (const k of segments(path)) {
    if (k <= (held?.through ?? 0)) {
      if (dropped(held.through)(k)) unlinkSync(`${path}.${k}`); // (held by the snapshot: a crash came before its removal)
      continue;
    }
    for (const line of validLines(readFileSync(`${path}.${k}`))) replay.push(line);
    seq = k;
    leftover = true;
  }
  let fd;
  try {
    fd = openSync(path, "r+");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    fd = openSync(path, "wx+");
    syncDir(path);
  }
  const state = saved?.read(seq);
  if (state) {
    snapshot = parts(state.text); // (in place of the lines it holds)
    replay = [];
  }
  const from = state?.offset ?? 0;
  const buf = readFrom(path, from);
  let size = from + buf.lastIndexOf(10) + 1;
  if (size < from + buf.length) {
    ftruncateSync(fd, size);
    fsyncSync(fd);
  }
  for (const line of validLines(buf)) replay.push(line);
  const times = new Times(path);
  return {
    snapshot,
    restored: !!state,
    lines: replay,
    get segment() { return seq; },
    get size() { return size; },
    append(line) {
      if (line.includes(10)) throw new Error(`journal ${path}: a line can't contain "\\n"`);
      const rec = Buffer.concat([line, Buffer.from("\n")]);
      times.note(seq, size);
      try {
        for (let off = 0; off < rec.length; ) off += writeSync(fd, rec, off, rec.length - off, size + off);
        fsyncSync(fd);
      } catch (e) {
        try { ftruncateSync(fd, size); fsyncSync(fd); } catch {}
        throw new Error(`journal ${path}: ${e.message} (the line was not applied)`);
      }
      size += rec.length;
    },
    rotate() {
      if (size === 0 && !leftover) return null; // (nothing since the last)
      seq++;
      closeSync(fd);
      renameSync(path, `${path}.${seq}`);
      fd = openSync(path, "wx+");
      size = 0;
      syncDir(path);
      leftover = false;
      return seq;
    },
    write(through, router, states) {
      replaceFile(`${path}.snapshot`, Buffer.from(`${snapshotHeader(through, shards)}${JSON.stringify(router)}\n${states.map((t) => t + "\n").join("")}`));
      for (const k of segments(path).filter(dropped(through))) unlinkSync(`${path}.${k}`);
      syncDir(path);
    },
    close() {
      closeSync(fd);
      times.close();
    },
  };
}

// ---------------------------------------------------------------- router

/**
 * Run the program (its module's bytes) partitioned as `sharded` says
 * (router.mjs's shardsOf()). releases, resume and endState: recording.mjs's
 * (releases null: they aren't recorded). save: --savestate's seconds, or
 * null. Resolves to the exit status (copy
 * 0's, or 3 if a copy failed inside).
 */
export function runSharded({ bytes, sharded, progArgs, exportName, rawArgs, journal, feed, write, releases, resume, copy, save = null, endState }) {
  const { n: shards, plan } = sharded;
  const router = new Router(sharded);
  const copies = [];
  return new Promise((resolve) => {
    let status = null;
    let failed = false;
    let exited = 0;
    const entries = []; // lines (and .echo texts), in order
    let emitted = 0;
    let startupDone = false;
    const startupOut = [];
    const restoreOut = []; // each copy's values after a snapshot's restore (--changes)
    const defined = new Map(); // variable -> its place in the order of definitions (copy 0's first values)
    const startIdx = []; // the startup messages each copy is sent (it is done with them: startup's over)
    const pending = []; // a copy's partial stdout line, by copy
    const emitStdoutLine = (copy, entry, text) => {
      // (--changes: a line of the program's own that starts with "%" gets another)
      write(1, Buffer.from((feed && text.startsWith("%") ? "%" : "") + text + "\n"));
    };
    const emitOut = (copy, entry, chunk) => {
      if (chunk.fd === 2) return write(2, chunk.data);
      if (chunk.feed) return write(1, chunk.data);
      let buf = Buffer.concat([pending[copy] ?? Buffer.alloc(0), chunk.data]);
      for (let nl = buf.indexOf(10); nl >= 0; nl = buf.indexOf(10)) {
        emitStdoutLine(copy, entry, buf.subarray(0, nl).toString());
        buf = buf.subarray(nl + 1);
      }
      pending[copy] = buf;
    };
    const flushPending = (copy) => {
      if (pending[copy]?.length) write(1, pending[copy]);
      pending[copy] = Buffer.alloc(0);
    };
    // whether copy c is done with its idx-th message
    const doneWith = (c, idx) => copies[c].got >= idx || copies[c].exited;
    const pump = () => {
      if (status !== null) return;
      if (!startupDone) {
        if (copies.some((c) => !doneWith(c.k, startIdx[c.k] ?? 0))) return;
        startupDone = true;
        for (const o of startupOut) emitOut(0, null, o.data);
        flushPending(0);
        // (after a restore, each copy says its values: a relation of a
        // partition has each copy's members)
        for (const l of restoreOut[0] ?? []) {
          const m = /^%([A-Za-z_][A-Za-z0-9_]*) = (\[.*\])$/s.exec(l);
          if (m && router.isMerged(m[1])) {
            const items = [];
            for (const lines of restoreOut) {
              const mine = (lines ?? []).find((x) => x.startsWith(`%${m[1]} = `));
              if (mine) items.push(...listed(mine.slice(m[1].length + 4)));
            }
            write(1, Buffer.from(`%${m[1]} = [${items.join(", ")}]\n`));
          } else {
            write(1, Buffer.from(l + "\n"));
          }
        }
        if (copies[0].exited && copies[0].got < 0) return finish();
      }
      while (emitted < entries.length) {
        const e = entries[emitted];
        if (e.echo !== undefined) {
          write(1, Buffer.concat([e.echo, Buffer.from("\n")]));
        } else if (e.snap) {
          e.snap.reached = true;
          saveSnapshots();
        } else {
          if (e.wait || Object.entries(e.need).some(([c, idx]) => !doneWith(Number(c), idx))) break;
          // copy 0's part of the line (the alarms due by the line's time,
          // and the time), the event's copy's, then copy 0's after (the
          // update giving the event's transaction)
          const own = e.outs.filter((o) => o.copy === e.owner);
          let order = own;
          if (e.owner !== 0) {
            // (the update giving the line's time, the copy's: their output,
            // then what they changed, in the order the variables were
            // defined in, as one update's)
            const line0 = e.outs.filter((o) => o.copy === 0 && o.seq === e.line0);
            const feedOf = (outs) => outs.filter((o) => o.data.feed);
            const rank = (o) => defined.get(/^%([A-Za-z_][A-Za-z0-9_]*)/.exec(o.data.data.toString())[1]) ?? Infinity;
            const a = feedOf(line0);
            const b = feedOf(own);
            const both = [];
            while (a.length && b.length) both.push(rank(a[0]) <= rank(b[0]) ? a.shift() : b.shift());
            order = [
              ...e.outs.filter((o) => o.copy === 0 && o.seq < e.line0),
              ...line0.filter((o) => !o.data.feed),
              ...own.filter((o) => !o.data.feed),
              ...both, ...a, ...b,
              ...e.outs.filter((o) => o.copy === 0 && o.seq > e.line0),
            ];
          }
          for (const o of order) {
            emitOut(o.copy, e, o.data);
            if (o.data.fd === 1 && o !== order[order.length - 1] && order[order.indexOf(o) + 1].copy !== o.copy) flushPending(o.copy);
          }
          flushPending(e.owner);
          flushPending(0);
          if (e.refused) write(2, Buffer.from(e.refused));
        }
        e.outs = null;
        emitted++;
      }
      if (!live && startupDone && emitted === entries.length) {
        if (copies.some((c) => c.exited)) {
          failed = true; // (a line of the journal ended it)
          return finish();
        }
        goLive();
      }
      if (ended && emitted === entries.length && !closed) {
        closed = true;
        for (const c of copies) send(c, null);
      }
    };
    let ended = false;
    let closed = false;
    const finish = () => {
      if (status !== null) return;
      status = failed ? 3 : (copies[0].status ?? 0);
      for (const c of copies) if (!c.exited) c.worker.terminate();
      sent?.close();
      saved?.close();
      journalFile?.close();
      recording?.close();
      resolve(status);
    };
    // send a message to a copy: its number (1, 2, ...), which the copy is
    // done with when copy.got reaches it
    const send = (c, msg) => {
      c.port.postMessage(msg === null ? { eof: true } : msg);
      Atomics.add(c.sig, 0, 1);
      Atomics.notify(c.sig, 0);
      return ++c.sent;
    };
    // copy 0's messages, in order; one waits for a shard's event, to give
    // copy 0 the transactions it says (plan.transaction)
    const queue0 = [];
    // snapshots asked for, oldest first: each is written once every copy
    // has printed its state, and every line before it is done with
    const snaps = [];
    const saveSnapshots = () => {
      while (snaps.length > 0 && snaps[0].got === copies.length && snaps[0].reached) {
        const snap = snaps.shift();
        if (snap.failed) {
          write(2, Buffer.from(`run.mjs: snapshot of ${journal} failed (its segments stay, replayed on start)\n`));
          continue;
        }
        try {
          journalFile.write(snap.seq, snap.router, snap.states);
        } catch (e) {
          write(2, Buffer.from(`run.mjs: snapshot of ${journal} failed: ${e.message}\n`));
        }
      }
    };
    const feed0 = () => {
      while (queue0.length > 0) {
        const q = queue0[0];
        if (q.wait) {
          // the shard is done with the event: copy 0 gets the line (its
          // time, if the event stood, after the alarms due by then, as one
          // program fires them), then the event's transactions
          const e = q.wait;
          if (!doneWith(e.owner, e.need[e.owner])) return;
          const c0 = copies[0];
          const { before, line, after } = router.forGlobal(e.time, e.applied, e.txns);
          for (const text of before) send(c0, { n: e.n, text });
          e.need[0] = send(c0, { n: e.n, text: line });
          e.line0 = e.need[0]; // (what copy 0 prints before: the alarms'; after: the transactions')
          for (const text of after) e.need[0] = send(c0, { n: e.n, text });
          e.wait = false;
        } else {
          const idx = send(copies[0], q.msg);
          if (q.entry) q.entry.need[0] = q.entry.line0 = idx;
        }
        queue0.shift();
      }
    };
    let journalFile = null;
    const recording = journal && releases && new Recording(journal, { bytes, progArgs, shards: sharded, stderr: (text) => write(2, Buffer.from(text)), releases, resume, endState });
    let sent = null; // sentLog, once something is sent
    const saved = journal && save !== null ? new SavedStates(save, { path: journal, bytes, progArgs, resume, sharded }) : null;
    const spent = new Array(shards + 1).fill(0); // how long each copy took for the lines after the last saved state (ms)
    let snapped = false; // was there a .snapshot?
    // a saved state, if one is due: run.mjs's "Saved states"
    const saveState = () => {
      if (!saved || !live || snapped) return;
      const was = saved.spent = Math.max(...spent); // (they replay them at once)
      saved.save(journalFile.size, journalFile.segment);
      if (saved.spent !== was) spent.fill(0);
    };
    if (journal) {
      try {
        journalFile = journalOpen(journal, shards, recording, saved);
      } catch (e) {
        write(2, Buffer.from(`run.mjs: ${e.message}\n`));
        resolve(3);
        return;
      }
    }
    const restoring = !!journalFile?.restored || (!!journalFile?.snapshot && !!recording?.continues());
    for (let k = 0; k <= shards; k++) {
      const { port1, port2 } = new MessageChannel();
      const signal = new SharedArrayBuffer(4);
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { role: "shard", k, bytes, progArgs, exportName, rawArgs, signal, port: port2, resume, restoring, recording: !!recording && k === 0 },
        transferList: [port2],
        resourceLimits: { stackSizeMb: 256 },
      });
      const c = { k, worker, port: port1, sig: new Int32Array(signal), got: -1, sent: 0, exited: false, status: null, hrecv: "", snaps: [] };
      copies.push(c);
      // (no two shards give the same key)
      if (k > 0) send(c, { n: -1, text: router.keysOf(k) });
      // a shard says its events' transactions, instead of giving them
      if (k > 0 && router.reports) send(c, { n: -1, text: "\0report" });
      // (each says what its lines change; copy 0, every value first)
      if (feed) send(c, { n: -1, text: feed });
      startIdx[k] = c.sent;
      port1.on("message", (m) => {
        if (m.t === "out") {
          const e = m.line < 0 ? null : entries[lineAt[m.line]];
          const data = Buffer.from(m.data);
          if (m.fd === 2 && m.line === DUMP) return write(2, data); // (why a snapshot failed)
          const chunk = { fd: m.fd, data };
          if (m.line < 0) { if (k === 0 && m.line === -1) startupOut.push({ data: chunk }); }
          else if (e && (e.owner === k || k === 0)) e.outs.push({ copy: k, seq: m.seq, data: chunk });
        } else if (m.t === "host") {
          // what the copy tells its host, a line each: "transaction <value>"
          // and "applied 0|1" (the line's event's, for copy 0), "snapshot
          // <state>" (a snapshot's), "answer <component> = ..." (one asked),
          // "%..." (what changed: --changes)
          const text = c.hrecv + m.text;
          const cut = text.lastIndexOf("\n") + 1;
          c.hrecv = text.slice(cut);
          const e = m.line < 0 ? null : entries[lineAt[m.line]];
          for (const l of text.slice(0, cut).split("\n").slice(0, -1)) {
            if (l.startsWith("transaction ")) e?.txns.push(l.slice("transaction ".length));
            else if (l.startsWith("write_failed ")) {
              // (files not written, for the program to know: see run.mjs, also
              // for `copy`. The line comes after those already sent.)
              if (m.line >= liveFrom && !copy) take(Buffer.from(l.replace(" ", " : ")));
            } else if (l.startsWith("applied ")) { if (e) e.applied = l.endsWith("1"); }
            else if (l.startsWith("snapshot ")) {
              const snap = c.snaps.shift();
              const state = l.slice("snapshot ".length);
              if (state === "failed") snap.failed = true;
              else snap.states[k] = state;
              snap.got++;
              saveSnapshots();
            } else if (l.startsWith("answer ")) {
              e?.outs.push({ copy: k, seq: m.seq, data: { fd: 1, data: Buffer.from(`%${l.slice("answer ".length)}\n`), feed: true } });
            } else if (l.startsWith("%") && feed) {
              const chunk = { fd: 1, data: Buffer.from(l + "\n"), feed: true };
              if (m.line === RESTORE) (restoreOut[k] ??= []).push(l);
              else if (m.line < 0) {
                if (k === 0 && m.line === -1) {
                  startupOut.push({ data: chunk });
                  const d = /^%([A-Za-z_][A-Za-z0-9_]*) = /.exec(l);
                  if (d && !defined.has(d[1])) defined.set(d[1], defined.size);
                }
              } else if (e && (e.owner === k || k === 0)) e.outs.push({ copy: k, seq: m.seq, data: chunk });
            }
          }
        } else if (m.t === "inputs") {
          Object.assign(releases, { reads: m.reads, clock: m.clock });
        } else if (m.t === "next") {
          c.got = m.got;
          if (m.ms) {
            spent[k] += m.ms;
            saveState();
          }
        } else if (m.t === "exit") {
          c.exited = true;
          c.status = m.status;
          if (m.status === 3) failed = true;
          exited++;
          port1.close();
          if (m.status !== 0 && m.line < 0 && k === 0) { pump(); return finish(); }
        }
        feed0();
        pump();
        if (exited === copies.length) finish();
      });
      worker.on("error", (e) => {
        write(2, Buffer.from(`${e.stack || e}\n`));
        failed = true;
        c.exited = true;
        exited++;
        feed0();
        pump();
        if (exited === copies.length) finish();
      });
    }
    const lineAt = []; // line number -> its entry (and a question's: "ask 1")
    let asked = 0; // components, so far
    let liveFrom = 0; // the first line not replayed, or the last that is
    let n = 0;
    const route = (line, journaled) => {
      const text = line.toString();
      if (text.trim() === ".snapshot") {
        if (!journalFile) {
          write(2, Buffer.from("run.mjs: .snapshot needs a journal to keep it in (--journal=FILE): ignored\n"));
          return;
        }
        const seq = journalFile.rotate();
        if (seq === null) return;
        snapped = true;
        const snap = {
          seq,
          router: router.state(n),
          states: [],
          got: 0,
          failed: false,
          reached: false,
        };
        snaps.push(snap);
        entries.push({ snap });
        for (const c of copies) c.snaps.push(snap);
        for (const c of copies.slice(1)) send(c, { n: DUMP, text: "\0trydump" });
        queue0.push({ msg: { n: DUMP, text: "\0trydump" } });
        feed0();
        pump();
        return;
      }
      if (recording && text.startsWith(".sent ")) {
        // (about to be sent to other systems: run.mjs, "Releases")
        sent ??= sentLog(recording.release);
        sent.add([[journalFile.segment, journalFile.size, text.slice(".sent ".length)]]);
        return;
      }
      if (text.startsWith(".ask ")) {
        // (copy 0 answers, after the lines before it: a relation that a
        // component reads isn't partitioned. It is no line: not counted)
        const id = `ask ${++asked}`;
        const entry = { n: id, owner: 0, outs: [], need: {}, txns: [], wait: false };
        lineAt[id] = entries.length;
        entries.push(entry);
        queue0.push({ msg: { n: id, text: `\0ask ${text.slice(".ask ".length)}` }, entry });
        feed0();
        pump();
        return;
      }
      if (line[0] === 0) {
        write(2, Buffer.from("run.mjs: a line of standard input starting with a NUL byte: ignored\n"));
        return;
      }
      if (text.startsWith(".echo ") || text === ".echo") {
        entries.push({ echo: line.subarray(6) });
        pump();
        return;
      }
      const { owner, out, own, time, refused } = router.route(text);
      const outLine = out === text ? line : Buffer.from(out);
      if (journalFile && !journaled) journalFile.append(outLine);
      const entry = { n, owner, outs: [], need: {}, txns: [], wait: false, refused: refused && `run.mjs: line ${n + 1}: ${refused}: not applied\n` };
      lineAt[n] = entries.length;
      entries.push(entry);
      if (refused) {
        queue0.push({ msg: { n, text: "" }, entry });
        for (const c of copies.slice(1)) send(c, { n, text: "" });
      } else if (owner === 0) {
        queue0.push({ msg: { n, text: out }, entry });
        for (const c of copies.slice(1)) send(c, { n, text: "" });
      } else {
        // (the time to copy 0, the event to its shard: each blanks out the
        // other's part)
        for (const c of copies.slice(1)) {
          const idx = send(c, { n, text: c.k === owner ? own : "" });
          if (c.k === owner) entry.need[owner] = idx;
        }
        entry.time = time;
        if (router.reports) {
          entry.wait = true;
          queue0.push({ wait: entry });
        } else {
          queue0.push({ msg: { n, text: "" }, entry });
        }
      }
      n++;
      feed0();
      pump();
    };
    // Standard input is taken once the journal is replayed, if a release
    // is to be recorded there; else at once.
    let live = false;
    const waiting = [];
    const take = (line) => (live ? route(line, false) : waiting.push(line));
    const goLive = () => {
      live = true;
      if (recording) {
        try {
          recording.begin(journalFile.segment, journalFile.size);
        } catch (e) {
          write(2, Buffer.from(`run.mjs: ${e.message}\n`));
          failed = true;
          return finish();
        }
        send(copies[0], { release: recording.release });
        copies[0].sent--; // (it isn't counted: not a line)
      }
      for (const line of waiting.splice(0)) route(line, false);
      read();
    };
    if (journalFile) {
      const { snapshot, lines } = journalFile;
      if (snapshot) {
        router.restore(snapshot.router);
        n = snapshot.router.n;
        for (const c of [...copies.slice(1), copies[0]]) startIdx[c.k] = send(c, { n: RESTORE, text: "\0restore " + snapshot.states[c.k] });
      }
      liveFrom = n + Math.max(0, lines.length - 1);
      for (const l of lines) route(l, true);
    }
    // standard input, read as it comes (copies apply lines meanwhile)
    let rest = Buffer.alloc(0);
    const read = () => {
      const input = createReadStream(null, { fd: 0, autoClose: false });
      input.on("data", (chunk) => {
        rest = Buffer.concat([rest, chunk]);
        for (let nl = rest.indexOf(10); nl >= 0; nl = rest.indexOf(10)) {
          let line = rest.subarray(0, nl);
          if (line[line.length - 1] === 13) line = line.subarray(0, line.length - 1);
          rest = rest.subarray(nl + 1);
          route(Buffer.from(line), false);
        }
      });
      const end = () => {
        if (ended) return;
        if (rest.length) route(Buffer.from(rest[rest.length - 1] === 13 ? rest.subarray(0, rest.length - 1) : rest), false);
        ended = true;
        pump();
      };
      input.on("end", end);
      input.on("error", (e) => {
        if (e.code !== "EOF") write(2, Buffer.from(`run.mjs: standard input: ${e.message}\n`));
        end();
      });
    };
    if (!recording) goLive();
  });
}
