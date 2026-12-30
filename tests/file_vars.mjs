// Files as reactive variables (EXTENSIONS.md, "Files"; #287): what the
// programs of tests/file_vars/ write, run by host/run.mjs (or what RAISIN says) in a directory of
// their own, also with a journal, after a restart and from a snapshot.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { RAISIN } from "./raisin.mjs";

const ROOT = resolve(import.meta.dirname, "..");
const dir = join(ROOT, "out", "file_vars");
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
const at = (p) => join(dir, p);
const read = (p) => fs.readFileSync(at(p), "utf8");
const run = (prog, input, ...opts) => {
  const r = spawnSync(RAISIN[0], [...RAISIN.slice(1), ...opts, join(ROOT, "tests", "file_vars", prog)], { cwd: dir, input, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${prog}: exit status ${r.status}\n${r.stderr}`);
  return r;
};
const order = (id, qty) => `order_in : struct(id = ${id}, qty = ${qty})\n`;
let n = 0;

// written whole: at startup, and as each update changes it
fs.mkdirSync(at("out"));
run("whole.ray", "");
assert.equal(read("report.txt"), "");
assert.equal(read("out/count"), "0");
run("whole.ray", order(1, 3) + order(2, 5));
assert.equal(read("report.txt"), "1 6\n2 10\n");
assert.equal(read("out/count"), "2");
n++;

// with a journal: a restart makes them again, and so does a restore from a
// snapshot, though they were changed or removed meanwhile
fs.rmSync(at("report.txt"));
run("whole.ray", order(1, 3) + order(2, 5) + ".snapshot\n", "--journal=j");
for (let i = 0; i < 100 && !fs.existsSync(at("j.snapshot")); i++) execFileSync("sleep", ["0.1"]);
run("whole.ray", order(3, 1), "--journal=j");
assert.equal(read("report.txt"), "1 6\n2 10\n3 2\n");
fs.writeFileSync(at("report.txt"), "changed\n");
fs.rmSync(at("out/count"));
run("whole.ray", "", "--journal=j");
assert.equal(read("report.txt"), "1 6\n2 10\n3 2\n");
assert.equal(read("out/count"), "3");
n++;

// one that can't be written: startup fails, and nothing is written
fs.rmSync(at("out"), { recursive: true });
fs.rmSync(at("report.txt"));
const r = spawnSync(RAISIN[0], [...RAISIN.slice(1), "--journal=j", join(ROOT, "tests", "file_vars", "whole.ray")], { cwd: dir, input: "", encoding: "utf8" });
assert.equal(r.status, 1);
assert.match(r.stderr, /startup failed: files not written: cannot write out\/count/);
assert.ok(!fs.existsSync(at("report.txt")));
n++;

// written a line at a time: a line each time that it is computed (two equal
// values are two lines), none for a None
const ord = (id, qty) => `order_in : struct(id = ${id}, qty = ${qty})\n`;
fs.rmSync(at("j"), { force: true });
for (const f of fs.readdirSync(dir)) if (f.startsWith("j.")) fs.rmSync(at(f), { recursive: true });
run("lines.ray", ord(1, 3) + ord(2, 0) + ord(3, 3) + ord(3, 3));
assert.equal(read("orders.log"), "1 3\n3 3\n3 3\n");
n++;

// with a journal: a replay from its start makes the file again, as its
// events come
run("lines.ray", ord(1, 3) + ord(2, 0) + ord(3, 3) + ord(3, 3), "--journal=j");
run("lines.ray", ord(9, 9), "--journal=j");
assert.equal(read("orders.log"), "1 3\n3 3\n3 3\n9 9\n");
n++;

// from a snapshot: what was added after it is cut off, and added again by
// the events after it
run("lines.ray", ".snapshot\n" + ord(10, 1), "--journal=j");
for (let i = 0; i < 100 && !fs.existsSync(at("j.snapshot")); i++) execFileSync("sleep", ["0.1"]);
fs.appendFileSync(at("orders.log"), "junk\n");
run("lines.ray", ord(11, 1), "--journal=j");
assert.equal(read("orders.log"), "1 3\n3 3\n3 3\n9 9\n10 1\n11 1\n");
n++;

// one that is shorter than the state says: the program doesn't go on
fs.writeFileSync(at("orders.log"), "1 3\n");
const short = spawnSync(RAISIN[0], [...RAISIN.slice(1), "--journal=j", join(ROOT, "tests", "file_vars", "lines.ray")], { cwd: dir, input: "", encoding: "utf8" });
assert.equal(short.status, 1);
assert.match(short.stderr, /restore failed: files not written: cannot write orders.log: it has 4 bytes, fewer than the 16 that it had/);
assert.equal(read("orders.log"), "1 3\n");
n++;

// read: a lone variable gets what its file holds, once it has changed; a
// relation a member for each new line; both journaled, as standard input is
for (const f of fs.readdirSync(dir)) if (f === "j" || f.startsWith("j.")) fs.rmSync(at(f), { recursive: true });
const changes = (input, ...opts) => run("read.ray", input, "--changes=live", ...opts).stdout.split("\n").filter((l) => !l.includes("_error"));
fs.writeFileSync(at("rate.txt"), "5\n");
fs.writeFileSync(at("requests.in"), "one\ntwo\nthr");
assert.deepEqual(changes("", "--journal=j").filter((l) => /^%(rate|count) /.test(l)), ["%rate = 2", "%count = 0", "%rate = 5", "%count = 1", "%count = 2"]);
assert.equal(fs.readFileSync(at("j"), "utf8"), '@"rate.txt~file" : "5\\n"\n@"requests.in~file" : "one"\n@"requests.in~file" : "two"\n');
n++;

// at a restart: only what is new; a value that standard input gave since
// stands, as the file hasn't changed
fs.appendFileSync(at("requests.in"), "ur\nfive\n");
assert.deepEqual(changes('@"rate.txt" : "9"\n', "--journal=j").filter((l) => /^%(rate|count) /.test(l)), ["%rate = 5", "%count = 2", "%count = 3", "%count = 4", "%rate = 9"]);
assert.deepEqual(changes("", "--journal=j").filter((l) => /^%(rate|count) /.test(l)), ["%rate = 9", "%count = 4"]);
fs.writeFileSync(at("rate.txt"), "7\n");
assert.deepEqual(changes("", "--journal=j").filter((l) => /^%(rate|count) /.test(l)), ["%rate = 9", "%count = 4", "%rate = 7"]);
n++;

// the state keeps the size and hash of what a file held, not its text: a
// change that keeps its size is seen too
fs.writeFileSync(at("rate.txt"), "8\n");
assert.deepEqual(changes(".snapshot\n", "--journal=j").filter((l) => /^%rate /.test(l)), ["%rate = 7", "%rate = 8"]);
for (let i = 0; i < 100 && !fs.existsSync(at("j.snapshot")); i++) execFileSync("sleep", ["0.1"]);
const kept = fs.readFileSync(at("j.snapshot"), "utf8");
assert.match(kept, /rate\.txt~reads.2 -?\d+/);
assert.equal(kept.split('"8\\n"').length, 2); // (the variable's value only)
assert.deepEqual(changes("", "--journal=j").filter((l) => /^%rate /.test(l)), ["%rate = 8"]);
n++;

// a file read a line at a time that is shorter than what was read: said, and not read
fs.writeFileSync(at("requests.in"), "x\n");
const cut = run("read.ray", "", "--journal=j");
assert.match(cut.stderr, /@"requests.in": its file has 2 bytes, fewer than the 19 read already/);
n++;

fs.rmSync(dir, { recursive: true });
console.log(`file_vars: ok (${n} cases)`);
