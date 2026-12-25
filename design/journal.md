# The journal's code in Raisin

Status: proposed. What decides about a journal's files (appending events,
snapshots, saved states, releases, rollback, upgrades, backups) moves from
JavaScript to Raisin, on a small layer for files and processes that is made
so that a crash, or a failing disk, can't leave them half changed.

The layer is no part of the language. It is modules in `system/`, which only
raisin's own programs load. A program that people write, and the REPL, can't
use it (NOTES.md, "Host code in raisin").

## What is wrong now

About 3,000 lines of JavaScript (`host/journal.mjs`, `savestate.mjs`,
`release.mjs`, `recording.mjs`, `rollback.mjs`, `upgrade.mjs`, `backup.mjs`,
`play.mjs`, and parts of `run.mjs` and `shards.mjs`) change the files that
hold all that a program knows.

- **Each place makes its own sequence of steps safe.** A rollback writes
  `pending` in the new release's record and can do its last steps again. A
  snapshot counts on what its first line says. Restoring a backup has nothing
  of the kind: if it is killed while it moves the files into place, some are
  there without the journal itself. Starting the program then makes an empty
  journal beside them, and goes on without a word: tried with a journal of
  two events, one of them was gone.
- **Nothing checks that systematically.** The tests stop a program at a few
  chosen moments. None loses what wasn't synced yet, as a power cut does.
- **Errors are easy to miss.** Which errors a call can give, and that one may
  be ignored, is in `try` blocks and comments; no checker sees it.

## The layer

A program asks its host questions through its files under `/%host/`
(`system/host.ray`). `system/files.ray` adds those below. Each does one thing
to the system and decides nothing.

**Only a file that isn't there is `None`.** Any other failure (no space, no
permission, a damaged disk) ends the call, with the path and the system's
reason in the message. So one can't be overlooked, and the type checker asks
for the `None` to be handled.

| | |
| --- | --- |
| `read(path)`, `read_part(path, from, to)` | the text, or `None` |
| `info(path)` | kind, size, time of change and identity, or `None` |
| `names(dir)` | what is in a directory, sorted, or `None` |
| `whole_size(path)` | up to where its last whole line goes |
| `hash(path, size)` | the SHA-256 of its first bytes |
| `lock(path)`, `unlock(path)` | one process at a time |
| `open_log(path)` | a file that is only added to (below) |
| `change(path, steps)` | several changes as one (below) |
| `store(dir, path, from, to)`, `unstore(...)` | a stretch of a file, compressed, kept by its hash; checked when it is read |

There is no plain "write", "rename" or "delete": files are changed only
through a log or a `change`. Large contents (a journal, a state) aren't read
into the program to be copied, hashed or compressed. It names the file, and
the host does it. What the program does read is bytes, unchanged, whatever
their encoding.

### Logs

`FILE`, a release's `sent` and `replaced`, and `FILE.times` are only added
to.

- Opening one cuts off a last line that has no end, and syncs that.
- `add(log, lines)` writes, `sync(log)` returns once all that was added is on
  disk. `begin_sync(log)` starts that while the program goes on.
- After a write or a sync that failed, the log is cut back to what was synced
  last, and then refuses everything: the system may report a lost write only
  once, so a second sync that works proves nothing.

### Several changes as one

`change(path, steps)` does all of `steps`, or none, whatever happens
meanwhile:

    change("shop.journal", [
        write("shop.journal.releases/3/release.json", record),
        copy("shop.journal.snapshot", "shop.journal.releases/3/start"),
        move("shop.journal", "shop.journal.4"),
        write("shop.journal", ""),
        write("shop.journal.releases/current", "3\n"),
        remove("shop.journal.3"),
    ])

1. New contents are written to `FILE.change/`, and synced.
2. The list of steps is written to `FILE.change/steps`, whole or not at all,
   and synced. From here on the change counts as made.
3. The steps are done, each so that doing it again is the same, and the
   directories synced.
4. `FILE.change` is removed.

What opens a journal does 3 and 4 first if there is a list, and only 4 if
there is none. So a snapshot, a new release, a rollback, an upgrade and a
restore all use one way of being safe, in place of five. That costs about two
more syncs for each, which happen rarely.

The files keep their names and forms. `bin/raisinserve`'s own code in Go
(copies, groups) reads and writes the same files: it finishes a change that
was cut short too, before it looks at them.

### Processes

`lock` replaces the notes with process numbers in `FILE.releases/running` and
in a backup's `lock`. Node has no call for the system's own file locks, so
there it stays a file that is made only if it isn't there, with the number of
the process and when that started: one whose process is gone is taken over.
Hosts in Go use the system's.

Running a program apart (for a snapshot, a saved state, a rehearsal of a
rollback) is `system/programs.ray`'s job. It gets what `host/apart.mjs` does
now: from a given state, on given lines, with recorded reads.

## Testing it: a disk that loses things

All that these programs do to the disk goes through a few questions. So a
test can answer them from a pretend disk in memory that knows what was synced
and what wasn't. For each operation (append, snapshot, new release, rollback,
upgrade, backup, restore) the test

1. runs it once and counts its steps;
2. runs it again for each step, and cuts the power there. What wasn't synced
   is then lost, kept, or, of an addition, kept in part, in several
   combinations;
3. starts the program again, and once more with another cut during that.

After each: every event that was acknowledged is there, in order, once; the
state is the one from before the operation or the one after it, never a
mixture; and the next operation works. The same test makes single questions
fail (no space, a sync that fails) in place of cutting the power.

The host's own answers are tested with one list of questions and results that
every host has to pass, on a real disk.

## What stays outside Raisin

- **The answers to the questions**, about 300 lines in each host. In Node
  that is JavaScript, but it holds no order of steps, and nothing about
  journals. If servers run in Go alone (NOTES.md, "Wasmtime's speed"), Go
  answers the same questions, and nothing above changes.
- **Reading requests and calling the program**, as now.

## What it costs

An event's line is given to the running program and to the journal's. Measured
in the cloud container, for a line of 100 bytes:

| | median | 99 in 100 |
| --- | --- | --- |
| writing it from JavaScript | 1 µs | 3 µs |
| writing it from Raisin | 9 µs | 39 µs |
| syncing it to disk | 160 µs | 3,300 µs |

So about 8 µs more for each event, beside a sync that takes 20 times as long.
Several events that are synced together are given to the journal's program in
one call, so that they share most of that.

## Steps

Each is a pull request on top of the one before it. The existing tests of
what it replaces stay as they are.

1. `system/files.ray`, Node's answers, the pretend disk and its test.
2. Backup, restore and play's copies. (Restoring gets safe.)
3. Releases: the record, a new release, rollback's and upgrades' switch. Go's
   code finishes changes that were cut short.
4. Snapshots and saved states.
5. The running journal: opening, appending, what was sent, times; then the
   same with `--shards`. The JavaScript that is left of all this goes.

## Guessed decisions

- **One `change` for all, rather than each operation's own order of steps.**
  It costs a few syncs more, and gives one thing to get right.
- **Node answers first, in JavaScript.** A separate process in Go could answer
  instead, but the calls to the system would be the same ones, with a second
  process that can fail.
- **The files stay as they are**, so that journals and backups that exist go
  on working.
