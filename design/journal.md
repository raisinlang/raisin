# The journal's code in Raisin

Status: built. What decides about a journal's files (appending events, snapshots,
saved states, releases, rollback, upgrades, backups) is Raisin (`journal/`), on a
small layer for files (`system/`) that is made so that a crash, or a failing
disk, can't leave them half changed.

The layer is no part of the language. It is modules in `system/`, which only
raisin's own programs load. A program that people write, and the REPL, can't
use it (NOTES.md, "Host code in raisin").

What decides is a reactive program like any other. It is told what happened,
and its variables say which files should be there. No code of ours says in
which order files are written, renamed and removed: that is worked out, in one
place, from what changed.

## What it is for

These files hold all that a program knows. So

- how a change of several files is made safe is in one place, rather than in
  each operation's own sequence of steps;
- a test cuts the power at every step of every operation, and loses what
  wasn't synced yet;
- a failure can't be overlooked: it ends the call, and the type checker asks for
  what isn't there to be handled.

## The layer

### The files that should be there

A reactive variable whose name ends with `_file` is a file on disk, or a
relation of them (`system/wanted.ray`). `journal/releases.ray` says so which
files there are when a release begins, also by a rollback or an upgrade, and
`journal/parts.ray` does for segments, snapshots and saved states. A journal's
rotation, and what a release begins with, look like this:

```raisin
a part_file on new(rotated) or (rotated is not None and is_open(part_file)):
    id part: part_file.part if part_file is not None else rotated.part
    name: "" if part_file is None else "." + str(part_file.part)
    holds: part_file.holds if part_file is not None else text("")

a start_file from(released):
    id number: released.number
    name: ".releases/%d/start" % released.number
    holds: copy_of("shop.journal.snapshot")

current_file from(released):
    name: ".releases/current"
    holds: text(str(released.number) + "\n")
```

- `name` is what comes after the journal's path. `holds` is `text(s)`,
  `copy_of(path)`, `joined(parts)` (stretches of files, one after the other),
  `kept(dir, keys, size)` (what a backup has), `given(key, head)` (`head`, and then contents that the
  host has in memory, as a program or its state: megabytes that the reactive
  program needn't see), `there()` (whatever it has: it was
  there when the program began) or `gone()`.
- **What one event changes is made on disk all together, or not at all**, and
  before the program's answer to that event is given on.
- **A row that gets another name is its file moved**, with the lines that were
  added to it. A row that goes is its file removed. So `rotated` above moves
  the journal aside and begins another, though nothing says "move".
- Two rows of one name are an error, and nothing is changed.
- After a restart, the program is told what is there, and goes on from that.

Such a program reads no files and no clock, and asks nothing of its host. So
it can be tried by typing events at it with `run.mjs --changes`, which shows
the files it wants.

Lines aren't rows. An event's line goes straight to a log (below), and the
reactive program hears of it when something is to be decided. The table under
"What it costs" says why.

### What makes them so

`system/make.ray` turns what changed into steps, and gives them to
`system/files.ray`, as one `change`. Only it calls that.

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
| `lock(path)`, `unlock(path)` | one process at a time (below) |
| `open_log(path)` | a file that is only added to (below) |
| `change(path, steps)`, `finish(path)` | several changes as one (below) |
| `store(dir, path, from, to)`, `stored(dir, key)` | a stretch of a file, compressed, kept by its hash; checked when it is read |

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
        put(".releases/3/release.json", record),
        put_copy(".releases/3/start", "shop.journal.snapshot"),
        move("", ".4"),
        put("", ""),
        put(".releases/current", "3\n"),
        drop(".3"),
    ])

1. New contents are written to `FILE.change/`, and synced.
2. The list of steps gets its name there, `plan`, and is synced. From here on
   the change counts as made.
3. The files that are moved or dropped are taken out, into `FILE.change/`,
   and a file `taken` says that this is done.
4. All that is to be there is put in place.
5. The list is removed, and then `FILE.change`.

After each of these the directories are synced before the next one begins:
names given in one directory may get to the disk in any order. As all is taken
out before anything is put in, the order of the steps doesn't matter, and two
files can trade places.

What opens a journal goes on with 3 to 5 if there is a list, and only removes
`FILE.change` if there is none. So a snapshot, a new release, a rollback, an upgrade and a
restore all use one way of being safe, in place of five. That costs about two
more syncs for each, which happen rarely.

Giving one file its name is all or nothing by itself. So a change that is only
that has no list, and half the syncs.

Snapshots and saved states are made by threads of their own while the journal
goes on. So `change` takes a name for whose change it is: `.snapshot`'s is in
`FILE.snapshot.change/`, and can be made at the same time as another one.

The files keep their names and forms. `bin/raisinserve`'s own code in Go
(copies, groups) reads and writes the same files: it finishes a change that
was cut short too, before it looks at them.

### Processes

`lock` is for a backup's directory: one process at a time writes to it. Node has
no call for the system's own file locks, so it is a file that is made only if it
isn't there, with the number of the process and when that started. One whose
process is gone is taken over.

`FILE.releases/running` only says which process runs the journal's program, or
rolls it back (`note`), as a rollback takes over from a program that is paused.
That two servers don't use one journal is up to `bin/raisinserve`, which locks it.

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

- **Running programs.** `host/run.mjs` hands a program its lines, and
  decides when a snapshot or a saved state is due.
- **Running a program apart** is one question (`run_apart` in
  `system/apart.ray`): from a given state, on given lines, with recorded reads.
  The answer says what the program said, wrote and read. A rollback, an upgrade
  and the check of a backup (`release/`) are made of it.
- **Contents.** States and files can have many megabytes. The host keeps
  them by their hash, and Raisin only names them.
- **The answers to the questions**, about 450 lines in each host. In Node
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
| writing it from Raisin, called from JavaScript | 25 µs | 80 µs |
| syncing it to disk | 160 µs | 3,300 µs |

So about 25 µs more for each event, beside a sync that takes 6 times as long.
Each start with `--journal` takes about 55 ms more, to load the journal's program.

As a row of a relation, an event would take 50 to 100 µs. That is why lines go
to a log directly. A change of files takes about eight syncs, so what the
reactive program adds to it doesn't matter.

## Guessed decisions

- **What is done once is a function, not a reactive program.** A backup or a
  restore looks at what is there and says which files should be, with the same
  `text`, `copy_of` and so on, and they are made all together. Variables would
  only pass that on.
- **Reactive variables for the files, but not for the journal's lines.** The
  lines are what every event waits for, and that would take up to ten times as
  long as adding them to a log.
- **Files that a program wrote stay outside.** After a rollback or an upgrade,
  the files that the program would have written are written once the journal has
  gone over. They can be anywhere, on other disks too, so they can't be part of
  one `change`. The release's record says `pending` until they are written, and
  the next start goes on with them.
- **A variable's name says that it is a file** (`..._file`). A keyword or a
  declaration would be a change of the language, for raisin's own programs
  only.
- **One `change` for all, rather than each operation's own order of steps.**
  It costs a few syncs more, and gives one thing to get right.
- **Node answers first, in JavaScript.** A separate process in Go could answer
  instead, but the calls to the system would be the same ones, with a second
  process that can fail.
- **The files stay as they are**, so that journals and backups that exist go
  on working.
