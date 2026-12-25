# A leader for each group of keys

**Status: steps 1 to 5 are built** ([EXTENSIONS.md](../EXTENSIONS.md), "Groups" and "Groups on
several servers"), the others proposed. It continues [sharing.md](sharing.md), and is for a program
that needs more events a second than one server can take, on any number of
servers. The example is the exchange (examples/exchange), split by symbol.

**Proposal:** `raisinserve --split=symbol --groups=12` runs the program once for
each of 12 groups. Each symbol belongs to one group, and an event goes to the
group of its symbol. A group is what a server is today: one program, with one
journal and, on several servers, three copies of which one leads. The groups are
spread over the servers, so each server leads some.

- **The language doesn't change,** and a server without the option works as now.
  A program may need a small change: the exchange needed [two](#the-exchange).
- **More servers take more events.** An event still waits for only two disks,
  however many servers there are. With 9 servers the exchange would take about 4
  times the orders for each core, and more on machines with several cores.
- **It is right only for a program whose keys don't meet.** The exchange is
  one: an order never trades with an order for another symbol. `--split=check:symbol`
  tests that on a journal before you rely on it.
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

## Why the whole program for each group

`--shards` splits a program inside: it finds the relations that can run apart,
and runs the rest once. It can't split the exchange, because `bids`, `asks`,
`client` and `report` read all orders.

But they needn't. `match_order` looks only at orders for the same symbol, so with
the orders of some symbols alone it finds the same trades. The compiler can't
see that in general, but whoever runs the program can say so. Then the
whole program, unchanged, runs once for each group.

It also needs little that is new. A group has a journal, copies, elections,
rollback and backup because it is a server as today. What has to be written is
what stands in front, and the placing of groups on servers.

`--shards` stays: it needs no claim from anyone, and keeps one journal. A
program that it can split, on one machine, is better off with it.

## Where an event goes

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

## What the program sees change

Each group has only its own events, so whatever counts or adds up over
everything does it for its group:

- **Numbers that raisin gives.** An `id` stays unique: with 12 groups, the first
  gives 1, 13, 25, and so on (as `--shards` does already). But a higher id is
  no longer a later order, except within a group. In the exchange that is
  enough, since only orders for one symbol are compared.
- **Numbers that the program counts itself.** `report.id + 1` gives each group a
  report 1. FIX wants `exec_id` unique, so the exchange has to write it with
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

## Pages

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

## How many servers

Each group has three copies, on three of the servers. With 9 servers and 9
groups, each server has three groups and leads one.

**A backup of the exchange does nearly the leader's work:** 6.4 ms of CPU time an
order, where the leader takes 6.7 (three copies, 12 clients). It runs the
program too, which is most of it. So with three full copies the servers spend
three times the work on each order, and three servers together take no more
orders than one.

**So the third copy only keeps the journal** (built). It acknowledges lines, and
writes them to disk, but doesn't run the program. Measured again with one such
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
leads, within a second as now. If that one lacks the last lines, it gets them from
the third copy first, which leads for a moment to give them, and then has the
full backup lead. If both full copies fail, the group stops, but with
two of three gone it would stop anyway. The answered orders are safe on the third
disk, and one more copy brings the group back.

**More cores count too.** A program that `--shards` can't split leads on one core,
however many the machine has. Three servers with four cores each, all running
groups, can take about six times the orders of the one leader that the exchange has now.

- **A machine fails:** the groups that it led are led by others within a second,
  and all other symbols go on trading meanwhile. Each group can lose one of its
  three servers. If two servers fail, only the groups with copies on both stop.
- **The number of groups** is fixed at the start, so choose more than there are
  servers: two or three for each server that there may one day be. Each full copy
  takes memory: about 550 MB for the exchange under full load.
- **A busy symbol** can't be split. If ACME is half of all orders, its group's
  leader is the limit. A group can be moved to a bigger machine.

## Servers that come and go

**One command for every server.** The programmer says what the program is split by. A server is
told where one other is (`--join`) and gets the rest from it: the number of groups, who
else is there, and which groups it is to have. Instead of a certificate for
each server, all have one secret file, from which each makes the same key.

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
  have caught up, hands over the lead, and takes out the old ones last. So the group
  always has as many copies as before. If a server fails halfway, the next leader goes on.
- **Placing:** with one or two servers a group has one copy, with more three. With
  two copies either server's failure would stop the group, so they
  would cost work and only guard against a lost disk. Each server gets as many programs, leaders and
  keepers as the others, give or take one, with the fewest moves; at most two groups
  move at a time.
- **A server that is away** keeps its place until someone removes it. Moving its groups by
  itself would be possible, after some minutes, but a restart must not
  cause it, and with three servers there is nowhere to move them.
- **One port for each server.** A connection's first bytes say which group it is for, and
  the server passes it on to that group's process.
- **It replaced** a fixed list of servers (`--copies` with `--split`), which needed a
  certificate for each server and a port for each group.

## Slower servers for reading

Backups acknowledge an event before their program has it, but their program still
has to keep up. One at a quarter of a core fell 2,400 events behind in 5 seconds
of full load, and with both backups slow the leader had to wait.

So a slow server should not hold one of the two full copies. It can keep the
third, the journal, which needs a fast disk rather than a fast processor. Today
each server has first, second and third copies. Servers that say when they join that they
only want third copies are step 6.

For pages there is another kind: *readers* of a group. They are sent its
journal, but the leader never waits for them and they never lead (the library has this, as non-voters). They can be few or
many, hold as many groups as they can keep up with, and answer pages and
components. One that is over 250 ms behind passes a page on, as copies do now.

A machine that holds all groups can also answer a page over all of them alone.
It must run every event itself, though, so a cluster whose events are more than
one machine's work has no such machine.

**Acknowledging before the disk write** would be possible, as an option that is
off: an answered order is then lost if two machines lose power at once. With a
fast disk on two of the three it gains nothing, as the leader waits only for the
faster backup. So it isn't in the steps below.

## Rolling back, backup, upgrades

- **Rolling back** is done for each group, at its own event. All groups are
  checked first, and if one can't be rolled back, none is. For about a second
  some groups run the old release and others the new.
- **Backup:** one for each group. Restoring all to a time (`--until`) gives each
  group's last event before it.
- **Upgrades** are built: one command, beside any server. As for rolling back,
  all groups are checked first, and then each goes over at its own event, through the
  server that leads it.
- **From one server to groups:** the journal's lines are given to the group of
  their key, once. That is also how the number of groups can be changed, with
  the server stopped.

## The exchange

What had to change in it:

1. `exec_id` has the symbol: `ACME-12`.
2. Its page can ask for a symbol, and shows that book with a component.

In a test with 11 symbols and 3 groups, every symbol's reports, answers and book
are the same as with the exchange run whole.

`Cancel` has the symbol already, as FIX requires. If a client gives a wrong one,
the cancel is refused: that group doesn't know the order.

On one server with 4 cores, which the 12 clients share, each order trading with
another:

| Groups | Orders a second | Median time |
| --- | --- | --- |
| Whole, without `--split` | 217 | 55 ms |
| 1 | 204 | 61 ms |
| 2 | 391 | 30 ms |
| 3 | 500 | 22 ms |
| 4 | 500 | 20 ms |

The clients and three groups fill the four cores, so a fourth gives nothing here.
Finding the group of an order costs about 6%. Splitting also helped because each
order looked through all the orders there had been (it doesn't since), and a group has fewer:
whole, the exchange slowed from 245 to 189 orders a second within 8 seconds, and
three groups didn't slow.

Three servers with three groups, all on that one machine, took 166 orders a second,
and 89 when each third copy ran the program too (four runs of each in turn, while
the machine was slower than for the table above). Six programs share the four
cores there, not nine. The gain of more machines hasn't been measured:
tools/groups/trial.mjs does that, on machines that it is given.

## Steps

1. Built: **groups on one server,** without copies: `--split=FIELD --groups=N`,
   with requests, streams and ids. It lets the exchange use all cores of a
   machine.
2. Built: **pages** over all groups, and `--split=check`.
3. Built: **several servers,** with three copies of each group.
4. Built: **a third copy that only keeps the journal.**
5. Built: **adding and removing servers,** which share the groups by themselves.
6. **Slower servers for reading.**
7. **Rolling back and backup** of all groups with one command, and making groups
   from a journal.

Each is a pull request with its tests and documentation, and useful by itself.
