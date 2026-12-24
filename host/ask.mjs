// ask.mjs — answers a question typed at a server's prompt (/admin/ask:
// serve/prompt.ray), in a process of its own, on a copy of the program's
// state: bin/raisinserve runs it for each question (host/serve/prompt.go).
// Nothing that a question does reaches the program that is served, its
// files or its journal, and one that takes too much is stopped.
//
// Standard input: a JSON object, {
//   path       the name of the program with the question in it (it isn't
//              on disk: load()s are relative to it)
//   src        that program: the one that is served, and in it a component
//              that is the question
//   name       that component
//   lines      [[first, last, label, line]]: lines first to last of src are
//              those of label from its line `line` on, for messages; the
//              others are the program's
//   program    the program's name in messages
//   flags      the compiler's options
//   templates  the directory of the server's templates (what their forms
//              post says the types of inputs)
//   journal    the server's journal
//   seconds, copy_seconds, megabytes   the limits (LIMITS below)
// }
// Standard output: a JSON object, {answer: its text, printed} or {error:
// text}, and seconds, how long the question itself took.
//
// The state is that of the journal's saved state (run.mjs's "Saved
// states"), if it has one that holds, and of the journal's lines after it.
// They are given to the program with the question in it: a component keeps
// nothing, so its state is that of the program that is served. The hashes
// of users' passwords are taken out of both before.
// A program that is partitioned (--shards: shards.mjs) and has such a state
// (or a snapshot) is run apart in as many copies on the lines after it, and
// the program with the question gets the state that copy 0 has then, and
// the members that the shards have.
import { readFileSync, writeSync } from "node:fs";
import { resolve } from "node:path";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { shardsState, splitLines } from "./apart.mjs";
import { formOptions, runChecker } from "./check.mjs";
import { hostLines } from "./changes.mjs";
import { journalLines, linesBefore, readFrom, readSnapshot, readState, restoreLine, segments, snapshotThrough, validLines } from "./journal.mjs";
import { editStrings } from "./pack.mjs";
import { contentOf, currentRelease, recordedInputs, recordedKey, releaseProgram, sameJournal } from "./release.mjs";
import { Router } from "./router.mjs";
import { CompileError, compileFrom } from "./wasmcache.mjs";
import { loadModule, runModule } from "./wasmhost.mjs";

const LIMITS = { seconds: 10, copy_seconds: 60, megabytes: 1024 };
const MAX_ANSWER = 16 << 20; // bytes: more is too long to send

class Refused extends Error {}

// ---- the question's thread

// What hash_password makes (host/serve/auth.go), wherever it was copied to.
const HASH = /pbkdf2_sha256\$\d+\$[\w+/=-]+\$[\w+/=-]+/g;
function withoutHashes(line) {
  if (!line.includes("pbkdf2_sha256$")) return line;
  // (latin1: a byte a character, whatever it is)
  return Buffer.from(line.toString("latin1").replace(HASH, "(hidden)"), "latin1");
}
const cleanState = (text) => (text.includes("pbkdf2_sha256$") ? editStrings(text, withoutHashes) ?? withoutHashes(text) : text);

// What gives the state that the journal at path has now.
function stateLines(path, rel) {
  const through = snapshotThrough(path);
  const seq = Math.max(through, ...segments(path));
  const shards = rel?.shards ?? null;
  const saved = rel ? readState(path, seq, rel.program, recordedKey(rel), shards) : null;
  const after = validLines(readFrom(path, saved?.offset ?? 0));
  if (shards && (saved || through > 0)) {
    const snapshot = saved ? null : readSnapshot(path, shards.n);
    const lines = saved ? after : [...journalLines(path, through), ...after];
    const text = shardsState(loadModule(releaseProgram(rel)), rel.args, shards, (saved ?? snapshot).text, lines, recordedInputs(rel));
    const [head, first, ...others] = splitLines(text.subarray(0, -1));
    const router = new Router(shards);
    router.restore(JSON.parse(head));
    const names = Object.keys(router.keys).flatMap((n) => [n, `${n}_error`]).join(",");
    return [restoreLine(cleanState(first)), ...others.map((t) => Buffer.concat([Buffer.from(`\0members ${names} `), cleanState(t)]))];
  }
  try {
    const before = saved ? [restoreLine(saved.text)] : linesBefore(path);
    return [...before, ...after].map((l) => (isRestore(l) ? restoreLine(cleanState(l.subarray(restoreLine(NONE).length))) : withoutHashes(l)));
  } catch (e) {
    throw new Refused(e.message);
  }
}
const NONE = Buffer.alloc(0);
const isRestore = (l) => l.subarray(0, 9).equals(restoreLine(NONE));

