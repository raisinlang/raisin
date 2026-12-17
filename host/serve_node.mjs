// serve_node.mjs — runs serve/main.rey (serve/serve.rey and serve/grpc.rey,
// compiled to Wasm: host/wasmcache.mjs's compileServe) for bin/raisinserve
// (host/serve/main.go), which starts it with two pipes, fd 3 (from Go) and
// fd 4 (to Go), and calls serve.rey's functions through them, a JSON value
// a line:
//
//   Go:   {"fn": name, "args": [...]}      a call (serve/main.rey's FUNCTIONS)
//   node: {"ask": question, "arg": text}  a question of serve/host.rey's
//                                           that Go answers (now, spawn,
//                                           send, recv, and the keys':
//                                           hash_password, check_password,
//                                           sign, unsign)
//   Go:   {"answer": text or null}         its answer
//   node: {"print": text}                  print()'s output, for Go's stdout
//   node: {"value": v, "body": base64}     the call's result (the body's
//                                           bytes: a static file's may be
//                                           an image's)
//   node: {"error": text}                  or its failure (a traceback)
//
// and once, when the module's top level has run, {"ready": true} (or
// {"error": text}). Files (read_file, write_file, and host.rey's is_file,
// list_dir, append_file) are this process's: Node's own file access.
//
// The module runs in a worker thread with a 256 MB stack, as host/run.mjs's
// (the compiler's parser, which serve.rey loads, is recursive).

import { appendFileSync, readdirSync, readFileSync, readSync, statSync, writeFileSync, writeSync } from "node:fs";
import { Worker, isMainThread } from "node:worker_threads";
import { loadModule, runModule } from "./wasmhost.mjs";
import { compileServe } from "./wasmcache.mjs";

const HOST = "/%host/";
const IN = 3; // from Go
const OUT = 4; // to Go
const utf8 = new TextEncoder();
const text = (b) => new TextDecoder().decode(b);

function send(x) {
  const b = Buffer.from(JSON.stringify(x) + "\n");
  for (let at = 0; at < b.length; ) at += writeSync(OUT, b, at);
}

let pending = Buffer.alloc(0);
const sleeper = new Int32Array(new SharedArrayBuffer(4));
/** The next line from Go, parsed; null at the end of its input. */
function receive() {
  for (;;) {
    const nl = pending.indexOf(10);
    if (nl >= 0) {
      const line = pending.subarray(0, nl).toString();
      pending = pending.subarray(nl + 1);
      return JSON.parse(line);
    }
    const buf = Buffer.alloc(65536);
    let n;
    try {
      n = readSync(IN, buf, 0, buf.length, null);
    } catch (e) {
      if (e.code === "EAGAIN") {
        Atomics.wait(sleeper, 0, 0, 5);
        continue;
      }
      throw e;
    }
    if (n === 0) return null;
    pending = Buffer.concat([pending, buf.subarray(0, n)]);
  }
}

function serve() {
  let call = null; // host.rey's entry, once the top level has run
  let request = null;
  let response = null;
  let body = null;
  let err = "";
  const answers = new Map(); // question -> answer (bytes), until read

  function answer(q, arg) {
    switch (q) {
      case "is_file":
        try {
          return statSync(arg).isFile() ? "1" : "0";
        } catch {
          return "0";
        }
      case "list_dir":
        try {
          return readdirSync(arg).sort().join("\n");
        } catch {
          return null;
        }
      case "append_file": {
        const nl = arg.indexOf("\n");
        appendFileSync(arg.slice(0, nl), arg.slice(nl + 1));
        return "";
      }
      default: {
        send({ ask: q, arg });
        const a = receive();
        if (a === null) process.exit(0);
        if (a.error !== undefined) throw new Error(a.error);
        return a.answer;
      }
    }
  }

  let module;
  try {
    module = loadModule(compileServe());
  } catch (e) {
    send({ error: `serve.rey: ${e.message}` });
    return;
  }
  const status = runModule(module, {
    readFile: (p) => {
      if (p === HOST + "request") return request;
      if (p.startsWith(HOST)) {
        const a = answers.get(p.slice(HOST.length));
        if (a === undefined) throw new Error(`no answer to ${p}`);
        answers.delete(p.slice(HOST.length));
        return a;
      }
      return readFileSync(p);
    },
    writeFile: (p, data) => {
      if (p === HOST + "response") response = data;
      else if (p === HOST + "body") body = data;
      else if (p.startsWith(HOST)) {
        const q = p.slice(HOST.length);
        const a = answer(q, text(data));
        answers.set(q, utf8.encode(a === null ? "-" : "+" + a));
      } else writeFileSync(p, data);
    },
    stdout: (b) => send({ print: text(b) }),
    stderr: (t) => (err += t),
    entry: (c) => (call = c),
  });
  if (status !== 0 || !call) {
    send({ error: err || `serve.rey's top level failed (exit status ${status})` });
    return;
  }
  send({ ready: true });
  for (let c; (c = receive()) !== null; ) {
    request = utf8.encode(JSON.stringify(c));
    response = body = null;
    err = "";
    let st;
    try {
      st = call();
    } catch (e) {
      err += `${e.stack || e}\n`;
      st = 3;
    }
    if (st !== 0 || response === null) send({ error: err.trim() || `serve.rey failed (exit status ${st})` });
    else send({ value: JSON.parse(text(response)), body: Buffer.from(body ?? []).toString("base64") });
  }
}

if (isMainThread) {
  const w = new Worker(new URL(import.meta.url), { resourceLimits: { stackSizeMb: 256 } });
  w.on("error", (e) => {
    writeSync(2, `serve_node: ${e.stack || e}\n`);
    process.exitCode = 3;
  });
} else {
  serve();
}
