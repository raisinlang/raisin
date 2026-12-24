// backup.mjs — backups of a journal and what is beside it (host/run.mjs
// --backup, --restore, which bin/raisinserve's run; EXTENSIONS.md, "Backup
// and restore"). A backup is made beside the program that runs: its journal
// is only ever added to, so that the lines there at one moment are all it
// takes. A second one to the same directory adds what is new.
//
// DIR/backup.json    what the backup holds, replaced last, whole:
//   version          1
//   journal          the journal's name
//   at               when it was made (Unix time)
//   runs             [run]: a journal begins again at a `.snapshot`, and when
//                    its program is rolled back. The last run is the one that
//                    was there; those before it are kept, for going back to a
//                    time before that. Each run: {
//     segment        the number of the journal's segment before it
//     began          when a rollback began it (Unix time), or null
//     journal        a log (below): FILE
//     base           files: FILE.snapshot, FILE.<n>
//     state          files: FILE.state, or none
//     beside         files: FILE.releases/..., FILE.calls
//     times          a log: FILE.times (times.mjs)
//     history }      a log: FILE.history
// DIR/data/<sha256>.gz   contents, by their hash (before gzip)
// DIR/lock           the process that adds to the backup now
//
// A log is a file that is only added to: {size, parts: [{from, to, lines,
// key}]}, the parts in order, each a stretch of its bytes, with so many lines'
// ends. What is new becomes a part,
// taken together with those before it that aren't larger, so that there are
// few of them however many backups are made. A file: {name: what comes after
// FILE, key, size, mtime}, of which the last two tell whether it was changed.
import { createHash } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { shardsState } from "./apart.mjs";
import { replaceFile, syncDir } from "./files.mjs";
import { STATE_HEADER, journalLines, linesBefore, readFrom, readSnapshot, readState, restoreLine, segments, snapshotThrough, stateAfter, validLines } from "./journal.mjs";
import { withoutHashes } from "./pack.mjs";
import { checkAt, currentRelease, recordedInputs, recordedKey, releaseProgram, startOf } from "./release.mjs";
import { parseTimes } from "./times.mjs";
import { loadModule } from "./wasmhost.mjs";

const PART = 64 << 20; // bytes: a part that is this large is left as it is
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const text = (n) => n.toLocaleString("en-US");
const events = (n) => `${text(n)} event${n === 1 ? "" : "s"}`;
const megabytes = (n) => (n < 1e5 ? `${Math.ceil(n / 1000)} KB` : `${(n / 1e6).toFixed(1)} MB`);

function localTime(second) {
  const d = new Date(second * 1000);
  const two = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

// ---- the directory

class Backup {
  constructor(dir) {
    this.dir = dir;
    this.data = join(dir, "data");
    const path = join(dir, "backup.json");
    this.made = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
    if (this.made && this.made.version !== 1) throw new Error(`${dir} is a backup of another version of raisin`);
  }

  pathOf(key) {
    return join(this.data, `${key}.gz`);
  }

  put(data) {
    const key = sha256(data);
    if (!existsSync(this.pathOf(key))) replaceFile(this.pathOf(key), gzipSync(data));
    return key;
  }

  get(key) {
    let data;
    try {
      data = gunzipSync(readFileSync(this.pathOf(key)));
    } catch (e) {
      throw new Error(`the backup is damaged: ${this.pathOf(key)}: ${e.message}`);
    }
    if (sha256(data) !== key) throw new Error(`the backup is damaged: ${this.pathOf(key)} has other contents than it had`);
    return data;
  }

  // The bytes of a log, all of them.
  text(log) {
    return Buffer.concat(log.parts.map((p) => this.get(p.key)));
  }

  keys() {
    return new Set(this.made.runs.flatMap((r) =>
      [...[r.journal, r.times, r.history].flatMap((l) => l.parts), ...r.base, ...r.state, ...r.beside].map((x) => x.key)));
  }

  // The bytes the data takes.
  size() {
    let n = 0;
    for (const key of this.keys()) n += statSync(this.pathOf(key)).size;
    return n;
  }

  save(made) {
    this.made = made;
    replaceFile(join(this.dir, "backup.json"), Buffer.from(JSON.stringify(made, null, 1) + "\n"));
    const keys = this.keys();
    for (const f of readdirSync(this.data)) {
      const m = /^([0-9a-f]{64})\.gz(\.tmp)?$/.exec(f);
      if (m && (m[2] || !keys.has(m[1]))) rmSync(join(this.data, f));
    }
  }

  // f(the backup), with no process adding to it meanwhile, unless this one
  // can only read it.
  still(f) {
    try {
      return this.locked(() => f(new Backup(this.dir)));
    } catch (e) {
      if (!["EACCES", "EPERM", "EROFS"].includes(e.code) || e.path !== join(this.dir, "lock")) throw e;
    }
    return f(this);
  }

  // f(), with no other process adding to it.
  locked(f) {
    const path = join(this.dir, "lock");
    const mine = `${hostname()} ${process.pid} ${startOf(process.pid)}`;
    for (;;) {
      try {
        const fd = openSync(path, "wx");
        writeSync(fd, mine + "\n");
        closeSync(fd);
        break;
      } catch (e) {
        if (e.code !== "EEXIST") throw e;
      }
      const [host, pid, start] = readFileSync(path, "utf8").trim().split(" ");
      if (host !== hostname() || !pid || runs(Number(pid), start ?? "")) {
        throw new Error(`another backup to it is being made (${host} ${pid}; if not, remove ${path})`);
      }
      rmSync(path, { force: true }); // (it was killed)
    }
    try {
      return f();
    } finally {
      rmSync(path, { force: true });
    }
  }
}

function runs(pid, start) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code !== "EPERM") return false;
  }
  return startOf(pid) === start;
}

