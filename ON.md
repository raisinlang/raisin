# Which events update what: `on`

When an event arrives, `on` decides which member of a relation it belongs to:
an existing one, a new one, or none. This guide is mostly about relations, such
as `an order`. [Lone variables](#lone-variables) have an `on` too.

Every example here is run by [tests/guide.mjs](tests/guide.mjs), so it works as
shown. The full reference is "Matching events to members" in
[EXTENSIONS.md](EXTENSIONS.md).

## A first example

A `newordersingle` creates an order, and an `executionreport` updates one:

```raisin
take a newordersingle
take an executionreport

an order on new(newordersingle) or matching(executionreport):
    id clordid: (newordersingle ?? order).clordid
    qty: (newordersingle ?? order).qty
    status: executionreport.status ?? "new"
```

Here are two events (after `>`), and what `run.mjs --changes` says happened to
the order:

```text
> newordersingle : struct(clordid="A", qty=10)
%order + struct(clordid = "A", id = 1, qty = 10, status = "new")
> executionreport : struct(clordid="A", status="filled")
%order + struct(clordid = "A", id = 1, qty = 10, status = "filled")
```

The `on` line reads as a question about one order: *is this event for you?*
Raisin asks it of every existing order, and once more of `None`, which stands
for an order that doesn't exist yet.

- **True for an existing order:** that order is updated.
- **True for `None`:** a new order is created.
- **True for nobody:** it's an error, and the event changes nothing.

Say orders A and B exist. Each row below is a separate event:

| Event | Order A | Order B | `None` | Result |
|---|---|---|---|---|
| `newordersingle` for C | False | False | **True** | Creates C |
| `executionreport` for A | **True** | False | False | Updates A |
| `newordersingle` for A again | False | False | False | Error: A already exists |
| `executionreport` for Z | False | False | False | Error: there is no Z |

That is how to think about it, not how it runs. Raisin looks the order up by
its id fields instead of trying them all.

## `new`, `matching` and `from`

| Write | When the event should |
|---|---|
| `new(event)` | only create an order |
| `matching(event)` | only update an existing order |
| `from(event)` | update the order if it exists, otherwise create it |

The relation itself is left out: in an order's `on`, `new(event)` is short for
`new(order, event)`, and so for the other two.

`from` does the work. `from(x, y)` is True if `x` is the one that `y` belongs
to: the `x` whose id fields equal the fields of the same name in `y`, or `None`
if there isn't one. If `y` is `None`, the answer is False. The other two are
built on it: `matching(x, y)` is `x is not None and from(x, y)`, and `new(x, y)`
is `x is None and from(x, y)`.

**`on` is optional right before `from`.** `a customer from(order):` means
`a customer on from(order):`, and reads better. `new` and `matching` need the
`on`, as does anything else.

**Which fields count?** The ones marked `id` in `x`, such as `id clordid` above.
Every relation also has a built-in `id`, which others refer to by the relation's
name: an event with an `order_id` field matches on the order's `id`.

**Inside the block,** the event's name means the one that belongs to this order.
In order A's block, `executionreport.status` is the status from A's report,
never B's.

## Leaving out `on`

Without an `on`, Raisin uses `from` for everything the block reads that shares
an id field name with the relation. So this means
`an order from(newordersingle):`

```raisin
take a newordersingle
take a price

an order:
    id clordid: newordersingle.clordid
    qty: newordersingle.qty
    value: int(newordersingle.qty) * int(price.amount)
```

The first message for A creates it, and a second one updates it. `price` has no
`clordid`, so it isn't part of the `on`, and a new price alone doesn't
recalculate any order:

```text
> price : struct(amount=3)
> newordersingle : struct(clordid="A", qty=10)
%order + struct(clordid = "A", id = 1, qty = 10, value = 30)
> price : struct(amount=4)
> newordersingle : struct(clordid="A", qty=20)
%order + struct(clordid = "A", id = 1, qty = 20, value = 80)
```

If nothing in the block shares an id field, each change to anything the block
reads adds a new member. That suits a log:

```raisin
take a price

an alert:
    text: price.message
```

## Counting, and comparing with before

`previous(order)` in an order's block is that same order as it was before the
event. A new order has none, so give the value to start from with `??`:

```raisin
take a newordersingle

an order:
    id clordid: newordersingle.clordid
    qty: newordersingle.qty
    version: (previous(order).version ?? 0) + 1
```

```text
> newordersingle : struct(clordid="A", qty=10)
%order + struct(clordid = "A", id = 1, qty = 10, version = 1)
> newordersingle : struct(clordid="A", qty=20)
%order + struct(clordid = "A", id = 1, qty = 20, version = 2)
```

## Adding up, when a row is corrected

A name on its own does something else than `previous`. In a customer's block,
`customer.total` is the total after the orders before this one, so this adds up
the orders that a customer has:

```raisin
take an order_request

an order:
    id order_request_id: order_request.id
    cust: order_request.cust
    qty: order_request.qty
    del: order_request.cancel ?? False

a customer from(order) and order.qty > 5:
    id cust: order.cust
    total: customer.total + order.qty
```

An order stays, so it can change later. The total stays right:

```text
> order_request : struct(id=1, cust="ann", qty=10)
%order + struct(cust = "ann", id = 1, order_request_id = 1, qty = 10)
%customer + struct(cust = "ann", id = 1, total = 10)
> order_request : struct(id=2, cust="ann", qty=20)
%order + struct(cust = "ann", id = 2, order_request_id = 2, qty = 20)
%customer + struct(cust = "ann", id = 1, total = 30)
> order_request : struct(id=1, cust="ann", qty=12)
%order + struct(cust = "ann", id = 1, order_request_id = 1, qty = 12)
%customer + struct(cust = "ann", id = 1, total = 32)
> order_request : struct(id=1, cust="bob", qty=12)
%order + struct(cust = "bob", id = 1, order_request_id = 1, qty = 12)
%customer + struct(cust = "ann", id = 1, total = 20)
%customer + struct(cust = "bob", id = 2, total = 12)
> order_request : struct(id=1, cust="bob", qty=3)
%order + struct(cust = "bob", id = 1, order_request_id = 1, qty = 3)
%customer - 2
```

Order 1 was corrected from 10 to 12, then moved from Ann to Bob, and then fell
below the 5 that `on` asks for. Each time, the customers are what they would be
if order 1 had always been like that. Bob has no orders left at the end, so Bob
is gone.

Whether something can be corrected depends on whether it stays:

| | Stays? | When it comes again with the same key |
|---|---|---|
| What the program defines, like `an order:` | yes | It is a **correction**: the old one no longer counts |
| An input with `held` | yes | It is a **correction** too |
| Any other input, like `fill` | no, it is an **event** | It is one more event: what the first did stays |

So `customer.total + order.qty` counts each order once, however often it
changes, and `order.filled + fill.qty` counts each fill that comes.
To count the changes themselves, use `previous`, as above. It takes one step for
each update.

`held` says which field is the key of an input, since messages from elsewhere
often have one of their own:

```raisin
take a report on held execid

a position from(report):
    id symbol: report.symbol
    qty: position.qty + report.qty
```

```text
> report : struct(execid="e1", symbol="X", qty=5)
%position + struct(id = 1, qty = 5, symbol = "X")
> report : struct(execid="e2", symbol="X", qty=7)
%position + struct(id = 1, qty = 12, symbol = "X")
> report : struct(execid="e1", symbol="X", qty=6)
%position + struct(id = 1, qty = 13, symbol = "X")
```

The last report corrects the first one. With `take a report on held id` it would be a
third report, as it brings no `id`, and the total would be 18.

A customer that needs an event worked out again can't be corrected, because the
event is gone. The change is then refused, with a message that says what to
`held`.

## What a name means in `on`

| The name | In `on` it is |
|---|---|
| shares an id field with the relation, like `executionreport` | `None`, unless it just arrived |
| shares none, like `price` | its current value |

So `on` can test the latest price while it matches a report:

```raisin
take an executionreport
take a newordersingle
take a price

an order on new(newordersingle) or (matching(executionreport) and int(price.amount) > 3):
    id clordid: (newordersingle ?? order).clordid
    status: executionreport.status ?? "new"
```

A new price with no report is simply ignored. It isn't an error, because `price`
shares no id field with the order. But a report that comes while the price is 3
or less is an error, because `on` is True for nobody.

## Reading something that isn't in `on`

A block can read a relation that its `on` doesn't mention. If the two share an
id field, the name means the matching member, not the latest one:

```raisin
take a fill
take an order_request

an order:
    id id: order_request.id
    id order_request_id: order_request.id
    qty: int(order_request.qty)

a shipment from(fill):
    id order_id: fill.order_id
    left: order.qty - int(fill.qty)
```

```text
> order_request : struct(id=5, qty=10)
> order_request : struct(id=7, qty=100)
> fill : struct(order_id=5, qty=4)
%shipment + struct(id = 1, left = 6, order_id = 5)
```

When a fill arrives for order 5, `order.qty` is order 5's quantity. A later
change to order 5 alone doesn't update the shipment, because only `on` decides
what triggers an update.

**Events are forgotten once used.** `order` above is defined by the program, so
its members stay. `fill` and `order_request` are plain inputs: in a later update
they are `None`. To read an input when something else arrives, write
`take an order_request on held id` at the top of the program.

## Looking a member up by its key

`customer[key]` is the customer whose `id` is `key`, or `None` if there isn't
one. The key can be anything, so the two relations need no id field in common:

```raisin
take an order

take a customer on held id:
    id id: ""
    name: ""

a line from(order):
    id order_id: order.id
    name: customer[order.customer].name
```

```text
> customer : struct(id="ann", name="Ann")
> order : struct(id=1, customer="ann")
%line + struct(id = 1, name = "Ann", order_id = 1)
> customer : struct(id="ann", name="Anna")
> order : struct(id=2, customer="ann")
%line + struct(id = 2, name = "Anna", order_id = 2)
```

- **It triggers nothing.** Renaming Ann didn't change line 1. A line keeps the
  name that it read when its order came.
- **A missing customer refuses the order,** because `name` would be `None`. To
  allow it, say what to use instead: `customer[order.customer].name ?? "?"`. To
  leave such orders out, ask in `on`: `from(order) and customer[order.customer]
  is not None`. That needs `take an order on held id`; an order that is only an event is then
  an error instead.
- **An input needs `held`.** Its events are forgotten once used, so there would
  be nothing to look up.
- **`previous(customer)[key]`** is that customer as it was before the update.
- **In its own block,** `task[task_request.parent]` is that task as it was before the
  update.

## Recipes

### Ignore some events

Filter them in a small variable of their own, then match on that:

```raisin
take a newordersingle
take an executionreport

fill: executionreport if int(executionreport.qty) > 0 else None

an order on new(newordersingle) or matching(fill):
    id clordid: (newordersingle ?? order).clordid
    filled: int(fill.qty) if fill is not None else 0
```

```text
> newordersingle : struct(clordid="A")
%order + struct(clordid = "A", filled = 0, id = 1)
> executionreport : struct(clordid="A", qty=0)
> executionreport : struct(clordid="A", qty=4)
%order + struct(clordid = "A", filled = 4, id = 1)
```

A report with quantity 0 makes `fill` `None`, so nothing happens to any order.
If the test were in the `on` instead, it would be True for nobody, and that
report would be an error.

That is so for events. Something that stays, like an order, can be filtered in
the `on` itself, as in `a customer from(order) and order.qty > 5:`.

### Match a key that has another name

Here the request's `id` should become the order's `id`. Write the key twice:

```raisin
take an order_request

an order:
    id id: order_request.id
    id order_request_id: order_request.id
    qty: order_request.qty
```

The second line is what matches, because `order_request_id` is how an order sees
the request's `id`. With only the first line, a repeated request would try to
make a second order with the same `id`, which is an error.

### Write the match yourself

`on` takes any expression. A `replace` message names the order it replaces in
`origclordid` and carries the new `clordid`:

```raisin
take a newordersingle
take a replace

an order on new(newordersingle) or ((replace.origclordid == order.clordid) ?? False):
    id clordid: (replace ?? newordersingle ?? order).clordid
    qty: (replace ?? newordersingle ?? order).qty
```

```text
> newordersingle : struct(clordid="A", qty=10)
%order + struct(clordid = "A", id = 1, qty = 10)
> replace : struct(origclordid="A", clordid="B", qty=11)
%order + struct(clordid = "B", id = 1, qty = 11)
```

The `?? False` is needed because `replace` is `None` when some other event
arrives, and comparing with `None` gives `None`, not False. `new`, `matching` and
`from` handle `None` for you. Keep the parentheses: `??` binds more loosely than
`or`.

### Ignore an event that is sent twice

A sender that isn't sure its event arrived sends it again. `unique` ignores the
repeat, so that it isn't counted twice:

```raisin
take a fill on unique id

an order:
    id order_id: fill.order_id
    filled: (previous(order).filled ?? 0) + int(fill.qty)
```

```text
> fill : struct(id=1, order_id=5, qty=4)
%order + struct(filled = 4, id = 5, order_id = 5)
> fill : struct(id=1, order_id=5, qty=4)
> fill : struct(id=2, order_id=5, qty=4)
%order + struct(filled = 8, id = 5, order_id = 5)
```

`held` causes events to be held. It names the field that says which event is
which, as `unique` does.
`unique` causes events to be deduped.

|| A fill comes with || once: || keep: relations || keep: lone variables reading fill ||
| Same id as another, same content | ignored | ignored | computed again |
| Same id as another, different content | error | corrected | computed again |
| No id | error | accepted as new | computed, as for any new |


## When something is deleted

A member whose `del` is True is deleted. Whatever belongs to it goes too, and
`on` decides what that is. Take a shipment that is made from an order:

```raisin
take an order_request

an order:
    id id: order_request.id
    id order_request_id: order_request.id
    qty: order_request.qty
    del: order_request.cancel ?? False

a shipment:
    id order_id: order.id
    qty: order.qty
```

```text
> order_request : struct(id=5, qty=10)
%order + struct(id = 5, order_request_id = 5, qty = 10)
%shipment + struct(id = 1, order_id = 5, qty = 10)
> order_request : struct(id=5, qty=10, cancel=True)
%order - 5
%shipment - 1
```

When order 5 is deleted, everything that took it in is worked out again as if
order 5 had never been there:

| The shipment's `on` | When order 5 is deleted, its shipment |
|---|---|
| none, `from(order)` or `new(order)` | is deleted, because nothing else made it |
| `from(order) or from(fill)`, and a fill came | stays, because of the fill |
| `from(fill)` | stays, because `order` isn't mentioned |

A customer with other orders stays too, with a smaller total. A deletion never
creates anything, and it is never refused because something needed the order.

An ordinary `order_id` field, one not marked `id`, is no match, so what
only has that stays.

## One for each element of a list

An order often comes with its lines in a list. `for` takes the place of `on`,
and makes a member of each element:

```raisin
take an order_request on held id

an order_line for line in order_request.lines:
    id place: (order_request.id, line.sku)
    sku: line.sku
    qty: line.qty

a product from(order_line):
    id sku: order_line.sku
    sold: product.sold + order_line.qty
```

```text
> order_request : struct(id=1, lines=[struct(sku="pen", qty=3), struct(sku="cup", qty=1)])
%order_line + struct(id = 1, place = (1, "pen"), qty = 3, sku = "pen")
%order_line + struct(id = 2, place = (1, "cup"), qty = 1, sku = "cup")
%product + struct(id = 1, sku = "pen", sold = 3)
%product + struct(id = 2, sku = "cup", sold = 1)
> order_request : struct(id=1, lines=[struct(sku="pen", qty=5)])
%order_line + struct(id = 1, place = (1, "pen"), qty = 5, sku = "pen")
%order_line - 2
%product + struct(id = 1, sku = "pen", sold = 5)
%product - 2
```

The order stays, because of `held`, so its lines are what its list says now:
sending the order again corrected one line and removed the other. The id field
says which line is which.

If the list is in an event, its elements are events too, one after another, and
what each did stays:

```raisin
take a delivery

a stock for item in delivery.items:
    id sku: item.sku
    on_hand: stock.on_hand + item.qty
```

```text
> delivery : struct(items=[struct(sku="pen", qty=10), struct(sku="pen", qty=5)])
%stock + struct(id = 1, on_hand = 10, sku = "pen")
%stock + struct(id = 1, on_hand = 15, sku = "pen")
> delivery : struct(items=[struct(sku="pen", qty=1)])
%stock + struct(id = 1, on_hand = 16, sku = "pen")
```

If one element fails, nothing that its input line did stays.

An id field that contains the input's own `id`, as `place` does, raises a
question: what if the same order comes again? So such a program has to
say `take an order_request on held id` (a correction) or `take an order_request on unique id` (a repeat,
ignored).

A lone variable can do it too: `total for n in packet: total + n`.

## When several things arrive at once

One event can reach a relation by two routes. Say `price_check` and
`credit_check` are both computed from the same `order_request`, both have a
`clordid`, and the relation is
`an order from(price_check) or from(credit_check):`. One request
can then change both. Raisin still asks `on` once per order, with both checks
visible, so the order is updated once and its block can read both.

Two events for the same relation can't share an input line, so two fills go on
two lines.

## Lone variables

A lone variable has no members to choose from, so its `on` only says when it is
computed. `from(click)` is True if a click just came, and here too, `on` can be
left out right before it:

```raisin

take click: 0
take price: 10
clicks from(click): (clicks ?? 0) + 1
sold from(click) and price < 20: price
cheapest on price < (cheapest ?? 1000): price
```

```text
> click : 1
%clicks = 1
%sold = 10
> price : 30
> click : 2
%clicks = 2
> price : 5
%cheapest = 5
```

- `clicks` counts clicks. A new price does nothing to it.
- `sold` takes the price at each click, if it is under 20. It is `price` at that
  moment: a later price alone doesn't change it.
- `cheapest` has no `from`, so it is asked whenever something in its `on`
  changes, and once at the start. That is why it was already 10 before the first
  event. When the answer is False, it keeps its value. That isn't an error, as
  nothing was looking for a member.

With several, `from(click) or from(key)`, the one that didn't come is `None`.

## When it's an error

| What happened | When you find out |
|---|---|
| Something named in `on` that shares an id field arrives with a value, and `on` is True for nobody | While running, in `order_error` |
| An event's id fields point to two different orders | While running, in `order_error` |
| A correction leaves another row without the member that it belongs to | While running, in `order_error` |
| A correction needs events that are gone | While running, in `order_error` |
| `from`, `new` or `matching` is given two things with no id field name in common | When compiling |
| Two elements of a kept row's list have the same id fields, and no field adds up | While running, in `order_line_error` |
| An id field of a `for` has the `id` of an input with neither `held` nor `unique` | When compiling |
| A field adds to its own value, but a member can only ever have one row | When compiling: use `previous` |
| A field looks as if it steps on an event that it doesn't name (`n: start.n if new(count, start) else n + 1`, on a tick) | When compiling: a warning, and n keeps its value |
