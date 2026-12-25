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
| [enums.md](enums.md) | Case values (`.name(x)`) and `match`, with protobuf | Built |
| [failover.md](failover.md) | Three copies of a server, so that one can fail | Built |
| [sharing.md](sharing.md) | Several requests at once, and pages, on several cores; pages from all three copies; a share of the events for each; with measurements | Built, but for the last, which is proposed |
| [groups.md](groups.md) | The program run once for each group of keys (the exchange by symbol), each group with a leader of its own, on any number of servers | Proposed, but for groups with their pages, and copies of each on several servers, the third of which only keeps the journal, which are built |
| [calls.md](calls.md) | A program that its host calls, in place of a process that text is sent to: what that gains, measured, and in what steps | Steps 1 and 2 of 4 built |

How events are matched to a relation's members (`on`, `from`, `matching` and
`new`) has a guide of its own, [ON.md](../ON.md).
