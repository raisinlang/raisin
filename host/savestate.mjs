// savestate.mjs — a journal's saved states, FILE.state (host/run.mjs's
// --savestate: "Saved states" there says what they are): when one is due,
// and making one, in a worker thread, which runs the program apart. For a
// program run as one (journaled() in run.mjs) or partitioned (shards.mjs).
import { createHash } from "node:crypto";
import { readFileSync, writeSync } from "node:fs";
import { Worker, isMainThread, workerData, parentPort } from "node:worker_threads";
import { shardsState } from "./apart.mjs";
import { replaceFile } from "./files.mjs";
import { STATE_HEADER, fileKey, journalLines, linesBefore, prefixKey, readFrom, readSnapshot, readState, restoreLine, shardsKey, stateAfter, validLines } from "./journal.mjs";
import { programKey } from "./recording.mjs";
import { recordedInputs, recordedKey } from "./release.mjs";
import { loadModule } from "./wasmhost.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

export const SAVE_SECONDS = 10;

// The saved states of the journal at path, for a run of a program on it.
// seconds: one is due once the program has taken so long for the lines after
// the last; bytes, progArgs: the program; resume: the recorded release that
// is run, or null; sharded: how it is partitioned (router.mjs's shardsOf()),
// or null.
export class SavedStates {
  constructor(seconds, { path, bytes, progArgs, resume, sharded = null }) {
    this.seconds = seconds;
    this.run = { path, bytes, progArgs, resume, sharded, key: programKey(bytes, progArgs) };
    this.upTo = 0; // how much of the journal the last one holds
    this.cost = 0; // how long loading and writing it took (ms)
    this.spent = 0; // how long the program took for the lines after it (ms)
    this.worker = null; // once one is due
    this.making = false;
    // [is one being made (1), made (2) or failed (3), its cost]: run.mjs's
    // thread never returns to its event loop, so no message would reach it
    this.progress = new BigInt64Array(new SharedArrayBuffer(16));
  }

  // The one that the program can go on from (readState()'s), or null. seq:
  // the journal's last segment.
  read(seq) {
    const state = stateFor(this.run, seq);
    this.upTo = state?.offset ?? 0;
    return state;
  }

  // Have one made if it is due. The journal is size bytes after segment seq,
  // and the program is done with them (or will be: it says no more than the
  // journal does). settle, if given, first puts all of them on disk.
  save(size, seq, settle = null) {
    if (this.making) {
      const status = Atomics.load(this.progress, 0);
      if (status === 1n) return;
      this.making = false;
      if (status === 3n) this.upTo = Infinity; // (it failed: no more)
      this.cost = Number(this.progress[1]);
    }
    // (loading and writing the last took cost: not more often than that,
    // so all of them take no more than a constant factor)
    if (size <= this.upTo || this.spent < (this.seconds && Math.max(this.seconds * 1000, this.cost))) return;
    settle?.();
    this.worker ??= this.start();
    this.making = true;
    this.upTo = size;
    this.spent = 0;
    Atomics.store(this.progress, 0, 1n);
    this.worker.postMessage({ offset: size, seq });
  }

  start() {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { role: "state", run: this.run, progress: this.progress },
      resourceLimits: { stackSizeMb: 256 }, // as the program's own thread
    });
    worker.on("error", () => {}); // (then it stays "being made": no more)
    worker.unref();
    return worker;
  }

  close() {
    this.worker?.terminate(); // (one not finished isn't missed: the journal has it all)
  }
}

const stateFor = ({ path, key, resume, sharded }, seq) => readState(path, seq, key, resume ? recordedKey(resume) : fileKey, sharded);

const CLOCK = new Error("the program reads the clock");

// Write FILE.state, the state after the first offset bytes of FILE, made
// from the one before it where that still holds. Returns how long that took
// (ms), without the lines themselves.
function saveState(module, run, offset, seq) {
  const { path, progArgs, key, resume, sharded } = run;
  const began = performance.now();
  const inputs = resume ? recordedInputs(resume) : { readFile: (f) => readFileSync(f) };
  let spent;
  const make = (old) => {
    spent = { ms: 0 };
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
        after.length = 0; // (no need to go on)
      },
    };
    const after = [];
    const add = (lines) => {
      for (const line of lines) after.push(line);
    };
    let text;
    try {
      if (sharded) {
        const snapshot = old ? null : readSnapshot(path, sharded.n);
        if (!old) add(journalLines(path, snapshot?.through ?? 0));
        add(validLines(readFrom(path, old?.offset ?? 0, offset)));
        text = shardsState(module, progArgs, sharded, (old ?? snapshot)?.text ?? null, after, opts, spent);
      } else {
        add(old ? [restoreLine(old.text)] : linesBefore(path));
        add(validLines(readFrom(path, old?.offset ?? 0, offset)));
        text = stateAfter(module, progArgs, after, opts, spent);
      }
    } catch (e) {
      throw clock ? CLOCK : e;
    }
    if (clock) throw CLOCK;
    return { text, reads: [...reads] };
  };
  const old = stateFor(run, seq);
  let got = make(old);
  // (a file changed since: the old state isn't what a replay gives now)
  if (old && JSON.stringify(old.reads) !== JSON.stringify(got.reads)) got = make(null);
  writeState(path, { offset, seq, key, sharded, ...got });
  return performance.now() - began - spent.ms;
}

// Write FILE.state: text (a Buffer), the state after the first offset bytes of
// FILE, which comes after segment seq, of the program key (programKey()),
// partitioned as sharded says; reads: [[path, hash]], what its top level read.
export function writeState(path, { offset, seq, key, sharded, reads, text }) {
  const head = { offset, journal: prefixKey(path, offset), segment: seq, program: key, shards: shardsKey(sharded), reads, state: sha256(text) };
  replaceFile(`${path}.state`, Buffer.concat([Buffer.from(`${STATE_HEADER}${JSON.stringify(head)}\n`), text]));
}

// The worker thread: a state for each {offset, seq} it is sent.
function stateSaver() {
  const { run, progress } = workerData;
  const module = loadModule(run.bytes);
  parentPort.on("message", ({ offset, seq }) => {
    try {
      progress[1] = BigInt(Math.round(saveState(module, run, offset, seq)));
      Atomics.store(progress, 0, 2n);
    } catch (e) {
      if (e !== CLOCK) writeSync(2, `run.mjs: the state of ${run.path} wasn't saved (a restart replays the journal): ${e.message}\n`);
      Atomics.store(progress, 0, 3n);
    }
  });
}

if (!isMainThread && workerData?.role === "state") stateSaver();
