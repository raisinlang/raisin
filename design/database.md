# Raisin as a query language and database

2026-12-23

**Status: partly approved, being built.** Josh approved the 12 rules for `on` (“The exact rules”), to be built in steps: the examples that need `previous()` (done), faster edits and refused updates (done), `from(click)` for lone variables (done), then `on` itself (done; reference: “Rows and events” in [EXTENSIONS.md](../EXTENSIONS.md)). Lookup by key, `customer[key]`, is approved and built too (reference: “Lookup by key” there). The rest is a proposal: automatic indexes, `sum`, `query`, views with `for` (now only the fallback), and the rest of the storage work. The build order and decisions at the end were written before the rules were approved.

Raisin is already a query language: a comprehension over relations is a SELECT, it is type checked, and its answer stays up to date. What stops it from replacing a relational database on one host is four things: lookups by key, views that are updated row by row, queries asked while the program runs, and a storage engine whose writes don’t slow down as tables grow.

It also starts with something most databases make you work for. Updates run one at a time and apply completely or not at all, so there are no isolation levels, locks or deadlocks to think about.

Everything marked as tried below was run on main at commit a57a033 on 23 December 2026. Failing over and splitting load between servers are left out.

## What SQL does, in Raisin today

| SQL | Raisin today | State |
| --- | --- | --- |
| `CREATE TABLE` | `an order:` with a default per field | Works |
| `SELECT … WHERE` | `[o for o in order if o.qty > 5]` | Works, scans every row |
| `JOIN` | `customer[order.customer_id]` | Works, one step for each row. By another field than the key (`for o in order for c in customer if …`), it compares every pair |
| `LEFT JOIN`, `NOT EXISTS` | a comprehension with `any(…)` | Works, compares every pair |
| `GROUP BY`, `HAVING` | a `def` that fills a dict | Works, but written by hand; there is no `sum` |
| `ORDER BY … LIMIT` | `sorted(…)[:10]` | Works, sorts everything |
| `DISTINCT` | `set(…)` | Works |
| `WITH RECURSIVE` | a loop in a `def` | Works, recomputed in full |
| `CREATE MATERIALIZED VIEW` | any definition | Works and is never stale, recomputed in full |
| `UPDATE … WHERE` | an event that `on` is True for in many members | Works |
| `PRIMARY KEY`, `UNIQUE`, composite too | `id`, `id place: (row, seat)` | Works, and is indexed |
| `NOT NULL`, `CHECK` | the default, and `fail(…)` | Works |
| `FOREIGN KEY` | `customer[order.customer_id].name`: None refuses the row | Works for the row that refers. Deleting the customer isn’t refused |
| `ON DELETE CASCADE` to many rows | an extra variable plus a `del` | Works, but hard to get right |
| Insert an order and its lines together | one event with a list inside | Partly: the lines can’t become members of a relation atomically |
| A query typed while the program runs | none | Missing |
| `ALTER TABLE` | change the program; the journal is replayed | Partly |

## Where it falls short

### Editing one row costs time proportional to the table

*Measured before the fast edits; the numbers since then are below the table.* An edit is found through an index, but the relation’s whole member list is then rebuilt. A refused update is worse: it throws the indexes away, and they are rebuilt from scratch.

| Rows in the relation | Insert (ms) | Edit one row (ms) | Refused update (ms) |
| --- | --- | --- | --- |
| 4,000 | 0.30 | 2.3 | 4.4 |
| 32,000 | 0.25 | 16 | 47 |
| 100,000 | 0.56 | 40 | not measured |

Averages of 30 updates each, on a 4-core cloud machine, without a journal. An insert also copies the list, but that copy is cheap enough not to show yet. If edits stay linear, a million rows would mean about 0.4 seconds per edit, during which nothing else runs.

Since then, an update changes only the index and notes what it replaced, so that a refused one can put it back. The list of members is made only when a definition reads all of them. In a program with one relation, over 60 updates each:

