# Failover for Raisin servers

**This was built twice.** What is described here ran in a server written in Go, which is gone (its last version is commit [ab35efc](https://github.com/raisinlang/raisin/tree/ab35efc553c925433523099e3c2cc36780a572c8244d74dd0c8e8aa8af63d404)). `bin/raisin serve` has backups, upgrades and failover, built as [clusters.md](clusters.md) says; groups are still to come.

**Status: built.** The reference is [EXTENSIONS.md](../EXTENSIONS.md), "Backups", and "Groups on several servers" for
a program whose flow is split into groups. This is all about copies: what each does, what they cost, and what happens when one
fails. [load.md](load.md) is about taking more load, and how it uses those copies.

Three copies of `raisin serve`, each on its own machine, keep the same journal. One of them, the leader, takes every
event, and answers only once the event is on the disks of two copies. If the leader dies, another leads, which
already has the program's state in memory.

- No answered request is lost when one machine dies, whichever it is.
- The pause is well under a second when the leader is killed.
- An event waits for the network's round trip between the machines, and for about half a millisecond more.
- Programs don't change, and a server that has no copies works as it
  did. Clients should retry on `UNAVAILABLE`, and the program should mark those
  requests with `once`, so that a retry isn't done twice.

With two of the three machines down, events are refused: a copy never
guesses which one is right. But you can say so: [Failing over by hand](#failing-over-by-hand).

This is with two backups, the default. `--backups=N` changes how many there are.

## Which copies there are

| Copy | Takes events | Runs the program | Answers pages | Can lead |
| --- | --- | --- | --- | --- |
| The leader | Yes, and passes them to the others | Yes | Yes | Yes |
| A full backup | Passes them on to the leader | Yes, a moment behind | Yes | Yes |
| One that only keeps the journal | Passes them on to the leader | No | No, as it has no state in memory | Only for a moment, to give the others what they lack |

They run with `--join`. With three or more servers:

- **Without `--independent-by`,** the whole program is one group with at least three copies: a leader, a full backup, and one that only keeps the journal. The journal is the server's own file, so a server that ran alone can become the first of several, and go back.
- **With `--independent-by=FIELD`,** each group has three copies of its own, on different servers. The groups are spread, so each server leads some, backs up others, and keeps the journal of the rest.

Any server can be asked for any page: it gets each group's part from a copy that runs the program. With only two servers, each has only one backup. With only one server, it has no backup.

| `--backups=` | Copies of each group | If the leader's server fails |
| --- | --- | --- |
| 0 | 1 | Its groups wait for it. All cores are for the work, for data that can be made again |
| 1 | 2 | Its groups wait for it, or for manual invocation with `--failover` |
| 2 | 3 | Another leads |
| 3 | 4 | Another leads. An event is on three disks, but two simultaneously failing servers could still stop the group |
| 4 | 5 | Another leads, and two may fail at once |

An event is answered once more than half of a group's copies have it. So an odd number of backups above 1 costs one more disk and survives
no more failures.

## How it works

The leader sends each journal line to the other copies. Its program works on the line meanwhile, but nothing that comes of it (an
answer, a page, a file, a call) gets out until two copies, the leader included, have the line on disk.

```mermaid
flowchart LR
    client["Client"] -- "1. request" --> journal
    subgraph a["The leader"]
        journal["Journal on disk"] -- "2. at once" --> program["Program"]
    end
    journal <-- "2. event / on disk" --> b["Second copy<br>same journal, same state"]
    journal <-- "2. event / on disk" --> c["Third copy<br>same journal"]
    program -- "3. answer, once two have it" --> client
```

A full backup gives the same lines to its own program, so
its state follows a moment behind. This works because definitions can't read
the clock or files: the same journal always gives the same state. As a check,
the exchange example's 507 journaled events were run in three separate copies:
their states were identical to the byte, and so was that of a fourth that
started from another's state after 200 events.

## When a copy fails

| What dies | What clients see | What happens |
| --- | --- | --- |
| The leader | A short pause. Open requests end with `UNAVAILABLE`, and streams have to be opened again | The one with the longest journal is elected. It applies what it hasn't yet, and starts answering |
| ... where the longest journal is the one that only keeps it | The same | That one leads for a moment, gives the full backup what it lacks, and has it lead |
| A full backup | Nothing | The leader and the third copy go on. The dead one catches up when it returns |
| ... of a group, where it is the only one | Nothing, but if the leader fails too, the group stops | The same |
| The one that only keeps the journal | Nothing | The leader and the full backup go on |
| Two copies | `UNAVAILABLE` until one is back | Nothing is accepted, so nothing can be lost or contradicted. The one that is left may lack the last answered events, as two disks are enough for an answer, so it doesn't go on alone |
| The leader's network only | As when the leader dies | It can't reach a second copy, so it can't accept anything, and steps down. If its program worked on an event that never counted, it starts again from the last saved state |

With groups, this is so for each group. When a server dies, the groups that it led are led by others within a second, and all
other groups go on meanwhile. If two servers die, only the groups with copies on both stop.

A planned stop needs no election: the leader hands over first. A client can't
tell whether a request that was in progress when the leader died was
accepted. With `once` on the request's key, sending it again is safe: the new
leader gives the original answer if there was one.

A copy that lost its disk joins by itself, as a new one: under another name in
the election, after the leader has taken out the old one and sent it the
journal. If it came back empty under its old name, it could help elect a leader
that lacks an accepted event. A server that stays away is replaced by another: [balance.md](balance.md#when-a-server-is-lost).

## With one backup

One backup can't lead by itself: when it hears nothing from the leader, it can't tell a dead leader from a cut cable. If both led, each would answer
orders that the other doesn't know. With two backups, two of three decide.

So the leader is then the only one with a vote in Raft, and waits for the backup by itself. The backup says how far it is
as soon as its log is written, so an event takes as long as with a vote. If the backup is away for over 2 seconds, there are two possibilities, and neither is
good: to refuse events, so that a second server makes the cluster *less* available than one alone, as
[PostgreSQL does with one synchronous standby](https://www.postgresql.org/docs/current/warm-standby.html#SYNCHRONOUS-REPLICATION), or to go on alone. **The leader
goes on alone, and has it noted first that the backup is behind.**

- The note is in the list of servers, which one, three or five of them agree on. So the cluster knows of each group whether its backup is *in step*:
  has every answered event. Kafka's in-sync replicas work so.
- **With three servers or more, a leader that can reach neither its backup nor the list refuses events.** It may have been replaced. It asks each
  second, and the answer holds for three. `--failover` waits for longer than that. So there are never two leaders.
- **With two servers** there may be nobody to ask, and the one that is left goes on. So before a manual failover you have to
  make sure that the other is off.

## Failing over by hand

`raisin serve --failover` has the backups lead for every server that is away.

- **What it goes by** is the note of which backups are in step. If the server that kept the list is lost too, as with two servers it always may be, nobody
  knows. Then, and if the backup was behind, it wants `--accept-loss`.
- **If any other server still reaches the one that you call away,** it says so and does nothing.
- **How:** the list says that the copy leads. That one starts again, and first writes in its own log that it alone has a vote, in a term that is 2^20 later than its last.
  Nothing that the others say in an older term counts any more. If most of those that keep the list are lost, the server with the latest one goes on with it in the same way.
- **When the old leader is back,** the list tells it that it is another copy now. Its journal is put aside, it gets the new
  leader's, and what only the old one had is put in FILE.unconfirmed.
- **It also helps with two or more backups,** when no majority is left. The one that is left can't know whether it has the last answered
  event, so that always needs `--accept-loss`.

## The third copy only keeps the journal

A full backup runs the program too, which is most of the work. So with three full copies, the servers
would spend three times the work on each order, and three servers together would take no more orders than one. For the exchange, with 12 clients:

| Copy | CPU time an order |
| --- | --- |
| The leader | 7.7 ms |
| The full backup | 7.3 ms |
| The one that only keeps the journal | 0.8 ms |

It acknowledges lines and writes them to disk. That is all that an answer waits for, so an answered event is as safe as with three full copies.
**An order costs about twice what it would without failover,** not three times. [load.md](load.md#how-many-servers) says what that leaves a cluster.

What it gives up is little:

- **If the leader fails,** the full backup leads within a second, as ever.
- **If both full copies fail,** the group stops, but with two of three gone it would stop anyway. One of
  the two coming back is enough to go on, with nothing lost. If both of their disks are lost for good, the third has the journal, but maybe
  not the last events that were answered, as with three full copies.

It can't answer pages, as it has events and no state. Its server does, for the groups that it leads or backs up.

It needs a fast disk rather than a fast processor. Which server has which copy goes by their number today.
Later the servers are to move them by load: [balance.md](balance.md#rearranging).

## Pages from every copy

A copy that runs the program and doesn't lead has the state already. It answers `GET` itself (pages,
`/api` and static files), and passes on what changes something. It also passes
on `/admin`, whose history is kept by the copy that made the changes.

| 12 clients, a page of 100 rows, three copies | Passed on to the leader | Each copy answers |
| --- | --- | --- |
| Pages a second | 510 to 670 | 1600 to 1720 |
| Median time | 17 to 23 ms | 7 to 8 ms |
| Pages a second, while 2 clients send requests | 340, 370 | 850, 900 |
| Those requests a second | 29, 32 | 55, 62 |

**The catch is age.** A copy hears that a line is agreed on with the next one,
or after 50 to 100 ms if none comes. Someone who posts a form would often not see
what they posted. So a copy makes sure first:

1. It asks the leader what the last line is that it has applied. Pages that are
   asked for meanwhile wait for the next question, and share it.
2. The leader notes that, and then makes sure that it still leads, by hearing
   from most of the copies. (One that was held up may not know that another has
   led since.)
3. If the one that asks isn't that far, and no line follows within 2 ms, the
   leader adds an empty entry to the log, which has the others hear of
   the last line at once.
4. The copy waits until its program has had that line, and answers.
5. If there is no leader, or this takes over 250 ms, it passes
   the request on, or refuses it. A copy that is far behind then passes all
   requests on until it has caught up.

So pages are never older than with one server. In a trial, 300 of 300 pages
asked for right after a change were old without the question, and none with it. Such
a page takes 12 ms (median), and 3.5 ms at the leader.

**Copies with different pages:** a page of one may have a form that the
other's program doesn't know, so a copy whose program or templates differ from the
leader's passes pages on.

Each copy was held to one core of a 4-core machine here, and all three ran the program. As the third one now only keeps the
journal, two answer, so expect less. The figures are from before the program ran in the server's
own process ([calls.md](calls.md)), so compare them only with each other.

## What is different with copies

All of it is in `raisin serve`; the language and programs stay as they are.

| Part | With copies |
| --- | --- |
| Journal | [hashicorp/raft](https://github.com/hashicorp/raft) keeps the agreed order of lines and elects the leader. Each copy's journal file is written from it, so that saved states and replay work as with one server |
| Between copies | Encrypted, with a key made from the secret in raisin-cluster, as whoever could connect there could write events |
| Clients | Can connect to any copy. One that isn't the leader passes the request on, and holds it for up to 2 s while there is no leader |
| Health checks | A copy is `SERVING` while it can reach a leader. The service name `raisin.leader` is `SERVING` only on the leader, for clients that want to skip the extra hop |
| Web pages | Every copy that runs the program answers them ([below](#pages-from-every-copy)). Forms are passed on to the leader. The key for cookies is made from the servers' secret, so people stay signed in |
| Calls to other servers | Only the leader makes them. One that was in progress when its leader died is told to the program as a failure (`M_failure`, `UNAVAILABLE`), which decides whether to call again: making it again without being asked could charge a card twice |
| Files (`write_file`) and printed output | Every copy that runs the program writes its own, on its own machine |
| Streams | End with `UNAVAILABLE`, as at a restart; what was sent meanwhile isn't sent again |
| New version of the program | The leader works out the new state and sends it to the others, with the program; an entry in the log then has all copies switch at the same event. A copy that is started with another program runs the one that the others do, until then |
| Rollback | The leader works it out and sends the result to the others; an entry in the log then has all copies switch at the same event |

Copies that run the program compare a checksum of their state's changes now and
then. One that differs stops, rather than one day taking over with wrong
state. A program that reads the clock at startup is refused, as its copies
would differ.

## What it costs

A simple journaled request takes 1.5 ms with one server, and 2.6 ms with three copies on
one machine. The leader's program works while the copies agree, so what they take for that
only counts where the program is quicker. What each copy costs in CPU time is [above](#the-third-copy-only-keeps-the-journal).

| | Median | Slowest 1% |
| --- | --- | --- |
| Writing a line to one disk | 0.1 ms | 0.3 ms |
| Agreeing on a line between three copies, with the library's storage | 0.6 to 0.7 ms | 1.6 to 2.3 ms |
| The same, with a plain file as storage | 0.45 to 0.5 ms | 1.2 to 1.7 ms |

These are from a throwaway test: three processes on one 4-core machine, sharing
its disk. Real machines add the network's round trip, which etcd's
documentation puts at [several hundred
microseconds](https://etcd.io/docs/v3.6/op-guide/performance/) within a
datacentre. Between regions it would dominate, so the copies belong in one.

| A silent leader is given up on after | New leader after a kill | Trials |
| --- | --- | --- |
| 1 s (the library's default) | 1.9 to 2.7 s | 5 |
| 300 ms (chosen) | 0.5 to 0.7 s | 5 |
| 150 ms | 0.3 to 0.4 s | 7 |

A shorter limit risks needless elections when a machine stalls for a moment. `--backups_timeout` changes it.

## Alternatives

If a pause of a minute or more is acceptable, one server whose journal is on a
network disk, restarted elsewhere if its machine dies, needs none of this.

| Option | Why not |
| --- | --- |
| One server and a network disk | The pause includes noticing the failure, moving the disk and replaying the journal, and every write goes over the network. [Kubernetes won't replace](https://kubernetes.io/docs/tasks/run-application/force-delete-stateful-set-pod/) a StatefulSet's pod on an unreachable machine by itself |
| Two copies | When they lose contact, neither can tell whether the other is dead. Something third has to decide, so it is three machines anyway |
| The journal in etcd, NATS or Kafka | Another system to run, and one more hop. Its settings also decide what is safe: [NATS syncs to disk every two minutes by default](https://jepsen.io/analyses/nats-2.12.1) |
| Istio or another mesh alone | It moves requests to a live copy, but not the program's state. It still works in front of this |
| [etcd-io/raft](https://github.com/etcd-io/raft) | It can write to all three disks at once, where hashicorp/raft writes the leader's first. But the storage and networking would be ours to write, where mistakes lose data |
| Refusing requests at a copy that doesn't lead | Less to build than passing them on, but every client or load balancer would have to follow the health checks |
| Acknowledging before the disk write | An answered event is lost if two machines lose power at once. With a fast disk on two of the three it gains nothing, as the leader waits only for the faster of the others |
