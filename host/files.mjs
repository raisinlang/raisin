// files.mjs — writes to files that a crash can't leave half done (the
// journal's files: run.mjs and release.mjs).
import { closeSync, fsyncSync, openSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export function syncFd(what) {
  try {
    fsyncSync(what);
  } catch (e) {
    if (e.code !== "EINVAL" && e.code !== "EISDIR" && e.code !== "EBADF") throw e;
  }
}

// make a change to the directory holding path durable (a file created,
// renamed or removed)
export function syncDir(path) {
  let dir = -1;
  try {
    dir = openSync(dirname(path), "r");
    syncFd(dir);
  } catch (e) {
    if (e.code !== "EISDIR" && e.code !== "EPERM" && e.code !== "EACCES") throw e;
  } finally {
    if (dir >= 0) closeSync(dir);
  }
}

// Write data to the file at path, whole or (after a crash) not at all.
export function replaceFile(path, rec) {
  const tmp = `${path}.tmp`;
  const fd = openSync(tmp, "w");
  try {
    for (let off = 0; off < rec.length; ) off += writeSync(fd, rec, off, rec.length - off, off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  syncDir(path);
}
