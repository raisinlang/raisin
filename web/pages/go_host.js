// go_host.js — bin/raisinhost (host/main.go: starlark-go, which some tests
// compare raisin with), compiled by Go to Wasm (web/build.mjs), in a
// browser's worker or in Node. Go's own wasm_exec.js, loaded before, runs
// it, with files from the caller.

// Go's syscall package calls globalThis.fs, as Node's (with callbacks,
// which may be called at once): what os.ReadFile, os.WriteFile and printing
// need. files: {read(path) -> bytes or null, out: [], err: [], written: Map}
let files = null;
const open = new Map(); // fd -> {data, at, path (if written)}
let nextFd = 3;
const error = (code) => Object.assign(new Error(code), { code });
const stat = (size) => ({ dev: 0, ino: 0, mode: 0o100644, nlink: 1, uid: 0, gid: 0, rdev: 0, size, blksize: 4096, blocks: 0, atimeMs: 0, mtimeMs: 0, ctimeMs: 0, isDirectory: () => false });
const FLAGS = { O_WRONLY: 1, O_RDWR: 2, O_CREAT: 64, O_TRUNC: 512, O_APPEND: 1024, O_EXCL: 128, O_DIRECTORY: 65536 };
const fs = {
  constants: FLAGS,
  open(path, flags, mode, done) {
    const writes = (flags & (FLAGS.O_WRONLY | FLAGS.O_RDWR)) !== 0;
    const data = writes ? new Uint8Array(0) : files.written.get(path) ?? files.read(path);
    if (data === null) return done(error("ENOENT"));
    open.set(nextFd, { data, at: 0, path: writes ? path : null });
    done(null, nextFd++);
  },
  close(fd, done) {
    const f = open.get(fd);
    if (f?.path) files.written.set(f.path, f.data);
    open.delete(fd);
    done(null);
  },
  fstat: (fd, done) => done(null, stat(open.get(fd)?.data.length ?? 0)),
  read(fd, buf, offset, length, position, done) {
    const f = open.get(fd);
    if (!f) return done(null, 0);
    const from = position ?? f.at;
    const part = f.data.subarray(from, from + length);
    buf.set(part, offset);
    if (position === null) f.at += part.length;
    done(null, part.length);
  },
  write(fd, buf, offset, length, position, done) {
    const part = buf.slice(offset, offset + length);
    const f = open.get(fd);
    if (f) {
      const all = new Uint8Array(f.data.length + length);
      all.set(f.data);
      all.set(part, f.data.length);
      f.data = all;
    } else (fd === 2 ? files.err : files.out).push(part);
    done(null, length);
  },
  writeSync(fd, buf) { // (the Go runtime's own: a panic)
    files.err.push(buf.slice());
    return buf.length;
  },
};
for (const name of ["stat", "lstat", "readdir", "readlink", "mkdir", "unlink", "rename", "rmdir", "ftruncate", "fsync", "chmod", "utimes"]) {
  fs[name] = (...args) => args.at(-1)(error("ENOSYS"));
}

function text(parts) {
  const all = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { all.set(p, at); at += p.length; }
  return new TextDecoder().decode(all);
}

/**
 * Run `raisinhost args...` (module: its WebAssembly.Module), read(path) giving
 * the files (bytes, or null): a promise of {status, stdout, stderr}. One at
 * a time: it is global, as Go wants it.
 */
export async function runGo(module, args, read) {
  globalThis.fs = fs;
  globalThis.path = { resolve: (p) => p };
  const go = new globalThis.Go();
  go.argv = ["raisinhost", ...args];
  go.env = {};
  let status = 0;
  go.exit = (code) => (status = code);
  files = { read, written: new Map(), out: [], err: [] };
  open.clear();
  try {
    await go.run(await WebAssembly.instantiate(module, go.importObject));
  } finally { // (else a timer it left throws, once it has exited)
    for (const t of go._scheduledTimeouts.values()) clearTimeout(t);
    go._scheduledTimeouts.clear();
  }
  return { status, stdout: text(files.out), stderr: text(files.err) };
}
