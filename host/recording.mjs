// recording.mjs — the releases that a run of a program adds to its
// journal's record (host/run.mjs's --releases: "Releases" there;
// release.mjs says how the record is laid out), whether it runs as one
// (journaled() in run.mjs) or partitioned (shards.mjs).
import { createHash } from "node:crypto";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { inputsOf } from "./apart.mjs";
import { replaceFile, syncDir } from "./files.mjs";
import { segments, snapshotThrough } from "./journal.mjs";
import {
  addReplaced, beginRelease, checkAt, contentOf, contentsNow, currentRelease, endStatePath, forgetReleases, notRunning, nowRunning,
  readFiles, readReplaced, releaseId, runningNow, sameJournal, updateRelease,
} from "./release.mjs";
import { withoutHeader } from "./wasmcache.mjs";

const sha256 = (data) => createHash("sha256").update(data).digest("hex");
export const programKey = (bytes, progArgs) =>
  sha256(Buffer.concat([Buffer.from(sha256(withoutHeader(bytes))), Buffer.from(JSON.stringify(progArgs))]));

// What the program's top level reads: files (path -> contents, or null for
// one that can't be read) and the clock's times, and runModule's options
// that note them, until done().
export function capturing() {
  const reads = new Map();
  const clock = [];
  let on = true;
  return {
    reads,
    clock,
    done: () => (on = false),
    opts: {
      readFile: (f) => {
        let data = null;
        try {
          return (data = readFileSync(f));
        } finally {
          if (on) reads.set(f, data);
        }
      },
      clock: (t) => {
        if (on) clock.push(t);
      },
    },
  };
}

// Is the program with that key, partitioned so, the one that release rel runs?
export const isProgram = (rel, key, shards) => rel.program === key && JSON.stringify(rel.shards ?? null) === JSON.stringify(shards ?? null);

// Tells whether two programs were made of the same files, wherever those
// are: of a release's record, or {sources: readSources()'s, files:
// readFiles()'s, args}; also those of two groups of keys (--keys).
export function contentsKey({ sources, files, args }) {
  const of = (list) => list.map(([, key]) => key).sort();
  return sha256(JSON.stringify([sources && of(sources.files), of(files), args.filter((a) => !a.startsWith("%keys="))]));
}

// What events release cur takes that release prev, which it could be rolled
// back to, wouldn't take whole: [text], or [] if either can't say.
export function wouldLose(prev, cur) {
  if (prev.program === cur.program) return [];
  let old, now;
  try {
    old = inputsOf(prev);
    now = old && inputsOf(cur);
  } catch {}
  if (!old || !now) return [];
  const out = [];
  for (const [name, { needs, reads }] of now.inputs) {
    const was = old.inputs.get(name);
    if (!was) {
      out.push(`${name}: release ${prev.number} takes no events of it, so they would be set aside`);
      continue;
    }
    for (const f of was.needs) {
      if (!needs.includes(f)) out.push(`${name}.${f}: release ${prev.number} needs it, so events without it would be set aside`);
    }
    for (const f of reads ?? []) {
      if (was.reads && !was.reads.has(f) && !old.ids.has(f)) out.push(`${name}.${f}: release ${prev.number} doesn't read it, so it would be ignored`);
    }
  }
  return out;
}

// The source of the program at file, which the type checker is run on with
// options, for a release's record, {file, options, files: [[path, sha256]],
// contents}: all .ray files that it is made of (deps: those that the compiler
// read), and what is beside them for the checker.
export function readSources(file, options, deps) {
  const paths = [...deps, ...options.map((o) => /^--(?:form|descriptor_set)=(.*)$/s.exec(o)?.[1]).filter(Boolean)];
  for (const p of deps) if (existsSync(`${p}_t`)) paths.push(`${p}_t`);
  const { files, contents } = readFiles([...new Set(paths)]);
  return { file, options, files, contents };
}

// Release rel's source, as runChecker's readFile reads it: files that aren't
// part of it (the checker's own) are read as they are now.
export function sourceReader(rel) {
  const files = new Map([...rel.files, ...rel.sources.files].map(([p, key]) => [resolve(rel.cwd ?? ".", p), key]));
  return (path) => {
    const at = resolve(path);
    const key = files.get(at);
    if (key) return contentOf(rel, key);
    if (key === undefined && !files.has(at.replace(/_t$/, ""))) return readFileSync(path);
    throw Object.assign(new Error(`${path}: release ${rel.number} had no such file`), { code: "ENOENT" });
  };
}

// The fields of a release's record that are as of its last start; releases:
// as Recording's. The contents of its files are added to contents.
export function releaseFields({ reads, clock, publishes, site, sources }, contents) {
  const keys = [...reads].map(([f, data]) => {
    if (data === null) return [f, null];
    const k = sha256(data);
    contents.set(k, data);
    return [f, k];
  });
  for (const [k, data] of sources?.contents ?? []) contents.set(k, data);
  return { reads: keys, clock, cwd: process.cwd(), publishes, site, sources: sources ? { file: sources.file, options: sources.options, files: sources.files } : null };
}

