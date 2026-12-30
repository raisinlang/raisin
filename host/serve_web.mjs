// serve_web.mjs — bin/raisin serve's web platform, in a browser (NOTES.md,
// "Serving in a browser"): serve/serve.ray, compiled to Wasm (serve/main.ray,
// tools/wasmcache.mjs's compileServe; web/build.mjs), answers requests that a
// service worker (web/serve_sw.js) hands it, and the reactive program runs
// here too, compiled by the compiler's Wasm. Nothing in it needs a server,
// nor Node: tests/serve_web.mjs runs it in Node all the same.
//
// What host/zig/serve.zig gives serve.ray, this gives it through the
// files of the module (serve/host.ray's /%host/ questions):
//
// - Files: a Map of absolute paths to bytes (the program, its templates,
//   serve/admin.css and admin.js), which the program's copy is written to.
//   Files under the data directory (config.journal's: the admin's history)
//   are kept in the store.
// - The program: raisin reads its standard input from a pipe,
//   waiting for each line; here a program can't wait (no thread to block
//   in, without SharedArrayBuffer), so it is called when there are lines
//   (wasmhost.mjs's opts.keep), and lives on in between. `.echo TEXT` and
//   `.ask` lines are raisin's. After each time its state ("\0dump",
//   compiler/ext/reactive.ray) is kept in the store, so the data outlasts
//   the page: it is the journal, as one snapshot, which a program that
//   starts is given ("\0restore <state>").
// - The program is compiled (and type checked, as raisin does, with the
//   templates' forms) when it is started, and the Wasm kept in the store
//   for as long as the files it was compiled from are the same.
// - Cookies: a service worker's answers can't set any (browsers drop
//   their Set-Cookie headers), so the cookies serve.ray sets are kept
//   here, in a jar of its own (in the store, so a session outlasts the
//   page), and sent with each request, as a browser would.
// - Password hashes and cookie signatures (host/zig/auth.zig's): PBKDF2
//   and HMAC with SHA-256, here in JavaScript, since the browser's
//   (crypto.subtle) answer only asynchronously, and serve.ray asks in the
//   middle of a request. The secret key is in the store.
import { changes, hostLines } from "./changes.mjs";
import { Values, against, loadModule, namesOf, runModule } from "./wasmhost.mjs";

const utf8 = new TextEncoder();
const text = (bytes) => new TextDecoder().decode(bytes);
const HOST = "/%host/";

// ---- SHA-256, HMAC, PBKDF2 (synchronous)

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01,
  0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc,
  0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
  0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** SHA-256 of bytes (a Uint8Array): 32 bytes. */
