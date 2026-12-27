// release.mjs — the releases of a program that a journal has seen
// (host/run.mjs --journal=FILE --releases): what going back to the
// release before the current one needs, kept beside the journal.
//
// FILE.releases/current        the current release's number, <n>
// FILE.releases/<n>/release.json  what release n is (record() below)
// FILE.releases/<n>/program.wasm  the program, as compiled
// FILE.releases/<n>/files/<sha256>  the contents of the files it is made
//                              of (--release_with: a server's templates),
//                              of those its top level read, and of its source
// FILE.releases/<n>/start      FILE.snapshot as it was when release n
//                              began, if there was one
// FILE.releases/<n>/sent       what Raisin sent to other systems from the
//                              program's state in release n, a JSON object
//                              a line (`.sent`: readSent())
// FILE.releases/<n>/state      the state release n ended with, once the
//                              next one has begun (as FILE.snapshot, but
//                              without its first line)
//
// FILE.releases/<n>/replaced   what the files that release n wrote held
//                              before it first did, a JSON object a line:
//                              {path, key: the sha256 of the contents (in
//                              files/), or null if there was no such file}
// FILE.releases/<n>/writes     of a release that a rollback or an upgrade
//                              began: the files that are to be written then,
//                              [[path, sha256]]
// FILE.releases/<n>/aside      of a release that a rollback began: the
//                              events it couldn't apply, as the journal had
//                              them
// FILE.releases/<n>/site/      of such a release: the files a server serves
//                              it from (materialize())
// FILE.releases/events-<n>-<date>/  the journal's segments up to when release
//                              n was rolled back, or upgraded from its state,
//                              and their FILE.times (`times`): only a backup
//                              (journal/backup.ray) and a replay of all that ever came
//                              (history()) read them, and nothing removes them
// FILE.releases/server         where the server that runs it can be asked for
//                              a rollback: a Unix socket's path
//                              (host/serve/rollback.go)
// FILE.releases/running        the process that runs the journal's program,
//                              or rolls it back, now: which of the two ("run",
//                              "rollback"), which one it is and when it started
//
// The current release and the one before it are kept. journal/release.ray
// writes them, and has the journal begin again (journal/releases.ray says which
// files there are then), all at once: a crash leaves all of that, or none.
// release.json:
//   number, date   (when it was first run)
//   id             tells releases apart: a hash of the program, its
//                  arguments and the files of --release_with
//   program, args  recording.mjs's programKey, and the arguments
//   shards         how it was partitioned (--shards: router.mjs's shardsOf()),
//                  if it was; a run partitioned otherwise is a new release
//   files, reads   [[path, sha256 or null if it couldn't be read]]: those
//                  of --release_with, and those the top level read, as of
//                  the release's last start (another content of the latter
//                  makes no new release: a program may read what it wrote)
//   clock          what the clock said when the top level read it, then
//   start          where the release's events begin: {segment, offset,
//                  check: a hash of what is just before it, by which a
//                  journal put in place of this one is known}: after
//                  offset bytes of FILE's segment `segment` + 1 (which is
//                  FILE itself until the next `.snapshot`)
//   through        the last segment that `start` (the snapshot) holds
//   cwd            the directory that relative paths are from
//   publishes      the variables whose members Raisin sends to other
//                  systems: "M_call", and "M_response:FIELD", FIELD being
//                  the one that names the request answered
//   site           what bin/raisinserve serves it from: {program,
//                  templates, descriptor}, paths among files (or null)
//   rolledBack     of a release that a rollback began (rollback.mjs): the
//                  release that was rolled back, {number, id}, whose
//                  program isn't run again by itself; as is that this one
//                  runs the program of release `of`
//   upgraded       true if an upgrade began it, with the state that the
//                  release before it had, carried over (upgrade.mjs)
//   pending        true until the files that a rollback, or an upgrade, is to
//                  write (`writes`) are written (finishSwitch())
//   sources        the program's source, which the next upgrade compares with
//                  the new one: {file, options: the type checker's, files:
//                  [[path, sha256]]}, or null (it was run compiled)
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { askJournal, giveJournal } from "./askjournal.mjs";
import { writeFiles } from "./wasmhost.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const rootOf = (path) => `${path}.releases`;
const dirOf = (path, n) => join(rootOf(path), String(n));

// The files at paths: [[path, sha256 or null]] and the contents by hash.
export function readFiles(paths) {
  const contents = new Map();
  const files = paths.map((p) => {
    let data;
    try {
      data = readFileSync(p);
    } catch {
      return [p, null];
    }
    const key = sha256(data);
    contents.set(key, data);
    return [p, key];
  });
  return { files, contents };
}

export const releaseId = (program, files) => sha256(JSON.stringify([program, files]));