| Rows in the relation | Edit before (ms) | Edit now (ms) | Refused before (ms) | Refused now (ms) |
|---|---|---|---|---|
| 4,000 | 3.2 | 0.3 | 7.6 | 0.5 |
| 32,000 | 16 | 0.2 | 48 | 0.4 |
| 100,000 | not measured again | 0.4 | not measured again | 0.7 |

### Views are either slow or wrong

A comprehension is always right but is recomputed in full on every change. The fast way is a running total, which goes wrong as soon as a row is corrected:

```python
a customer_total:
    id customer_id: order.customer_id
    qty: customer_total.qty + order.qty
```

Correcting order 1 from 10 to 12 gave a total of 22 instead of 12. Moving the order to another customer left the old customer’s total as it was. Subtracting `previous(order).qty` doesn’t fix it: for two orders of 10 and 5 it gave 5, because it reads the customer’s last order rather than the one being changed.

Adding up the customer’s current orders again, inside the same relation, handles corrections (17 for orders of 12 and 5). It still fails when an order moves or is deleted: the event names only the new customer, so the old one stayed at 17.

The cause is that a relation with `on` adds up events, while a view is a function of the current rows. Raisin has a fast form of the first and only a slow form of the second.

### There is no lookup by key

*Before it was built, below.* `customer[order.customer_id]` is a type error. The matching reads that relations do have work only through `id` fields, which must be unique, so they can’t express many orders for one customer. The runtime can already index any field of a relation; the language just has no way to ask.

### Questions must be known in advance

A running program accepts new values, not new expressions. `/api/order` returns the whole relation or one member by `id`. The admin pages can filter and sort, but not join or total.

### Everything lives in memory, twice

Every row is held by the program and again by the web server. A saved state is the whole state written out as text, and the journal grows forever. Each input line is synced to disk by itself, which gave about 2,500 lines per second here.

## What to add to the language

Three small additions cover almost all of SQL, with no second language to learn. The first, `customer[key]`, is built. The syntax of the others is a proposal.

### Lookup: `customer[key]`

`customer[k]` is the member whose `id` is `k`, or None. It is a foreign key for free: if the customer is missing, `customer[order.customer_id].name` is None, and an unhandled None already refuses the update.

*Built.* What a line looks up is read when its order comes and kept with it, as whatever `on` doesn’t name: renaming a customer changes no line. A lookup triggers nothing.

For other fields there would be no new syntax. The compiler recognizes an equality in a comprehension, `[o for o in order if o.customer_id == c.id]`, and uses an index. Nobody declares indexes.

### Preferred: one meaning for `on`, for views and events

**A member is what its block gives when run over the rows that `on` accepts for it, in the order they first came.**

```python
a customer_total on from(customer_total, order) and order.qty > 0:
    id customer_id: order.customer_id
    qty: customer_total.qty + order.qty
```

This is the running total that goes wrong today. Under this rule it is right:

| What happens to a row | What the member becomes |
| --- | --- |
| It arrives | One more step, as today |
| It is corrected | As if it had always had the new value |
| It moves to another member, or stops passing the filter | As if it had never been in this one |
| It is deleted | As if it had never come |
| It is forgotten | Unchanged: its effect stays, and can no longer be corrected |

The last line is what joins views and events. A forgotten event is one that can’t change any more, so keeping only its effect is an implementation detail. `keep` then says whether a second event with the same key is a correction or another event.

What a member follows is what `on` names. An invoice leaves `product` out and keeps its price; a price list names it and follows it. That part works today.

New rows cost one step. Corrections adjust a sum, or rerun the block over that member’s rows. A prototype outside Raisin equaled a run from scratch after each of 30,000 random updates, including moves, deletes and a filter.

What has to change:

- **`on` is also asked about the row as it was**, so the old customer is updated when an order moves.
- **A filter that is False means “not in this view”** for stored rows, instead of refusing the update.
- **Counting changes uses `previous`**, not a new word. `order.version` is the value after the rows before this one; `previous(order).version` is the value before this update. So `version: (previous(order).version ?? 0) + 1` counts edits, and already does today.

