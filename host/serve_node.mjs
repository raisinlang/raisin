// serve_node.mjs — runs serve/main.ray (serve/serve.ray and serve/grpc.ray,
// compiled to Wasm: host/wasmcache.mjs's compileServe) for bin/raisinserve
// (host/serve/main.go), which starts it with two pipes, fd 3 (from Go) and
// fd 4 (to Go), and calls serve.ray's functions through them, a JSON value
// a line:
//
//   Go:   {"fn": name, "args": [...]}      a call (serve/main.ray's FUNCTIONS)
//   node: {"ask": question, "arg": text}  a question of serve/host.ray's
//                                           that Go answers (now, and the
//                                           keys':
//                                           hash_password, check_password,
//                                           sign, unsign)
//   Go:   !name TAB one TAB other          the same with two strings (host.ray)
//   Go:   {"answer": text or null}         its answer
//   node: {"print": text}                  print()'s output, for Go's stdout
//   node: {"value": v, "body": base64}     the call's result (the body's
//                                           bytes: a static file's may be
//                                           an image's)
//   node: {"error": text}                  or its failure (a traceback)
//   node: {"early": value}                 during a call, answers to requests
//                                           (host.ray's answer_early), once
//                                           the program's journal is on disk
//
// (With RAISINSERVE_TIMES (host/serve/times.go), a value has "times" too:
// how long the call took here, the program's work in it and the wait for its
// journal, in ms.)
//
// and after a value with "telling": true, once the answer is out:
//
//   node: {"told": text, "lines": n, "more": b}
//                                           (any number) what the program printed
//                                           (serve/host.ray's tell), which may
//                                           come within a call too
//   node: {"done": true}                   that was all
//
// The reactive program itself runs here too, called by serve.ray's spawn and
// converse (host/called.mjs), if this is started with "--together": without it
// (host/serve/readers.go) those are Go's questions as well. Then there are also:
//
//   Go:   {"stop": true}                   end the program (another may be
//   node: {"stopped": true}                  spawned: a rollback)
//   node: {"agree": lines}                 during a call, of one of several copies: may
//                                           they count? The program works on them
//                                           meanwhile
//   Go:   {"agreed": n}                    how many of them do, the first ones (read
//                                           before anything leaves: settled())
//   node: {"sent": record}                 for the other copies (host.ray's note_sent),
//                                           before the call's value
//   node: {"gone": how}                    during a call: it has ended by
//                                           itself ("exit status 1")
//
// If fewer lines count than the program was given, it is lost: each call fails
// until Go has it started again.
//
// What a call says to Go, and the files it writes, wait until the program's
// journal is on disk (settled() below): once a call, however many lines.
//
// and once, when the module's top level has run, {"ready": true} (or
// {"error": text}). Files (read_file, write_file, and host.ray's is_file,
// list_dir, append_file) are this process's: Node's own file access.
//
// The module runs in a worker thread with a 256 MB stack, as host/run.mjs's
// (the compiler's parser, which serve.ray loads, is recursive).

import { appendFileSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, statSync, writeFileSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Worker, isMainThread, workerData } from "node:worker_threads";
import { Values, loadModule, runModule } from "./wasmhost.mjs";
import { compileServe } from "./wasmcache.mjs";

const RUN = fileURLToPath(new URL("./run.mjs", import.meta.url));
// (host/run.mjs, which it loads, is a program of its own in a main thread)
const { start } = isMainThread ? {} : await import("./called.mjs");
const HOST = "/%host/";
const IN = 3; // from Go
const OUT = 4; // to Go
const utf8 = new TextEncoder();
const text = (b) => new TextDecoder().decode(b);

const send = (x) => sendLine(JSON.stringify(x));
const TIMES = !!process.env.RAISINSERVE_TIMES; // (host/serve/times.go)
const ms = (t) => Math.round(t * 1000) / 1000;
function sendLine(line) {
  const b = Buffer.from(line + "\n");
  for (let at = 0; at < b.length; ) at += writeSync(OUT, b, at);
}

