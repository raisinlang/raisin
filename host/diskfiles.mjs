// diskfiles.mjs — the answers to system/files.ray's questions, from the
// disk: each does one thing to the system, and decides nothing. (In Node.)
import { createHash } from "node:crypto";
import {
  closeSync, constants, copyFileSync, fsyncSync, fstatSync, ftruncateSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmSync, statSync,
  writeSync,
} from "node:fs";
import { Syncer } from "./syncer.mjs";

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

/** The disk, for a Raisin program (system.mjs's Raisin's files). */
export class DiskFiles {
  constructor() {
    this.logs = new Map(); // id -> {fd, syncer}
    this.last = 0;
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

  _hash({ path, size }) {
    return opened(path, (fd) => {
      const hash = createHash("sha256");
      const buf = Buffer.alloc(Math.min(BLOCK, size));
      for (let at = 0; at < size; ) {
        const n = fill(fd, buf.subarray(0, Math.min(buf.length, size - at)), at);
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

  _copy({ path, to }) {
    copyFileSync(path, to, constants.COPYFILE_FICLONE);
    const fd = openSync(to, "r+");
    try {
      fsyncSync(fd);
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

  _make_dir({ path }) {
    mkdirSync(path);
  }

  _sync_dir({ path }) {
    try {
      syncOf(path);
    } catch (e) {
      if (!["EINVAL", "EISDIR", "EPERM", "EACCES", "EBADF"].includes(e.code)) throw e; // (not every system can)
    }
  }

  _open({ path }) {
    this.logs.set(String(++this.last), { fd: openSync(path, constants.O_RDWR | constants.O_CREAT, 0o666), syncer: null });
    return String(this.last);
  }

  _add({ id, at }, data) {
    writeAll(this.logs.get(id).fd, data, at);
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
