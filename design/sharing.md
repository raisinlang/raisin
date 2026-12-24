# Sharing the load between copies of a server

**Status: a server uses its cores** (`--shards=N`): built. **Pages from every
copy, and each copy leading a share of the events:** proposed. It continues
[failover.md](failover.md), where one of three copies does all the work. The
reference is [EXTENSIONS.md](../EXTENSIONS.md), "Several cores".

| What | Gain, measured | For which programs | |
| --- | --- | --- | --- |
| [Several requests at once, on one server](#several-requests-at-once) | 3.2 times the events, on four cores | All, but those with a source `time` | Built |
| [Pages from every copy](#pages-from-every-copy) | 3.2 times the pages, with three copies | All | Proposed |
| [Each copy leads a third of the shards](#each-copy-leads-a-share) | 1.7 to 2.1 times the events | Those that `--shards` can split | Proposed |

With one machine down, the other two do its share. So plan for what two can
do: with pages from every copy, about twice what one does, not three times.

## What limits a server now

This is without `--shards`. A simple journaled request, with 12 clients asking
at once, on one core for each copy:

| | CPU time a request | Requests a second |
| --- | --- | --- |
| One server | 2.2 ms | 405 |
| Three copies: the leader | 2.2 to 2.5 ms | 313 to 358 |
| Three copies: each of the others | 1.8 to 2.1 ms | |

- **A backup's work is nearly the leader's.** Of its 1.8 ms, 0.8 ms is
  serve.ray taking in what changed, to be ready to lead; 0.6 ms is the program,
  its journal included, and 0.45 ms is the copies' agreement. It skips only
  reading the request and writing the answer.
- **A server takes one request at a time,** from start to end. Without being
  held to one core it did 475 a second instead of 405, on four cores.

## Several requests at once

With `--shards=N` the program is given requests as they come, without waiting
for the answers to those before. N processes, which know nothing of the
server's state, find each answer in what the program printed for its request.
The server's state takes in what was printed later, a batch at a time.

| 12 clients, 4 cores that they share | Without | `--shards=2` |
| --- | --- | --- |
| A simple request | 310 a second | 991 |
| One with 6 ms of the program's own work | 119 | 328 |
| A program that can't be split (tests/copies/ledger.ray) | 258 | 852 |
| Three copies, the leader on two cores, the others on one | 133 | 316 |
| CPU time of a backup, a request | 3.7 ms | 1.7 ms |

With 32 clients and `--shards=4`, a simple request came to 1250 a second. (These
were measured on another day than the rest of this page, when the machine was
slower: compare them only with each other.)

**One journal, not one for each group of shards.** That was the first idea:
three separate servers on three cores took 3.1 times the events of one. But it
would only have helped programs that can be split. It would also have
changed the order of ids, had pages show several moments at once, and rolled
each group back at its own event. With one journal, all of that stays as it
is, and most programs gain. What it rules out is leading a share on each copy,
below.

**What isn't answered at once goes one at a time.** Pages, forms, replies,
refusals and streams use the server's state, which first has to have all that
was printed. They hold a lock that waits until no request is under way.

**Backups** give the events to their programs without waiting, and take in what
came of them a batch at a time, once there are 64 events. So one that is to lead
usually has little to catch up with.

## Pages from every copy

A copy that doesn't lead already has the state. It would answer `GET` itself
(pages and `/api`), and pass on what changes something, as now, and `/admin`,
whose history is kept by the copy that made the changes.

| 12 clients, a page of 100 rows | Pages a second | Median |
| --- | --- | --- |
| Now, all asking the leader | 757 | 13.4 ms |
| Now, spread over the copies, which pass them on | 740 | 13.4 ms |
| Each copy answers | 2418 | 4.1 ms |

That is with no events coming in, and without the check below.

**The catch is age.** A copy hears that a line is agreed on with the next one,
or after 50 to 100 ms if none comes. So on a quiet server, a
page asked for right after a change was old in 300 of 300 tries, for 64 ms
(median) and at most 101 ms. Someone who
posts a form would often not see what they posted.

So a copy should make sure first, by default:

1. It asks the leader how many lines are agreed on. Requests that come
   meanwhile share the answer. Passing a whole page on takes 0.25 ms more than
   answering it, so this should take about that at most.
2. It waits until its program has had that many, then answers. Usually it
   has them already.
3. The leader tells the others sooner that a line is agreed on. With Raft's
   setting for this at 5 ms instead of 50, the wait was 10 ms (median), and 32
   ms for the slowest 1%, for more messages between copies that are idle.
4. If there is no leader, or the wait takes too long, it does as now: it passes
   the request on, or refuses it.

Pages are then never older than with one server. The leader must make sure that
it still leads before it says how far the lines go, which Raft can do. An
option could skip the question, for pages that may be a moment old.

This does nothing for gRPC, where each request is an event, even one that only
asks. A method that a `.proto` marks `idempotency_level = NO_SIDE_EFFECTS` could
be answered by any copy without being journaled, but the program would have to
work out an answer without taking an event. That is a design of its own.

## Each copy leads a share

Each group of shards would have a journal of its own, and each copy would lead
some of the groups. A request could go to any copy, which passes it on to the
one that leads its key's group.

| Three copies, one core each, in requests a second | Backups as they were | Cheaper backups |
| --- | --- | --- |
| One leads everything | 313, 358 | 293, 365 |
| Each leads a third | 402, 408 | 596, 647 |

(Two runs each, before several requests could be under way at once.) The heavier
the program, the less this gives, since each copy still runs every event. With
4 ms of the program's own work it comes to 1.2 times as many events, with the
cheaper backups (worked out, not run).

**Few programs qualify.** Of this repository's examples, `--shards` can split
order, grpc/shop and grpc/prices. It can't split the exchange, tasks, the
calendar app (spa) or payment. For those that it can:

- **Ids** stay unique, but are no longer in the order of the requests: each
  group gives its own.
- **Pages** show several groups, each at its own moment.
- **Replies to calls** may belong to another group than the call, and have to be
  passed on to it.
- **What can't be split** is a group of its own. If it gets most events, little
  is gained.
- **Rolling back** happens for each group at its own event.
- **The number of groups** is fixed when the journals begin. Changing it means
  splitting them again.

## Other ways

| Option | Finding |
| --- | --- |
| Several requests in one step: one agreement, one write to disk | 446 a second instead of 405 with one server, 478 instead of 313 to 358 with three copies and cheaper backups. With 64 clients at once it was slower than now, for a reason not looked into. The rest of the time is serve.ray's work for each request |
| Making serve.ray's part of a request cheaper | About half of a request's CPU time. Not tried, but it would help every program, with one server or three |
| A server for each tenant or region, run apart | Works today, if the program's data never mixes. Clients choose the server |

## Proposed order

1. Pages from every copy.
2. serve.ray's part of a request, as it helps every program.
3. Each copy leads a share, once a real program that can be split needs more
   than one machine's cores.

## How it was measured

On one 4-core machine with one disk, on 2026-12-24. But for "Several requests at
once", each copy was held to a core
of its own, and the clients to the fourth, so a copy stands for a machine with
one core. Real machines have more cores, disks of their own, and a network
between them, which adds to each request's time. The program keeps one row for each request and
answers with a line of text. Each figure is from 5 to 10 seconds of requests
after a warm-up, and the same run can differ by 15%.

Copies that answer pages, several requests in one step, and the cheaper backups
of "Each copy leads a share" were throwaway changes that took shortcuts.
