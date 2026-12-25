// system.mjs — the host of the parts of raisin that are raisin programs
// (NOTES.md, "Host code in raisin"): it runs one (Raisin), and answers what
// it asks to run compiled programs (Programs). It uses no Node-only API, so
// a browser runs it too.
import { hostLines } from "./changes.mjs";
import { loadModule, runModule } from "./wasmhost.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HOST = "/%host/";
const FILES = HOST + "file/";

const concat = (chunks) => {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
};

/**
 * A raisin program whose functions are called by name (system/host.ray's
 * entry). module: its WebAssembly.Module, compiled with --test (wasmcache.mjs's
 * compileSystem). answer(question, arg): the answer to a question of its,
 * text or null. files: what answers system/files.ray (diskfiles.mjs), if it
 * may change files so. readFile, writeFile: as runModule's.
 */
export class Raisin {
  constructor(module, { answer = () => null, files = null, readFile, writeFile } = {}) {
    const read = readFile ?? globalThis.process?.getBuiltinModule?.("node:fs").readFileSync;
    const write = writeFile ?? globalThis.process?.getBuiltinModule?.("node:fs").writeFileSync;
    const answers = new Map(); // question -> answer (bytes), until read
    this.err = "";
    const status = runModule(module, {
      readFile: (p) => {
        if (p === HOST + "request") return this.request;
        if (!p.startsWith(HOST)) return read(p);
        const a = answers.get(p);
        if (a === undefined) throw new Error(`no answer to ${p}`);
        answers.delete(p);
        return a;
      },
      writeFile: (p, data) => {
        if (p === HOST + "response") this.response = data;
        else if (p === HOST + "body") return;
        else if (files && p.startsWith(FILES)) answers.set(p, files.answer(p.slice(FILES.length), data));
        else if (p.startsWith(HOST)) {
          const a = answer(p.slice(HOST.length), decoder.decode(data));
          answers.set(p, encoder.encode(a === null ? "-" : "+" + a));
        } else write(p, data);
      },
      stderr: (t) => (this.err += t),
      entry: (call) => (this.enter = call),
    });
    if (status !== 0 || !this.enter) throw new Error(this.err || `the program's top level failed (exit status ${status})`);
  }

  /** functions[fn](state, ...args)'s value. Throws an Error with its traceback if it fails. */
  call(fn, ...args) {
    return this.ask(fn, JSON.stringify({ fn, args }));
  }

  /** The same of two texts, which may be long: much faster to read. one has no tab. */
  tell(fn, one, two) {
    return this.ask(fn, `!${fn}\t${one}\t${two}`);
  }

  ask(fn, request) {
    this.request = encoder.encode(request);
    this.response = null;
    this.err = "";
    const status = this.enter();
    if (status !== 0 || this.response === null) throw new Error(this.err.trim() || `${fn} failed (exit status ${status})`);
    return JSON.parse(decoder.decode(this.response));
  }
}

/**
 * A raisin program with reactive variables, given one event at a time.
 * make(lines): called with what each changed (lines of the change feed) before
 * event() returns it; it has the files be so (system/make.ray).
 */
export class Reactive {
  constructor(module, { make = () => {}, readFile } = {}) {
    Object.assign(this, { make, err: "", lines: [], due: null, failed: "" });
    const status = runModule(module, {
      readFile,
      host: hostLines((line) => this.lines.push(line)),
      stderr: (t) => (this.err += t),
      readLine: (before) => {
        const line = before === 0 ? this.due : null;
        if (line !== null) this.due = null;
        return line && encoder.encode(line);
      },
      keep: (call) => (this.enter = call),
    });
    if (status !== 0 || !this.enter) throw new Error(this.err || `the program's top level failed (exit status ${status})`);
    this.event("\0changes");
  }

  /** What the event, a line of source text, changed. Throws an Error if it was
   *  refused, or if make fails: then the program is ahead of the disk, and
   *  takes no more. */
  event(line) {
    if (this.failed) throw new Error(this.failed);
    this.lines = [];
    this.err = "";
    this.due = line;
    const status = this.enter();
    if (status !== 0 || this.err) throw new Error(this.err.trim() || `the program failed (exit status ${status})`);
    try {
      this.make(this.lines);
    } catch (e) {
      this.failed = e.message;
      throw e;
    }
    return this.lines;
  }
}

/**
 * The compiled programs that a raisin program runs (system/programs.ray).
 * named(name): the WebAssembly.Module that it calls so, or null if there is
 * none (then the name is the path of its Wasm). readFile, writeFile: the
 * programs' file access, as runModule's (default: Node's).
 */
export class Programs {
  constructor({ named = () => null, readFile, writeFile } = {}) {
    Object.assign(this, { named, readFile, writeFile });
    this.read = readFile ?? globalThis.process?.getBuiltinModule?.("node:fs").readFileSync;
    this.live = new Map(); // id -> program
    this.lastId = 0;
  }

  /** The answer to a question of system/programs.ray's, or undefined if q isn't one. */
  answer(q, arg) {
    if (q === "run") return JSON.stringify(this.run(JSON.parse(arg)));
    if (q === "start") return JSON.stringify(this.start(JSON.parse(arg)));
    if (q === "send") {
      const { id, lines } = JSON.parse(arg);
      return JSON.stringify(this.give(id, this.live.get(id), lines));
    }
    if (q === "stop") {
      this.live.delete(Number(arg));
      return "";
    }
    return undefined;
  }

  run({ program, args, files, optional }) {
    let module;
    try {
      module = this.named(program);
    } catch (e) {
      return { status: -1, out: "", err: e.message };
    }
    if (!module) return { status: -1, out: "", err: "" };
    const out = [];
    let err = "";
    const status = runModule(module, {
      progArgs: args,
      stdout: (b) => out.push(b),
      stderr: (t) => (err += t),
      readFile: (p) => {
        if (Object.hasOwn(files, p)) return encoder.encode(files[p]);
        try {
          return this.read(p);
        } catch (e) {
          if (optional.some((end) => p.endsWith(end))) return new Uint8Array(0);
          throw e;
        }
      },
      writeFile: this.writeFile,
    });
    return { status, out: decoder.decode(concat(out)), err };
  }

  start({ program, lines }) {
    const p = { lines, events: [], err: "", call: null };
    const note = (kind, data) => {
      const last = p.events.at(-1);
      if (last?.[0] === kind && data) last[1].push(data);
      else p.events.push([kind, data ? [data] : []]);
    };
    const module = this.named(program) ?? loadModule(this.read(program));
    const status = runModule(module, {
      stdout: (b) => note("out", b),
      host: (t) => note("host", encoder.encode(t)),
      stderr: (t) => (p.err += t),
      readFile: this.readFile,
      writeFile: this.writeFile,
      readLine: (before) => {
        if (!p.lines.length || (before !== 0 && p.lines[0][1] >= before)) return note("none"), null;
        note("line");
        return encoder.encode(p.lines.shift()[0]);
      },
      keep: (call) => (p.call = call),
    });
    if (status !== 0 || !p.call) return this.did(0, p, status);
    this.live.set(++this.lastId, p);
    return this.give(this.lastId, p, p.lines);
  }

  give(id, p, lines) {
    p.lines = lines;
    const status = p.call();
    if (status !== 0) this.live.delete(id);
    return this.did(status === 0 ? id : 0, p, status);
  }

  // What p has done since the last time.
  did(id, p, status) {
    const r = { id, status, err: p.err, events: p.events.map(([kind, data]) => [kind, decoder.decode(concat(data))]) };
    p.events = [];
    p.err = "";
    return r;
  }
}