// ---- backing up

const NEW = { size: 0, parts: [] };

const partOf = (backup, from, data) => ({ from, to: from + data.length, lines: countLines(data), key: backup.put(data) });

// The log with what the file at path has more, up to `to`.
function added(backup, log, path, to) {
  let from = log.size;
  if (to === from) return log;
  const parts = [...log.parts];
  while (parts.length > 0 && parts.at(-1).to - parts.at(-1).from < Math.min(PART, 2 * (to - from))) from = parts.pop().from;
  for (; from < to; from = parts.at(-1).to) {
    const end = Math.min(to, from + PART);
    parts.push(partOf(backup, from, readFrom(path, from, end)));
  }
  return { size: to, parts };
}

// The hash of the last bytes (64 KiB at most) of a log, as checkAt()'s of the
// file that it is of.
function endOf(backup, log) {
  let end = Buffer.alloc(0);
  for (let i = log.parts.length - 1; i >= 0 && end.length < 1 << 16; i--) end = Buffer.concat([backup.get(log.parts[i].key), end]);
  return sha256(end.subarray(Math.max(0, end.length - (1 << 16))));
}

const goesOn = (backup, log, path) => log.size === 0 || checkAt(path, log.size) === endOf(backup, log);

// The bytes of the whole lines in the file at path; 0 if there is none.
function wholeSize(path) {
  let size;
  try {
    size = statSync(path).size;
  } catch (e) {
    if (e.code === "ENOENT") return 0;
    throw e;
  }
  for (let step = 1 << 16; ; step *= 16) {
    const from = Math.max(0, size - step);
    const nl = readFrom(path, from, size).lastIndexOf(10);
    if (nl >= 0) return from + nl + 1;
    if (from === 0) return 0;
  }
}

// A file that is only added to, but may have been replaced by another.
function addedOrAnew(backup, log, path) {
  const size = wholeSize(path);
  return added(backup, size >= log.size && goesOn(backup, log, path) ? log : NEW, path, size);
}

// The files, by what comes after the journal's name, as they are now. before:
// as they were, of which those unchanged aren't read again.
function filesNow(backup, path, names, before) {
  const had = new Map(before.map((f) => [f.name, f]));
  return names.map((name) => {
    const { size, mtimeMs: mtime } = statSync(path + name);
    const old = had.get(name);
    if (old && old.size === size && old.mtime === mtime) return old;
    const data = readFileSync(path + name);
    // (a log's last line may be being written)
    const whole = /^\.calls$|\/(sent|replaced)$/.test(name) ? data.subarray(0, data.lastIndexOf(10) + 1) : data;
    return { name, key: backup.put(whole), size, mtime };
  });
}