function answer(job) {
  const { path, src, name, flags, templates, journal } = job;
  let rel = currentRelease(journal);
  if (rel && (rel.pending || !sameJournal(journal, rel, snapshotThrough(journal)))) rel = null;
  // the files the program is made of, as they were when it began
  const made = new Map((rel?.files ?? []).map(([p, key]) => [resolve(rel.cwd ?? ".", p), key]));
  const readFile = (p) => {
    if (p === path) return Buffer.from(src);
    const key = made.get(resolve(p));
    return key ? contentOf(rel, key) : readFileSync(p);
  };
  const checked = runChecker(path, [...flags.filter((f) => f.startsWith("--descriptor_set=")), ...formOptions(templates)], readFile, { writeFile: () => {} });
  if (checked.status !== 0) throw new Refused(checked.text);
  const module = loadModule(compileFrom(path, flags, readFile));

  parentPort.postMessage({ now: "copy" });
  const lines = stateLines(journal, rel);
  const question = Buffer.from(`\0ask ${name}()`);
  let next = 0;
  let asking = false;
  let err = "";
  let text = null;
  const printed = [];
  const status = runModule(module, {
    ...(rel ? recordedInputs(rel) : { readFile: () => { throw new Error("a question reads no files"); } }),
    progArgs: rel?.args ?? [],
    stdout: (b) => asking && printed.push(Buffer.from(b)),
    stderr: (t) => (err += t),
    host: hostLines((l) => {
      if (asking && l.startsWith(`answer ${name} `)) text = l.slice(`answer ${name} `.length);
    }),
    writeFile: () => {},
    beforeWrite: () => false,
    readLine: (before) => {
      if (before !== 0 || next > lines.length) return null;
      err = ""; // (the program goes on after the lines before)
      if (next < lines.length) {
        const line = lines[next];
        lines[next++] = null;
        return line;
      }
      next++;
      asking = true;
      parentPort.postMessage({ now: "question" });
      return question;
    },
  });
  if (text?.startsWith("= ")) {
    if (text.length > MAX_ANSWER) throw new Refused(`the answer is too long (${(text.length / 1e6).toFixed(0)} MB)`);
    return { answer: text.slice(2), printed: Buffer.concat(printed).toString().slice(0, 1 << 16) };
  }
  if (text?.startsWith("! ")) throw new Refused(`the question ${text.slice(2)}`);
  throw new Refused(err.trim() || (status !== 0 ? `the program ended (exit status ${status})` : "there was no answer"));
}

// ---- messages: about the question's lines, and the program's

function readable(text, { path, program, lines, name }) {
  const at = (n) => {
    const part = lines.find(([first, last]) => n >= first && n <= last);
    return part ? [part[2], n - part[0] + part[3]] : [program, n];
  };
  let shift = 0;
  return text.split("\n").map((l) => {
    const excerpt = /^(\s*)(\d+)( \|.*)$/.exec(l);
    if (excerpt) return String(Number(excerpt[2]) + shift).padStart(excerpt[1].length + excerpt[2].length) + excerpt[3];
    return l.split(path).map((s, i) => {
      if (i === 0) return s;
      const m = /^:(\d+)/.exec(s);
      if (!m) return program + s;
      const [label, line] = at(Number(m[1]));
      shift = line - Number(m[1]);
      return `${label}:${line}${s.slice(m[0].length)}`;
    }).join("");
  }).filter((l) => !/^\d+ type errors? in /.test(l)).join("\n").replaceAll(`${name} not answered: `, "").trim();
}

// ---- the process

function main() {
  const job = { ...LIMITS, ...JSON.parse(readFileSync(0, "utf8")) };
  const done = (res) => {
    const data = Buffer.from(JSON.stringify(res) + "\n");
    for (let off = 0; off < data.length;) {
      try {
        off += writeSync(1, data, off);
      } catch (e) {
        if (e.code !== "EAGAIN") throw e;
      }
    }
    process.kill(process.pid, "SIGKILL"); // (whatever the question's thread is doing)
  };
  let asked = 0; // when the question itself began
  let timer = null;
  const limit = (seconds, what) => {
    clearTimeout(timer);
    timer = setTimeout(() => done({ error: what, seconds }), seconds * 1000);
  };
  const seconds = () => (asked ? (performance.now() - asked) / 1000 : 0);
  limit(job.copy_seconds, `stopped: compiling the question took over ${job.copy_seconds} seconds`);
  const w = new Worker(new URL(import.meta.url), { workerData: job, resourceLimits: { stackSizeMb: 256 } });
  w.on("message", (m) => {
    if (m.now === "copy") limit(job.copy_seconds, `stopped: copying the program's state took over ${job.copy_seconds} seconds`);
    else if (m.now === "question") {
      asked = performance.now();
      limit(job.seconds, `stopped: the question took over ${job.seconds} seconds`);
      const before = process.memoryUsage.rss();
      setInterval(() => {
        if (process.memoryUsage.rss() - before > job.megabytes * 1e6) done({ error: `stopped: the question took over ${job.megabytes} MB of memory`, seconds: seconds() });
      }, 50);
    } else done(m.error === undefined ? { ...m, seconds: seconds() } : { error: readable(m.error, job), seconds: seconds() });
  });
  w.on("error", (e) => done({ error: `the question ended: ${e.message}`, seconds: seconds() }));
}

if (isMainThread) main();
else {
  try {
    parentPort.postMessage(answer(workerData));
  } catch (e) {
    parentPort.postMessage({ error: e instanceof Refused || e instanceof CompileError ? e.message : `${e.stack}` });
  }
}
