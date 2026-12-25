# Raisin as a query language and database

**Status:** the rules for `on`, lookup by key, automatic indexes, `for` (several rows from one), fast saved states, backups, and upgrades with their checks are built. Everything under
“What is missing” is a proposal.

A Raisin program can keep its own data on one host, without a relational
database beside it. A comprehension over relations is a SELECT, it is type
checked, and its answer stays up to date. Updates run one at a time and apply
completely or not at all, so there are no isolation levels, locks or deadlocks
to think about. The journal brings the state back after a restart.

What a relational database still does better on one host is answer questions the
program wasn’t written for, and store more than fits in memory. Failing over and splitting load between servers are
left out here.

## What SQL does, in Raisin

| SQL | Raisin | State |
| --- | --- | --- |
| `CREATE TABLE` | `an order:` with a default per field | Works |
| `SELECT … WHERE` | `[o for o in order if o.qty > 5]` | Works. An equality (`o.customer_id == 7`) uses an index, anything else reads every row |
| `JOIN` | `customer[order.customer_id]` | Works, one step for each row. By any other field (`for c in customer for o in order if o.customer_id == c.id`), it uses an index |
| `LEFT JOIN`, `NOT EXISTS` | a comprehension with `any([… for o in order if o.customer_id == c.id])` | Works, uses an index |
| `GROUP BY` | a relation with the group as its id field | Works, updated row by row |
| `HAVING` | a comprehension over that relation | Works |
| `SUM`, `COUNT` | a field that adds up, or `sum(…)` and `len(…)` | Works |
| `ORDER BY … LIMIT` | `sorted(…)[:10]` | Works, sorts everything |
| `DISTINCT` | `set(…)` | Works |
| `WITH RECURSIVE` | a loop in a `def` | Works, recomputed in full |
| `CREATE MATERIALIZED VIEW` | any definition | Works and is never stale. A relation is updated row by row, a comprehension is recomputed in full |
| `UPDATE … WHERE` | an event that `on` is True for in many members | Works. An equality uses an index, anything else asks every member |
| `PRIMARY KEY`, `UNIQUE`, composite too | `id`, `id place: (row, seat)` | Works, and is indexed |
| `NOT NULL`, `CHECK` | the default, and `fail(…)` | Works |
| `FOREIGN KEY` | `customer[order.customer_id].name`: None refuses the row | Works for the row that refers. Deleting the customer isn’t refused |
| `ON DELETE CASCADE` | in the lines, an `on` and a `del` that read the order’s deletion | Works, but takes an extra variable. Rows made with `for` go with their row by themselves |
| Insert an order and its lines together | `an order_line for line in order.lines:` | Works, in one update |
| `SELECT … WHERE x = $1`, asked by a page or a client | a component, `def orders_of(who): return:` | Works, and uses the automatic indexes. Computed when asked |
| A query typed while the program runs | the same expressions, at `/admin/ask` | Works, for admins, on a copy of the state |
| `ALTER TABLE` | change the program; `--upgrade` converts the stored rows | Works, without a stop and without the old events |

## Views

### One meaning for `on`, for views and events

**A member is what its block gives when run over the rows that `on` accepts for
it, in the order they first came.**

```python
a customer_total from(order) and order.qty > 0:
    id customer_id: order.customer_id
    qty: customer_total.qty + order.qty
```

| What happens to a row | What the member becomes |
| --- | --- |
| It arrives | One more step |
| It is corrected | As if it had always had the new value |
| It moves to another member, or stops passing the filter | As if it had never been in this one |
| It is deleted | As if it had never come |
| It is forgotten | Unchanged: its effect stays, and can no longer be corrected |

The last line is what joins views and events. A forgotten event is one that
can’t change any more, so only its effect needs keeping. `keep` says whether a
second event with the same key is a correction or another event.

So one form serves both a view, which has to be right whatever becomes of its
rows, and a reaction to something that happened. A view’s members are ordinary
members, with keys: one whose value comes out the same hasn’t changed, and
nothing after it runs.

