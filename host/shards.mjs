// shards.mjs — run a reactive program partitioned by key (host/run.mjs's
// --shards=N; EXTENSIONS.md, "Partitions").
//
// partition/partition.ray finds the relations that can run apart: each a
// set made from an input relation (a root) by its key, which nothing else
// reads. The program then runs N + 1 times, each copy in a worker thread
// of its own: copy 0 (the global one) gets every line of standard input
// but those that give a root a member, and copy k (a shard) the lines of
// the keys that hash to it. Each copy gets every line all the same, the
// others as empty lines, so that each counts lines as one program would
// (`<stdin>:N: ...`); an empty line does nothing. Copies of the program
// run at once, each at its own pace; their output is put back in the
// order of the lines (a line's output is its copy's), and startup's is
// copy 0's (each copy prints the same).
//
// The router (here) also gives each root member without a key its key, one
// more than any it has seen for that root (so a key isn't given twice,
// even if the member it was given to wasn't made: the update failed, or
// it was deleted), and refuses (with a message) what it can't route: a
// line that gives values to variables of different copies (but a time
// with a shard's event), a root's
// member that isn't a struct, or that lacks the field it is routed by
// (when that isn't `id`), or that would move a key to another shard.
//
// With --changes, each copy's change feed (EXTENSIONS.md, "The change
// feed") is printed with the output of the line that caused it, the
// shard's and copy 0's merged in the order the variables are defined in;
// on startup and after a restore, a partition relation's value is every
// copy's members.
//
// transaction (plan.transaction) and time (plan.time) are copy 0's: a
// shard says (the host command \0report: ext/reactive.ray) what
// transaction each of its events gives, and whether the event stood;
// copy 0 then gets the line (only its time, if it gives one with the
// event, and only if the event stood, after the alarms due by then), and
// the transactions, in the order of the lines.
//
// --journal=FILE: each line (as routed: with its key) is appended to FILE
// before it is applied, and FILE's lines are replayed on start.
// `.snapshot` (as run.mjs's: FILE.<n> segments, FILE.snapshot): the
// journal so far becomes a segment, and each copy is sent "\0trydump" at
// that place among its lines (copy 0's after the transactions of the lines
// before), so none waits for the others; once each has printed its state,
// FILE.snapshot holds them all and the router's (the lines counted, the
// keys given, which shard each key routed by another field went to), and
// the segments it holds are removed. A restart
// restores each copy's state ("\0restore"), and the router's, then
// replays the segments after it and FILE. It needs the same --shards=N.
import {
  closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, readSync, readdirSync, renameSync, unlinkSync, writeSync,
} from "node:fs";
import { createReadStream } from "node:fs";
import { basename, dirname } from "node:path";
import { MessageChannel, Worker, isMainThread, receiveMessageOnPort, workerData } from "node:worker_threads";
import { loadModule, runModule } from "./wasmhost.mjs";

// ------------------------------------------------------------ the copies

function shardWorker() {
  const { k, bytes, progArgs, exportName, rawArgs, signal, port } = workerData;
  const sig = new Int32Array(signal);
  let seen = 0;
  let line = -1; // the line being applied (-1: startup)
  let got = 0; // the messages read (each done when the next is asked for)
  const readLine = (before) => {
    if (before !== 0) return null;
    port.postMessage({ t: "next", line, got });
    for (;;) {
      const m = receiveMessageOnPort(port);
      if (m) {
        if (m.message.eof) return null;
        line = m.message.n;
        got++;
        return Buffer.from(m.message.text);
      }
      Atomics.wait(sig, 0, seen, 100);
      seen = Atomics.load(sig, 0);
    }
  };
  let status;
  try {
    status = runModule(loadModule(bytes), {
      exportName,
      rawArgs,
      progArgs,
      stdout: (b) => port.postMessage({ t: "out", fd: 1, data: Buffer.from(b), line, seq: got }),
      host: (text) => port.postMessage({ t: "host", text, line, seq: got }),
      stderr: (s) => port.postMessage({ t: "out", fd: 2, data: Buffer.from(s), line, seq: got }),
      readLine,
      // (every copy runs the startup; copy 0 writes its files, so that a slow
      // shard's don't replace what an update wrote since)
      ...(k > 0 && { writeFile: () => {} }),
    });
  } catch (e) {
    port.postMessage({ t: "out", fd: 2, data: Buffer.from(`${e.stack || e}\n`), line });
    status = 3;
  }
  port.postMessage({ t: "exit", status, line });
}

if (!isMainThread && workerData?.role === "shard") shardWorker();

// --------------------------------------------------------- input lines

const IDSTART = /[A-Za-z_]/;
const IDCHAR = /[A-Za-z0-9_]/;