const baseNames = (path) => [...(existsSync(`${path}.snapshot`) ? [".snapshot"] : []), ...segments(path).map((n) => `.${n}`)];

// What the current release and the one before it have in FILE.releases, and
// which one is current (but not what is made from it again).
function releaseNames(path) {
  const root = `${path}.releases`;
  if (!existsSync(join(root, "current"))) return [];
  const out = [".releases/current"];
  const walk = (dir) => {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      const at = `${dir}/${e.name}`;
      if (e.isDirectory() && !/^\d+\/site$/.test(at)) walk(at);
      else if (e.isFile() && !e.name.endsWith(".tmp")) out.push(`.releases/${at}`);
    }
  };
  for (const e of readdirSync(root)) if (/^\d+$/.test(e)) walk(e);
  return out;
}

const lastSegment = (path) => Math.max(snapshotThrough(path), ...segments(path));

// What tells that the journal at path was begun again, or its release was, or
// that this is being done.
function phase(path) {
  const current = join(`${path}.releases`, "current");
  return {
    is: JSON.stringify([statSync(path, { throwIfNoEntry: false })?.ino, lastSegment(path), existsSync(current) ? readFileSync(current, "utf8") : ""]),
    settled: !currentRelease(path)?.pending && existsSync(path),
  };
}

// The run (of the backup) that journal `path` went on from, with the lines
// that came after the last backup: they are where a `.snapshot` or a
// rollback put them. Returns the run, and whether they were found.
function finished(backup, path, run, now) {
  const n = run.segment + 1;
  const root = `${path}.releases`;
  const places = [[`${path}.${n}`, null]];
  if (existsSync(root)) for (const d of readdirSync(root)) if (d.startsWith("events-")) places.push([join(root, d, String(n)), join(root, d, "times")]);
  for (const [file, times] of places) {
    if (!existsSync(file) || !goesOn(backup, run.journal, file)) continue;
    const journal = added(backup, run.journal, file, wholeSize(file));
    if (times && existsSync(times)) return [{ ...run, journal, times: addedOrAnew(backup, run.times, times) }, true];
    if (journal.size === run.journal.size) return [run, true];
    // (when those came isn't known: by now)
    const marks = Buffer.concat([backup.text(run.times), Buffer.from(`${run.times.size ? "" : `raisin times 1 ${run.segment}\n`}${run.journal.size} ${now}\n`)]);
    return [{ ...run, journal, times: { size: marks.length, parts: [partOf(backup, 0, marks)] } }, true];
  }
  return [run, false];
}

const countLines = (data) => {
  let n = 0;
  for (let at = data.indexOf(10); at >= 0; at = data.indexOf(10, at + 1)) n++;
  return n;
};

/** Back up the journal at path to dir. Returns the exit status. */
export function backUp(path, dir, print) {
  if (!existsSync(path)) throw new Error(`there is no journal ${path}`);
  if (existsSync(dir) && readdirSync(dir).some((f) => f !== "lock") && !existsSync(join(dir, "backup.json"))) {
    // (one that was cut short has only its data)
    if (readdirSync(dir).some((f) => f !== "lock" && f !== "data" && f !== "backup.json.tmp")) throw new Error(`${dir} has files, but isn't a backup`);
  }
  mkdirSync(join(dir, "data"), { recursive: true, mode: 0o700 });
  return new Backup(dir).locked(() => {
    const backup = new Backup(dir); // (as the last one left it)
    const first = !backup.made;
    const pause = new Int32Array(new SharedArrayBuffer(4));
    let run = null;
    let said = "";
    let fresh = 0; // the bytes of the journal that are new
    let runsNow;
    for (let tries = 0; run === null; tries++) {
      if (tries > 0) Atomics.wait(pause, 0, 0, 200);
      const before = phase(path);
      if (!before.settled) {
        if (tries > 50) throw new Error(`${path} is being rolled back, or that was cut short (then start its program first)`);
        continue;
      }
      if (tries > 50) throw new Error(`${path} begins again all the time`);
      try {
        [run, runsNow, fresh, said] = take(backup, path);
      } catch (e) {
        if (e.code !== "ENOENT") throw e; // (a file that was removed meanwhile)
        run = null;
      }
      if (run && phase(path).is !== before.is) run = null;
    }
    const now = Math.floor(Date.now() / 1000);
    backup.save({ version: 1, journal: basename(path), at: now, runs: [...runsNow, run] });
    print(`${localTime(now)}: ${path} is backed up to ${dir}: ${fresh === 0 ? "no new events" : `${megabytes(fresh)} of new events`}, ${text(run.journal.parts.reduce((n, p) => n + p.lines, 0))} in all (${megabytes(backup.size())} there).\n${said}`);
    if (first) {
      print(`It has all that is in the program, so keep it as safe as ${path}.\n`);
      if (existsSync(`${path}.secret`)) print(`It leaves out ${path}.secret, the key that signs logins: after a restore, people log in again.\n`);
    }
    return 0;
  });
}

