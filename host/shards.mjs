// shards.mjs — run a reactive program partitioned by key (host/run.mjs's
// --shards=N; EXTENSIONS.md, "Partitions").
//
// partition/partition.rey finds the relations that can run apart: each a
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
// line that gives values to variables of different copies, a root's
// member that isn't a struct, or that lacks the field it is routed by
// (when that isn't `id`), or that would move a key to another shard.
//
// raisinserve's observers (`%serve x <value>`) print a relation of a
// partition as each copy has it: the router prints the relation as one
// program would have it instead, every copy's members, in the order they
// were last changed in. And `%serve transaction ...`, which a copy prints
// only when its own value changes, is printed again when a line's copy
// has another one than the last printed.
//
// --journal=FILE: each line (as routed: with its key) is appended to FILE
// before it is applied, and FILE's lines are replayed on start; snapshots
// aren't supported (yet).
import {
  closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, openSync, readSync, readdirSync, writeSync,
} from "node:fs";
import { createReadStream } from "node:fs";
import { basename, dirname } from "node:path";
import { MessageChannel, Worker, isMainThread, receiveMessageOnPort, workerData } from "node:worker_threads";
import { loadModule, runModule } from "./wasmhost.mjs";

// ------------------------------------------------------------ the copies

function shardWorker() {
  const { bytes, progArgs, exportName, rawArgs, signal, port } = workerData;
  const sig = new Int32Array(signal);
  let seen = 0;
  let line = -1; // the line being applied (-1: startup)
  const readLine = (before) => {
    if (before !== 0) return null;
    port.postMessage({ t: "next", line });
    for (;;) {
      const m = receiveMessageOnPort(port);
      if (m) {
        if (m.message.eof) return null;
        line = m.message.n;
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
      stdout: (b) => port.postMessage({ t: "out", fd: 1, data: Buffer.from(b), line }),
      stderr: (s) => port.postMessage({ t: "out", fd: 2, data: Buffer.from(s), line }),
      readLine,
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

// The tokens of a line of standard input (as compiler/ext/reactive.rey's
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
    const a = { name: n.v, value: null };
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
    out.push(a);
    if (j < toks.length && toks[j].v !== ";") return null;
    i = j + 1;
  }
  return out;
}

// FNV-1a: which of n shards a key's text goes to (1..n)
function shardOf(text, n) {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(text)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return 1 + (h % n);
}

// --------------------------------------------------- merged relations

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

function journalOpen(path) {
  const base = basename(path) + ".";
  if (existsSync(`${path}.snapshot`) || readdirSync(dirname(path)).some((f) => f.startsWith(base) && /^[1-9][0-9]*$/.test(f.slice(base.length)))) {
    throw new Error(`journal ${path}: it has a snapshot, which --shards can't restore (yet)`);
  }
  let fd;
  try {
    fd = openSync(path, "r+");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    fd = openSync(path, "wx+");
  }
  const data = Buffer.alloc(fstatSync(fd).size);
  for (let off = 0; off < data.length; ) {
    const n = readSync(fd, data, off, data.length - off, off);
    if (n === 0) break;
    off += n;
  }
  let size = data.lastIndexOf(10) + 1;
  if (size < data.length) {
    ftruncateSync(fd, size);
    fsyncSync(fd);
  }
  const lines = [];
  for (let at = 0; at < size; ) {
    const nl = data.indexOf(10, at);
    lines.push(Buffer.from(data.subarray(at, nl)));
    at = nl + 1;
  }
  return {
    lines,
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
    close() { closeSync(fd); },
  };
}

// ---------------------------------------------------------------- router

/**
 * Run the program (its module's bytes) partitioned as plan says (host/
 * partition.mjs's partitionPlan), in shards + 1 copies. Resolves to the
 * exit status (copy 0's, or 3 if a copy failed inside).
 */
export function runSharded({ bytes, plan, shards, progArgs, exportName, rawArgs, journal, write }) {
  const roots = {}; // root -> the field its lines are routed by
  const merged = {}; // relation (or its errors) whose %serve lines are merged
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
    // the merging of %serve lines: relation -> copy -> [[text, line]]
    const lists = {};
    const lastTxn = []; // copy -> its last %serve transaction text
    let shownTxn = null;
    let txnSeen = false;
    const pending = []; // a copy's partial stdout line, by copy
    const emitStdoutLine = (copy, entry, text) => {
      const m = /^%serve ([A-Za-z_][A-Za-z0-9_]*) (.*)$/s.exec(text);
      if (m && merged[m[1]]) {
        const items = listItems(m[2]);
        if (items !== null) {
          const mine = (lists[m[1]] ??= [])[copy] ?? [];
          // members kept (in order) keep when they were changed; the rest
          // were changed in this line
          const out = [];
          let j = 0;
          let k = 0;
          for (; k < items.length; k++) {
            let f = j;
            while (f < mine.length && mine[f][0] !== items[k]) f++;
            if (f === mine.length) break;
            out.push(mine[f]);
            j = f + 1;
          }
          for (; k < items.length; k++) out.push([items[k], entry ? entry.n : -1]);
          lists[m[1]][copy] = out;
          const all = [];
          lists[m[1]].forEach((l, c) => l && l.forEach((it, i) => all.push([it[1], c, i, it[0]])));
          all.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
          write(1, Buffer.from(`%serve ${m[1]} [${all.map((a) => a[3]).join(", ")}]\n`));
          return;
        }
      }
      if (m && m[1] === "transaction") {
        txnSeen = true;
        lastTxn[copy] = m[2];
        shownTxn = m[2];
        if (entry) entry.txnShown = true;
      }
      write(1, Buffer.from(text + "\n"));
    };
    const emitOut = (copy, entry, chunk) => {
      if (chunk.fd === 2) return write(2, chunk.data);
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
    const pump = () => {
      if (!startupDone) {
        if (copies[0].done < -1 && !copies[0].exited) return;
        startupDone = true;
        for (const o of startupOut) emitOut(0, null, o);
        flushPending(0);
        for (let c = 1; c < copies.length; c++) lastTxn[c] = lastTxn[0];
        if (copies[0].exited && copies[0].done < -1) return finish();
      }
      while (emitted < entries.length) {
        const e = entries[emitted];
        if (e.echo !== undefined) {
          write(1, Buffer.concat([e.echo, Buffer.from("\n")]));
        } else {
          const c = copies[e.owner];
          if (c.done < e.n && !c.exited) break;
          for (const o of e.out) emitOut(e.owner, e, o);
          flushPending(e.owner);
          // (a copy prints transaction only when its own changes)
          if (txnSeen && e.event && !e.txnShown && lastTxn[e.owner] !== undefined && lastTxn[e.owner] !== shownTxn &&
              !e.out.some((o) => o.fd === 2 && /^<stdin>:\d+:\d+: /.test(o.data.toString()))) {
            shownTxn = lastTxn[e.owner];
            write(1, Buffer.from(`%serve transaction ${shownTxn}\n`));
          }
          if (e.refused) write(2, Buffer.from(e.refused));
        }
        e.out = null;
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
    const send = (c, msg) => {
      c.port.postMessage(msg === null ? { eof: true } : msg);
      Atomics.add(c.sig, 0, 1);
      Atomics.notify(c.sig, 0);
    };
    for (let k = 0; k <= shards; k++) {
      const { port1, port2 } = new MessageChannel();
      const signal = new SharedArrayBuffer(4);
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { role: "shard", bytes, progArgs, exportName, rawArgs, signal, port: port2 },
        transferList: [port2],
        resourceLimits: { stackSizeMb: 256 },
      });
      const c = { k, worker, port: port1, sig: new Int32Array(signal), done: -2, exited: false, status: null };
      copies.push(c);
      port1.on("message", (m) => {
        if (m.t === "out") {
          const data = { fd: m.fd, data: Buffer.from(m.data) };
          if (m.line < 0) { if (k === 0) startupOut.push(data); }
          else if (entries[lineAt[m.line]]?.owner === k) entries[lineAt[m.line]].out.push(data);
        } else if (m.t === "next") {
          c.done = m.line;
        } else if (m.t === "exit") {
          c.exited = true;
          c.status = m.status;
          if (m.status === 3) failed = true;
          exited++;
          port1.close();
          if (m.status !== 0 && m.line < 0 && k === 0) { pump(); return finish(); }
        }
        pump();
        if (exited === copies.length) finish();
      });
      worker.on("error", (e) => {
        write(2, Buffer.from(`${e.stack || e}\n`));
        failed = true;
        c.exited = true;
        exited++;
        pump();
        if (exited === copies.length) finish();
      });
    }
    const lineAt = []; // line number -> its entry
    let n = 0;
    const route = (line, journaled) => {
      const text = line.toString();
      if (text.trim() === ".snapshot") {
        write(2, Buffer.from("run.mjs: .snapshot isn't supported with --shards: ignored\n"));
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
      let out = line;
      let refused = null;
      const as = assignments(text);
      const event = as !== null && as.length > 0;
      if (as === null) {
        // (not a line the router understands: the program says what is
        // wrong with it, unless it may be a root's member)
        const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(text);
        if (m && roots[m[1]] !== undefined) refused = "can't read it: a key it gives isn't plain";
      } else {
        const owners = new Set();
        let rewritten = text;
        for (const a of as) {
          const field = roots[a.name];
          if (field === undefined) { owners.add(0); continue; }
          if (a.value === null) { refused = `${a.name}'s member isn't a struct(...)`; break; }
          const { fields, toks } = a.value;
          let key;
          if (fields[field] === undefined) {
            if (field !== "id") { refused = `${a.name}'s member has no ${field}, the field it is routed by`; break; }
            const id = (next[a.name] ?? 0n) + 1n;
            next[a.name] = id;
            key = `n:${id}`;
            // (the key, before the struct's ")": nothing before it moves)
            rewritten = rewritten.slice(0, a.value.close) + (a.value.empty ? "" : ", ") + `id = ${id}` + rewritten.slice(a.value.close);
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
        if (!refused && owners.size > 1) refused = "it gives values to variables that run apart (a line can give one shard's, or the rest of the program's)";
        if (!refused && owners.size === 1) owner = [...owners][0];
        if (!refused && rewritten !== text) out = Buffer.from(rewritten);
      }
      if (journalFile && !journaled) journalFile.append(out);
      const entry = { n, owner: refused ? 0 : owner, out: [], event: event && !refused, refused: refused && `run.mjs: line ${n + 1}: ${refused}: not applied\n` };
      lineAt[n] = entries.length;
      entries.push(entry);
      for (const c of copies) send(c, { n, text: refused || c.k !== entry.owner ? "" : out });
      n++;
      pump();
    };
    let journalFile = null;
    if (journal) {
      try {
        journalFile = journalOpen(journal);
      } catch (e) {
        write(2, Buffer.from(`run.mjs: ${e.message}\n`));
        for (const c of copies) c.worker.terminate();
        resolve(3);
        return;
      }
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
