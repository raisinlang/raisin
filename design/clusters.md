# Clusters without Go

**Status: built, for `bin/raisin serve` and native servers.** This is step 5 of [native.md](native.md): what several servers do together (backups, groups, moving
work) was in a server written in Go, which is gone, and comes to `bin/raisin serve` and native servers. What a cluster does doesn't change:
[failover.md](failover.md), [load.md](load.md) and [balance.md](balance.md) say that, and the same tests check it.

The last version with that server is commit [ab35efc](https://github.com/raisinlang/raisin/tree/ab35efc553c925433523099e3c2cc36780a572c8244d74dd0c8e8aa8af63d404): its code is in host/serve.

## What there was in Go

| Part | Lines of Go | Where it goes |
| --- | --- | --- |
| Agreeing on events: hashicorp/raft, and its storage in bbolt | (libraries) | Raisin, new |
| A group's copies: joining, following, snapshots, reads, failover by hand (copies, copysnap, reads, instep, keeper, failover) | 4,000 | Raisin decides, Zig does |
| Upgrades and rollbacks of all copies (copyback, groupupgrade, grouprollback) | 1,400 | Raisin decides, Zig does |
| Groups on one server: keys, passing requests on, pages made of all groups' rows (groups, keys, related, forward) | 3,400 | Zig, and Raisin for the pages |
| Groups on several servers: the list, placing, balancing, dividing (cluster, clustergroups, placing, balance, divide, load) | 5,900 | Raisin decides, Zig does |
| `--readers` | 330 | Zig |

## Raft in Raisin

I found no Raft library for Zig that is widely used. The choice is between a C library ([cowsql/raft](https://github.com/cowsql/raft) calls itself production grade, and does the disk and the network too), one of our own in Zig, and one of our own in Raisin. **In Raisin it is:**

- Raft is all decisions: given a message, a clock tick, or "this is on the disk", what to send, what to write, and what counts now. The journal is written
  this way already ([journal.md](journal.md)): Raisin decides, and the host reads, writes and syncs.
- **It can be tested in a simulation,** where one process runs five copies with a made-up network, clock and disk. Messages get lost, late and
  doubled, copies stop at any point and lose what wasn't synced, all from one random number, so that a failure can be repeated. Thousands of
  cluster-hours fit in a minute. This is how one gets to trust a Raft of one's own, and it is hard to do around a library with its own threads.
- It is the same in V8 and in native programs.

[Raft's paper](https://raft.github.io/raft.pdf) is followed as it is, with the additions that the Go library has now and we use: a vote asked beforehand (a copy that was
cut off doesn't disturb the others), copies without a vote, one change of the members at a time, handing the lead over, and making sure that
one still leads before a page is answered.

**An entry's text never goes through it.** It only gets each entry's number, term and size. The host keeps the text and sends it, so a large event costs as much as a small one.

**The log is a plain file,** as each copy's journal is, not a database: a line for an entry, for the term and for the vote, synced before
anything is said that depends on it. failover.md measured a third less time for an event with a plain file than with the library's storage.

**What an event costs** with it is about 16 µs of a processor, for a leader and two others together: 8 µs or so at the leader, where an exchange order takes 1.6 to 2 ms.
What the host has to say to it and hear from it comes on top, as for the journal's calls (about 25 µs each). It is plain functions, not a reactive
program: each thing that happens leads to several others in an order that matters (the vote is on the disk before it is sent).

**How it is tested.** tests/raft.ray runs five copies in made-up worlds, a hundred of them in test.sh. In some, a copy stops twice a second, the disk takes 100 ms, a third of
the messages is lost, or leaders are given up on faster than the network can answer. It checks at each entry, election and read what Raft promises, and that all goes on once the world is well.
tests/mutate_raft.mjs puts 13 known mistakes in, one at a time: 12 are found within 1,500 worlds, most within 100. (The one that isn't needs a leader to stop in one certain moment, and another
to win that has an older log.)

## Between servers

- **Encryption.** Go uses TLS with a certificate made from the cluster's secret. Zig's library has TLS for clients only. It is the
  [Noise protocol](https://noiseprotocol.org/noise.html) with a shared key (`NNpsk0`), which WireGuard's is related to: host/zig/link.zig, on top of the
  ciphers in Zig's library, tested with published test vectors. The other choice was to link OpenSSL or BoringSSL, 3 to 5 MB, for one connection that only our own servers make.
- **What is said:** a connection's first byte says what it is for. All use one port.

  | Byte | What for |
  | --- | --- |
  | `R` | what the copies' Raft says |
  | `Q` | a question, in JSON: who leads, let me in, hand over |
  | `J` | the whole journal, with its files |
  | `W`, `G` | a page, or a gRPC request, passed on to the one that leads |
  | `S` | the files that all are to go over to |
  | `B` | an upgrade or a rollback that was asked for beside another copy |
- **Processes.** A server starts one process for each of its groups, as now. Native ones start themselves, also for raisin's own programs ([native.md](native.md), "Native servers").
- **Not with Go's servers.** A cluster is either all Go or all Zig. Going over needs a stop: the journal's files are the same, so the server with the newest journal is started
  first with the new program, and the others join it. The Go library's own log isn't read.

## One group with backups

- **One log, one thread.** Each server has a thread (host/zig/copies.zig) with a V8 of its own, that runs cluster/main.ray: what came in goes into it, what is to be
  sent, written or given to the program comes out. The program's thread takes the entries that count, and never waits for the network. While things
  come together, they share one sync of the disk.
- **An entry** is a line of the journal, what was sent to other systems, a call that is over, a checksum of what the program came to, who the servers are, or "all go over to these files".
  So there is one order for all of these, and no second place that says who the servers are.
- **Who the servers are** is an entry `{servers, backups, copies, keeps, full}`. A copy hears everything, or also has a vote, or is "in step":
  - With three or more copies, all have votes, and another leads by itself when the leader is silent.
  - With two, only the leader has a vote. An event counts once the other, in step, has it on disk too. The leader takes it out of step when it is silent
    for 1.5 s, or says that it stops. So a leader alone goes on, and a backup never leads by itself.
- **One backup runs the program, the others only keep the journal** (`keeps`). To change which, the leader first has the new one start its program, and only when that says that it has caught up does the old one end its own.
  `full` is the one that is to run it, if that was asked for, as the list of the groups does. A copy that only keeps the journal waits three times as long before it asks for votes. If it has to lead, as its journal is the
  longest, it hands over to the one that runs the program once that has it all; if there is none, it starts the program after 1.5 s.
- **What it keeps** is the journal and the files that a start needs. It adds the lines that count to the journal itself. The rest (states, what was sent) the leader sends it from time to time, only what is new:
  each says how long its files are and what they end in.
- **Failing over by hand** has the backup lead at a much later term. When the old leader is back, it finds that its log went another way, puts its own events in `FILE.unconfirmed`, and gets the
  other's journal.
- **Handing over** (SIGTERM, `--failover=HOST:PORT`) waits, up to 5 s, for a copy whose program runs and that has nearly everything; so an upgrade of the machines, one after another, has short pauses only.
- **Pages** are answered by every copy that knows from the leader how far it has to be, within 250 ms; else the leader answers.
- **The log is shortened** once the journal has its lines on disk. The leader keeps what a copy that it hears from still lacks, up to ten times `--backups_log`. A copy that lacks more gets
  the whole journal, and starts its program again.

**Upgrades and rollbacks.** The work is done once, by the leader, by the same process that does it for a server alone (host/zig/live.zig), but on a copy of the files:

1. Whichever server is asked works out the new program's key, and passes that to the leader, whose machine must have the same files.
2. The process works beside the served program, and at the switch writes a journal of its own (hard links, so nothing is copied twice).
3. The leader sends that journal to all copies, which put it aside (`FILE.copies/staged`).
4. Once most copies have it, and each that is in step, it proposes the entry "go over". If too few do in time, nothing happened.
5. At that entry, each ends its program, puts the files in place, begins its log anew from there, and starts the new program. After a crash in between, a small file says how far that was.

A copy that comes to that entry without the files gets another's whole journal.

## Groups on several servers

**Each group is a cluster of its own, of the kind above,** with a log, a leader and up to N backups. On each server that has a copy of it runs one process for it,
as for the groups of a server alone. So all that is said above, from the lead given by hand to a copy that lacks too much, is there for each group already. What is new is in the process in front:

- **The list.** The fronts agree on one more log, without a program: which servers there are, `--backups`, the keys, how many groups, and for each group which servers are to have a copy, the one that
  should lead first. The front that leads that log works it out, in Raisin, from who is there: as Go's placing.go did.
- **Each front does what the list says for its own server:** it starts a process for a group that it is to have, which joins the group's others. It tells a group's leader which servers its copies
  are to be on. That changes one copy at a time (servers.ray), so nothing is refused meanwhile. A process whose server isn't among them any more ends, and its files are put aside.
- **One port.** A connection says first which group it is for. The front hands the connection itself to that group's process (a file descriptor, over a unix socket), so it reads and copies nothing of it, and is not
  in the way of what the copies say to each other.
- **A request** goes to the process of its group, if there is one here, which passes it on to the one that leads if it doesn't. If there is none here, the front asks a server that has a copy.
- **A related request** goes to all groups, and all have to take it in one order. The server that keeps the list gives that order: others send it theirs.
- **Pages** ask each group here, or on a server that has it, for its part of the state, as in front of a server's own groups.
- **Upgrades and rollbacks** go to each group in turn. The new program is checked against all of them first.
- **A group is divided** without a second way to copy it: the new half's copies begin as copies of the group that have no vote and take no requests, by that group's own log. Go's asked the group for its
  journal, and passed on what it had for the other half. At the entry that divides it each of them begins a log of its own from there, so the new half has its leader and its backups at once.
- **The list says of each group's copies** who is to lead, who is to run the program too, and who only keeps the journal, each as evenly as can be. A lead moves only to a server whose program runs by then, so nothing waits for a start.

## In which order

Each step is a pull request, and ends with the tests that Go's server passes for the same thing.

| Step | What works then | Tests | Size |
| --- | --- | --- | --- |
| 1. Raft, and its simulation (done) | Nothing to use yet | raft | medium |
| 2. One group with backups (done): `--join`, `--backups`, `--failover`, pages from every copy | A program that isn't split survives the loss of a server | copies, join, backups | large |
| 3. Its upgrades and rollbacks (done) | The above, without a stop | upgrade and rollback with copies | medium |
| 4. Without Go's server (done) | A checkout is built with Zig alone, from a stored compiler (compiler/stored.wasm), which the stock `starlark` command can build from source too | all but those of groups | small |
| Without Node's host (done; [native.md](native.md), step 6) | The REPL and the type checker in `bin/raisin` | repl, types | medium |
| 5. Groups on one server, `--readers` (done) | More cores for one program | groups, groups_keys, groups_related, many_readers | large |
| 6. Groups on several servers (done), their upgrades too | A split program on many servers | groups_servers, groups_related_servers, groups_file, groups_upgrade, and what groups_keys did with a cluster | large |
| 7a. Lost servers are replaced (done) | Any one server can fail again some minutes after another has | groups_lost, placing | small |
| 7b. `--load` (done) | One sees how busy each group and server is | load | medium |
| 7c. Backups that only keep the journal (done) | Three servers have 1.5 times the room of one | copies, placing, groups_* | medium |
| 7d. Balancing (done) | Work moves to servers with room, for clusters without groups too | balance, balancing, moves, room | large |
| 7e. Dividing (done) | All that Go did | groups_divide, divisions, balance | large |

Go's server went before there are groups, and so did Node's host (Josh, 2026-12-30), so that nothing has to be done twice.

## Guesses that can be changed

- Raft of our own, in Raisin, not a C library.
- Noise between servers, not TLS.
- A cluster is stopped once to go over from Go.
- Backups before groups.
- No server is preferred: one that comes back stays a backup. Go's first server took the lead back after five seconds, which is a pause more for nothing
  while there is one group. With groups, balancing says who leads.
- All copies run the program. A copy that only keeps the journal (a tenth of the work) comes with groups, where it saves something: with one group the third machine has nothing else to do.
- With one backup, the leader goes on alone when the backup is silent, also if it was itself cut off. So `--failover` wants `--accept-loss` unless the leader hands over.
- Copies that are away during an upgrade get the whole journal, rather than the staged files kept for them.