A log with one member per change goes through a lone variable, `change on from(order): struct(…)`, which is an event. Two limits remain: `previous(order)` there is the last order before the update, not the same order, and if one update changes several orders it sees only the last.

#### The exact rules

Josh approved these on 23 December 2026.

**Rows**

1. A row is *stored* if its relation is defined by the program or is an input with `keep`. Other inputs, and lone variables, give *events*.
2. A stored row that comes again with the same key is a correction, and keeps its place in the order. If its content is the same, nothing happens. An event is never a correction.

**Members**

3. A member’s rows are the stored rows that `on` accepts for it, asked in the order they first came. `on` may read the member as it is at that point.
4. When a stored row is added, corrected or deleted, the members it belonged to and now belongs to are worked out again. A member with no rows left goes, unless an event made it.
5. What an event did is final for as long as the member exists.

**Fields**

6. A field that reads its own earlier value takes one step per row. Any other field is computed once, from the last row of each relation it reads.
7. A field that reads `previous(…)` steps once per update and is never worked out again from rows.
8. A variable that `on` doesn’t name is read when the row comes, and what was read is kept with the row. It is read again only if a field of the row that is used with it was corrected.

**Rows that nobody takes**

9. If `from`, `new` or `matching` is True for a stored row but the rest of `on` is False, the row is filtered out, with no error. Otherwise a new row that shares an id field and is accepted by no member is refused, as today. So is any unaccepted event.
10. A correction that would leave another row without its member is refused, as with a foreign key. A deletion takes such rows out instead, and is never an error.

**What can’t be worked out again**

11. If a correction would need events that are forgotten, it is refused with a message that says to `keep` them. This can’t be a compile error, because messages that are never corrected are fine as they are.
12. If a member can have only one row, because it is matched by that row’s own key, a field that reads its own earlier value is a compile error that says to use `previous`. Its own past would always be empty.

A prototype of rules 2 to 10 agreed with a run of everything from scratch after each of 25,453 random changes. It covered two stored relations, events, a filter that depends on the member, and refusals. It was made outside Raisin, so it says nothing about speed there.

#### What this does to existing programs

The scan found 22 fields in the examples and tests that read their own past in a block that also reads a stored relation:

| Fields | Effect |
| --- | --- |
| 15 | None |
| 2 | Must change to `previous`: `version` in `examples/order`, `owner` in `examples/tasks` |
| 4 | Work as before, but a corrected order would be refused (`matching_field.ray`) |
| 1 | Counts items instead of changes to items (`partition/edge.ray`) |

`owner` is why rule 12 has to be a compile error. It refuses an edit by anyone but the task’s owner, by looking at the task’s earlier owner. Without rule 12 that would always be empty, and anyone could edit any task. With `previous(task).owner` the check works, today and under the new rules.

The scan is a rough text search. Running the full test suite on an implementation is the real check.

#### Settled while building

- **The list keeps its order of changes.** A corrected row keeps its place when members are worked out again (rule 2). In its own relation’s list it still moves to the end and counts as the latest, as before.
- **A gRPC call is made once.** A correction changes the member that made the call, not the call: a key that was called isn’t called again. Release rollback works the same way.
- **An id that changes over time** (an order that a `replace` renames) needs no record of its own. Each member keeps the rows it took, so a report from before the replacement can still be corrected.
- **What can’t be corrected was narrowed.** Events alone don’t stop a correction. It is refused only if a field that adds up reads both the row and an event, or if `on` reads a field that an event changed.
- **Speed, inside Raisin.** A new row costs one step. A correction costs one for each row of the members concerned, about 0.01 ms each: 0.5 ms for a customer with 10 orders, 70 ms for one with 8,000. So one total over a very large relation is slow to correct. Adjusting a sum by the difference would fix that, and isn’t built.

The `for` form below is the fallback, if this turns out to be too much for one construct.

### Views with members: `a x for y in …`

