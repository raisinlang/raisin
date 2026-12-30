// diskfiles.mjs — the answers to system/files.ray's questions, from the
// disk: each does one thing to the system, and decides nothing. (In Node.)
import { createHash } from "node:crypto";
import {
  accessSync, closeSync, constants, existsSync, fsyncSync, fstatSync, ftruncateSync, linkSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync,
  rmSync, statSync, writeFileSync, writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { contentsOf, runApart, sha256 } from "./apart.mjs";
import { Syncer } from "./syncer.mjs";
import { callable, loadModule, writeFiles } from "./wasmhost.mjs";

const encoder = new TextEncoder();
const BLOCK = 1 << 20;

/** f(the open file), or null if there is none at path. */
function opened(path, f) {
  let fd;
  try {
    fd = openSync(path, "r");
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return null;
    throw e;
  }
  try {
    return f(fd);
  } finally {
    closeSync(fd);
  }
}

/** Reads buf full from byte `at` on; fewer if the file ends. Returns how many. */
function fill(fd, buf, at) {
  let n = 0;
  for (let k; n < buf.length && (k = readSync(fd, buf, n, buf.length - n, at + n)) > 0; ) n += k;
  return n;
}

function writeAll(fd, data, at) {
  for (let off = 0; off < data.length; ) off += writeSync(fd, data, off, data.length - off, at + off);
}

function syncOf(path) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// When the process began, by which another with the same number is told from
// it ("" if the system doesn't say).
function startOf(pid) {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop().split(" ")[19];
  } catch {
    return "";
  }
}

/**
 * The disk, for a Raisin program (system.mjs's Raisin's files). named(name):
 * the module of one of raisin's own programs, for system/apart.ray. server:
 * {pause(), stop()}, of what runs a journal's program; print(text).
 */
export class DiskFiles {
  constructor(named = () => null) {
    this.named = named;
    this.server = null;
    this.print = () => {};
    this.logs = new Map(); // id -> {fd, syncer}
    this.last = 0;
    this.given = new Map(); // key -> contents that a program may have put in a file without seeing them
  }

  /** The answer to question q: "+" and bytes, "-", or "!" and why not. */
  answer(q, request) {
    const nl = request.indexOf(10);
    try {
      const said = this[`_${q}`](JSON.parse(Buffer.from(request.subarray(0, nl)).toString()), request.subarray(nl + 1));
      if (said === null) return encoder.encode("-");
      return Buffer.concat([encoder.encode("+"), typeof said === "string" ? encoder.encode(said) : said ?? new Uint8Array(0)]);
    } catch (e) {
      return encoder.encode(`!${e.message}`);
    }
  }

  _read({ path, start = 0, end = Infinity }) {
    return opened(path, (fd) => {
      const buf = Buffer.alloc(Math.max(0, Math.min(end, fstatSync(fd).size) - start));
      return buf.subarray(0, fill(fd, buf, start));
    });
  }

  _info({ path }) {
    const s = statSync(path, { throwIfNoEntry: false });
    return s ? `${s.isFile() ? "file" : s.isDirectory() ? "dir" : "other"} ${s.size} ${s.mtimeMs} ${s.ino}` : null;
  }

