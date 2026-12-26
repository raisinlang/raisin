// disk.mjs — a pretend disk that answers system/files.ray's questions in
// place of host/diskfiles.mjs, and whose power can be cut: then what wasn't
// synced is there, or not, or in part. (What is on it: files by number, and
// for each path the number of the file, or DIR.)
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";

const DIR = -1;
const dirOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) || "/" : ".");
const inside = (path, dir) => path.startsWith(dir + "/");

export class PowerCut extends Error {}

export class Disk {
  /** files: path -> text, all on disk. */
  constructor(files = {}) {
    this.at = new Map([[".", DIR]]); // path -> file, as programs see it
    this.files = new Map(); // file -> {now, synced}: its bytes
    this.last = 0;
    this.pending = []; // what was done to directories, and isn't on disk yet: {dirs, paths, redo(at)}
    this.asked = 0;
    this.cutAt = Infinity; // the question at which the power goes
    this.failAt = Infinity; // ... or that fails, for lack of space, say
    this.off = false;
    this.logs = new Map();
    for (const [path, text] of Object.entries(files)) {
      for (let d = dirOf(path); !this.at.has(d); d = dirOf(d)) this.at.set(d, DIR);
      const data = Buffer.from(text);
      this.files.set(++this.last, { now: data, synced: data });
      this.at.set(path, this.last);
    }
    this.durable = new Map(this.at);
  }

  /** What is there: path -> text (of a directory: null). */
  tree() {
    return Object.fromEntries([...this.at].filter(([p]) => p !== ".").sort(([a], [b]) => (a < b ? -1 : 1)).map(([p, f]) => [p, f === DIR ? null : this.files.get(f).now.toString()]));
  }

  /** Its files: path -> bytes. */
  contents() {
    return Object.fromEntries([...this.at].filter(([, f]) => f !== DIR).map(([p, f]) => [p, this.files.get(f).now]));
  }

  /** The disk as the next start finds it. random(n): a whole number below n. */
  afterCut(random) {
    const next = new Disk();
    const at = new Map(this.durable);
    const lost = [];
    for (const op of this.pending) {
      // (one that builds on another that was lost is lost, too)
      if (random(2) === 0 || lost.some((l) => l.paths.some((p) => op.paths.some((q) => p === q || inside(p, q) || inside(q, p))))) lost.push(op);
      else op.redo(at);
    }
    // (what is in a directory that isn't there can't be found)
    for (const p of [...at.keys()].sort((a, b) => a.length - b.length)) if (at.get(dirOf(p)) !== DIR) at.delete(p);
    for (const [f, { now, synced }] of this.files) {
      let data = synced;
      if (!now.equals(synced)) {
        const how = random(3);
        const same = now.length >= synced.length && now.subarray(0, synced.length).equals(synced) ? synced.length : 0;
        if (how === 1) data = now;
        else if (how === 2) data = now.subarray(0, same + random(now.length - same + 1));
      }
      next.files.set(f, { now: data, synced: data });
    }
    next.last = this.last;
    next.at = at;
    next.durable = new Map(at);
    return next;
  }

  /** The disk goes on: only the program was stopped, not the power. */
  afterKill() {
    this.asked = 0;
    this.cutAt = this.failAt = Infinity;
    this.off = false;
    this.logs.clear();
    return this;
  }

  answer(q, request) {
    if (this.off) throw new PowerCut("the power is off");
    this.asked++;
    if (this.asked >= this.cutAt) {
      this.off = true;
      throw new PowerCut("the power went");
    }
    const nl = request.indexOf(10);
    try {
      if (this.asked === this.failAt) throw new Error("no space left on the pretend disk");
      const said = this[`_${q}`](JSON.parse(Buffer.from(request.subarray(0, nl)).toString()), Buffer.from(request.subarray(nl + 1)));
      if (said === null) return Buffer.from("-");
      return Buffer.concat([Buffer.from("+"), Buffer.from(said ?? "")]);
    } catch (e) {
      return Buffer.from(`!${e.message}`);
    }
  }

  file(path) {
    const f = this.at.get(path);
    return f === undefined || f === DIR ? null : this.files.get(f);
  }

  did(paths, redo) {
    redo(this.at);
    this.pending.push({ dirs: new Set(paths.map(dirOf)), paths, redo });
  }

  made(path) {
    if (this.at.get(dirOf(path)) !== DIR) throw new Error(`${path}: no such directory`);
    const f = ++this.last;
    this.files.set(f, { now: Buffer.alloc(0), synced: Buffer.alloc(0) });
    this.did([path], (at) => at.set(path, f));
    return this.files.get(f);
  }