```python
a priced for o in order if o.qty > 0:
    id order_id: o.id
    region: customer[o.customer_id].region
    value: o.qty * o.price

a region_total for r in set([p.region for p in priced]):
    id region: r
    value: sum([p.value for p in priced if p.region == r])

a line for o in order for l in o.lines:
    id place: (o.id, l.sku)
    qty: l.qty
```

There is one member for each row, for as long as that row is there. If the order changes, moves or goes, so does everything made from it. So `on` stays for state that depends on history, and `for` is for state that depends only on what is there now.

This one form covers several gaps:

- **Joins and `GROUP BY`:** `priced` and `region_total` above.
- **Cascading deletes:** an order’s lines go with it.
- **Inserting an order with its lines:** the lines arrive as a list in one event, so the rule of one member per relation per input line stays.

#### This fills a gap, it doesn’t change the language

Raisin already makes the distinction for lone variables. Relations have only half of it:

|  | From what is there now | From what has happened |
| --- | --- | --- |
| Lone variable | `x : expr` | `x on from(t): expr` |
| Relation | missing: `a x for y in …:` | `a x on …:` |

The header is a comprehension’s `for … in … if …`, and the block is its element. No existing program changes meaning, because `a x for` is a syntax error today.

#### Correct because history can’t be used

A block with `for` may not read its own earlier value, `previous`, `new` or `matching`. So a view always equals what recomputing it from scratch would give, and a running total can’t be written there by accident.

The trap remains in `on`. The type checker could catch it: adding up a field of something that can later be corrected, moved or deleted deserves a warning that suggests `for`. Adding up payments or fills, which arrive once, is what `on` is for.

#### Fast because lookups are remembered

While a member is computed, the engine notes each lookup it makes, such as “orders of customer 7”. When an order moves from customer 7 to 9, the members that asked about either are recomputed, and no others. Sums are kept and adjusted instead of being added up again.

I prototyped this outside Raisin, with a join, a total per region and a count per customer. After each of 18,000 random updates, including moves, deletes and several rows at once, the views equaled a full recomputation.

| Orders | Full recompute | Reread the affected group | Keep the sums |
| --- | --- | --- | --- |
| 1,000 | at least 2,000 | 44 | 25 |
| 10,000 | at least 20,000 | 124 | 25 |
| 100,000 | at least 200,000 | 1,024 | 25 |

Rows touched when one order is corrected, with 100 regions. A move costs about twice as much. These are counts, not times, and Raisin’s own speed also needs the faster tables below.

Three limits:

- A change that many members depend on still costs one step for each of them.
- A block that reads a whole relation without an equality recomputes all its members.
- Sums of floats must be kept exactly and rounded once, or adding and subtracting would drift. The prototype does this.

#### Good for reactive programs

A view’s members are ordinary members, with keys. One whose value comes out the same hasn’t changed, so nothing after it runs. Here `customer_total` would be a view, and `alert` counts how often a customer goes over 100:

```python
a customer_total for c in customer:
    id customer_id: c.id
    qty: sum([o.qty for o in order if o.customer_id == c.id])

an alert on from(alert, customer_total):
    id customer_id: customer_total.customer_id
    over: customer_total.qty > 100
    times: alert.times + (1 if over and not (previous(alert).over ?? False) else 0)
```

The `alert` half runs today, with an ordinary relation in place of the view. Views say what is true, `on` reacts when it changes, and a page redraws only the rows that differ.

One limit of `on` matters here. If one update changes three products of a shop, a per-shop counter written with `on` goes up by one today, not three. So a total over a view must itself be a view.

#### Without new syntax

The same engine could speed up `customer_total : [struct(…) for c in customer]`, which is already correct today. That needs no language change at all, and should be done too. But its value is one list: whatever reads it hears only that the list changed, not which customer did. That is fine for a report and poor for reacting.

### Queries with parameters

```python
query orders_of(who): [o for o in order if o.customer_id == who]
```

This is computed when asked, not kept up to date. A page or `/api/orders_of?who=3` could use it, with the parameter’s type checked. It sits at top level, so what it reads is still visible there.

