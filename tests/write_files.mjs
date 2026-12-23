// Tests of writeFiles (host/wasmhost.mjs): several files, all written or none.
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFiles } from "../host/wasmhost.mjs";

const dir = fs.mkdtempSync(join(tmpdir(), "raisin-write-"));
const at = (p) => join(dir, p);
const read = (p) => fs.readFileSync(at(p), "utf8");
const bytes = (s) => new TextEncoder().encode(s);
const write = (...files) => writeFiles(files.map(([p, s]) => [at(p), bytes(s)]));
const names = () => fs.readdirSync(dir).sort().join(" ");
try {
  // new and old files; the last write of a file, under any name, counts
  fs.writeFileSync(at("a"), "0", { mode: 0o640 });
  fs.symlinkSync("a", at("link"));
  assert.equal(write(["a", "1"], ["b", "1"], ["link", "2"]), null);
  assert.equal(read("a") + read("b"), "21");
  assert.equal(fs.statSync(at("a")).mode & 0o777, 0o640);
  assert.ok(fs.lstatSync(at("link")).isSymbolicLink());

  // a directory in the way: nothing is changed, no temporary file left
  fs.mkdirSync(at("d"));
  const before = names();
  assert.match(write(["a", "3"], ["new", "3"], ["d", "3"]), /^cannot write .*\/d: EISDIR/);
  assert.equal(read("a"), "2");
  assert.equal(names(), before);

  // a file with another name is written in place, and keeps it
  fs.linkSync(at("b"), at("b2"));
  assert.equal(write(["b", "4"]), null);
  assert.equal(read("b2"), "4");

  // a failure once some are written (a rename that fails): they are undone
  const rename = fs.renameSync;
  const real = process.getBuiltinModule("node:fs");
  real.renameSync = (from, to) => {
    if (to === fs.realpathSync(dir) + "/last") throw new Error("EIO: i/o error, rename 'x' -> 'y'");
    return rename(from, to);
  };
  const names2 = names();
  assert.equal(write(["b", "5"], ["a", "5"], ["new", "5"], ["last", "5"]), `cannot write ${at("last")}: EIO: i/o error`);
  real.renameSync = rename;
  assert.equal(read("a") + read("b") + read("b2"), "244");
  assert.equal(names(), names2);
} finally {
  fs.rmSync(dir, { recursive: true });
}
console.log("write_files: ok");