// The current release of the journal at path (its release.json, and dir),
// or null if none is recorded.
export function currentRelease(path) {
  let n;
  try {
    n = Number(readFileSync(join(rootOf(path), "current"), "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  return releaseAt(path, n);
}

// Release n of the journal at path, or null if it isn't kept.
export function releaseAt(path, n) {
  const dir = dirOf(path, n);
  try {
    return { ...JSON.parse(readFileSync(join(dir, "release.json"), "utf8")), dir };
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

// Forget the releases of the journal at path (it isn't the one they saw).
// Events that a rollback put aside stay.
export const forgetReleases = (path) => askJournal("forget_releases", path);

// A hash of the last bytes of the first offset ones of the file at path, by
// which it is known; null if it is shorter than that (or isn't there).
export const checkAt = (path, offset) => askJournal("check_at", path, offset);

// The files of release n that have the contents of files ([[path, key]]), of
// contents (key -> data): what comes after the journal's path -> data.
const contentFiles = (n, files, contents) =>
  new Map(files.filter(([, key]) => key !== null && contents.has(key)).map(([, key]) => [`.releases/${n}/files/${key}`, contents.get(key)]));

const recordText = (rec) => JSON.stringify(rec, null, 1) + "\n";

// Record that a release of the journal at path begins: rec, release.json's
// fields but the number, bytes, the program, and contents, those of its
// files by hash. endState: that of the release before it (or null). more: other
// files of its directory, by name. Its `start` is FILE.snapshot; or, if state is
// given, the journal goes on empty from that, one of shards copies (0: one).
// All of that is on disk, or (after a crash) none of it.
export function beginRelease(path, before, rec, bytes, contents, { endState = null, more = {}, state = null, shards = 0 } = {}) {
  const number = (before?.number ?? 0) + 1;
  const files = contentFiles(number, [...rec.files, ...rec.reads, ...(rec.sources?.files ?? [])], contents);
  files.set(`.releases/${number}/program.wasm`, bytes);
  for (const [name, data] of Object.entries(more)) files.set(`.releases/${number}/${name}`, data);
  if (endState) files.set(`.releases/${before.number}/state`, endState);
  const names = [...files.keys()];
  if (state) files.set("state", state);
  giveJournal(files, "begin_release", path, number, recordText({ number, ...rec }), names, rec.through, rec.date, state && shards);
  return { number, ...rec, dir: dirOf(path, number) };
}

// Is the journal at path the one that release rel began in?
export const sameJournal = (path, { start: { segment, offset, check } }) => askJournal("is_same_journal", path, segment, offset, check);

const journalOf = (rel) => rel.dir.slice(0, rel.dir.lastIndexOf(".releases"));

// The current release was started again, and its top level read other
// files, or another time, or it is run otherwise: note those fields.
export function updateRelease(rel, fields, contents = new Map()) {
  const { dir, ...rec } = rel;
  const files = contentFiles(rel.number, [...(fields.reads ?? []), ...(fields.sources?.files ?? [])], contents);
  giveJournal(files, "update_release", journalOf(rel), rel.number, recordText({ ...rec, ...fields }), [...files.keys()]);
  return { ...rel, ...fields };
}

// What the files that release rel writes held before (`replaced`): a Map,
// path -> hash or null.
export function readReplaced(rel) {
  const path = join(rel.dir, "replaced");
  if (!existsSync(path)) return new Map();
  return new Map(wholeLines(path).map((l) => JSON.parse(l)).map((r) => [r.path, r.key]));
}

// ... and adding to them: files, [[path, contents or null]].
export function addReplaced(rel, files) {
  if (files.length === 0) return;
  const recs = files.map(([path, data]) => [path, data === null ? null : sha256(data)]);
  const contents = contentFiles(rel.number, recs, new Map(files.filter(([, d]) => d !== null).map(([, d]) => [sha256(d), d])));
  giveJournal(contents, "add_replaced", journalOf(rel), rel.number, [...contents.keys()], recs.map(([path, key]) => JSON.stringify({ path, key })));
}

// What a file at path that is about to be written holds: its contents,
// null if there is none, or undefined if it isn't a plain file.
export function contentsNow(path) {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st) return null;
  if (!st.isFile()) return undefined;
  try {
    return readFileSync(path);
  } catch {
    return undefined;
  }
}

// The lines of the log at path, without one cut short by a crash.
function wholeLines(path) {
  const text = readFileSync(path, "utf8");
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").slice(0, -1);
}

// What release rel sent: [{segment, offset, sent}]: the
// journal was offset bytes into segment `segment` + 1 then, and sent is
// {variable: [value]}, each value as source text.
export function readSent(rel) {
  const path = join(rel.dir, "sent");
  return existsSync(path) ? wholeLines(path).map((l) => JSON.parse(l)) : [];
}

export const contentOf = (rel, key) => readFileSync(join(rel.dir, "files", key));

// Have the journal at path go on, empty, from a state worked out apart, with
// another release than its current one, cur: a rollback's, or an upgrade's.
// rec, bytes, contents: as beginRelease's (but where it starts); last: the
// journal's last segment before FILE; state: a Buffer; shards: how many copies
// it is of (0: one); endState: cur's; writes: the files to write then, [[path,
// contents]]; more: other files of the release's directory. Returns the
// release, and why files couldn't be written, or null. write: false leaves the
// files to the next start.
export function switchTo(path, cur, rec, bytes, contents, { last, state, shards = 0, endState, writes, more = {} }, write = true) {
  const through = last + 1;
  const held = writes.map(([p]) => [p, contentsNow(resolve(rec.cwd ?? ".", p))]);
  const release = beginRelease(path, cur, { ...rec, start: { segment: through, offset: 0, check: sha256("") }, through, pending: true }, bytes, contents, {
    endState,
    state, shards,
    more: {
      ...more,
      writes: Buffer.from(JSON.stringify(writes.map(([p, data]) => [p, sha256(data)]))),
      replaced: Buffer.from(held.map(([p, d]) => JSON.stringify({ path: p, key: d && sha256(d) }) + "\n").join("")),
      ...Object.fromEntries([...writes, ...held].filter(([, d]) => d).map(([, d]) => [`files/${sha256(d)}`, d])),
    },
  });
  return { release, why: write ? finishSwitch(path, release) : null };
}

// Its last step, once the journal goes on from release rel: the files that it is
// to have written are written. It can be done again, so a crash meanwhile does
// no harm: the next start (or rollback, or upgrade) does it. Returns why files
// couldn't be written, or null.
export function finishSwitch(path, rel) {
  const { dir, ...rec } = rel;
  askJournal("finish_switch", path, rel.number, recordText(rec), rel.through, rel.date); // (if an older raisin began it)
  let why = null;
  const files = JSON.parse(readFileSync(join(dir, "writes"), "utf8"));
  if (files.length > 0) {
    why = writeFiles(files.map(([p, key]) => [resolve(rel.cwd ?? ".", p), contentOf(rel, key)]));
  }
  updateRelease(rel, { pending: false });
  return why;
}

// The files that hold all the lines that the journal at path ever had, in
// order, FILE last (it may not be there); null if some are gone.
export const history = (path) => askJournal("all_parts", path);

// The files that a server serves release rel from (rel.site), put where it
// can read them: {program, templates, descriptor}, their paths.
export function materialize(rel) {
  const { program, templates, descriptor } = rel.site;
  const root = join(rel.dir, "site");
  const out = { program: join(root, "program", basename(program)), templates: join(root, "templates"),
    descriptor: descriptor ? join(root, "descriptor.binpb") : null };
  mkdirSync(out.templates, { recursive: true });
  for (const [p, key] of rel.files) {
    if (key === null) continue;
    const to = [];
    if (p === program) to.push(out.program);
    if (p === descriptor) to.push(out.descriptor);
    const under = relative(templates, p);
    if (under && !under.startsWith("..") && !isAbsolute(under)) to.push(join(out.templates, under));
    for (const t of to) {
      mkdirSync(dirname(t), { recursive: true });
      // (another process may be reading it: raisinserve's groups are several)
      const data = contentOf(rel, key);
      if (existsSync(t) && data.equals(readFileSync(t))) continue;
      writeFileSync(`${t}.${process.pid}`, data);
      renameSync(`${t}.${process.pid}`, t);
    }
  }
  return out;
}

// When process pid started, where the system says (Linux), or "".
export function startOf(pid) {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").pop().split(" ")[19];
  } catch {
    return "";
  }
}

// Note that this process runs the journal's program (what: "run"), or
// rolls it back ("rollback"), until notRunning.
export const nowRunning = (path, what) => askJournal("note_running", path, what);
export const notRunning = (path) => askJournal("stop_running", path);

// The process that does either now, {what, pid}, or null.
export const runningNow = (path) => askJournal("running", path);

// What the release's top level read, for running it again apart
// (runModule's options): the same files and times.
export function recordedInputs(rel) {
  const reads = new Map(rel.reads);
  let at = 0;
  return {
    readFile: (f) => {
      const key = reads.get(f) ?? null;
      if (key === null) throw new Error(`${f}: not read by the release`);
      return readFileSync(join(rel.dir, "files", key));
    },
    clock: () => rel.clock[Math.min(at++, rel.clock.length - 1)],
  };
}

// The hash of a file as release rel read it, or null (as fileKey).
export function recordedKey(rel) {
  const reads = new Map(rel.reads);
  return (f) => reads.get(f) ?? null;
}

export const releaseProgram = (rel) => readFileSync(join(rel.dir, "program.wasm"));
export const endStatePath = (rel) => join(rel.dir, "state");