// What the last run is now, the ones before it, how many bytes of the
// journal are new, and what there is to say.
function take(backup, path) {
  const now = Math.floor(Date.now() / 1000);
  let before = backup.made?.runs ?? [];
  let run = before.at(-1);
  let said = "";
  let fresh = 0;
  const segment = lastSegment(path);
  if (run && segment <= run.segment && !(segment === run.segment && goesOn(backup, run.journal, path))) {
    throw new Error(`${backup.dir} is a backup of another journal: its events aren't those of ${path}`);
  }
  if (run?.segment === segment) before = before.slice(0, -1);
  else {
    if (run) {
      const [done, found] = finished(backup, path, run, now);
      // (it may have begun again more than once, each time with another segment)
      const between = Array.from({ length: segment - run.segment - 1 }, (_, i) => run.segment + 1 + i + 1);
      if (!found || between.some((n) => !segments(path).includes(n))) {
        said = "The journal has begun again since the last backup, and not all events between the two were found: going back to a time then may give fewer.\n";
      }
      fresh += done.journal.size - run.journal.size;
      before = [...before.slice(0, -1), done];
    }
    const rel = currentRelease(path);
    const began = rel?.rolledBack && rel.start.segment === segment ? Math.floor(Date.parse(rel.date) / 1000) : null;
    run = { segment, began, journal: NEW, base: [], state: [], beside: [], times: NEW, history: run?.history ?? NEW };
  }
  // The state comes before the journal, which so has all that it holds. What
  // is beside the journal comes after it: it may tell of later events, which
  // restoring takes out.
  const state = existsSync(`${path}.state`) ? filesNow(backup, path, [".state"], run.state) : [];
  const journal = added(backup, run.journal, path, wholeSize(path));
  fresh += journal.size - run.journal.size;
  const beside = filesNow(backup, path, [...releaseNames(path), ...(existsSync(`${path}.calls`) ? [".calls"] : [])], run.beside);
  return [{
    ...run,
    journal,
    state,
    beside,
    base: filesNow(backup, path, baseNames(path), run.base),
    times: addedOrAnew(backup, run.times, `${path}.times`),
    history: addedOrAnew(backup, run.history, `${path}.history`),
  }, before, fresh, said];
}

// ---- restoring

function opened(dir) {
  const backup = new Backup(dir);
  if (!backup.made) throw new Error(`${dir} is not a backup`);
  return backup;
}

// --until's text: {event: N} or {second}.
export function parseUntil(s) {
  if (/^[1-9][0-9]*$/.test(s)) return { event: Number(s) };
  const m = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d)(:\d\d)?(Z|[+-]\d\d:\d\d)?$/.exec(s);
  if (m) {
    const ms = Date.parse(`${m[1]}T${m[2]}${m[3] ?? ":00"}${m[4] ?? ""}`);
    if (!Number.isNaN(ms) && new Date(`${m[1]}T00:00Z`).getUTCDate() === Number(m[1].slice(8))) return { second: ms / 1000 };
  }
  throw new Error(`--until=${s}: want a time, "2026-12-24 14:05" (this machine's; or with :SS, and Z or +HH:MM), or the number of an event`);
}

