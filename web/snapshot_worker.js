// snapshot_worker.js — runs the browser REPL's session program apart, for
// .snapshot (Session.snapshot in host/repl_core.mjs), so that the session
// (web/repl_worker.js, which starts this worker) goes on meanwhile.
// Message in: {bytes, queue, files} (files: the session's files in memory,
// a Map, read with read_file; none are written). Message out: runApart's
// {status, stdout, err}.
import { runApart } from "./host/repl_core.mjs";

onmessage = ({ data: { bytes, queue, files } }) => {
  postMessage(runApart(bytes, queue, (p) => {
    const f = files.get(p.replace(/^\.\//, ""));
    if (!f) throw new Error(`${p}: no such file`);
    return f;
  }));
};
