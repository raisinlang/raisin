# Taking more load

**Status: built** ([EXTENSIONS.md](../EXTENSIONS.md), "Several cores", "Several copies", "Groups"
and "Groups on several servers"), but for what [is left](#what-is-left). It continues
[failover.md](failover.md), where one of three copies does all the work.

A server does one thing at a time, on about one core. There are two ways past that.
One keeps the program whole, and does the work around it on more cores and copies. The
other runs the program once for each group of keys, which is the only way to
take more events than one core can work out.

| Way | Gain, measured on one machine with 4 cores | For which programs |
| --- | --- | --- |
| `--shards=N`: [several requests at once](#several-requests-at-once) | 3.2 times the simple requests | All, but those with a source `time` |
| `--readers=N`: [pages on every core](#pages-on-every-core) | 2.4 times the pages, and twice the events while pages are asked for | All |
| `--copies`: [pages from every copy](#pages-from-every-copy) | 2.5 times the pages, with three copies | All |
| `--split=FIELD`: [groups](#groups), on one server or many | A core's worth of events for each core | Those that can handle each key on its own |

With one machine of three down, the other two do its share. So plan for what
two can do.

## The program as a whole

### What limits it

A simple journaled request, with 12 clients asking at once, on one core for each
copy: one server took 405 a second, and three copies 313 to 358.

- **A backup's work is nearly the leader's,** as it runs the program too, and
  has to be ready to lead. It skips only reading the request and writing the answer.
- **One request at a time.** On four cores instead of one, a server without the options here
  did 475 a second instead of 405.

### Several requests at once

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

- **One journal for all shards.** So the order of ids, pages at one moment, and rolling
  back stay as they are, and programs that can't be split gain too. A journal for each part
  is what groups are for.
- **What isn't answered at once goes one at a time.** Pages, forms, replies,
  refusals and streams use the server's state, which first has to have all that
  was printed. They hold a lock that waits until no request is under way.
- **Backups** give the events to their programs without waiting, and take in what
  came of them a batch at a time, once there are 64 events. So one that is to lead
  usually has little to catch up with.

### Pages on every core

With `--readers=N`, N more processes keep the server's state and answer what only
reads. Without it, a page is made under the program's lock, between two events.

| 12 clients for a page of 100 rows, 12 for orders, 4 cores that they share | Pages a second | Orders a second | Both at once |
| --- | --- | --- | --- |
| Without | 1034 | 488 | 660 pages, 167 orders |
| `--readers=2` | 1951 | 413 | 1490, 378 |
| `--readers=3` | 2528 | 399 | 1909, 296 |
| `--readers=2 --shards=2` | 2039 | 702 | 1008, 713 |

With three readers and the clients there were more processes than cores, so
orders got less.

- **Readers are given the changes, not a copy of the state for each page.** Each starts
  as the server's own process does, from the same first lines of
  the program, and is given what it printed since when it is next asked for a page.
- **Never older than without.** A page is asked for once all that was answered
  has been printed. The reader takes in everything up to there first.
- **A component that a page asks** needs the program, which may have gone on since
  the reader took in what it printed. An answer from a later moment than the rest
  of the page would be wrong, so then the server's own process makes that page.

### Pages from every copy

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

## Groups

`raisinserve --split=symbol --groups=12` runs the program once for
each of 12 groups. Each symbol belongs to one group, and an event goes to the
group of its symbol. A group is like a server without groups: one program, with one
journal and, on several servers, three copies of which one leads. The groups are
spread over the servers, so each server leads some.

- **The language doesn't change,** and nothing changes for a server without the option.
  A program may need a small change: the exchange has [two](#the-exchange).
- **More servers take more events.** An event still waits for only two disks,
  however many servers there are. With 9 servers the exchange would take about 4
  times the orders for each core, and more on machines with several cores.
- **It fits only a program that can handle each symbol on its own,** without looking at
  any other. The exchange can: an order for ACME only ever trades with other orders
  for ACME. A program that moves money between two accounts couldn't be split by account, as
  the two may be in different groups. `--split=check:symbol` tests a
  program on an existing journal before you rely on it.
- **A page over several groups** shows each at its own moment. When that can be
  seen, and when it can't, is [below](#pages).

```mermaid
flowchart LR
    c["Client"] -- "order for ACME" --> r["Any server:<br>finds the group"]
    subgraph s1["Server 1"]
        a1["Group A leads"]
        c1["Group C"]
    end
    subgraph s2["Server 2"]
        b2["Group B leads"]
        a2["Group A"]
    end
    subgraph s3["Server 3"]
        c3["Group C leads"]
        a3["Group A"]
        b3["Group B"]
    end
    subgraph s4["Server 4"]
        b4["Group B"]
        c4["Group C"]
    end
    r --> a1
    a1 -- "event / on disk" --> a2
    a1 -- "event / on disk" --> a3
```

### Why the whole program for each group

`--shards` splits a program inside: it finds the relations that can run apart,
and runs the rest once. It can't split the exchange, because `bids`, `asks`,
`client` and `report` read all orders.

But they needn't. `match_order` looks only at orders for the same symbol, so with
the orders of some symbols alone it finds the same trades. The compiler can't
see that in general, but whoever runs the program can say so. Then the
whole program, unchanged, runs once for each group.

A group is a server of its own, with a journal, copies and elections. In front of the
groups is a process that passes each request on to its group.

`--shards` stays: it needs no claim from anyone, and keeps one journal. A
program that it can split, on one machine, is better off with it.

### Where an event goes

| What comes | Where it goes |
| --- | --- |
| A gRPC request with the field (`Enter`, `Cancel`) | The group of its symbol |
| A stream without it (`Reports`) | Every group. The client gets what they all send, as one stream |
| Any other gRPC request without it | Refused, with a message that says why |
| A form | As a gRPC request: its field, or its address's `?symbol=` |
| A reply to a call that the program made | The group that called |
| The time, for a program with a source `time` | Every group |

- The group is a hash of the field's text, modulo the number of groups. So
  every server knows it without asking.
- Any server takes any request, and passes it on to the group's leader. That is
  one more hop between machines for most requests.
- A field with another name in some message: `--split=symbol,Cancel.instrument`.

**What a client sees change.** Two orders that one client sends at once, for
symbols of different groups, may be taken in either order. One that waits for
the answer to the first sees no difference. The reports for one symbol
come in order; those for two symbols may not.

### What the program sees change

Each group has only its own events, so whatever counts or adds up over
everything does it for its group:

- **Numbers that raisin gives.** An `id` stays unique: with 12 groups, the first
  gives 1, 13, 25, and so on (as with `--shards`). But a higher id is
  no longer a later order, except within a group. In the exchange that is
  enough, since only orders for one symbol are compared.
- **Numbers that the program counts itself.** `report.id + 1` gives each group a
  report 1. FIX wants `exec_id` unique, so the exchange writes it with
  the symbol: `"%s-%d" % (order.symbol, report.id)`.
- **What must be unique.** `id cl_ord_id` refuses a second order with the
  same name in one group. With the same name for symbols in two groups, both
  are taken. A program that relies on that has to split by that field, or not
  at all.
- **Totals** over all keys (`sum(...)` of every order) are for one group.

**`--split=check:symbol`** runs an existing journal twice, whole and split, and
shows each field that an event changed differently, with the first such event, and
rows that only one of the two has. Ids, and what is made of them, are listed
apart, as are the lone variables, which no page can show then (the exchange's
`bids` and `asks`). It can only find what that journal has: a clash that never
happened isn't found.

### Pages

A page is made by whichever server is asked. What it reads can come from several
groups:

| The template reads | It gets |
| --- | --- |
| A relation (`$for="order"`) | The rows of all groups, in the order of their ids |
| A component with a parameter named as the field (`book("ACME")`) | The answer of that symbol's group |
| A lone variable (`$count`, `$for="bids"`) | An error that names it: no one group has its value |

So a page is the same as without groups, or refused. The exchange's page asks for
a component, with the symbol of its address: `book(query.symbol)`.

**Each group at its own moment.** What holds:

1. Everything that was answered before the page was asked for is on it, from
   every group. So whoever sends an order and then opens a page sees it.
2. An event is on the page whole, or not at all. It belongs to one group, so no
   page shows half of a trade.
3. What a page shows of one group is that group at one moment. Each group says how
   many events it has taken when it is asked for something. If that has changed
   since the page last asked it, the page is made again, with all that it needs
   of each group asked for at once.

What doesn't hold is only for events that are taken while the page is being made.
Say ACME trades and then, 2 ms later, BOLT does. A page that is made just then
may show the second trade and not the first. With one leader it never would.
The next page shows both.

That matters to a program that draws a conclusion from two symbols at one moment,
such as the value of a portfolio at a consistent time, or the price of a pair.
It doesn't matter to a list of the last trades. A report that needs one moment
can be made from the groups' journals, up to the same time in each (`--until`,
"Backup and restore").

**A single moment for every page** was considered: ask all groups to hold
their events until each has been read. Each page would then stop all trading for
a round trip between machines, which gives back what splitting gained.

### How many servers

Each group has three copies, on three of the servers. With 9 servers and 9
groups, each server has three groups and leads one.

**A backup of the exchange does nearly the leader's work:** 6.4 ms of CPU time an
order, where the leader takes 6.7 (three copies, 12 clients). It runs the
program too, which is most of it. So with three full copies the servers spend
three times the work on each order, and three servers together take no more
orders than one.

**So the third copy only keeps the journal.** It acknowledges lines, and
writes them to disk, but doesn't run the program. With one such
copy, the leader takes 7.7 ms an order, the full backup 7.3, and this one 0.8.

| Servers | Three full copies | Two, and one that keeps the journal |
| --- | --- | --- |
| 3 | 1.0 times one leader | 1.5 times |
| 5 | 1.7 | 2.5 |
| 9 | 3.1 | 4.4 |
| 15 | 5.1 | 7.4 |

This is orders a second for each core, worked out from those times. Several machines
haven't been measured.

What the third copy gives up is little. If the leader fails, the full backup
leads, within a second. If that one lacks the last lines, it gets them from
the third copy first, which leads for a moment to give them, and then has the
full backup lead. If both full copies fail, the group stops, but with
two of three gone it would stop anyway. The answered orders are safe on the third
disk, and one more copy brings the group back.

**More cores count too.** A group leads on about one core,
however many the machine has. Three servers with four cores each, all running
groups, can take about six times the orders of one group (worked out, not measured).

- **A machine fails:** the groups that it led are led by others within a second,
  and all other symbols go on trading meanwhile. Each group can lose one of its
  three servers. If two servers fail, only the groups with copies on both stop.
- **The number of groups** is fixed at the start, so choose more than there are
  servers: two or three for each server that there may one day be. For one server
  alone, one for each core is best. Each full copy
  takes memory: about 550 MB for the exchange under full load.
- **A busy symbol** can't be split. If ACME is half of all orders, its group's
  leader is the limit. A group can be moved to a bigger machine.

### Servers that come and go

**One command for every server.** The programmer says what the program is split by. A server is
told where one other is and gets the rest from it: the number of groups, who
else is there, and which groups it is to have. Where that one is and a secret are in
one file, raisin-cluster, the same for all. From the secret each makes the same key,
instead of a certificate for each server.

```mermaid
sequenceDiagram
    participant N as New server
    participant L as The one that keeps the list
    participant G as The leader of group 3
    N->>L: join
    L->>N: the list: group 3 is to be here
    N->>G: the journal, please
    G->>N: the journal, and then each event
    G->>G: the new copy has caught up: it gets a vote
    G->>N: lead
    N->>L: group 3 is settled
    Note over L,G: the old copy stops
```

- **The list** of servers, and of the copies that each is to have, is agreed on with Raft
  by one, three or five of the servers. It changes only when servers come and go,
  and no event waits for it: if those servers are away, the groups go on.
- **Moving a group** is left to the group. The list says where its copies are to be, and the
  copy that leads brings that about: it adds the new ones, without a vote until they
  have caught up, hands over the lead, and takes out the old ones last. It hands over only once
  the other's program has run every event, as requests are held back meanwhile, and refused after 2 seconds. So the group
  always has as many copies as before. If a server fails halfway, the next leader goes on.
- **Placing:** with one or two servers a group has one copy, with more three. With
  two copies either server's failure would stop the group, so they
  would cost work and only guard against a lost disk. Each server gets as many programs, leaders and
  keepers as the others, give or take one, with the fewest moves; at most two groups
  move at a time.
- **A server that is away** keeps its place until someone removes it. [balance.md](balance.md)
  proposes to replace its copies after some minutes, when there is a fourth server.
- **One port for each server.** A connection's first bytes say which group it is for, and
  the server passes it on to that group's process.

### Slower servers for reading

Backups acknowledge an event before their program has it, but their program still
has to keep up. One at a quarter of a core fell 2,400 events behind in 5 seconds
of full load, and with both backups slow the leader had to wait.

So a slow server should not hold one of the two full copies. It can keep the
third, the journal, which needs a fast disk rather than a fast processor. Now
each server has first, second and third copies. Servers that say when they join that they
only want third copies are [still to be built](#what-is-left).

For pages there is another kind: *readers* of a group. They are sent its
journal, but the leader never waits for them and they never lead (the library has this, as non-voters). They can be few or
many, hold as many groups as they can keep up with, and answer pages and
components. One that is over 250 ms behind passes a page on, as copies do.
How many of them each group should have, and where, is for the servers to work out:
[balance.md](balance.md#copies-that-only-read) proposes how.

A machine that holds all groups can also answer a page over all of them alone.
It must run every event itself, though, so a cluster whose events are more than
one machine's work has no such machine.

**Acknowledging before the disk write** would be possible, as an option that is
off: an answered order is then lost if two machines lose power at once. With a
fast disk on two of the three it gains nothing, as the leader waits only for the
faster backup. So it isn't planned.

### Rolling back, backup, upgrades

- **Rolling back** is built: one command, beside any server. Each group goes back
  at its own event. All groups are checked first, and if one can't be rolled
  back, none is. For some seconds some groups run the old release and others the new.
  A rollback asked for twice undoes itself, so each group is told which
  release is to go; and if the groups run different releases, as after a failure
  halfway, the command brings all to the one that was being gone back to, instead of
  moving each one back.
- **Backup:** one for each group. Restoring all to a time (`--until`) gives each
  group's last event before it.
- **Upgrades** are built: one command, beside any server. As for rolling back,
  all groups are checked first, and then each goes over at its own event, through the
  server that leads it.
- **From one server to groups:** the journal's lines are given to the group of
  their key, once. That is also how the number of groups can be changed, with
  the server stopped.

### The exchange

What it has for this:

1. `exec_id` has the symbol: `ACME-12`.
2. Its page can ask for a symbol, and shows that book with a component.

In a test with 11 symbols and 3 groups, every symbol's reports, answers and book
are the same as with the exchange run whole.

`Cancel` has the symbol already, as FIX requires. If a client gives a wrong one,
the cancel is refused: that group doesn't know the order.

**One group for each core** is best on one server: on two cores, two groups took 517 orders
a second and one 352, and more groups than cores took fewer
(EXTENSIONS.md, "Groups"). Finding the group of an order costs about 6%.

Three servers with three groups, all on one machine of four cores, took 166 orders a second,
and 89 when each third copy ran the program too. Six programs share the cores
there, not nine. What more machines gain hasn't been measured:
tools/groups/trial.mjs does that, on machines that it is given.

## What is left

1. **[Slower servers for reading](#slower-servers-for-reading).**
2. **Backup** of all groups with one command, and making groups from a journal.
3. **gRPC methods that only read,** answered by any copy without being journaled. Each request
   is an event now, even one that only asks. A `.proto` can mark such a method
   (`idempotency_level = NO_SIDE_EFFECTS`), but the program would have to
   work out an answer without taking an event.
4. **Starting a reader again** that failed. The server goes on without it.

## How it was measured

On one 4-core machine with one disk. For "What limits it" and "Pages from every copy" each copy was
held to a core of its own, so it stands for a machine with one core. Real machines
have more cores, disks of their own, and a network between them, which adds to each request's
time. The program keeps one row for each request and answers with a line of text; "Groups"
is about the exchange. Each figure is from 5 to 10 seconds of requests after a warm-up, and
the same run can differ by 15%. Compare figures only within a table: the machine was
faster on some days. The tables of "The program as a whole", and the times of the exchange's copies, are from before the program ran in
the server's own process ([calls.md](calls.md)), so a request takes less now.
