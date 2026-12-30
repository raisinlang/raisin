// system.mjs — the host of the parts of raisin that are raisin programs
// (NOTES.md, "Host code in raisin"): it runs one (Raisin), and answers what
// it asks to run compiled programs (Programs). It uses no Node-only API, so
// a browser runs it too.
import { loadModule, runModule } from "./wasmhost.mjs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const HOST = "/%host/";
const FILES = HOST + "file/";
const NAMES = HOST + "names";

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

  /** The same of two texts, which may be long: much faster to read. one has no
   *  tab; two may be bytes. */
  tell(fn, one, two) {
    const head = `!${fn}\t${one}\t`;
    return this.ask(fn, typeof two === "string" ? head + two : concat([encoder.encode(head), two]));
  }

  ask(fn, request) {
    this.request = typeof request === "string" ? encoder.encode(request) : request;
    this.response = null;
    this.err = "";
    const status = this.enter();
    if (status !== 0 || this.response === null) throw new Error(this.err.trim() || `${fn} failed (exit status ${status})`);
    return JSON.parse(decoder.decode(this.response));
  }
}

/**
 * The compiled programs that a raisin program runs (system/programs.ray).
 * named(name): the WebAssembly.Module that it calls so, or null if there is
 * none (then the name is the path of its Wasm). readFile, writeFile: the
 * programs' file access, as runModule's (default: Node's). base: the module
 * that "compiler" is to compile programs against, and that those are then
 * run with (compiler/link.ray), or null.
 */
export class Programs {
  constructor({ named = () => null, readFile, writeFile, base = null } = {}) {
    Object.assign(this, { named, readFile, writeFile });
    this.bases = new Map(); // what the compiler wrote -> the base that it needs, or null
    this.useBase(base);
    this.read = readFile ?? globalThis.process?.getBuiltinModule?.("node:fs").readFileSync;
    this.live = new Map(); // id -> program
    this.lastId = 0;
  }

  /** Compile programs against base from now on. */
  useBase(base) {
    this.base = base;
    this.names = base && new Uint8Array(WebAssembly.Module.customSections(base, "raisin.names")[0]);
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
      progArgs: this.base && program === "compiler" ? [`--base=${NAMES}`, ...args] : args,
      stdout: (b) => out.push(b),
      stderr: (t) => (err += t),
      readFile: (p) => {
        if (p === NAMES) return this.names;
        if (Object.hasOwn(files, p)) return encoder.encode(files[p]);
        try {
          return this.read(p);
        } catch (e) {
          if (optional.some((end) => p.endsWith(end))) return new Uint8Array(0);
          throw e;
        }
      },
      writeFile: program !== "compiler" ? this.writeFile : (p, data) => {
        this.bases.set(p, this.base);
        return (this.writeFile ?? globalThis.process.getBuiltinModule("node:fs").writeFileSync)(p, data);
      },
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
    const own = this.named(program);
    const status = runModule(own ?? loadModule(this.read(program)), {
      base: own ? null : this.bases.get(program) ?? null,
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