// The lines that end in a log's first `end` bytes.
function linesTo(backup, log, end) {
  let n = 0;
  for (const p of log.parts) {
    if (p.to <= end) n += p.lines;
    else if (p.from < end) n += countLines(backup.get(p.key).subarray(0, end - p.from));
  }
  return n;
}

// The line that begins at byte `from` of a log, and where the one that ends at
// byte `end` begins.
function lineAt(backup, log, from) {
  const out = [];
  for (const p of log.parts) {
    if (p.to <= from) continue;
    const data = backup.get(p.key).subarray(Math.max(0, from - p.from));
    const nl = data.indexOf(10);
    out.push(nl < 0 ? data : data.subarray(0, nl));
    if (nl >= 0) break;
  }
  return Buffer.concat(out);
}
function lineBefore(backup, log, end) {
  for (const p of log.parts.toReversed()) {
    if (p.from >= end - 1) continue;
    const nl = backup.get(p.key).subarray(0, end - 1 - p.from).lastIndexOf(10);
    if (nl >= 0) return p.from + nl + 1;
  }
  return 0;
}

// Which run to restore, up to which of its bytes: {run, end}.
function place(backup, until) {
  const { runs } = backup.made;
  const last = runs.at(-1);
  if (!until) return { run: last, end: last.journal.size };
  if (until.event !== undefined) {
    let left = until.event;
    for (const p of last.journal.parts) {
      if (left > p.lines) {
        left -= p.lines;
        continue;
      }
      const data = backup.get(p.key);
      for (let at = data.indexOf(10); at >= 0; at = data.indexOf(10, at + 1)) if (--left === 0) return { run: last, end: p.from + at + 1 };
    }
    throw new Error(`the backup has only ${events(until.event - left)}${runs.length > 1 ? " since its journal last began again (for one before that, give a time)" : ""}`);
  }
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    const marks = parseTimes(backup.text(run.times).toString("latin1"))?.marks ?? [];
    const next = marks.find(([, second]) => second >= until.second);
    const [first = run.journal.size] = marks[0] ?? [];
    if (marks.length > 0 && next !== marks[0]) return { run, end: Math.min(next?.[0] ?? run.journal.size, run.journal.size) };
    if (run.began !== null && run.began < until.second) return { run, end: 0 };
    if (i > 0) continue;
    if (run.journal.size === 0) return { run, end: 0 };
    if (first > 0) {
      const n = linesTo(backup, run.journal, first);
      throw new Error(`when the first ${events(n)} came isn't known (an older raisin took them)${marks[0] ? `, only that it was before ${localTime(marks[0][1])}` : ""}: give an event's number instead, --until=${n} or less`);
    }
    throw new Error(`the first event in the backup came at ${localTime(next[1])}`);
  }
}

// Is a position in the journal after byte `end` of the file after `segment`?
const after = (run, end, { segment, offset }) => segment > run.segment || (segment === run.segment && offset > end);
const lines = (data) => validLines(data).map((l) => l.toString());
const unlines = (ls) => Buffer.from(ls.map((l) => l + "\n").join(""));