`previous` counts changes. `order.version` is the value after the rows before
this one, and `previous(order).version` the value before this update, so
`version: (previous(order).version ?? 0) + 1` counts edits.

### The rules

The reference is “Rows and events” in [EXTENSIONS.md](../EXTENSIONS.md), and the
guide is [ON.md](../ON.md).

**Rows**

1. A row is *stored* if its relation is defined by the program or is an input
   with `keep`, which names its key (`keep order.id`, `keep report.exec_id`).
   Other inputs, and lone variables, give *events*.
2. A stored row that comes again with the same key is a correction, and keeps
   its place among its member’s rows. If its content is the same, nothing
   happens. An event is never a correction.

**Members**

3. A member’s rows are the stored rows that `on` accepts for it, asked in the
   order they first came. `on` may read the member as it is at that point.
4. When a stored row is added, corrected or deleted, the members it belonged to
   and now belongs to are worked out again. A member with no rows left goes,
   unless an event made it or did something to it.
5. What an event did is final for as long as the member exists.

**Fields**

6. A field that reads its own earlier value takes one step per row. Any other
   field is computed once, from the last row of each relation it reads.
7. A field that reads `previous(…)` steps once per update and is never worked
   out again from rows.
8. A variable that `on` doesn’t name is read when the row comes, and what was
   read is kept with the row. It is read again only if a field of the row that
   is used with it was corrected.

**Rows that nobody takes**

9. If `from`, `new` or `matching` is True for a stored row but the rest of `on`
   is False, the row is filtered out, with no error. Otherwise a new row that
   shares an id field and is accepted by no member is refused. So is any
   unaccepted event.
10. A correction that would leave another row without its member is refused, as
    with a foreign key. A deletion takes such rows out instead, and is never an
    error.

**What can’t be worked out again**

11. A correction that would need forgotten events is refused, with a message
    that says to `keep` them. That is the case only if a field that adds up
    reads both the row and an event, or if `on` reads a field that an event
    changed. It can’t be a compile error, because messages that are never
    corrected are fine as they are.
12. If a member can have only one row, because it is matched by that row’s own
    key, a field that reads its own earlier value is a compile error that says
    to use `previous`. Its own past would always be empty. The error matters
    where such a field is a check: one that lets only a task’s owner edit it
    would find no owner, and let anyone.

Three things follow:

- In its own relation’s list, a corrected row moves to the end and counts as the
  latest. Rule 2 is about its place among a member’s rows.
- A gRPC call is made once. A correction changes the member that made the call,
  not the call.
- Each member keeps the rows it took, so a report from before an order got
  another id can still be corrected.

### Lookup by key: `customer[key]`

`customer[k]` is the member whose `id` is `k`, or None. That makes it a foreign
key: if the customer is missing, `customer[order.customer_id].name` is None, and
an unhandled None refuses the update.

A lookup triggers nothing, and what it found is kept with the row (rule 8). So
an invoice that looks up its product keeps the price it was made with. A view
that has to follow the other relation names it in `on`:

```python
an order_page from(order) or (order_page is not None and
                              customer is not None and
                              customer.id == order_page.customer_id):
    id order_id: order.id
    customer_id: order.customer_id
    name: customer[order.customer_id].name
```

Renaming a customer changes the page of each of their orders. The reference is
“Lookup by key” in [EXTENSIONS.md](../EXTENSIONS.md).

### Several rows from one: `for`

An order’s lines arrive as a list in one event. `for` makes a row of each:

```python
keep order_request.id

an order_line for line in order_request.lines:
    id place: (order_request.id, line.sku)
    qty: line.qty
```

A line is there for as long as the order’s list has it, so correcting or deleting
the order corrects or deletes its lines, all in one update. What the lines add up
to elsewhere follows, as for any row. Where the list is in an event, the same
form makes an event of each element instead, and all that the input line does
stands or falls together. The reference is “Several from one” in
[EXTENSIONS.md](../EXTENSIONS.md).