// The tokens of a line of standard input (as compiler/ext/reactive.ray's
// _r_tokens): {k: "num" | "str" | "name" | "op", v, text, at, end}; null
// if there is one it doesn't know (the program then says what is wrong).
function tokens(s) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === " " || c === "\t") { i++; continue; }
    if (c === "#") break;
    const at = i;
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(s[i + 1] ?? ""))) {
      while (i < s.length && (IDCHAR.test(s[i]) || s[i] === "." || ((s[i] === "+" || s[i] === "-") && /[eE]/.test(s[i - 1]) && !/^0[xX]/.test(s.slice(at, i))))) i++;
      out.push({ k: "num", text: s.slice(at, i), at, end: i });
      continue;
    }
    let raw = false;
    let q = c;
    if ((c === "r" || c === "b") && (s[i + 1] === '"' || s[i + 1] === "'")) { if (c === "b") return null; raw = true; q = s[++i]; }
    if (q === '"' || q === "'") {
      const triple = s.slice(i, i + 3) === q.repeat(3);
      const close = triple ? q.repeat(3) : q;
      let j = i + close.length;
      let v = "";
      for (;;) {
        if (j >= s.length) return null;
        if (s.startsWith(close, j)) { j += close.length; break; }
        if (s[j] === "\\") {
          const d = s[j + 1];
          if (raw) { v += s.slice(j, j + 2); j += 2; continue; }
          const simple = { n: "\n", t: "\t", r: "\r", "\\": "\\", "'": "'", '"': '"', a: "\x07", b: "\b", f: "\f", v: "\v", "0": "\0" };
          if (d in simple && !(d === "0" && /[0-7]/.test(s[j + 2] ?? ""))) { v += simple[d]; j += 2; continue; }
          return null; // (\x, \u, octal...: the program decodes those; the router doesn't route by them)
        }
        v += s[j++];
      }
      out.push({ k: "str", v, text: s.slice(at, j), at, end: j });
      i = j;
      continue;
    }
    if (IDSTART.test(c)) {
      while (i < s.length && IDCHAR.test(s[i])) i++;
      out.push({ k: "name", v: s.slice(at, i), text: s.slice(at, i), at, end: i });
      continue;
    }
    if (s.startsWith("??", i) || s.startsWith("//", i) || s.startsWith("==", i)) return null;
    if ("+-[](),:;=".includes(c)) { out.push({ k: "op", v: c, text: c, at, end: i + 1 }); i++; continue; }
    return null;
  }
  return out;
}

// The canonical text of a key (a value as a line writes it: tokens from
// at), as the program compares keys (1 == 1.0), and where it ends:
// [text, next] or null.
function keyText(toks, at) {
  const t = toks[at];
  if (!t) return null;
  let sign = "";
  let k = at;
  if (t.k === "op" && (t.v === "-" || t.v === "+")) { sign = t.v; k++; }
  const u = toks[k];
  if (!u) return null;
  if (u.k === "num") {
    const text = u.text.replace(/_/g, "");
    let n;
    if (/^0[xob]/i.test(text) || /^[0-9]+$/.test(text)) {
      try { n = BigInt(text); } catch { return null; }
      return [`n:${sign === "-" ? -n : n}`, k + 1];
    }
    const f = Number(text);
    if (Number.isNaN(f)) return null;
    const g = sign === "-" ? -f : f;
    return [Number.isInteger(g) && Math.abs(g) < 2 ** 53 ? `n:${BigInt(g)}` : `f:${g}`, k + 1];
  }
  if (sign) return null;
  if (u.k === "str") return [`s:${u.v}`, k + 1];
  if (u.k === "name" && (u.v === "True" || u.v === "False")) return [`b:${u.v}`, k + 1];
  return null;
}

// Skip a value (tokens from at): the index after it, or -1.
function skipValue(toks, at) {
  let depth = 0;
  for (let i = at; i < toks.length; i++) {
    const t = toks[i];
    if (t.k === "op" && (t.v === "(" || t.v === "[")) depth++;
    else if (t.k === "op" && (t.v === ")" || t.v === "]")) { if (--depth < 0) return -1; if (depth === 0) return i + 1; }
    else if (depth === 0 && t.k === "op" && (t.v === ";" || t.v === ",")) return i === at ? -1 : i;
    else if (depth === 0 && !(t.k === "op" && (t.v === "-" || t.v === "+")) && !(t.k === "name" && t.v === "struct" && toks[i + 1]?.v === "(")) return i + 1;
  }
  return depth === 0 ? toks.length : -1;
}