// The journal at path's releases, for a run of a program on it: {bytes,
// progArgs, shards: how it is partitioned (router.mjs's shardsOf()) or
// null, stderr, resume: the recorded release that is run, or null, given: what
// given() returned before (optional), releases:
// {files: those of --release_with, publishes, site, and, by the time of
// begin(), reads and clock: what the top level read, sources: readSources()
// or null, and began(release), which is called when one begins}, endState(release,
// segment, size): the state a release has at the end of the journal}.
export class Recording {
  constructor(path, run) {
    this.path = path;
    this.run = run;
    this.release = null; // the current one
  }

  // The journal is about to be read; through: the last segment in its
  // snapshot.
  open(through) {
    const { path, run } = this;
    const other = runningNow(path);
    if (other?.what === "rollback") throw new Error(`journal ${path}: it is being rolled back, or upgraded (process ${other.pid})`);
    this.release = currentRelease(path);
    if (this.release && !sameJournal(path, this.release, through)) {
      run.stderr(`run.mjs: ${path} isn't the journal that ${path}.releases was made for: its releases are forgotten\n`);
      forgetReleases(path);
      this.release = null;
    }
    if (this.release) nowRunning(path, "run");
  }

  // The program that is run, as a release
  given() {
    if (this.run.given) return this.run.given;
    const { bytes, progArgs, releases } = this.run;
    const program = programKey(bytes, progArgs);
    const { files, contents } = readFiles(releases.files);
    return { program, files, contents, id: releaseId(program, files) };
  }

  // Is this one (given()'s) the current one? The same files by other names
  // (from another directory, say) make no other release.
  isCurrent({ id, program, files }) {
    const { release, run } = this;
    if (!release || JSON.stringify(release.shards ?? null) !== JSON.stringify(run.shards ?? null)) return false;
    const whole = (fs, cwd) => JSON.stringify(fs.map(([p, key]) => [resolve(cwd, p), key]).sort());
    return release.id === id || (release.program === program && whole(release.files, release.cwd ?? ".") === whole(files, "."));
  }

  // Does the program go on from a state of its own, if from any?
  continues() {
    return !!this.run.resume || this.isCurrent(this.given());
  }

  // The journal, which is size bytes into the file after segment `segment`,
  // is replayed: if this program isn't the release it was run with last,
  // a new release begins here.
  begin(segment, size) {
    if (!this.run.resume) this.record(segment, size);
    nowRunning(this.path, "run");
  }

  record(segment, size) {
    const { path, run } = this;
    const given = this.given();
    const { program, files, contents, id } = given;
    const now = releaseFields(run.releases, contents);
    if (this.isCurrent(given)) {
      now.files = files;
      now.id = id;
      if (Object.entries(now).some(([k, v]) => JSON.stringify(this.release[k] ?? null) !== JSON.stringify(v))) {
        this.release = updateRelease(this.release, now, contents);
      }
      return;
    }
    if (this.release) {
      try {
        replaceFile(endStatePath(this.release), run.endState(this.release, segment, size));
      } catch (e) {
        throw new Error(`journal ${path}: this program is another release, which couldn't be rolled back: the state of the one before it can't be saved: ${e.message} (to run it all the same, remove ${path}.releases)`);
      }
    }
    const through = snapshotThrough(path);
    const before = this.release;
    this.release = beginRelease(path, this.release, {
      date: new Date().toISOString(), id, program, args: run.progArgs, ...(run.shards && { shards: run.shards }), files, ...now,
      start: { segment, offset: size, check: checkAt(path, size) }, through,
    }, run.bytes, contents);
    for (const n of segments(path)) if (n <= through) unlinkSync(`${path}.${n}`); // (the release before it needed them)
    syncDir(path);
    if (before) this.warn(before, this.release);
    run.releases.began?.(this.release);
  }

  // Says what release `before` couldn't take of what `release` does.
  warn(before, release) {
    const lost = wouldLose(before, release);
    if (lost.length > 0) {
      this.run.stderr(`run.mjs: release ${release.number} takes events that release ${before.number} wouldn't take whole, if it were rolled back:\n${lost.map((l) => `  ${l}\n`).join("")}` +
        "(to be able to roll back safely: release a program that takes them, then another, and only then send them)\n");
    }
  }

  close() {
    notRunning(this.path);
  }
}

// What the files that a run writes held before its release first wrote
// them, noted before they are written (before()).
export class Replacing {
  constructor() {
    this.held = new Map(); // until the release is recorded: path -> contents, or null
    this.noted = null; // then: the paths that are
    this.release = null;
  }

  // The release is recorded: release.
  begin(release) {
    const known = readReplaced(release);
    addReplaced(release, [...this.held].filter(([p]) => !known.has(p)));
    this.noted = new Set([...known.keys(), ...this.held.keys()]);
    this.held.clear();
    this.release = release;
  }

  before(paths) {
    const { noted, held, release } = this;
    const now = [];
    for (const p of paths) {
      if (noted ? noted.has(p) : held.has(p)) continue;
      const data = contentsNow(p);
      if (data === undefined) continue; // (no plain file)
      if (noted) {
        noted.add(p);
        now.push([p, data]);
      } else held.set(p, data);
    }
    if (!noted) return;
    try {
      addReplaced(release, now);
    } catch (e) {
      throw new Error(`${release.dir}/replaced: ${e.message} (the files were not written)`);
    }
  }
}