### Automatic indexes

The compiler recognizes an equality, in a comprehension such as
`[o for o in order if o.customer_id == c.id]` or in an `on` such as
`order_page`’s above, and finds the members by an index on that field. Nobody
declares indexes, and the results and their order are those of reading every
member. The reference is “Automatic indexes” in
[EXTENSIONS.md](../EXTENSIONS.md).

## What it costs

An update changes the indexes and notes what it replaced, so that a refused one
can put it back. The list of members is made only when a definition reads all of
them.

| Update | Time (ms) |
| --- | --- |
| Insert, or edit one row, with 4,000 rows or with 100,000 | 0.1 |
| A refused update, with 4,000 rows or with 100,000 | 0.2 |
| An order that looks its customer up by key, among 16,000 | 0.1 |
| One customer’s orders by a comprehension, `[o for o in order if o.customer_id == …]`, among 8,000 | 0.15 |
| A new order in `customer_total` | 0.15 |
| Correcting an order in `customer_total`, for a customer with 10 orders | 0.5 |
| The same, for a customer with 8,000 orders | 0.3 |
| The same, if the total is of floats | 96 |
| A new order in `order_page`, with 8,000 orders | 0.4 |
| Renaming a customer with 8 orders, in `order_page` | 0.3 |
| A new order when a comprehension without an equality reads all 16,000 | 1.6 |

Averages of 30 to 300 updates each, on a 4-core cloud machine, without a journal
and in small programs. The journal syncs each input line to disk by itself,
which adds about 0.35 ms.

So three things still cost time in proportion to the data:

- a comprehension is computed again on every change of what it reads, and reads
  all the rows if no equality narrows them down;
- a correction runs the block again over all of the member’s rows, unless its
  sums are of ints, which are adjusted by the difference;
- an `on` that compares otherwise than for equality (`tick.n > x.at`) asks every
  member, on every update.

## What is missing

### Large sums of floats