// The assignments of a line: [{name, value: {struct: {field: token index},
// close: the offset of its ")", empty: no fields} or null}], or null if
// it isn't one the router understands.
function assignments(s) {
  const toks = tokens(s);
  if (toks === null) return null;
  const out = [];
  let i = 0;
  while (i < toks.length) {
    const n = toks[i];
    if (n.k !== "name" || toks[i + 1]?.v !== ":") return null;
    const a = { name: n.v, value: null, start: n.at, stop: 0, valueAt: toks[i + 2]?.at ?? n.at };
    let j = i + 2;
    if (toks[j]?.k === "name" && toks[j].v === "struct" && toks[j + 1]?.v === "(") {
      const fields = {};
      let k = j + 2;
      while (toks[k] && toks[k].v !== ")") {
        if (toks[k].k !== "name" || toks[k + 1]?.v !== "=") return null;
        fields[toks[k].v] = k + 2;
        k = skipValue(toks, k + 2);
        if (k < 0 || !toks[k]) return null;
        if (toks[k].v === ",") k++;
        else if (toks[k].v !== ")") return null;
      }
      if (!toks[k]) return null;
      a.value = { fields, close: toks[k].at, empty: Object.keys(fields).length === 0, toks };
      j = k + 1;
    } else {
      j = skipValue(toks, j);
      if (j < 0) return null;
    }
    a.stop = toks[j - 1].end;
    out.push(a);
    if (j < toks.length && toks[j].v !== ";") return null;
    i = j + 1;
  }
  return out;
}

// the line numbers of a copy's messages "\0trydump" and "\0restore"
const DUMP = -3;
const RESTORE = -4;

// FNV-1a: which of n shards a key's text goes to (1..n)
function shardOf(text, n) {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(text)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return 1 + (h % n);
}

// ---------------------------- partition relations, merged (--changes)

