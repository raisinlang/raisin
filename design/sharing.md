# Sharing the load between copies of a server

**Status: built,** but for each copy leading a share of the events, which is
proposed. It continues [failover.md](failover.md), where one of three copies
does all the work. The reference is [EXTENSIONS.md](../EXTENSIONS.md), "Several
cores" and "Several copies".

| What | Gain, measured | For which programs | |
| --- | --- | --- | --- |
| [Several requests at once, on one server](#several-requests-at-once) | 3.2 times the events, on four cores | All, but those with a source `time` | Built |
| [Pages on every core](#pages-on-every-core) | 2.6 times the pages, on four cores, and twice the events while pages are asked for | All | Built |
| [Pages from every copy](#pages-from-every-copy) | 2.5 times the pages, with three copies | All | Built |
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

## Pages on every core

With `--readers=N`, N more processes keep the server's state and answer what only
reads. Without it, a page is made under the program's lock, between two events.

| 12 clients for a page of 100 rows, 12 for orders, 4 cores that they share | Pages a second | Orders a second | Both at once |
| --- | --- | --- | --- |
| Without | 939 | 322 | 550 pages, 140 orders |
| `--readers=2` | 1834 | 315 | 990, 282 |
| `--readers=3` | 2404 | 323 | 1047, 222 |
| `--readers=2 --shards=2` | 1827 | 445 | 396, 578 |

With three readers and the clients there were more processes than cores, so
orders got less.

**Processes that are given the changes, not a copy of the state for each page.**
Each reader starts as the server's own process does, from the same first lines of
the program, and is given what it printed since when it is next asked for a
page. That is what the server's own process takes in too, so no second way to
keep the state had to be written.

**Never older than without.** A page is asked for once all that was answered
has been printed. The reader takes in everything up to there first.

**A component that a page asks** needs the program, which may have gone on since
the reader took in what it printed. An answer from a later moment than the rest
of the page would be wrong, so then the server's own process makes that page.

**A page's cost.** Making a list of every variable for each page made it slower
the more a program held. A page is now given only the variables whose names are
in its template, or in those that it includes. That helps without readers too:
while orders came in, 550 pages a second instead of 317.

**Left out:** starting a reader again that failed, and gRPC methods that only
read (see the end of the next section).

## Pages from every copy

A copy that doesn't lead has the state already. It answers `GET` itself (pages,
`/api` and static files), and passes on what changes something. It also passes
on `/admin`, whose history is kept by the copy that made the changes.

| 12 clients, a page of 100 rows, three copies | Passed on to the leader | Each copy answers |
| --- | --- | --- |
| Pages a second | 510 to 670 | 1600 to 1720 |
| Median time | 17 to 23 ms | 7 to 8 ms |
| Pages a second, while 2 clients send requests | 340, 370 | 850, 900 |
| Those requests a second | 29, 32 | 55, 62 |

**The catch is age.** A copy hears that a line is agreed on with the next one,
or after 50 to 100 ms if none comes. In a trial without a check, on a quiet
server, a page asked for right after a change was old in 300 of 300 tries. Someone
who posts a form would often not see what they posted. So a copy makes sure first:

1. It asks the leader what the last line is that it has applied. Pages that are
   asked for meanwhile wait for the next question, and share it.
2. The leader notes that, and then makes sure that it still leads, by hearing
   from most of the copies. (One that was held up may not know that another has
   led since.)
3. If the one that asks isn't that far, and no line follows within 2 ms, the
   leader adds an empty entry to the log, which has the others hear of
   the last line at once.
4. The copy waits until its program has had that line, and answers.
5. If there is no leader, or this takes over 250 ms, it does as before: it passes
   the request on, or refuses it. A copy that is far behind then passes all
   requests on until it has caught up.

So pages are never older than with one server: with this, 0 of 300 were old. Such
a page takes 12 ms (median), and 3.5 ms at the leader.

**During an upgrade** copies can run different versions. A page of the new
one may have a form that the old one doesn't know, so a copy whose program or
templates differ from the leader's passes pages on.

**Left out:** an option to skip the question, for pages that may be a moment old.
And this does nothing for gRPC, where each request is an event, even one that only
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

1. serve.ray's part of a request, as it helps every program.
2. Each copy leads a share, once a real program that can be split needs more
   than one machine's cores.

## How it was measured

On one 4-core machine with one disk, on 2026-12-24. But for "Several requests at
once", each copy was held to a core
of its own, and the clients to the fourth, so a copy stands for a machine with
one core. Real machines have more cores, disks of their own, and a network
between them, which adds to each request's time. The program keeps one row for each request and
answers with a line of text. Each figure is from 5 to 10 seconds of requests
after a warm-up, and the same run can differ by 15%.

"Pages on every core" was measured with the clients on the same four cores.
"Pages from every copy" was measured on the same day as "Several requests at once",
with each copy held to a core. Several requests in one step, and the cheaper backups
of "Each copy leads a share", were throwaway changes that took shortcuts.
