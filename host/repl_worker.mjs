// repl_worker.mjs — the session of the terminal REPL (host/repl.mjs), in a
// worker thread: with a stack for deep recursion, as host/run.mjs's.
//
// workerData: Session's options, but the functions; checker: the arguments
// of wasmcache.mjs's compileStar that compile the type checker. Messages to
// it: a line typed, or null at the end of the input. From it: {out: text},
// {err: text}, {held: [typed, held]} (Session's onHeld), and after each line
// {result: Session.feed's, indent: what the next line starts with}.
import { parentPort, workerData } from "node:worker_threads";
import { Session } from "./repl_core.mjs";
import { loadModule } from "./wasmhost.mjs";
import { compileStar } from "./wasmcache.mjs";

const session = new Session({
  ...workerData,
  out: (text) => parentPort.postMessage({ out: text }),
  err: (text) => parentPort.postMessage({ err: text }),
  onHeld: (typed, held) => parentPort.postMessage({ held: [typed, held] }),
  checker: () => loadModule(compileStar(...workerData.checker)),
});
parentPort.on("message", (line) => {
  const result = line === null ? session.finish() : session.feed(line);
  parentPort.postMessage({ result, indent: result === "more" ? session.status.indent : "" });
});