let pending = Buffer.alloc(0);
const sleeper = new Int32Array(new SharedArrayBuffer(4));
/** The next line from Go; null at the end of its input. */
function receive() {
  for (;;) {
    const nl = pending.indexOf(10);
    if (nl >= 0) {
      const line = pending.subarray(0, nl).toString();
      pending = pending.subarray(nl + 1);
      return line;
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
  let call = null; // host.ray's entry, once the top level has run
  let request = null;
  let response = null;
  let body = null;
  let err = "";
  let later = null; // is there more to do, once Go has the answer?
  const answers = new Map(); // question -> answer (bytes), until read
  const values = new Values(); // that the program gives serve.ray
  let program = null; // called, if it runs here
  const asked = []; // how many lines each {"agree"} without an answer had
  const agreed = () => {
    let lost = 0;
    for (const n of asked.splice(0)) {
      const line = receive();
      if (line === null) process.exit(0);
      lost += n - JSON.parse(line).agreed;
    }
    return lost;
  };
  const LOST = "this copy of the server doesn't lead any more";
  const notes = []; // {"sent"}'s, not sent yet
  let gone = false; // has Go been told that it has ended?
  const stop = () => {
    program?.stop();
    program = null;
    gone = false;
  };

  const spent = { program: 0, journal: 0 }; // in this call so far, with TIMES
  let began = 0; // ... when it began
  /** Is all that the program was given on disk, if it has a journal? If it can't be, it has ended: Go is told. */
  function settled() {
    const from = TIMES ? performance.now() : 0;
    const ok = !program || program.settle();
    if (TIMES) spent.journal += performance.now() - from;
    if (ok) {
      for (const record of notes.splice(0)) send({ sent: record });
      return true;
    }
    notes.length = 0;
    if (!program.lost() && !gone) {
      gone = true;
      send({ gone: program.how() });
    }
    return false;
  }
  function settle() {
    if (!settled()) throw new Error(unsettled());
  }
  const unsettled = () => (program.lost() ? LOST : "the program has ended: its journal can't be written");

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
        settle();
        appendFileSync(arg.slice(0, nl), arg.slice(nl + 1));
        return "";
      }
      case "spawn": {
        if (!workerData.together) return ask(q, arg);
        if (program) throw new Error("spawn: the program is already running");
        const [node, run, ...cli] = arg.split("\n");
        program = node === "node" && realpathSync(run) === RUN ? start(cli, values, module, workerData.copy ? agreed : null) : null;
        if (!program) throw new Error("the program can't be served: it is a release that was compiled before December 25, 2026. Start the server with another program, or a newer version of this one");
        return "called";
      }
      case "agree": {
        const lines = arg.split("\n");
        asked.push(lines.length);
        send({ agree: lines });
        return "";
      }
      case "told": {
        const nl = arg.indexOf("\n");
        if (program?.lost()) return ""; // (it may be of what doesn't count)
        settle();
        send({ told: arg.slice(nl + 1), lines: parseInt(arg), more: arg[nl - 1] === "+" });
        return "";
      }
      case "sent":
        notes.push(arg);
        return "";
      case "early": {
        settle();
        const times = TIMES ? `,"times":[${ms(performance.now() - began)},${ms(spent.program)},${ms(spent.journal)}]` : "";
        sendLine(`{"early":${arg}${times}}`);
        return "";
      }
      case "converse": {
        if (!program) return ask(q, arg);
        const nl = arg.indexOf("\n");
        const from = TIMES ? performance.now() : 0;
        const said = program.converse(nl < 0 ? arg : arg.slice(0, nl), nl < 0 ? "" : arg.slice(nl + 1));
        if (TIMES) spent.program += performance.now() - from;
        if (program.how() !== null && !gone) {
          gone = true;
          send({ gone: program.how() });
        }
        return said;
      }
      default:
        return ask(q, arg);
    }
  }

  /** Go's answer to question q. */
  function ask(q, arg) {
    settle();
    send({ ask: q, arg });
    const line = receive();
    if (line === null) process.exit(0);
    const a = JSON.parse(line);
    if (a.error !== undefined) throw new Error(a.error);
    return a.answer;
  }

  let module;
  try {
    module = loadModule(compileServe());
  } catch (e) {
    send({ error: `serve.ray: ${e.message}` });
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
      else if (p === HOST + "later") later = text(data);
      else if (p.startsWith(HOST)) {
        const q = p.slice(HOST.length);
        const a = answer(q, text(data));
        answers.set(q, utf8.encode(a === null ? "-" : "+" + a));
      } else {
        settle();
        // (whole, or not at all: another server of the same program may be
        // about to run it)
        const tmp = `${p}.tmp${process.pid}`;
        writeFileSync(tmp, data);
        renameSync(tmp, p);
      }
    },
    stdout: (b) => {
      settle();
      send({ print: text(b) });
    },
    stderr: (t) => (err += t),
    entry: (c) => (call = c),
    values,
  });
  if (status !== 0 || !call) {
    send({ error: err || `serve.ray's top level failed (exit status ${status})` });
    return;
  }
  send({ ready: true });
  // (a call and its result go through as text: parsed here, 10.0 would
  // become 10, and an int over 2^53 another)
  const run = (c) => {
    request = utf8.encode(c);
    err = "";
    try {
      return call();
    } catch (e) {
      err += `${e.stack || e}\n`;
      return 3;
    }
  };
  for (let c; (c = receive()) !== null; ) {
    if (c === '{"stop":true}') {
      stop();
      send({ stopped: true });
      continue;
    }
    response = body = null;
    began = TIMES ? performance.now() : 0;
    spent.program = spent.journal = 0;
    const st = run(c);
    if (!settled()) send({ error: unsettled() });
    else if (st !== 0 || response === null) send({ error: err.trim() || `serve.ray failed (exit status ${st})` });
    else {
      const times = TIMES ? `,"times":[${ms(performance.now() - began)},${ms(spent.program)},${ms(spent.journal)}]` : "";
      sendLine(`{"value":${text(response)},"body":"${Buffer.from(body ?? []).toString("base64")}"${later === "telling" ? ',"telling":true' : ""}${times}}`);
    }
    if (later !== null) {
      const telling = later === "telling";
      later = null;
      if (run("!") !== 0) writeSync(2, `raisinserve: ${err.trim()}\n`);
      settled();
      if (telling) send({ done: true });
    }
  }
  stop();
}

if (isMainThread) {
  const w = new Worker(new URL(import.meta.url), {
    workerData: { role: "serve", together: process.argv.includes("--together"), copy: process.argv.includes("--copy") },
    resourceLimits: { stackSizeMb: 256 },
  });
  w.on("error", (e) => {
    writeSync(2, `serve_node: ${e.stack || e}\n`);
    process.exitCode = 3;
  });
} else {
  serve();
}