// The files (a Map: what comes after FILE -> contents) of a run, as they were
// at byte `end` of its journal, or nearly so.
function filesAt(backup, run, end, second) {
  const out = new Map(run.base.map((f) => [f.name, backup.get(f.key)]));
  for (const f of run.state) {
    const data = backup.get(f.key);
    const head = data.subarray(0, Math.max(0, data.indexOf(10))).toString();
    if (head.startsWith(STATE_HEADER) && !after(run, end, JSON.parse(head.slice(STATE_HEADER.length)))) out.set(f.name, data);
  }
  const beside = new Map(run.beside.map((f) => [f.name, f.key]));
  const json = (name) => JSON.parse(backup.get(beside.get(name)).toString());
  // The releases that had begun by then. The one before the last is as it was
  // once that is gone: what it ended with is still to come.
  const kept = [...beside.keys()].map((n) => /^\.releases\/(\d+)\/release\.json$/.exec(n)?.[1]).filter(Boolean).map(Number)
    .filter((n) => !after(run, end, json(`.releases/${n}/release.json`).start)).sort((a, b) => a - b);
  const current = kept.at(-1) ?? null;
  if (current !== null) out.set(".releases/current", Buffer.from(`${current}\n`));
  const isLast = current === (beside.has(".releases/current") ? Number(backup.get(beside.get(".releases/current"))) : null);
  for (const [name, key] of beside) {
    const [, n, rest] = /^\.releases\/(\d+)\/(.*)$/.exec(name) ?? [];
    if (!kept.includes(Number(n)) || (rest === "state" && Number(n) === current && !isLast)) continue;
    const data = backup.get(key);
    out.set(name, rest === "sent" ? unlines(lines(data).filter((l) => !after(run, end, JSON.parse(l)))) : data);
  }
  // A call whose reply is taken out had none: the program is told, as when a
  // server was killed meanwhile (host/serve/calls.go).
  if (beside.has(".calls")) out.set(".calls", unlines(lines(backup.get(beside.get(".calls"))).filter((l) => !((JSON.parse(l).at ?? 0) > end))));
  const times = parseTimes(backup.text(run.times).toString("latin1"));
  if (times) out.set(".times", Buffer.from(`raisin times 1 ${times.segment}\n${times.marks.filter(([at]) => at < end).map((m) => `${m.join(" ")}\n`).join("")}`));
  const history = lines(backup.text(run.history)).filter((l) => !(second !== null && JSON.parse(l).time >= second));
  if (run.history.size > 0) out.set(".history", unlines(history));
  return { files: out, release: current, newer: beside.has(".releases/current") && !isLast };
}

// Which files of a journal at path are there.
function inTheWay(path) {
  const names = ["", ".state", ".calls", ".times", ".history", ".releases", ".copies"].filter((n) => existsSync(path + n));
  return [...names, ...baseNames(path)].map((n) => path + n);
}