  _read({ path, start = 0, end = Infinity }) {
    return this.file(path)?.now.subarray(start, end) ?? null;
  }
  _info({ path }) {
    const f = this.at.get(path);
    return f === undefined ? null : f === DIR ? "dir 0 0 0" : `file ${this.files.get(f).now.length} 0 ${f}`;
  }
  _names({ path }) {
    if (this.at.get(path) !== DIR) return null;
    return [...this.at.keys()].filter((p) => p !== path && dirOf(p) === path).map((p) => p.slice(p.lastIndexOf("/") + 1)).join("\0");
  }
  _whole({ path }) {
    const f = this.file(path);
    return f && String(f.now.lastIndexOf(10) + 1);
  }
  _hash({ path, start, end }) {
    const f = this.file(path);
    return f && f.now.length >= end ? createHash("sha256").update(f.now.subarray(start, end)).digest("hex") : null;
  }
  _write({ path }, data) {
    const f = this.file(path) ?? this.made(path);
    f.now = f.synced = data;
  }
  _copy({ parts, to }) {
    if (parts.some(([path]) => !this.file(path))) return null;
    this._write({ path: to }, Buffer.concat(parts.map(([path, n]) => this.file(path).now.subarray(0, n < 0 ? Infinity : n))));
    return "";
  }
  _move({ path, to }) {
    const f = this.at.get(path);
    if (f === undefined || this.at.get(dirOf(to)) !== DIR) throw new Error(`${path} -> ${to}: no such file or directory`);
    if (f === DIR ? this.at.has(to) : this.at.get(to) === DIR) throw new Error(`${to}: is there`);
    this.did([path, to], (at) => {
      for (const [p, g] of [...at]) {
        if (p !== path && !inside(p, path)) continue;
        at.delete(p);
        at.set(to + p.slice(path.length), g);
      }
    });
  }
  _remove({ path }) {
    if (!this.at.has(path)) throw new Error(`${path}: no such file`);
    // (each by itself: the power may go in between)
    for (const p of [...this.at.keys()].filter((p) => p === path || inside(p, path)).sort((a, b) => b.length - a.length)) this.did([p], (at) => [...at.keys()].forEach((q) => (q === p || inside(q, p)) && at.delete(q)));
  }
  _make_dir({ path }) {
    if (this.at.has(path) || this.at.get(dirOf(path)) !== DIR) throw new Error(`${path}: can't be made`);
    this.did([path], (at) => at.set(path, DIR));
  }
  _sync_dir({ path }) {
    if (this.at.get(path) !== DIR) throw new Error(`${path}: no such directory`);
    // what was done there is on disk, and so is what it builds on
    const done = new Set();
    for (const [i, op] of this.pending.entries()) {
      op.dirs.delete(path);
      if (op.dirs.size === 0) done.add(i);
    }
    this.pending = this.pending.filter((op, i) => {
      if (!done.has(i)) return true;
      op.redo(this.durable);
      return false;
    });
  }
  _pack({ path, start = 0, end = 0, to }, given) {
    const f = path === undefined ? { now: given } : this.file(path);
    if (!f) return null;
    const data = path === undefined ? given : f.now.subarray(start, end < 0 ? Infinity : end);
    const key = createHash("sha256").update(data).digest("hex");
    if (!this.at.has(`${dirOf(to)}/${key}.gz`)) this._write({ path: to }, gzipSync(data));
    return `${key} ${data.toString("latin1").split("\n").length - 1}`;
  }
  _unpack({ dir, keys, end = Infinity, to }) {
    const all = Buffer.concat(keys.map((key) => {
      const f = this.file(`${dir}/${key}.gz`);
      if (!f) throw new Error(`the backup is damaged: ${key} isn't there`);
      let data = null;
      try {
        data = gunzipSync(f.now);
      } catch {}
      if (!data || createHash("sha256").update(data).digest("hex") !== key) throw new Error(`the backup is damaged: ${key}`);
      return data;
    })).subarray(0, end);
    if (to === undefined) return all;
    this._write({ path: to }, all);
    return "";
  }
  _given({ key, to }, head) {
    this._write({ path: to }, Buffer.concat([head, Buffer.from(this.given[key])]));
  }
  _make({ path }, data) {
    if (this.at.has(path)) return null;
    this.made(path).now = data;
    return "";
  }
  _take({ path, to }) {
    if (!this.at.has(path)) return null;
    this._move({ path, to });
    return "";
  }
  _process() {
    return `here ${this.process ?? 1} 0`;
  }
  _runs({ process }) {
    return process === this._process() ? "" : null;
  }
  _writable() {
    return "";
  }
  _now() {
    return "1000000";
  }
  _wait() {}
  _local_time({ second }) {
    return `second ${second}`;
  }
  _second_of({ text }) {
    return String(Date.parse(text) / 1000);
  }
  _open({ path }) {
    if (!this.file(path)) this.made(path);
    this.logs.set(String(++this.last), this.file(path));
    return String(this.last);
  }
  _add({ id, at }, data) {
    const f = this.logs.get(id);
    f.now = Buffer.concat([f.now.subarray(0, at), data]);
  }
  _add_begin_sync(about, data) {
    this._add(about, data);
  }
  _begin_sync() {}
  _sync({ id }) {
    const f = this.logs.get(id);
    f.synced = f.now;
  }
  _cut({ id, size }) {
    const f = this.logs.get(id);
    if (f.now.length > size) f.now = f.synced = f.now.subarray(0, size);
  }
  _close({ id }) {
    this.logs.delete(id);
  }
}
