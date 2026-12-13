// repl_apart.mjs — runs a REPL session's program apart from the REPL, in a
// worker thread (host/repl.mjs's runDetached, for .snapshot: see
// Session.snapshot in host/repl_core.mjs), so that the REPL goes on
// meanwhile. workerData: {bytes, queue} (runApart's); posts runApart's
// result, {status, stdout, err}, then ends.
import { readFileSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import { runApart } from "./repl_core.mjs";

const { bytes, queue } = workerData;
parentPort.postMessage(runApart(bytes, queue, (p) => readFileSync(p)));