// Write run, up to byte `end` of its journal, as the journal at path. They
// are all written aside first, and FILE is put in place last.
function write(backup, run, end, files, path) {
  const aside = `${path}.restoring`;
  rmSync(aside, { recursive: true, force: true });
  mkdirSync(aside, { mode: 0o700 });
  const at = (name) => join(aside, `journal${name}`);
  for (const [name, data] of files) {
    mkdirSync(dirname(at(name)), { recursive: true });
    replaceFile(at(name), data);
  }
  const fd = openSync(at(""), "wx");
  try {
    for (const p of run.journal.parts) {
      if (p.from >= end) break;
      const data = backup.get(p.key).subarray(0, end - p.from);
      for (let off = 0; off < data.length; ) off += writeSync(fd, data, off);
    }
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const names = readdirSync(aside).map((f) => f.slice("journal".length)).filter((n) => n !== "");
  for (const name of [...names, ""]) renameSync(at(name), path + name);
  syncDir(path);
  rmSync(aside, { recursive: true });
}

const shown = (line) => {
  const s = withoutHashes(line).toString();
  return s.length > 200 ? s.slice(0, 200) + "…" : s;
};

// The time of the event at an offset of the run's journal, or null.
function timeAt(marks, offset) {
  const mark = marks.findLast(([at]) => at <= offset);
  return mark ? mark[1] : null;
}

/** Restore the backup in dir as the journal at path. until: --until's text, or null. */
export function restore(path, dir, until, print) {
  return opened(dir).still((backup) => restoreFrom(backup, path, dir, until, print));
}

function restoreFrom(backup, path, dir, until, print) {
  const asked = until === null ? null : parseUntil(until);
  if (!existsSync(dirname(path))) throw new Error(`there is no directory ${dirname(path)}`);
  const there = inTheWay(path);
  if (there.length > 0) throw new Error(`${there[0]} is there, and restoring overwrites nothing: move it away${there.length > 1 ? `, and ${there.slice(1).join(", ")}` : ""}, or give another --journal`);
  const { run, end } = place(backup, asked);
  const marks = parseTimes(backup.text(run.times).toString("latin1"))?.marks ?? [];
  const second = asked === null ? null : asked.second ?? marks.find(([at]) => at >= end)?.[1] ?? null;
  const { files, release, newer } = filesAt(backup, run, end, second);
  write(backup, run, end, files, path);

  const kept = linesTo(backup, run.journal, end);
  const out = linesTo(backup, run.journal, run.journal.size) - kept;
  const event = (from) => {
    const when = timeAt(marks, from);
    return `${when === null ? "" : `${localTime(when)}  `}${shown(lineAt(backup, run.journal, from))}\n`;
  };
  const again = run.segment > 0 ? " (and what came before the journal last began again)" : "";
  print(`${path} is restored from ${dir}: ${out > 0 ? `the first ${text(kept)} of ${events(kept + out)}` : events(kept)}${again}.\n`);
  if (kept > 0) print(`The last one:        ${event(lineBefore(backup, run.journal, end))}`);
  if (out > 0) print(`The first left out:  ${event(end)}`);
  if (run !== backup.made.runs.at(-1)) print("That is from before its program was rolled back, or a snapshot of it was taken.\n");
  if (asked?.second > backup.made.at) print(`The backup was made at ${localTime(backup.made.at)}, before the time you gave.\n`);
  if (newer) print(`${release === null ? "No release" : `Release ${release}`} of the program had begun by then${release === null ? " that is still kept" : ""}. Starting it with the program that you have now makes a new release.\n`);
  if (out > 0 || run !== backup.made.runs.at(-1)) print("Back it up to another directory from now on: this one has the events left out.\n");
  print(`Start the program with --journal=${path}. The key that signs logins isn't in a backup: people log in again.\n`);
  return 0;
}

/** --backup=check:DIR: is the backup whole, and does the program come to the saved state again? */
export function check(dir, print) {
  return opened(dir).still((backup) => checkOf(backup, dir, print));
}

function checkOf(backup, dir, print) {
  const keys = backup.keys();
  for (const key of keys) backup.get(key);
  print(`${dir} is whole: the ${text(keys.size)} files that it was made of at ${localTime(backup.made.at)} are as they were.\n`);
  const tmp = mkdtempSync(join(tmpdir(), "raisin-check-"));
  try {
    const path = join(tmp, backup.made.journal);
    const { run, end } = place(backup, null);
    write(backup, run, end, filesAt(backup, run, end, null).files, path);
    return replayed(path, run.segment, print);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function replayed(path, segment, print) {
  const rel = currentRelease(path);
  if (!rel) {
    print("It has no release of the program (--releases), so nothing was run.\n");
    return 0;
  }
  const shards = rel.shards ?? null;
  const saved = readState(path, segment, rel.program, recordedKey(rel), shards);
  const module = loadModule(releaseProgram(rel));
  // The state after the base (null: from the start) and lines
  const stateOf = (base, ls) => {
    if (shards) return shardsState(module, rel.args, shards, base, ls, recordedInputs(rel));
    return stateAfter(module, rel.args, [...(base ? [restoreLine(base)] : []), ...ls], recordedInputs(rel));
  };
  const from = readSnapshot(path, shards?.n ?? 0);
  const before = shards ? journalLines(path, from?.through ?? 0) : linesBefore(path).slice(from ? 1 : 0);
  const upTo = validLines(readFrom(path, 0, saved?.offset ?? Infinity));
  const started = performance.now();
  const took = () => `${((performance.now() - started) / 1000).toFixed(1)} s`;
  let state;
  try {
    state = stateOf(from?.text ?? null, [...before, ...upTo]);
  } catch (e) {
    print(`Release ${rel.number} of the program FAILED on its events: ${e.message}\n`);
    return 1;
  }
  if (!saved) {
    print(`Release ${rel.number} of the program took its ${events(before.length + upTo.length)} (${took()}). There is no saved state yet to compare with.\n`);
    return 0;
  }
  if (!state.subarray(0, -1).equals(saved.text)) {
    print(`Release ${rel.number} of the program came to ANOTHER state after ${events(before.length + upTo.length)} than the one that was saved.\n`);
    return 1;
  }
  const rest = validLines(readFrom(path, saved.offset));
  try {
    stateOf(saved.text, rest);
  } catch (e) {
    print(`Release ${rel.number} of the program FAILED on the events since its saved state: ${e.message}\n`);
    return 1;
  }
  print(`Restored apart, release ${rel.number} of the program came to its saved state again, from ${events(before.length + upTo.length)}, and took the ${text(rest.length)} since (${took()}).\n`);
  return 0;
}