A total of ints is corrected by the difference. One of floats isn’t: adding and
taking off would drift, and the result depends on the order of the terms, so the
block runs again over all of the member’s rows. Counting in the smallest unit
(cents) avoids it. A decimal type ([issue 209](https://github.com/raisinlang/raisin/issues/209)), or a sum that is kept
exactly and rounded once, would fix it for good.

### Queries that aren’t in the program

A running program accepts new values, not new expressions. A question that is
known ahead is a component ([EXTENSIONS.md](../EXTENSIONS.md), “Asking a
component”): `/api/orders_of?who=3`, or a page’s
`$for="orders_of(query.who).rows"`. One that isn’t is typed at `/admin/ask`
(“Asking a question”, there): any expression, type checked against the program,
answered by a process of its own on a copy of the state, with limits on time and
memory, so that a bad question can’t hold up the program.

- A gRPC call can’t be answered by a component yet ([issue 218](https://github.com/raisinlang/raisin/issues/218)).
- The copy is made for each question, from the saved state and the journal after
  it: 1.5 seconds in all with 100,000 orders if the state has them all, 2.5 with
  `--shards=3`, and up to about 10 seconds more for the lines after it (for each
  shard). A copy kept up to date between questions would end that
  ([issue 219](https://github.com/raisinlang/raisin/issues/219)).

### Seeing what is slow

The type checker could say which definitions are recomputed in full, and which
`on` asks every member, as `EXPLAIN` does ([issue 220](https://github.com/raisinlang/raisin/issues/220)).

### Refusing to delete what others refer to

Deleting a customer that has orders succeeds, and the orders keep what they
looked up. There is no way to have it refused, short of a check written by hand
([issue 221](https://github.com/raisinlang/raisin/issues/221)).

### Storage

Every row is held in memory by the program, and again by the web server. The
journal is a text file with every input line.

A saved state (`FILE.state`) makes restarts fast. A second run of the program
writes it in the background, in a compact form, whenever the program has spent
10 seconds on the lines after the last one. So a restart takes the time to load
the state, and about 10 seconds at most. With 100,000 orders of 10,000 customers
it is 11 MB and loads in 0.3 seconds. A restart takes the program 0.6 seconds
instead of the 28 that replaying the journal does, and the web server, which
reads the rows too, 3 seconds. It takes nothing out of the journal. The
reference is “Saved states” in [EXTENSIONS.md](../EXTENSIONS.md). A `.snapshot`
does replace the journal so far, apart from the events that rolling back a
release needs.

A backup (`raisinserve --backup=DIR shop.ray`) is made while the server
runs, and holds the journal, compressed, the saved state and the releases. The
next one adds only what is new. `--restore=DIR` gives the journal back, up to any
time or event, and `--backup=check:DIR` replays it apart to see that it leads to
the saved state. The reference is “Backup and restore” in
[EXTENSIONS.md](../EXTENSIONS.md).

A new version of a program (`raisinserve --upgrade shop.ray`)
goes on from the state of the old one, whose rows it converts beside the running
server, and takes over after a pause of 1.1 seconds with 100,000 orders. If it
doesn’t compile, can’t go on from the state or fails on the way, the old one
stays.

Still missing:

- **Saving only what changed**, instead of the whole state, once states are so
  large that writing them is what takes the time.
- **Syncing several input lines at once** when many are waiting, which raises
  throughput without losing safety.
- **Bulk import:** a way to load many rows as one update.
- **Rows on disk**, with the busy ones in memory. This is by far the largest
  item, and only needed when data outgrows memory.

### Changing the program

This takes the place of `ALTER TABLE` and migration scripts. The rows that are
there are converted by the new program’s own definitions:

> Fields are recalculated if all their direct references, in the new release,
> are to derived values. In contrast, fields are initialized with their value
> from the previous release if they directly refer to any non-derived value.

An input isn’t derived, also one with `keep`. So facts, such as the fee that was
charged or a trade that was made, stay as they were, and views follow the new
definitions. No events are needed for it. What was sent to other systems is
never changed.

The compiler compares the program with the last release, which a small file
beside it describes (`shop.release`), and refuses a change for which it can’t
prove that every old row gets a value. The way out is mostly a `??`. There are
three modes:

| Mode | What a change has to meet |
| --- | --- |
| `play` | Nothing. It works out all events again, on a copy of the journal, from which nothing can be released |
| `releasable`, the default | It can be applied to any state that the last release can have left |
| `safe` | Also: whatever the last release could be given has the same effect as before. New behavior needs a new field, enum value or input |

`--replay` works out all events again instead, which also gives old rows new
facts. The reference is “Upgrading a server”, “Checking a release” and “Trying
things out” in [EXTENSIONS.md](../EXTENSIONS.md).

Several copies of a server change version at the same event: the one that leads
converts the rows, and the others get the result. Groups on several servers are
all checked first, and then change one after another.

## Order of work

Each step is useful without the ones after it.

1. **Dropping old events** (`--keep_events=90d`), once the state after them is
   saved and checked. An upgrade doesn’t need them, but going back to a time
   before it, `--replay` and playing do. Those since the current release began
   have to stay for a rollback ([rollback.md](rollback.md)).
   It is [issue 215](https://github.com/raisinlang/raisin/issues/215).
2. **Rows on disk**, if needed: [issue 217](https://github.com/raisinlang/raisin/issues/217).

A program whose data fits in memory has no reason to use a relational database
on its own host. Two reasons remain: other programs that must read the data
through SQL, and data larger than memory until step 2.

## Open questions

- **Must data larger than memory work?** It decides whether step 2 is built, and it
  is the most expensive choice here. The suggestion is not at first.
- **May old events be dropped without being asked?** The suggestion is to keep
  everything by default and let a program opt in.
