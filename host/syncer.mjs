// syncer.mjs — syncs a file to disk in a thread of its own, while the thread
// that wrote it goes on (the journal's lines, while the program works on them:
// host/run.mjs's journaled()).
//
//   begin(fd)  starts syncing what was written so far, if it can: not while
//              the thread is starting, or still at the last one
//   wait(fd)   returns once all that was written is on disk, or throws
import { fsyncSync } from "node:fs";
import { Worker, isMainThread, workerData } from "node:worker_threads";

// what is shared with the thread (whose messages would never arrive: the
// thread that writes doesn't return to its event loop)
const STATE = 0, FD = 1;
const STARTING = 0, IDLE = 1, ASKED = 2, FAILED = 3;

export class Syncer {
  constructor() {
    this.shared = new Int32Array(new SharedArrayBuffer(8));
    this.behind = false; // was anything written that no begin() took in?
    this.worker = new Worker(new URL(import.meta.url), { workerData: { role: "sync", shared: this.shared } });
    this.worker.unref();
  }

  begin(fd) {
    if (Atomics.load(this.shared, STATE) !== IDLE) {
      this.behind = true;
      return;
    }
    this.behind = false; // (a sync takes in all that was written before it)
    this.shared[FD] = fd;
    Atomics.store(this.shared, STATE, ASKED);
    Atomics.notify(this.shared, STATE);
  }

  wait(fd) {
    while (Atomics.load(this.shared, STATE) === ASKED) Atomics.wait(this.shared, STATE, ASKED);
    const behind = this.behind;
    this.behind = false;
    if (Atomics.compareExchange(this.shared, STATE, FAILED, IDLE) === FAILED) {
      // (the system may tell of a failure only once: a second try proves nothing)
      throw new Error("it couldn't be synced to disk");
    }
    if (behind) fsyncSync(fd);
  }

  close() {
    this.worker.terminate();
  }
}

if (!isMainThread && workerData?.role === "sync") {
  const { shared } = workerData;
  Atomics.store(shared, STATE, IDLE);
  for (;;) {
    Atomics.wait(shared, STATE, IDLE);
    if (Atomics.load(shared, STATE) !== ASKED) continue;
    let state = IDLE;
    try {
      fsyncSync(shared[FD]);
    } catch {
      state = FAILED;
    }
    Atomics.store(shared, STATE, state);
    Atomics.notify(shared, STATE);
    if (state === FAILED) Atomics.wait(shared, STATE, FAILED);
  }
}