// The elements of a list's repr, as texts; null if text isn't one.
function listItems(text) {
  if (!text.startsWith("[") || !text.endsWith("]")) return null;
  const out = [];
  let depth = 0;
  let q = null;
  let start = 1;
  for (let i = 1; i < text.length - 1; i++) {
    const c = text[i];
    if (q) {
      if (c === "\\") i++;
      else if (c === q) q = null;
      continue;
    }
    if (c === '"' || c === "'") q = c;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "," && depth === 0) {
      out.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = text.slice(start, text.length - 1).trim();
  if (last !== "") out.push(last);
  return depth === 0 && !q ? out : null;
}

// --------------------------------------------------------------- journal

const SNAPSHOT_HEADER = "raisin shards snapshot 1 "; // + through, shards

function syncDir(path) {
  let dir = -1;
  try {
    dir = openSync(dirname(path), "r");
    fsyncSync(dir);
  } catch (e) {
    if (!["EISDIR", "EPERM", "EACCES", "EINVAL", "EBADF"].includes(e.code)) throw e;
  } finally {
    if (dir >= 0) closeSync(dir);
  }
}

function validLines(data) {
  const lines = [];
  const end = data.lastIndexOf(10) + 1;
  for (let at = 0; at < end; ) {
    const nl = data.indexOf(10, at);
    lines.push(Buffer.from(data.subarray(at, nl)));
    at = nl + 1;
  }
  return lines;
}

// The journal at path, opened: {snapshot: {through, router, states} or
// null, lines: those to replay after it, append(line), rotate(): the
// segment the journal so far became (null if it has no line since the
// last), write(through, router, states), close()}.
function journalOpen(path, shards) {
  const base = basename(path) + ".";
  const segments = () => readdirSync(dirname(path))
    .filter((f) => f.startsWith(base) && /^[1-9][0-9]*$/.test(f.slice(base.length)))
    .map((f) => Number(f.slice(base.length)))
    .sort((a, b) => a - b);
  let snapshot = null;
  let data = null;
  try {
    data = readFileSync(`${path}.snapshot`);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (data !== null) {
    const lines = validLines(data).map((l) => l.toString());
    const head = (lines[0] ?? "").split(" ");
    if (!lines[0]?.startsWith(SNAPSHOT_HEADER)) {
      throw new Error(lines[0]?.startsWith("raisin snapshot ")
        ? `journal ${path}: its snapshot was taken by a run as one (without --shards): run it so`
        : `journal ${path}: ${path}.snapshot is not a snapshot`);
    }
    const through = Number(head[4]);
    const n = Number(head[5]);
    if (n !== shards) throw new Error(`journal ${path}: its snapshot was taken with --shards=${n}: run it so`);
    if (!Number.isInteger(through) || lines.length !== n + 3 || data[data.length - 1] !== 10) {
      throw new Error(`journal ${path}: ${path}.snapshot is not a snapshot`);
    }
    snapshot = { through, router: JSON.parse(lines[1]), states: lines.slice(2) };
  }
  let seq = snapshot?.through ?? 0;
  const replay = [];
  let leftover = false; // segments no snapshot holds yet (a crash's)
  for (const k of segments()) {
    if (k <= seq && snapshot) {
      unlinkSync(`${path}.${k}`); // (held by the snapshot: a crash came before its removal)
      continue;
    }
    replay.push(...validLines(readFileSync(`${path}.${k}`)));
    seq = Math.max(seq, k);
    leftover = true;
  }
  let fd;
  try {
    fd = openSync(path, "r+");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    fd = openSync(path, "wx+");
    syncDir(path);
  }
  const buf = Buffer.alloc(fstatSync(fd).size);
  for (let off = 0; off < buf.length; ) {
    const k = readSync(fd, buf, off, buf.length - off, off);
    if (k === 0) break;
    off += k;
  }
  let size = buf.lastIndexOf(10) + 1;
  if (size < buf.length) {
    ftruncateSync(fd, size);
    fsyncSync(fd);
  }
  replay.push(...validLines(buf.subarray(0, size)));
  return {
    snapshot,
    lines: replay,
    append(line) {
      if (line.includes(10)) throw new Error(`journal ${path}: a line can't contain "\\n"`);
      const rec = Buffer.concat([line, Buffer.from("\n")]);
      try {
        for (let off = 0; off < rec.length; ) off += writeSync(fd, rec, off, rec.length - off, size + off);
        fsyncSync(fd);
      } catch (e) {
        try { ftruncateSync(fd, size); fsyncSync(fd); } catch {}
        throw new Error(`journal ${path}: ${e.message} (the line was not applied)`);
      }
      size += rec.length;
    },
    rotate() {
      if (size === 0 && !leftover) return null; // (nothing since the last)
      seq++;
      closeSync(fd);
      renameSync(path, `${path}.${seq}`);
      fd = openSync(path, "wx+");
      size = 0;
      syncDir(path);
      leftover = false;
      return seq;
    },
    write(through, router, states) {
      const tmp = `${path}.snapshot.tmp`;
      const out = openSync(tmp, "w");
      try {
        const rec = Buffer.from(`${SNAPSHOT_HEADER}${through} ${shards}\n${JSON.stringify(router)}\n${states.map((t) => t + "\n").join("")}`);
        for (let off = 0; off < rec.length; ) off += writeSync(out, rec, off, rec.length - off, off);
        fsyncSync(out);
      } finally {
        closeSync(out);
      }
      renameSync(tmp, `${path}.snapshot`);
      syncDir(path);
      for (const k of segments()) if (k <= through) unlinkSync(`${path}.${k}`);
      syncDir(path);
    },
    close() { closeSync(fd); },
  };
}

// ---------------------------------------------------------------- router

// text with assignment a (and a ";" beside it) blanked out: what is left
// keeps its columns
function blank(text, a) {
  let from = a.start;
  let to = a.stop;
  const after = /^\s*;/.exec(text.slice(to));
  if (after) to += after[0].length;
  else {
    const before = /;\s*$/.exec(text.slice(0, from));
    if (before) from -= before[0].length;
  }
  return text.slice(0, from) + " ".repeat(to - from) + text.slice(to);
}

/**
 * Run the program (its module's bytes) partitioned as plan says (host/
 * partition.mjs's partitionPlan), in shards + 1 copies. Resolves to the
 * exit status (copy 0's, or 3 if a copy failed inside).
 */
export function runSharded({ bytes, plan, shards, progArgs, exportName, rawArgs, journal, feed, write }) {
  const roots = {}; // root -> the field its lines are routed by
  const merged = {}; // relation (or its errors) of a partition: each copy has some of its members
  for (const p of plan.partitions) {
    Object.assign(roots, p.roots);
    for (const r of p.relations) merged[r] = merged[r + "_error"] = true;
  }
  const next = {}; // root -> the last key given
  const placed = {}; // root (routed by another field) -> key -> shard
  const copies = [];
  return new Promise((resolve) => {
    let status = null;
    let failed = false;
    let exited = 0;
    const entries = []; // lines (and .echo texts), in order
    let emitted = 0;
    let startupDone = false;
    const startupOut = [];
    const restoreOut = []; // each copy's values after a snapshot's restore (--changes)
    const defined = new Map(); // variable -> its place in the order of definitions (copy 0's first values)
    const startIdx = []; // the startup messages each copy is sent (it is done with them: startup's over)
    const pending = []; // a copy's partial stdout line, by copy
    const emitStdoutLine = (copy, entry, text) => {
      // (--changes: a line of the program's own that starts with "%" gets another)
      write(1, Buffer.from((feed && text.startsWith("%") ? "%" : "") + text + "\n"));
    };
    const emitOut = (copy, entry, chunk) => {
      if (chunk.fd === 2) return write(2, chunk.data);
      if (chunk.feed) return write(1, chunk.data);
      let buf = Buffer.concat([pending[copy] ?? Buffer.alloc(0), chunk.data]);
      for (let nl = buf.indexOf(10); nl >= 0; nl = buf.indexOf(10)) {
        emitStdoutLine(copy, entry, buf.subarray(0, nl).toString());
        buf = buf.subarray(nl + 1);
      }
      pending[copy] = buf;
    };
    const flushPending = (copy) => {
      if (pending[copy]?.length) write(1, pending[copy]);
      pending[copy] = Buffer.alloc(0);
    };
    // whether copy c is done with its idx-th message
    const doneWith = (c, idx) => copies[c].got >= idx || copies[c].exited;
    const pump = () => {
      if (!startupDone) {
        if (copies.some((c) => !doneWith(c.k, startIdx[c.k] ?? 0))) return;
        startupDone = true;
        for (const o of startupOut) emitOut(0, null, o.data);
        flushPending(0);
        // (after a restore, each copy says its values: a relation of a
        // partition has each copy's members)
        for (const l of restoreOut[0] ?? []) {
          const m = /^%([A-Za-z_][A-Za-z0-9_]*) = (\[.*\])$/s.exec(l);
          if (m && merged[m[1]]) {
            const items = [];
            for (const lines of restoreOut) {
              const mine = (lines ?? []).find((x) => x.startsWith(`%${m[1]} = `));
              if (mine) items.push(...(listItems(mine.slice(m[1].length + 4)) ?? []));
            }
            write(1, Buffer.from(`%${m[1]} = [${items.join(", ")}]\n`));
          } else {
            write(1, Buffer.from(l + "\n"));
          }
        }
        if (copies[0].exited && copies[0].got < 0) return finish();
      }
      while (emitted < entries.length) {
        const e = entries[emitted];
        if (e.echo !== undefined) {
          write(1, Buffer.concat([e.echo, Buffer.from("\n")]));
        } else if (e.snap) {
          e.snap.reached = true;
          saveSnapshots();
        } else {
          if (e.wait || Object.entries(e.need).some(([c, idx]) => !doneWith(Number(c), idx))) break;
          // copy 0's part of the line (the alarms due by the line's time,
          // and the time), the event's copy's, then copy 0's after (the
          // update giving the event's transaction)
          const own = e.outs.filter((o) => o.copy === e.owner);
          let order = own;
          if (e.owner !== 0) {
            // (the update giving the line's time, the copy's: their output,
            // then what they changed, in the order the variables were
            // defined in, as one update's)
            const line0 = e.outs.filter((o) => o.copy === 0 && o.seq === e.line0);
            const feedOf = (outs) => outs.filter((o) => o.data.feed);
            const rank = (o) => defined.get(/^%([A-Za-z_][A-Za-z0-9_]*)/.exec(o.data.data.toString())[1]) ?? Infinity;
            const a = feedOf(line0);
            const b = feedOf(own);
            const merged = [];
            while (a.length && b.length) merged.push(rank(a[0]) <= rank(b[0]) ? a.shift() : b.shift());
            order = [
              ...e.outs.filter((o) => o.copy === 0 && o.seq < e.line0),
              ...line0.filter((o) => !o.data.feed),
              ...own.filter((o) => !o.data.feed),
              ...merged, ...a, ...b,
              ...e.outs.filter((o) => o.copy === 0 && o.seq > e.line0),
            ];
          }
          for (const o of order) {
            emitOut(o.copy, e, o.data);
            if (o.data.fd === 1 && o !== order[order.length - 1] && order[order.indexOf(o) + 1].copy !== o.copy) flushPending(o.copy);
          }
          flushPending(e.owner);
          flushPending(0);
          if (e.refused) write(2, Buffer.from(e.refused));
        }
        e.outs = null;
        emitted++;
      }
      if (ended && emitted === entries.length && !closed) {
        closed = true;
        for (const c of copies) send(c, null);
      }
    };
    let ended = false;
    let closed = false;
    const finish = () => {
      if (status !== null) return;
      status = failed ? 3 : (copies[0].status ?? 0);
      for (const c of copies) if (!c.exited) c.worker.terminate();
      journalFile?.close();
      resolve(status);
    };
    // send a message to a copy: its number (1, 2, ...), which the copy is
    // done with when copy.got reaches it
    const send = (c, msg) => {
      c.port.postMessage(msg === null ? { eof: true } : msg);
      Atomics.add(c.sig, 0, 1);
      Atomics.notify(c.sig, 0);
      return ++c.sent;
    };
    // copy 0's messages, in order; one waits for a shard's event, to give
    // copy 0 the transactions it says (plan.transaction)
    const queue0 = [];
    // snapshots asked for, oldest first: each is written once every copy
    // has printed its state, and every line before it is done with
    const snaps = [];
    let restored = null; // the router's state from the journal's snapshot
    const saveSnapshots = () => {
      while (snaps.length > 0 && snaps[0].got === copies.length && snaps[0].reached) {
        const snap = snaps.shift();
        if (snap.failed) {
          write(2, Buffer.from(`run.mjs: snapshot of ${journal} failed (its segments stay, replayed on start)\n`));
          continue;
        }
        try {
          journalFile.write(snap.seq, snap.router, snap.states);
        } catch (e) {
          write(2, Buffer.from(`run.mjs: snapshot of ${journal} failed: ${e.message}\n`));
        }
      }
    };
    const reports = plan.transaction || plan.time; // (shards say what their events did)
    const feed0 = () => {
      while (queue0.length > 0) {
        const q = queue0[0];
        if (q.wait) {
          // the shard is done with the event: copy 0 gets the line (its
          // time, if the event stood, after the alarms due by then, as one
          // program fires them), then the event's transactions
          const e = q.wait;
          if (!doneWith(e.owner, e.need[e.owner])) return;
          const c0 = copies[0];
          let line = "";
          if (e.time && e.applied !== undefined) {
            send(c0, { n: e.n, text: "\0alarms " + e.time.value });
            if (e.applied) {
              if (plan.transaction) send(c0, { n: e.n, text: "\0quiet" });
              line = e.time.text;
            }
          }
          e.need[0] = send(c0, { n: e.n, text: line });
          e.line0 = e.need[0]; // (what copy 0 prints before: the alarms'; after: the transactions')
          e.txns.forEach((t, i) => {
            // (a line whose last value is the time: that is its event, as
            // one program has it, with the errors of the shard's event)
            if (i === 0 && e.time?.last) {
              const m = /^struct\(errors = (\[.*?\]), event = /.exec(t);
              if (m) t = `struct(errors = ${m[1]}, event = ${e.time.value}, event_name = "time")`;
            }
            e.need[0] = send(c0, { n: e.n, text: "\0transaction " + t });
          });
          e.wait = false;
        } else {
          const idx = send(copies[0], q.msg);
          if (q.entry) q.entry.need[0] = q.entry.line0 = idx;
        }
        queue0.shift();
      }
    };
    for (let k = 0; k <= shards; k++) {
      const { port1, port2 } = new MessageChannel();
      const signal = new SharedArrayBuffer(4);
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { role: "shard", k, bytes, progArgs, exportName, rawArgs, signal, port: port2 },
        transferList: [port2],
        resourceLimits: { stackSizeMb: 256 },
      });
      const c = { k, worker, port: port1, sig: new Int32Array(signal), got: -1, sent: 0, exited: false, status: null, hrecv: "", snaps: [] };
      copies.push(c);
      // a shard says its events' transactions, instead of giving them
      if (k > 0 && reports) send(c, { n: -1, text: "\0report" });
      // (each says what its lines change; copy 0, every value first)
      if (feed) send(c, { n: -1, text: "\0changes" });
      startIdx[k] = c.sent;
      port1.on("message", (m) => {
        if (m.t === "out") {
          const e = m.line < 0 ? null : entries[lineAt[m.line]];
          const data = Buffer.from(m.data);
          if (m.fd === 2 && m.line === DUMP) return write(2, data); // (why a snapshot failed)
          const chunk = { fd: m.fd, data };
          if (m.line < 0) { if (k === 0 && m.line === -1) startupOut.push({ data: chunk }); }
          else if (e && (e.owner === k || k === 0)) e.outs.push({ copy: k, seq: m.seq, data: chunk });
        } else if (m.t === "host") {
          // what the copy tells its host, a line each: "transaction <value>"
          // and "applied 0|1" (the line's event's, for copy 0), "snapshot
          // <state>" (a snapshot's), "%..." (what changed: --changes)
          const text = c.hrecv + m.text;
          const cut = text.lastIndexOf("\n") + 1;
          c.hrecv = text.slice(cut);
          const e = m.line < 0 ? null : entries[lineAt[m.line]];
          for (const l of text.slice(0, cut).split("\n").slice(0, -1)) {
            if (l.startsWith("transaction ")) e?.txns.push(l.slice("transaction ".length));
            else if (l.startsWith("write_failed ")) {
              // (files not written, for the program to know: see run.mjs.
              // The line comes after those already sent.)
              if (m.line >= liveFrom) route(Buffer.from(l.replace(" ", " : ")), false);
            } else if (l.startsWith("applied ")) { if (e) e.applied = l.endsWith("1"); }
            else if (l.startsWith("snapshot ")) {
              const snap = c.snaps.shift();
              const state = l.slice("snapshot ".length);
              if (state === "failed") snap.failed = true;
              else snap.states[k] = state;
              snap.got++;
              saveSnapshots();
            } else if (l.startsWith("%") && feed) {
              const chunk = { fd: 1, data: Buffer.from(l + "\n"), feed: true };
              if (m.line === RESTORE) (restoreOut[k] ??= []).push(l);
              else if (m.line < 0) {
                if (k === 0 && m.line === -1) {
                  startupOut.push({ data: chunk });
                  const d = /^%([A-Za-z_][A-Za-z0-9_]*) = /.exec(l);
                  if (d && !defined.has(d[1])) defined.set(d[1], defined.size);
                }
              } else if (e && (e.owner === k || k === 0)) e.outs.push({ copy: k, seq: m.seq, data: chunk });
            }
          }
        } else if (m.t === "next") {
          c.got = m.got;
        } else if (m.t === "exit") {
          c.exited = true;
          c.status = m.status;
          if (m.status === 3) failed = true;
          exited++;
          port1.close();
          if (m.status !== 0 && m.line < 0 && k === 0) { pump(); return finish(); }
        }
        feed0();
        pump();
        if (exited === copies.length) finish();
      });
      worker.on("error", (e) => {
        write(2, Buffer.from(`${e.stack || e}\n`));
        failed = true;
        c.exited = true;
        exited++;
        feed0();
        pump();
        if (exited === copies.length) finish();
      });
    }
    const lineAt = []; // line number -> its entry
    let liveFrom = 0; // the first line not replayed, or the last that is
    let n = 0;
    const route = (line, journaled) => {
      const text = line.toString();
      if (text.trim() === ".snapshot") {
        if (!journalFile) {
          write(2, Buffer.from("run.mjs: .snapshot needs a journal to keep it in (--journal=FILE): ignored\n"));
          return;
        }
        const seq = journalFile.rotate();
        if (seq === null) return;
        const snap = {
          seq,
          router: {
            n,
            next: Object.fromEntries(Object.entries(next).map(([r, v]) => [r, String(v)])),
            placed: Object.fromEntries(Object.entries(placed).map(([r, m]) => [r, [...m]])),
          },
          states: [],
          got: 0,
          failed: false,
          reached: false,
        };
        snaps.push(snap);
        entries.push({ snap });
        for (const c of copies) c.snaps.push(snap);
        for (const c of copies.slice(1)) send(c, { n: DUMP, text: "\0trydump" });
        queue0.push({ msg: { n: DUMP, text: "\0trydump" } });
        feed0();
        pump();
        return;
      }
      if (line[0] === 0) {
        write(2, Buffer.from("run.mjs: a line of standard input starting with a NUL byte: ignored\n"));
        return;
      }
      if (text.startsWith(".echo ") || text === ".echo") {
        entries.push({ echo: line.subarray(6) });
        pump();
        return;
      }
      let owner = 0;
      let out = text;
      let timeAt = null; // the time it gives with a shard's event (plan.time)
      let refused = null;
      const as = assignments(text);
      if (as === null) {
        // (not a line the router understands: the program says what is
        // wrong with it, unless it may be a root's member)
        // (any of its parts: `time : 1; x : ...` too)
        for (const m of text.matchAll(/(?:^|;)\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/g)) {
          if (roots[m[1]] !== undefined) refused = "can't read it: a root's line is read by the router, and this one has a syntax error, or what the router doesn't read (an escape such as \\x or \\u, bytes)";
        }
      } else {
        const owners = new Set();
        for (let ai = as.length - 1; ai >= 0; ai--) {
          // (from the last: a key added doesn't move what is before it)
          const a = as[ai];
          const field = roots[a.name];
          if (field === undefined) {
            if (plan.time && a.name === "time" && timeAt === null) timeAt = a;
            else owners.add(0);
            continue;
          }
          if (a.value === null) { refused = `${a.name}'s member isn't a struct(...)`; break; }
          const { fields, toks } = a.value;
          let key;
          if (fields[field] === undefined) {
            if (field !== "id") { refused = `${a.name}'s member has no ${field}, the field it is routed by`; break; }
            if (plan.once[a.name]) { owners.add(1); continue; } // (`once fill.id`: it needs a key of its own; the program refuses it, in any shard)
            const id = (next[a.name] ?? 0n) + 1n;
            next[a.name] = id;
            key = `n:${id}`;
            // (the key, before the struct's ")": nothing before it moves)
            const add = (a.value.empty ? "" : ", ") + `id = ${id}`;
            out = out.slice(0, a.value.close) + add + out.slice(a.value.close);
            if (timeAt !== null && timeAt.start > a.value.close) {
              timeAt = { start: timeAt.start + add.length, stop: timeAt.stop + add.length, valueAt: timeAt.valueAt + add.length };
            }
          } else {
            const kt = keyText(toks, fields[field]);
            if (kt === null) { refused = `${a.name}'s ${field} isn't a plain key (a number, a string, a bool)`; break; }
            key = kt[0];
          }
          if (fields.id !== undefined) {
            const it = keyText(toks, fields.id);
            if (it && it[0].startsWith("n:")) {
              const v = BigInt(it[0].slice(2));
              if (v > (next[a.name] ?? 0n)) next[a.name] = v;
            }
          }
          const s = shardOf(key, shards);
          if (field !== "id" && fields.id !== undefined) {
            const it = keyText(toks, fields.id);
            const at = (placed[a.name] ??= new Map());
            if (it) {
              if (at.has(it[0]) && at.get(it[0]) !== s) { refused = `${a.name} ${it[0].slice(2)} would move to another shard`; break; }
              at.set(it[0], s);
            }
          }
          owners.add(s);
        }
        if (timeAt !== null && (owners.size === 0 || owners.has(0))) { owners.add(0); timeAt = null; }
        if (!refused && owners.size > 1) refused = "it gives values to variables that run apart (a line can give one shard's, or the rest of the program's)";
        if (!refused && owners.size === 1) owner = [...owners][0];
      }
      if (refused) { owner = 0; out = text; timeAt = null; }
      const outLine = out === text ? line : Buffer.from(out);
      if (journalFile && !journaled) journalFile.append(outLine);
      const entry = { n, owner, outs: [], need: {}, txns: [], wait: false, refused: refused && `run.mjs: line ${n + 1}: ${refused}: not applied\n` };
      lineAt[n] = entries.length;
      entries.push(entry);
      if (refused) {
        queue0.push({ msg: { n, text: "" }, entry });
        for (const c of copies.slice(1)) send(c, { n, text: "" });
      } else if (owner === 0) {
        queue0.push({ msg: { n, text: out }, entry });
        for (const c of copies.slice(1)) send(c, { n, text: "" });
      } else {
        // (the time to copy 0, the event to its shard: each blanks out the
        // other's part)
        const own = timeAt === null ? out : blank(out, timeAt);
        for (const c of copies.slice(1)) {
          const idx = send(c, { n, text: c.k === owner ? own : "" });
          if (c.k === owner) entry.need[owner] = idx;
        }
        if (timeAt !== null) {
          entry.time = {
            text: out.slice(0, timeAt.stop).replace(/[^\s]/g, (ch, i) => (i < timeAt.start ? " " : ch)),
            value: out.slice(timeAt.valueAt, timeAt.stop),
            last: out.slice(timeAt.stop).trim() === "",
          };
        }
        if (reports) {
          entry.wait = true;
          queue0.push({ wait: entry });
        } else {
          queue0.push({ msg: { n, text: "" }, entry });
        }
      }
      n++;
      feed0();
      pump();
    };
    let journalFile = null;
    if (journal) {
      try {
        journalFile = journalOpen(journal, shards);
      } catch (e) {
        write(2, Buffer.from(`run.mjs: ${e.message}\n`));
        for (const c of copies) c.worker.terminate();
        resolve(3);
        return;
      }
      const snap = journalFile.snapshot;
      if (snap) {
        restored = snap.router;
        n = restored.n;
        for (const [r, v] of Object.entries(restored.next)) next[r] = BigInt(v);
        for (const [r, m] of Object.entries(restored.placed)) placed[r] = new Map(m);
        for (const c of copies.slice(1)) startIdx[c.k] = send(c, { n: RESTORE, text: "\0restore " + snap.states[c.k] });
        startIdx[0] = send(copies[0], { n: RESTORE, text: "\0restore " + snap.states[0] });
      }
      liveFrom = n + Math.max(0, journalFile.lines.length - 1);
      for (const l of journalFile.lines) route(l, true);
    }
    // standard input, read as it comes (copies apply lines meanwhile)
    let rest = Buffer.alloc(0);
    const input = createReadStream(null, { fd: 0, autoClose: false });
    input.on("data", (chunk) => {
      rest = Buffer.concat([rest, chunk]);
      for (let nl = rest.indexOf(10); nl >= 0; nl = rest.indexOf(10)) {
        let line = rest.subarray(0, nl);
        if (line[line.length - 1] === 13) line = line.subarray(0, line.length - 1);
        rest = rest.subarray(nl + 1);
        route(Buffer.from(line), false);
      }
    });
    const end = () => {
      if (ended) return;
      if (rest.length) route(Buffer.from(rest[rest.length - 1] === 13 ? rest.subarray(0, rest.length - 1) : rest), false);
      ended = true;
      pump();
    };
    input.on("end", end);
    input.on("error", (e) => {
      if (e.code !== "EOF") write(2, Buffer.from(`run.mjs: standard input: ${e.message}\n`));
      end();
    });
  });
}
