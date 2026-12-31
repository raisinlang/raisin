# Taking more load

**`bin/raisin serve` has this, but for balancing, dividing and `--load`** ([EXTENSIONS.md](../EXTENSIONS.md#groups), "Several cores", "Groups" and "Groups on several servers"). For those this is the plan: [clusters.md](clusters.md) says in which order it comes. "Built" below is about the server written in Go that had it, whose last version is commit [ab35efc](https://github.com/raisinlang/raisin/tree/ab35efc553c925433523099e3c2cc36780a572c8244d74dd0c8e8aa8af63d404).

**Status: built** ([its reference](https://github.com/raisinlang/raisin/blob/ab35efc553c925433523099e3c2cc36780a572c8244d74dd0c8e8aa8af63d404/EXTENSIONS.md), "Several cores", "Backups", "Groups"
and "Groups on several servers"), but for what [is left](#what-is-left). Servers that go on when a
machine fails run copies of the program: what those are, and what they cost, is in [failover.md](failover.md).

A program takes one event at a time, on about one core. That limit is for each group and not for each machine: a program
that can be split into groups uses as many cores as it has groups, on one machine or many. So there are two ways past it.
One keeps the program whole, and does the work around it on more cores and copies. The
other runs the program once for each group of keys, which is the only way to
take more events than one core can work out.

| Way | Gain, measured on one machine with 4 cores | For which programs |
| --- | --- | --- |
| No option: [several requests in one call](#several-requests-in-one-call) | 1.7 times the simple requests, and 3.2 times with three copies | All, but those with a source `time` |
| `--readers=N`: [pages on every core](#pages-on-every-core) | 2.4 times the pages, and twice the events while pages are asked for | All |
| `--join`: [pages from every copy](failover.md#pages-from-every-copy) | 2.5 times the pages where three copies ran the program; now two of the three do, so less | All |
| `--independent-by=FIELD`: [groups](#groups), on one server or many | A core's worth of events for each core | Those that can handle each key on its own |

With one machine of three down, the other two do its share. So plan for what
two can do.

## The program as a whole

### What limits it

The program takes one event at a time, on one core. Copies don't change that: each full one
[does nearly the leader's work](failover.md#the-third-copy-only-keeps-the-journal), and all do it for the same events.

### Several requests in one call

Requests that come while the program works wait, and are then given to it in one call. They share
one sync, and one agreement between the copies. How it works is in
[calls.md](calls.md#several-requests-in-one-call).

| Requests a second, on 4 cores that the clients share | One client | 16 | 64 |
| --- | --- | --- | --- |
| A simple request | 670 | 1,410 | 1,430 |
| The same, one at a time | 690 | 840 | 800 |
| Three copies on that machine | 360 | 880 | 985 |
| The same, one at a time | 250 | 280 | 280 |

This gains nothing where the program's own work is most of a request. That is what groups are for.

### Pages on every core

With `--readers=N`, N more threads (processes, when this was measured) keep the server's state and answer what only
reads. Without it, a page is made under the program's lock, between two events.

| 12 clients for a page of 100 rows, 12 for orders, 4 cores that they share | Pages a second | Orders a second | Both at once |
| --- | --- | --- | --- |
| Without | 1034 | 488 | 660 pages, 167 orders |
| `--readers=2` | 1951 | 413 | 1490, 378 |
| `--readers=3` | 2528 | 399 | 1909, 296 |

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

## Groups

`raisin serve --independent-by=symbol --groups=12` runs the program once for
each of 12 groups. Each symbol belongs to one group, and an event goes to the
group of its symbol. A group is like a server without groups: one program, with one
journal and, on several servers, [copies](failover.md#which-copies-there-are). The groups are
spread over the servers, so each server leads some.

- **The language doesn't change,** and nothing changes for a server without the option.
  A program may need a small change: the exchange has [two](#the-exchange).
- **More servers take more events.** An event still waits for only two disks,
  however many servers there are. With 9 servers the exchange would take about 4
  times the orders for each core, and more on machines with several cores.
- **It fits only a program that can handle each symbol on its own,** without looking at
  any other. The exchange can: an order for ACME only ever trades with other orders
  for ACME. A program that moves money between two accounts couldn't be split by account, as
  the two may be in different groups. `--independent-by=check:symbol` tests a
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

In the exchange, `bids`, `asks`, `client` and `report` read all orders, so the program can't be split inside.
But they needn't read all. `match_order` looks only at orders for the same symbol, so with
the orders of some symbols alone it finds the same trades. The compiler can't
see that in general, but whoever runs the program can say so. Then the
whole program, unchanged, runs once for each group.

A group is a server of its own, with a journal, copies and elections. In front of the
groups is a process that passes each request on to its group.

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
- A field with another name in some message: `--independent-by=symbol,Cancel.instrument`.
- The key says which events are *independent* of each other. With a *related* key as well, `--related-by=symbol`,
  a request that has only that goes to every group: see [a busy symbol](#how-many-servers).

**What a client sees change.** Two orders that one client sends at once, for
symbols of different groups, may be taken in either order. One that waits for
the answer to the first sees no difference. The reports for one symbol
come in order; those for two symbols may not.

### Several independent keys

`--independent-by=order_id,account` has two: orders are taken by the order's group, and what
names only an account by the account's. An event goes by the first key that it has. All keys share the same groups, and the
whole program runs in each, so nothing else is new: a page lists the rows of all groups, and ids are no other group's.

What orders tell accounts, such as each fill, is a request like any other, which the program makes to its own
server. That costs an event of its own, with its own sync, and an account is a call behind its orders.

- **A crash can lose such a request,** between the event that it comes of and the call. It should be sent again until the
  other group has it, and be taken once. That is still to be built
  ([#316](https://github.com/raisinlang/raisin/issues/316)). Until then this isn't for what has to be exact.
- **What has to be sure before an answer,** such as an account's limit, takes a round trip to the account's group first.
- **Restoring groups to a time** can leave a request in one group and not in the other, if their machines' clocks differ.

**A key can be added later,** as long as nothing that was taken would belong elsewhere: only events that were
refused before are routed by it. The servers of a cluster needn't change over at the same moment, as those that haven't yet
refuse what the others take. Any other change would need the events to be given out anew
([#225](https://github.com/raisinlang/raisin/issues/225)).

### What the program sees change

Each group has only its own events, so whatever counts or adds up over
everything does it for its group:

- **Numbers that raisin gives.** An `id` stays unique: with 12 groups, the first
  gives 1, 13, 25, and so on. But a higher id is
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

**`--independent-by=check:symbol`** runs an existing journal twice, whole and split, and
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

Each group has two backups (`--backups=N`), on different servers, so that any server can fail. With 9 servers and 9
groups, each server has three groups and leads one. For that, an order costs about twice the CPU time
([failover.md](failover.md#the-third-copy-only-keeps-the-journal) says why), so a cluster takes about half of what its cores could without failover:

| Servers | Orders, against one leader |
| --- | --- |
| 3 | 1.5 times |
| 5 | 2.5 |
| 9 | 4.4 |
| 15 | 7.4 |

This is orders a second for one core of each server, worked out from the CPU times of the exchange's copies. Several machines
haven't been measured.

**More cores count too.** A group leads on about one core,
however many the machine has. Three servers with four cores each, all running
groups, can take about six times the orders of one group (worked out, not measured).

- **The number of groups** has to be at least that of the servers. A cluster divides
  groups that get too busy, while there are cores free. A server without `--join` can't, so there
  one for each core is best from the start. Each full copy
  takes memory: about 550 MB for the exchange under full load.
- **A busy symbol** can't be split by `--independent-by=symbol`. If ACME is half of all
  orders, its group's leader is the limit. A group can be moved to a bigger
  machine. Where only the events of one order have to be taken one after
  another, as in an order management system, `--independent-by=order_id
  --related-by=symbol` splits by the order and gives a symbol's prices to every
  group, which then each keep them, and take those that wait together:
  if prices are a fifth of a symbol's work, four groups give it room for about
  2.5 times as much (`1 / (p + (1 - p) / 4)`, worked out, not measured).
  `--spread=1,ACME=4` gives only the busy ACME four groups, so that a quiet
  symbol's prices aren't kept in every group for nothing. The numbers are
  what a cluster begins with: it gives a busy symbol more groups by itself
  ([Dividing a group](https://github.com/raisinlang/raisin/blob/ab35efc553c925433523099e3c2cc36780a572c8244d74dd0c8e8aa8af63d404/EXTENSIONS.md#dividing-a-group)).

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
- **Placing:** each group has as many backups as `--backups` says, or as there are other servers. Each server gets as many programs, leaders and
  keepers for its cores as the others, give or take one, with the fewest moves; at most two groups
  move at a time. After that they move by load: [balance.md](balance.md#rearranging).
- **A server that is away** keeps its place for five minutes. Then others get its copies, if there are enough of them:
  [balance.md](balance.md#when-a-server-is-lost).
- **One port for each server.** A connection's first bytes say which group it is for, and
  the server passes it on to that group's process.

### Slower servers for reading

Backups acknowledge an event before their program has it, but their program still
has to keep up. One at a quarter of a core fell 2,400 events behind in 5 seconds
of full load, and with both backups slow the leader had to wait.

So a slow server should not hold one of the two copies that run the program. It can hold those that
[only keep the journal](failover.md#the-third-copy-only-keeps-the-journal). Now
each server has copies of every kind. Servers that say when they join that they
only want to keep journals are [still to be built](#what-is-left).

For pages there is another kind: *readers* of a group. They are sent its
journal, but the leader never waits for them and they never lead (the library has this, as non-voters). They can be few or
many, hold as many groups as they can keep up with, and answer pages and
components. One that is over 250 ms behind passes a page on, as copies do.
How many of them each group should have, and where, is for the servers to work out:
[balance.md](balance.md#readers) proposes how.

A machine that holds all groups can also answer a page over all of them alone.
It must run every event itself, though, so a cluster whose events are more than
one machine's work has no such machine.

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
("Groups" in [its reference](https://github.com/raisinlang/raisin/blob/ab35efc553c925433523099e3c2cc36780a572c8244d74dd0c8e8aa8af63d404/EXTENSIONS.md#groups)). Finding the group of an order costs about 6%.

Three servers with three groups, all on one machine of four cores, took 166 orders a second:
six programs share the cores there. What more machines gain hasn't been measured:
tools/groups/trial.mjs does that, on machines that it is given.

## What is left

1. **[Slower servers for reading](#slower-servers-for-reading).**
2. **Requests between groups that a crash can't lose** ([several independent keys](#several-independent-keys)).
3. **Backup** of all groups with one command, and making groups from a journal.
4. **gRPC methods that only read,** answered by any copy without being journaled. Each request
   is an event now, even one that only asks. A `.proto` can mark such a method
   (`idempotency_level = NO_SIDE_EFFECTS`), but the program would have to
   work out an answer without taking an event.
5. **Starting a reader again** that failed. The server goes on without it.

## How it was measured

On one 4-core machine with one disk. Real machines
have more cores, disks of their own, and a network between them, which adds to each request's
time. The program keeps one row for each request and answers with a line of text; "Groups"
is about the exchange. Each figure is from 5 to 10 seconds of requests after a warm-up, and
the same run can differ by 15%. Compare figures only within a table: the machine was
faster on some days. The tables of "The program as a whole", and the times of the exchange's copies, are from before the program ran in
the server's own process ([calls.md](calls.md)), so a request takes less now.