The same expressions, typed at a prompt connected to the running server, are the ad hoc query tool: `psql`, but in Raisin.

### Smaller gaps

- **Aggregates:** `sum`, `count` and `avg` as builtins. `min`, `max` and `sorted` exist.
- **A trap to fix:** passing a relation to a function gives it the last member, not the list. The type checker caught it in my test, but the message doesn’t say to write `list(order)`.
- **Bulk import:** a way to load many rows as one update.

## What to build in the engine

### Tables whose writes don’t depend on their size

Replace the list behind a relation with a persistent ordered tree: an update makes a new version that shares nearly everything with the old one. That gives three things at once:

- an edit costs a few steps, however many rows there are;
- undoing a refused update means keeping the old version, indexes included;
- a long query can read an old version while updates go on.

### Views updated from changes

Each update already knows which members it added, replaced and removed, because the change feed prints them. Views should consume that instead of rereading whole relations. A replaced row is a removal of the old one and an addition of the new one, which is what makes corrected and moved orders come out right.

Remembering lookups, described above, is enough for filters, lookups, joins on equality and grouping. It also works through a `def`, since what counts is what the block asked for. `sum`, `count`, `min`, `max` and sorted top-N then get a kept form of their own. [DBSP](https://arxiv.org/abs/2203.16684) is a general algorithm that also covers recursion, should that be wanted later. Reading a whole relation falls back to recomputing in full.

The fallback must be visible. The type checker could say which definitions are recomputed in full, as `EXPLAIN` does.

### Queries beside the updates

Run ad hoc queries in a worker that has its own copy of the state, with a limit on time and memory, so that a bad query can’t hold up the program. Compiling is not a problem: a new small program compiled, type checked and started in about 0.9 seconds.

Ad hoc queries would see every user’s rows, so they are for admins only. A `query` in the program would need the same owner filter that pages have.

### Storage

- **Checkpoints of what changed**, in a binary form, instead of the whole state as text.
- **Syncing several input lines at once** when many are waiting, which raises throughput without losing safety.
- **A shorter journal:** drop events that a checkpoint covers. Release rollback needs every event since the current release began, so only events from before that can go.
- **Backup and restore** as a command: a checkpoint plus the journal after it, copied while running, and restorable to any event still in the journal.
- **Rows on disk**, with the busy ones in memory. This is by far the largest item, and only needed when data outgrows memory.

### Changing the program

With the full journal, a new view or field is filled in by replaying history, which is better than `ALTER TABLE`. Once old events are dropped, that no longer works for them. A changed relation then has to start from its stored rows: new fields get a default or an expression, and a changed type needs a conversion or the release is refused. Views have no such problem, as they are recomputed from the rows.

## Build order

Each step is useful without the ones after it.

1. **Edits that cost what they change.** Done, with an index and a note of what an update replaced rather than a persistent tree. No language change.
2. **`customer[key]`, automatic indexes and `sum`.** Joins and foreign keys stop scanning. `customer[key]` is done.
3. **`a x for y in …`**, updated from changes. Totals become fast and right.
4. **`query` and a prompt on the running server.**
5. **Checkpoints, a shorter journal, backup, and rules for changed relations.** This should follow the rollback work, which uses the same files.
6. **Rows on disk**, if needed.

After step 5, a program whose data fits in memory would have no reason to use a relational database on its own host. Two reasons would remain: other programs that must read the data through SQL, and data larger than memory until step 6.

## Decisions for Josh

- [ ] **Must data larger than memory work?** I suggest not at first. It decides whether step 6 exists, and it is the most expensive choice here.
- [ ] **Is `for` the right way to say “view”?** The alternative is to make plain comprehensions fast and add no syntax, but then views have no keys, and pages and other relations can’t refer to their members.
- [ ] **Is a `by` clause wanted for grouping?** `a region_total for p in priced by p.region:` is shorter than the `set(…)` form, at the cost of one more rule.
- [ ] **May old events be dropped?** I suggest keeping everything by default and letting a program opt in, since the full journal is what fills in new views.
