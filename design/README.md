# Design docs

Why Raisin's larger features work the way they do, and what is proposed
next. Each says at the top how much of it is built. They record a design as
it was decided; what the language does now is in
[SPECIFICATION.md](../SPECIFICATION.md) and [EXTENSIONS.md](../EXTENSIONS.md).

| Doc | What it covers | Status |
| --- | --- | --- |
| [previous.md](previous.md) | `previous(x)`: reading a value from before the update | Built |
| [events.md](events.md) | Forgetting events once they are used, and `keep` | Built |
| [rollback.md](rollback.md) | Going back to a program's last release | Built, but for running the old release alongside |
| [database.md](database.md) | Raisin in place of a relational database: views, the rules for `on`, what it costs, what is missing | Rules for `on`, `customer[key]`, automatic indexes, `for`, asking components, the admins’ prompt, fast saved states, backups, and upgrades that go on from the stored rows and are checked when compiling built, the rest proposed |
| [joins.md](joins.md) | SQL’s inner and left joins as `and` and `or` in a relation’s `on`, where a row that isn’t there means “not known yet”, and `**row` for all the columns | Proposed |
| [none.md](none.md) | None: where one comes from, handling it once at the end of a calculation, None in data, and how that compares with Starlark and Python; with the steps left to build | Built, but for functions that are given a None |
| [enums.md](enums.md) | Case values (`.name(x)`) and `match`, with protobuf | Built |
| [failover.md](failover.md) | Copies of a server, or of each group, so that a machine can fail: what each does and costs, pages from every copy, and what happens when one is lost | Built ([clusters.md](clusters.md)) |
| [load.md](load.md) | More than one core and one server: several requests at once, pages on every core, and the program run once for each group of keys, on any number of servers that join by themselves; with measurements | Built ([clusters.md](clusters.md)) |
| [balance.md](balance.md) | For every cluster: how it did over the last week, bursts included, and a job that replaces lost backups, keeps servers from running out of disk or memory, and each night moves work or divides a busy group. `--backups=N` and manual failover, one journal for a related key's events, groups as threads, and dividing programs that act on time | Mostly built ([its steps](balance.md#steps)) |
| [calls.md](calls.md) | How a server calls its program, in place of sending text to a process, also with several copies and several requests at once | Built |
| [journal.md](journal.md) | The code that keeps a journal, its snapshots, releases and backups, in Raisin rather than JavaScript, on a layer for files that a crash can’t leave half changed; and how that is tested | Built |
| [native.md](native.md) | Zig and Raisin alone on the server: one program for V8 and for native builds, in place of Go and Node | Built |
| [clusters.md](clusters.md) | Backups, groups and moving work without Go: Raft in Raisin, and in which order | Built |

How events are matched to a relation's members (`on`, `from`, `matching` and
`new`) has a guide of its own, [ON.md](../ON.md).