  _names({ path }) {
    try {
      return readdirSync(path).join("\0");
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  }

  _writable({ path }) {
    try {
      accessSync(path, constants.W_OK);
      return "";
    } catch (e) {
      if (["EACCES", "EPERM", "EROFS"].includes(e.code)) return null;
      throw e;
    }
  }

  _whole({ path }) {
    return opened(path, (fd) => {
      const { size } = fstatSync(fd);
      for (let step = 1 << 16; ; step *= 16) {
        const from = Math.max(0, size - step);
        const buf = Buffer.alloc(size - from);
        const nl = buf.subarray(0, fill(fd, buf, from)).lastIndexOf(10);
        if (nl >= 0 || from === 0) return String(from + nl + 1);
      }
    });
  }

  _hash({ path, start, end }) {
    return opened(path, (fd) => {
      const hash = createHash("sha256");
      const buf = Buffer.alloc(Math.min(BLOCK, Math.max(0, end - start)));
      for (let at = start; at < end; ) {
        const n = fill(fd, buf.subarray(0, Math.min(buf.length, end - at)), at);
        if (n === 0) return null;
        hash.update(buf.subarray(0, n));
        at += n;
      }
      return hash.digest("hex");
    });
  }

  _write({ path }, data) {
    const fd = openSync(path, "w");
    try {
      writeAll(fd, data, 0);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  _copy({ parts, to }) {
    const fd = openSync(to, "w");
    try {
      let at = 0;
      const buf = Buffer.alloc(BLOCK);
      for (const [path, most] of parts) {
        const copied = opened(path, (from) => {
          const size = most < 0 ? fstatSync(from).size : most;
          for (let n = 0; n < size; ) {
            const k = readSync(from, buf, 0, Math.min(BLOCK, size - n), n);
            if (k === 0) throw new Error(`${path} is shorter than it was`);
            writeAll(fd, buf.subarray(0, k), at);
            n += k;
            at += k;
          }
          return true;
        });
        if (!copied) return null;
      }
      fsyncSync(fd);
      return "";
    } finally {
      closeSync(fd);
    }
  }

  _move({ path, to }) {
    renameSync(path, to);
  }

  _remove({ path }) {
    rmSync(path, { recursive: true });
  }

  _make_dir({ path, private: own }) {
    mkdirSync(path, own ? 0o700 : 0o777);
  }

  _sync_dir({ path }) {
    try {
      syncOf(path);
    } catch (e) {
      if (!["EINVAL", "EISDIR", "EPERM", "EACCES", "EBADF"].includes(e.code)) throw e; // (not every system can)
    }
  }

  // DIR/<key>.gz: contents, by the hash that they have before they are compressed
  _pack({ path, start = 0, end = 0, to }, given) {
    const data = path === undefined ? given : opened(path, (fd) => {
      const buf = Buffer.alloc((end < 0 ? fstatSync(fd).size : end) - start);
      if (fill(fd, buf, start) < buf.length) throw new Error(`${path} is shorter than it was`);
      return buf;
    });
    if (data === null) return null;
    let lines = 0;
    for (let at = data.indexOf(10); at >= 0; at = data.indexOf(10, at + 1)) lines++;
    const key = createHash("sha256").update(data).digest("hex");
    if (!existsSync(join(dirname(to), `${key}.gz`))) this._write({ path: to }, gzipSync(data));
    return `${key} ${lines}`;
  }

  // The contents of all of keys, their first `end` bytes: the answer, or
  // written to the file `to`, and synced.
  _unpack({ dir, keys, end = Infinity, to }) {
    const fd = to === undefined ? -1 : openSync(to, "w", 0o666);
    const out = [];
    let at = 0;
    try {
      for (const key of keys) {
        if (at >= end) break;
        const path = join(dir, `${key}.gz`);
        let data;
        try {
          data = gunzipSync(readFileSync(path));
        } catch (e) {
          throw new Error(`the backup is damaged: ${path}: ${e.message}`);
        }
        if (createHash("sha256").update(data).digest("hex") !== key) throw new Error(`the backup is damaged: ${path} has other contents than it had`);
        data = data.subarray(0, end - at);
        if (fd >= 0) writeAll(fd, data, at);
        else out.push(data);
        at += data.length;
      }
      if (fd >= 0) fsyncSync(fd);
    } finally {
      if (fd >= 0) closeSync(fd);
    }
    return fd >= 0 ? "" : Buffer.concat(out);
  }

  _given({ key, to }, head) {
    if (!this.given.has(key)) throw new Error(`nothing was given as ${key}`);
    this._write({ path: to }, Buffer.concat([head, this.given.get(key)]));
  }

  // (whole at once: who finds it can read what it has)
  _make({ path }, data) {
    const mine = `${path}.${process.pid}.tmp`;
    writeFileSync(mine, data);
    try {
      linkSync(mine, path);
      return "";
    } catch (e) {
      if (e.code === "EEXIST") return null;
      if (e.code !== "EPERM" && e.code !== "ENOTSUP" && e.code !== "EMLINK") throw e;
    } finally {
      rmSync(mine, { force: true });
    }
    try {
      writeFileSync(path, data, { flag: "wx" }); // (a disk without links)
      return "";
    } catch (e) {
      if (e.code === "EEXIST") return null;
      throw e;
    }
  }

  _take({ path, to }) {
    try {
      renameSync(path, to);
      return "";
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
  }

  _process() {
    return `${hostname()} ${process.pid} ${startOf(process.pid)}`.trim();
  }

  // (one of another machine: for all that is known, it does)
  _runs({ process: said }) {
    const [host, pid, start = ""] = said.split(" ");
    if (host !== hostname() || !pid) return "";
    try {
      process.kill(Number(pid), 0);
    } catch (e) {
      if (e.code !== "EPERM") return null;
    }
    return startOf(pid) === start ? "" : null;
  }

  // ---- system/apart.ray's: contents that are given by their hash

  _take_in({ path }) {
    let data;
    try {
      data = readFileSync(path);
    } catch {
      return null;
    }
    return this._give({}, data);
  }

  _take_part(ref) {
    return this._give({}, contentsOf(ref, this.given));
  }

  _give(_, data) {
    const key = sha256(data);
    this.given.set(key, Buffer.from(data));
    return key;
  }

  _put_out({ files }) {
    return writeFiles(files.map(([path, ref]) => [path, contentsOf(ref, this.given)]));
  }

  _apart(about, text) {
    return runApart(about, text, this.given, this.named);
  }

  _callable({ program }) {
    return callable(loadModule(contentsOf(program, this.given))) ? "" : null;
  }

  _cwd() {
    return process.cwd();
  }

  _ms() {
    return String(Math.round(performance.now()));
  }

  _say(_, text) {
    this.print(Buffer.from(text).toString());
  }

  _server({ what }) {
    this.server[what]();
  }

  _now() {
    return String(Math.floor(Date.now() / 1000));
  }

  _utc() {
    return new Date().toISOString();
  }

  _wait({ ms }) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  }

  _local_time({ second }) {
    const d = new Date(second * 1000);
    const two = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
  }

  _second_of({ text }) {
    const ms = Date.parse(text);
    // (Date.parse takes February 31 for March 3)
    if (Number.isNaN(ms) || new Date(`${text.slice(0, 10)}T00:00Z`).getUTCDate() !== Number(text.slice(8, 10))) return null;
    return String(Math.floor(ms / 1000));
  }

  _open({ path }) {
    this.logs.set(String(++this.last), { fd: openSync(path, constants.O_RDWR | constants.O_CREAT, 0o666), syncer: null });
    return String(this.last);
  }

  _add({ id, at }, data) {
    writeAll(this.logs.get(id).fd, data, at);
  }

  _add_begin_sync(about, data) {
    this._add(about, data);
    this._begin_sync(about);
  }

  _begin_sync({ id }) {
    const log = this.logs.get(id);
    (log.syncer ??= new Syncer()).begin(log.fd);
  }

  _sync({ id }) {
    const { fd, syncer } = this.logs.get(id);
    if (syncer) syncer.wait(fd);
    else fsyncSync(fd);
  }

  _cut({ id, size }) {
    const { fd } = this.logs.get(id);
    if (fstatSync(fd).size <= size) return;
    ftruncateSync(fd, size);
    fsyncSync(fd);
  }

  _close({ id }) {
    const { fd, syncer } = this.logs.get(id);
    this.logs.delete(id);
    syncer?.close();
    closeSync(fd);
  }
}