export function sha256(bytes) {
  const n = bytes.length;
  const padded = new Uint8Array(((n + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[n] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, Math.floor(n / 0x20000000));
  dv.setUint32(padded.length - 4, (n << 3) >>> 0);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  for (let at = 0; at < padded.length; at += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(at + 4 * i);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15], b = w[i - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (hh + S1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (S0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) ov.setUint32(4 * i, h[i]);
  return out;
}

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

/** HMAC-SHA256 of message with key (Uint8Arrays). */
export function hmac(key, message) {
  if (key.length > 64) key = sha256(key);
  const k = new Uint8Array(64);
  k.set(key);
  const inner = k.map((b) => b ^ 0x36);
  const outer = k.map((b) => b ^ 0x5c);
  return sha256(concat(outer, sha256(concat(inner, message))));
}

/** PBKDF2-HMAC-SHA256 of password and salt: 32 bytes. */
export function pbkdf2(password, salt, iterations) {
  let u = hmac(password, concat(salt, new Uint8Array([0, 0, 0, 1])));
  const out = u.slice();
  for (let i = 1; i < iterations; i++) {
    u = hmac(password, u);
    for (let j = 0; j < 32; j++) out[j] ^= u[j];
  }
  return out;
}

// base64url without padding (Go's base64.RawURLEncoding)
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function b64encode(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    s += B64[n >> 18] + B64[(n >> 12) & 63];
    if (i + 1 < bytes.length) s += B64[(n >> 6) & 63];
    if (i + 2 < bytes.length) s += B64[n & 63];
  }
  return s;
}
function b64decode(s) {
  if (/[^A-Za-z0-9_-]/.test(s) || s.length % 4 === 1) return null;
  const out = [];
  for (let i = 0; i < s.length; i += 4) {
    const c = [...s.slice(i, i + 4)].map((ch) => B64.indexOf(ch));
    const n = (c[0] << 18) | (c[1] << 12) | ((c[2] ?? 0) << 6) | (c[3] ?? 0);
    out.push(n >> 16);
    if (c.length > 2) out.push((n >> 8) & 255);
    if (c.length > 3) out.push(n & 255);
  }
  return new Uint8Array(out);
}
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const random = (n) => crypto.getRandomValues(new Uint8Array(n));
const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

export const PBKDF2_ITERATIONS = 200000; // (host/zig/auth.zig's)

// ---- the path a site is served under

/**
 * The site's paths are its own (`/`, `/pick_time?...`: a site of
 * bin/raisin serve's is at the root of its host); under base (a path, no
 * "/" at its end), a page's root-relative links, its forms' actions and a
 * redirect's Location get base in front.
 */
export function rebase(body, base) {
  if (!base) return body;
  return body.replace(/(\s(?:href|src|action|formaction)=)(["'])\/(?!\/)/gi, `$1$2${base}/`)
    .replace(/(url\(\s*["']?)\/(?!\/)/gi, `$1${base}/`);
}

// ---- the cookies serve.ray sets

function parseSetCookie(line, now) {
  const [pair, ...attrs] = line.split(";").map((s) => s.trim());
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  const cookie = { name: pair.slice(0, eq), value: pair.slice(eq + 1), expires: null };
  for (const a of attrs) {
    const [k, v = ""] = a.split("=");
    if (k.toLowerCase() === "max-age") cookie.expires = now + Number(v) * 1000;
    else if (k.toLowerCase() === "expires" && cookie.expires === null) cookie.expires = Date.parse(v);
  }
  return cookie;
}

// ---- the server

/**
 * serve/serve.ray, run in a browser.
 *   serve     the WebAssembly.Module of serve/main.ray (web/build.mjs:
 *             serve.wasm)
 *   compiler  the compiler's Module (compiler.wasm)
 *   base      the Module that it compiles the program against (base.wasm)
 *   checker   the type checker's Module (typecheck.wasm), or null: no check
 *   files     Map: absolute path -> Uint8Array (the program, its
 *             templates, /raisin/serve/admin.css and admin.js)
 *   store     {get(key), set(key, value)}: what is kept between visits,
 *             synchronously (web/serve_sw.js keeps it in IndexedDB)
 *   log(text) what serve.ray and the program print (bin/raisin serve's
 *             standard output and error)
 *   now()     milliseconds since 1970 (default Date.now)
 */
export class WebServer {
  constructor({ serve, compiler, base, checker = null, files, store, log = () => {}, now = () => Date.now() }) {
    Object.assign(this, { compiler, base, checker, files, store, log, now });
    this.serveModule = serve;
    this.values = new Values(); // that the program gives serve.ray
    this.answers = new Map(); // question -> answer (bytes), until read
    this.request = null; // the JSON of the request being answered
    this.response = null;
    this.body = null;
    this.call = null; // serve.ray's entry (host.ray's entry())
    this.dataDir = null;
    this.program = null; // the program being run (spawn, begin)
    let secret = store.get("secret");
    if (!secret) store.set("secret", (secret = hex(random(32))));
    this.key = Uint8Array.from(secret.match(/../g), (h) => parseInt(h, 16));
  }

  /**
   * Start the program, as host/zig/serve.zig does: config as serve.zig's
   * (program, templates, journal: the data directory's file, id), but run,
   * the command that would run the program (its path says where raisin is). Throws an Error with
   * what went wrong (a type error, the program's failure).
   */
  start({ program, templates = program.slice(0, program.lastIndexOf("/")), journal, flags = [] }) {
    this.dataDir = journal.slice(0, journal.lastIndexOf("/") + 1);
    for (const [k, v] of this.store.entries?.() ?? []) {
      if (k.startsWith("file:")) this.files.set(k.slice(5), utf8.encode(v));
    }
    let out = "";
    const status = runModule(this.serveModule, {
      readFile: (p) => this.readFile(p),
      writeFile: (p, d) => this.writeFile(p, d),
      stdout: (b) => this.log(text(b)),
      stderr: (t) => {
        out += t;
        this.log(t); // (enter() collects it, for its error)
      },
      entry: (call) => (this.call = call),
      values: this.values,
    });
    if (status !== 0 || !this.call) throw new Error(out || `serve.ray's top level failed (exit status ${status})`);
    const config = {
      extra: [], id: Date.now().toString(16), program, templates, journal,
      run: ["raisin", "/raisin/host/serve_web.mjs", ...flags, `--journal=${journal}`, `--forms=${templates}`],
    };
    this.enter("start", config);
  }

  /** serve/main.ray's function fn(args...): {value, body}. */
  enter(fn, ...args) {
    this.request = utf8.encode(JSON.stringify({ fn, args }));
    this.response = this.body = null;
    let err = "";
    const log = this.log;
    this.log = (t) => {
      err += t;
      log(t);
    };
    try {
      const status = this.call();
      if (status !== 0 || this.response === null) throw new Error(err.trim() || `serve.ray failed (exit status ${status})`);
    } finally {
      this.log = log;
    }
    return { value: JSON.parse(text(this.response)), body: this.body };
  }

  /**
   * Answer a request: {method, path, query: {name: value}, form: {name:
   * [values]}, referer, origin, host, scheme, json, accept}, as main.go
   * gives serve.ray (cookies come from the jar). Returns {status, headers,
   * body: Uint8Array, cookies}, headers without Set-Cookie: its lines are
   * cookies, and the jar took them. jar names the jar (default ""), or is
   * null for none (no cookies sent, none kept: curl without -b, for tests).
   */
  handle(req, { jar: jarName = "" } = {}) {
    const now = this.now();
    const key = jarName === null ? null : "cookies" + (jarName ? ":" + jarName : "");
    const jar = key === null ? [] : (this.store.get(key) ?? []).filter((c) => c.expires === null || c.expires > now);
    const form = {};
    const formAll = {};
    for (const [k, vs] of Object.entries(req.form ?? {})) {
      form[k] = vs[0];
      formAll[k] = vs;
    }
    const request = {
      method: req.method ?? "GET", path: req.path ?? "/", query: req.query ?? {}, referer: req.referer ?? "",
      host: req.host ?? "", scheme: req.scheme ?? "", form, form_all: formAll,
      time: new Date(now).toISOString().replace(/\.\d+Z$/, "Z"), origin: req.origin ?? "", json: req.json ?? "",
      accept: req.accept ?? "", cookies: Object.fromEntries(jar.map((c) => [c.name, c.value])),
    };
    this.enter("tick"); // (an alarm that came due since the last request)
    const { value, body } = this.enter("handle", request);
    const res = { ...value, body };
    const headers = {};
    const cookies = [];
    let changed = false;
    for (const [k, v] of Object.entries(res.headers)) {
      if (k.toLowerCase() !== "set-cookie") {
        headers[k] = v;
        continue;
      }
      for (const line of v.split("\n")) {
        cookies.push(line);
        const c = parseSetCookie(line, now);
        if (!c) continue;
        const i = jar.findIndex((x) => x.name === c.name);
        if (i >= 0) jar.splice(i, 1);
        if (c.value !== "" && (c.expires === null || c.expires > now)) jar.push(c);
        changed = true;
      }
    }
    if (key !== null && (changed || jar.length !== (this.store.get(key) ?? []).length)) this.store.set(key, jar);
    return { status: res.status, headers, body: res.body, cookies };
  }

  // ---- files, and the questions of host.ray

  readFile(path) {
    if (path === HOST + "request") return this.request;
    if (path.startsWith(HOST)) {
      const answer = this.answers.get(path.slice(HOST.length));
      if (answer === undefined) throw new Error(`no answer to ${path}`);
      this.answers.delete(path.slice(HOST.length));
      return answer;
    }
    const data = this.files.get(path);
    if (data === undefined) throw new Error(`${path}: no such file`);
    return data;
  }

  writeFile(path, data) {
    if (path === HOST + "response") this.response = data;
    else if (path === HOST + "body") this.body = data;
    else if (path.startsWith(HOST)) {
      const q = path.slice(HOST.length);
      const a = this.answer(q, text(data));
      this.answers.set(q, utf8.encode(a === null ? "-" : "+" + a));
    } else {
      this.files.set(path, data);
      if (this.dataDir && path.startsWith(this.dataDir)) this.store.set("file:" + path, text(data));
    }
  }

  answer(q, arg) {
    switch (q) {
      case "now":
        return String(this.now() / 1000);
      case "is_file":
        return this.files.has(arg) ? "1" : "0";
      case "list_dir": {
        const dir = arg.replace(/\/*$/, "/");
        const names = new Set();
        for (const p of this.files.keys()) if (p.startsWith(dir)) names.add(p.slice(dir.length).split("/")[0]);
        return names.size ? [...names].sort().join("\n") : null;
      }
      case "append_file": {
        const nl = arg.indexOf("\n");
        const path = arg.slice(0, nl);
        const old = this.files.get(path) ?? new Uint8Array(0);
        this.writeFile(path, concat(old, utf8.encode(arg.slice(nl + 1))));
        return "";
      }
      case "hash_password": {
        const salt = random(16);
        const key = pbkdf2(utf8.encode(arg), salt, PBKDF2_ITERATIONS);
        return `pbkdf2_sha256$${PBKDF2_ITERATIONS}$${b64encode(salt)}$${b64encode(key)}`;
      }
      case "check_password": {
        const nl = arg.indexOf("\n");
        const parts = arg.slice(0, nl).split("$");
        if (parts.length !== 4 || parts[0] !== "pbkdf2_sha256") return "0";
        const n = Number(parts[1]);
        const salt = b64decode(parts[2]);
        const want = b64decode(parts[3]);
        if (!Number.isInteger(n) || n < 1 || n > 10000000 || !salt || !want || want.length !== 32) return "0";
        return sameBytes(pbkdf2(utf8.encode(arg.slice(nl + 1)), salt, n), want) ? "1" : "0";
      }
      case "sign":
        return b64encode(utf8.encode(arg)) + "." + b64encode(hmac(this.key, utf8.encode(arg)));
      case "unsign": {
        const dot = arg.indexOf(".");
        const data = dot < 0 ? null : b64decode(arg.slice(0, dot));
        if (!data || arg.slice(dot + 1) !== b64encode(hmac(this.key, data))) return null;
        return text(data);
      }
      case "spawn":
        this.spawn(arg.split("\n"));
        return "";
      case "converse": {
        if (!this.program) throw new Error("converse: no program is running");
        const [until, ...lines] = arg.split("\n");
        this.program.pending.push(...lines);
        const out = [];
        for (let line; out.at(-1) !== until && (line = this.recv()) !== null; ) out.push(line);
        return out.length ? out.join("\n") : null;
      }
      default:
        throw new Error(`host.ray asked ${q}, which this host doesn't answer`);
    }
  }

  // ---- the program

  spawn(argv) {
    if (this.program) throw new Error("spawn: the program is already running");
    const file = argv[argv.length - 1];
    const flags = argv.filter((a) => a === "--globalreassign" || a === "--recursion" || a === "--starlarkcompat");
    const forms = argv.find((a) => a.startsWith("--forms="))?.slice("--forms=".length) ?? null;
    const module = against(loadModule(this.compile(file, flags, forms)), this.base);
    this.program = { module, pending: [], output: [], stopped: false, call: null, give: null, out: "", dump: null };
  }

  /** The program's Wasm: the store's, if compiled from these files, else compiled (and checked) now. */
  compile(file, flags, forms) {
    const formFiles = forms === null ? [] : [...this.files.keys()]
      .filter((p) => p.startsWith(forms + "/") && p.endsWith(".html") && !p.slice(forms.length + 1).includes("/")).sort();
    const id = (bytes) => hex(sha256(bytes)).slice(0, 16);
    const kept = this.store.get("wasm");
    const names = namesOf(this.base);
    const fresh = (deps) => deps.every(([p, h]) => this.files.has(p) && id(this.files.get(p)) === h);
    const compiled = [...flags, ...formFiles.map((f) => `--form=${f}`)];
    if (kept && kept.file === file && kept.base === id(names) && JSON.stringify(kept.flags) === JSON.stringify(compiled) && fresh(kept.deps)) return kept.bytes;
    // compiled by the compiler's Wasm, as tools/wasmcache.mjs does
    const deps = new Map();
    let out = null;
    let err = "";
    const status = runModule(this.compiler, {
      // (with its pages, which say what is no file that it writes: compiler/ext/files.ray)
      progArgs: ["--base=<names>", ...compiled, file, "<output>"],
      readFile: (p) => {
        if (p === "<names>") return names;
        const data = this.readFile(p);
        deps.set(p, id(data));
        return data;
      },
      writeFile: (p, data) => (out = data),
      stderr: (t) => (err += t),
    });
    if (status !== 0 || out === null) {
      const m = /Error in fail: fail: (.*)/.exec(err);
      throw new Error(m ? m[1] : err.trim() || `the compiler failed (exit status ${status})`);
    }
    // type checked, as bin/raisin does (host/zig/tools.zig)
    if (this.checker) {
      let printed = "";
      let cerr = "";
      const code = runModule(this.checker, {
        progArgs: ["--print", "--reactive_only", ...flags.filter((f) => f === "--starlarkcompat"),
          ...formFiles.map((f) => `--form=${f}`), "--start=*", file],
        stdout: (b) => (printed += text(b)),
        stderr: (t) => (cerr += t),
        readFile: (p) => {
          if (!this.files.has(p) && (p.endsWith(".ray_t") || p.endsWith(".star_t"))) return new Uint8Array(0);
          const data = this.readFile(p);
          deps.set(p, id(data));
          return data;
        },
        writeFile: () => {},
      });
      if (code !== 0) {
        const last = cerr.trimEnd().split("\n").pop() ?? "";
        const m = /^Error(?: in fail)?: (?:fail: )?(.*)$/.exec(last);
        throw new Error(`${printed}${m ? m[1].replace(/^typecheck: /, "") : cerr}\nnot run: it has type errors`);
      }
    }
    for (const f of formFiles) deps.set(f, id(this.files.get(f)));
    this.store.set("wasm", { file, flags: compiled, base: id(names), deps: [...deps], bytes: out });
    return out;
  }

  /** The program's next line of output (given the lines sent, if it has none), or null at its end. */
  recv() {
    const p = this.program;
    if (!p) throw new Error("recv: no program is running");
    if (p.output.length === 0 && !p.stopped && (p.pending.length > 0 || !p.call)) this.run();
    return p.output.length ? p.output.shift() : null;
  }

  /** Start the program, if it hasn't, and give it the lines sent since the last time (see the top). */
  run() {
    const p = this.program;
    p.out = "";
    if (p.output.length === 0) this.values.list = []; // (serve.ray has taken them)
    let status = p.call ? 0 : this.begin();
    if (status === 0) status = p.give(p.pending);
    p.pending = [];
    const out = p.out;
    for (const line of out.split("\n").slice(0, -1)) p.output.push(line);
    if (out && !out.endsWith("\n")) p.output.push(out.slice(out.lastIndexOf("\n") + 1));
    if (status === 0) {
      p.dump = "";
      status = p.give(["\0dump"]);
      if (p.dump.startsWith("snapshot ")) this.store.set("snapshot", p.dump.slice("snapshot ".length).replace(/\n$/, ""));
      else this.log(`the program's state couldn't be kept: ${p.dump}\n`);
      p.dump = null;
    }
    if (status !== 0) p.stopped = true; // (recv() says so, once it has read what it printed)
  }

  /** Run the program's top level, and give it its state, if one is kept; its exit status. */
  begin() {
    const p = this.program;
    let lines = []; // to give the program
    // (what it prints is kept as bin/raisin --changes writes it)
    const printed = changes((b) => (p.out += text(b)));
    const told = hostLines((line) => printed.line(line.startsWith("answer ") ? `%${line.slice("answer ".length)}` : line));
    let status = runModule(p.module, {
      stdout: printed.stdout,
      stderr: (t) => (p.out += t),
      host: (t) => {
        if (p.dump === null) told(t);
        else p.dump += t;
      },
      readFile: (path) => this.readFile(path),
      writeFile: (path, data) => this.writeFile(path, data),
      readLine: (before) => {
        while (before === 0 && lines.length > 0) {
          const line = lines.shift();
          if (line !== ".echo" && !line.startsWith(".echo ")) return utf8.encode(line.startsWith(".ask ") ? `\0ask ${line.slice(".ask ".length)}` : line);
          p.out += line.slice(6) + "\n"; // (as it is: not the program's own)
        }
        return null;
      },
      keep: (call) => (p.call = call),
      told: Values.shared(p.module, this.serveModule) ? this.values : null,
    });
    if (status === 0 && !p.call) status = 1; // (it has no reactive variables: it has ended)
    if (status !== 0) return status;
    p.give = (given) => {
      lines = [...given];
      return p.call();
    };
    const state = this.store.get("snapshot") ?? null;
    if (state && p.give(["\0restore " + state]) !== 0) {
      // the state no longer fits the program (it has changed): start over
      this.log(`${p.out}the program's data was left behind: it no longer fits the program\n`);
      this.store.set("snapshot", null);
      p.out = "";
      p.call = null;
      return this.begin();
    }
    return p.give(["\0changes"]);
  }
}
