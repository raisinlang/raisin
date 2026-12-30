# Clusters without Go

**Status: step 1 is built (cluster/raft.ray): how copies agree, but nothing uses it yet.** This is step 5 of [native.md](native.md): what several servers do together (backups, groups, moving
work) goes from `bin/raisinserve`, in Go, to `bin/raisin serve` and native servers. What a cluster does doesn't change:
[failover.md](failover.md), [load.md](load.md) and [balance.md](balance.md) say that, and the same tests check it. After it nothing needs Go.

## What there is in Go

| Part | Lines of Go | Where it goes |
| --- | --- | --- |
| Agreeing on events: hashicorp/raft, and its storage in bbolt | (libraries) | Raisin, new |
| A group's copies: joining, following, snapshots, reads, failover by hand (copies, copysnap, reads, instep, keeper, failover) | 4,000 | Raisin decides, Zig does |
| Upgrades and rollbacks of all copies (copyback, groupupgrade, grouprollback) | 1,400 | Raisin decides, Zig does |
| Groups on one server: keys, passing requests on, pages made of all groups' rows (groups, keys, related, forward) | 3,400 | Zig, and Raisin for the pages |
| Groups on several servers: the list, placing, balancing, dividing (cluster, clustergroups, placing, balance, divide, load) | 5,900 | Raisin decides, Zig does |
| `--readers` | 330 | Zig |

## Raft in Raisin

I found no Raft library for Zig that is widely used. The choice is between a C library ([cowsql/raft](https://github.com/cowsql/raft) calls itself production grade, and does the disk and the network too), one of our own in Zig, and one of our own in Raisin. **In Raisin is the proposal:**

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

**The log is a plain file,** as each copy's journal is, not a database: a line for an entry, and a small file for the term and the vote, each synced before
anything is said that depends on it. failover.md measured a third less time for an event with a plain file than with the library's storage.

**What an event costs** with it is about 16 µs of a processor, for a leader and two others together: 8 µs or so at the leader, where an exchange order takes 1.6 to 2 ms.
What the host has to say to it and hear from it comes on top, as for the journal's calls (about 25 µs each). It is plain functions, not a reactive
program: each thing that happens leads to several others in an order that matters (the vote is on the disk before it is sent).

**How it is tested.** tests/raft.ray runs five copies in made-up worlds, a hundred of them in test.sh. In some, a copy stops twice a second, the disk takes 100 ms, a third of
the messages is lost, or leaders are given up on faster than the network can answer. It checks at each entry, election and read what Raft promises, and that all goes on once the world is well.
tests/mutate_raft.mjs puts 13 known mistakes in, one at a time: 12 are found within 1,500 worlds, most within 100. (The one that isn't needs a leader to stop in one certain moment, and another
to win that has an older log.)

## Between servers

- **Encryption.** Go uses TLS with a certificate made from the cluster's secret. Zig's library has TLS for clients only. The proposal is the
  [Noise protocol](https://noiseprotocol.org/noise.html) with a shared key (`NNpsk0`), which WireGuard's is related to: 150 lines on top of the
  ciphers in Zig's library, with published test vectors. The other choice is to link OpenSSL or BoringSSL, 3 to 5 MB, for one connection that only our own servers make.
- **What is said** stays as it is now: a connection's first byte says what it is for.
- **Processes.** A server starts one process for each of its groups, as now. Native ones start themselves.
- **Not with Go's servers.** A cluster is either all Go or all Zig. Going over needs a stop: the journal's files are the same, so the server with the newest journal is started
  first with the new program, and the others join it. The Go library's own log isn't read.

## In which order

Each step is a pull request, and ends with the tests that Go's server passes for the same thing.

| Step | What works then | Tests | Size |
| --- | --- | --- | --- |
| 1. Raft, and its simulation (done) | Nothing to use yet | raft | medium |
| 2. One group with backups: `--join`, `--backups`, `--failover`, pages from every copy | A program that isn't split survives the loss of a server | copies, join, backups | large |
| 3. Its upgrades and rollbacks | The above, without a stop | upgrade and rollback with copies | medium |
| 4. Without Go's server | host/serve goes, 21,000 lines; the servers' tests run once instead of twice; a fresh checkout is built without Go; `bin/raisinhost` goes too: the compiler loads the few functions that it needs from its host, so that the stock `starlark` can build it from source, which checks the stored one, and what tests compare with starlark-go is recorded | all but those of groups | small |
| 5. Groups on one server, `--readers` | More cores for one program | groups, groups_keys, groups_related, groups_file, called | large |
| 6. Groups on several servers | A split program on many servers | groups_servers, groups_related_servers, groups_upgrade | large |
| 7. Balancing, dividing, `--load`, lost servers | All that Go did | balance, load, room, groups_divide | large |

Go's server goes before there are groups (Josh, 2026-12-30), so that nothing has to be done twice meanwhile. From step 4 until step 7, `--independent-by`, `--related-by`,
`--readers` and balancing are missing: a program that uses them runs as one group, on one core. The last version with Go's server gets a tag, for servers whose events are in groups, and to
write the rest from. The tests of groups are set aside in step 4, and each comes back with the step that it tests.

## Guesses that can be changed

- Raft of our own, in Raisin, not a C library.
- Noise between servers, not TLS.
- A cluster is stopped once to go over from Go.
- Backups before groups.
