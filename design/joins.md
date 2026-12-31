# Joins: `and` or `or` in `on`

**Status:** proposed. None of it is built.

```python
take an order on held order_id
take a customer on held customer_id

# INNER JOIN: a line needs both
a line on from(order) and customer.customer_id == order.buyer:
    id order_id: order.order_id
    name: customer.name

# LEFT JOIN: the order is enough
a line on from(order) or customer.customer_id == order.buyer:
    id order_id: order.order_id
    name: customer.name ?? "?"
```

Either way there is at most one line for each order, and it follows both rows: it
changes when the order or its customer does.

## The rule

**A row that isn’t there means “not known yet” in `on`, and there is a line
wherever `on` is True.** If there is no such customer, the comparison is None, so:

- `True and None` is None: no line yet.
- `True or None` is True: a line without a customer.

| | `and` | `or` |
| --- | --- | --- |
| The order comes first | The line waits for the customer | The line is made, and `customer` is None |
| The customer comes | The line is made | The line is updated |
| The order gets another buyer | The line follows, or goes if that customer isn’t there | The line follows, or `customer` is None |
| The customer is deleted | The line goes | The line stays, and `customer` is None again |
| In the block | `customer` is never None, so it needs no `??` | `customer` may be None: `customer.name ?? "?"` |

The type checker knows from the `on` whether `customer` can be None in the block.

Any other None in `on` stays an error, as today: a field that is None in a row
that is there, a lone variable without a value, or a lookup such as
`customer[order.buyer]` that finds nothing (`on` doesn’t follow a lookup, so it
would never become known). `from(order) and order.qty > 5` needs a `??` if `qty`
may be None. So does the join if `buyer` may be:

```python
a line on from(order) and ((customer.customer_id == order.buyer) ?? False):
```

With `or`, the same `?? False` gives an order without a buyer a line without a
customer.

### `and` and `or` in `on`

**In `on`, nothing is short-circuited.** Every term is worked out. Then a False on
either side settles an `and`, and a True on either side settles an `or`. If nothing
settles it and a term is None, the result is None. The order of the terms doesn’t
matter.

What the rule above says of a None is about the result of the whole `on`, not about
each term. So a guard works, on either side:

```python
a large on from(order) and order.limit is not None and order.limit > 5:
```

Without a limit, `order.limit > 5` is None, but the False settles it: no line, and no
error. The same goes for `n != 0 and 100 // n > 5`, and for a term that calls
`fail`, which refuses the update only if nothing else settles the `on`.

- **Two Nones:** if one is a missing row’s and the other isn’t, the result is the
  other one, so it is an error whichever comes first.
- **The terms are True, False or None.** `order.name or "x"`, which gives a string,
  isn’t allowed as a term.
- It holds for an `and` or `or` written in the `on`, not inside a function that
  the `on` calls. Outside `on` they
  [go from left to right](none.md#and-or-any-and-all).

### Several rows

Joins combine. Here a line needs its customer, but not its product:

```python
a line on (from(order) or product.sku == order.sku) and customer.customer_id == order.buyer:
```

## Where a None may stand

**The None of a missing row may stand where the value is worked out again once the
row comes, but not where it is stored as data.**

| | |
| --- | --- |
| `last: order.qty`, a lone variable | May stand: it is worked out again when an order comes |
| `look: order[k].qty`, a lookup in one | May stand: it is worked out again when that order comes |
| `on` | May stand for a row that `on` names, which it follows, but not for a lookup, which it doesn’t: the None would mean “never” |
| `c: customer.cid`, a field of a row | May not stand: the row is data. It needs a `??`, unless `on` guarantees the customer |

The first two are so today ([“Transactions and
errors”](../SPECIFICATION.md#transactions-and-errors), “explicit”). A field is
refused today too, but only when running: the type checker takes a row that is
read to be there. That would become a type error, for a lookup too.

To refuse an order without its customer, say so:

```python
    name: customer[order.buyer].name ?? fail("no such customer")
```

This works today, and refuses the order just as the None does. The sender is told
“no such customer” instead of “line.name would be None”.

Today breaks the rule in these places:

- **A lone variable with a trigger**, `look from(k): order[k].qty`, keeps the None,
  though only `k` works it out again. It should be refused without a `??`.
- **A list or struct in a field**, `n: [order.qty, 1]`, is stored as `[None, 1]`,
  and typed `list[int]`. It should be a type error, as `[d.get(k), 1]` is.
- **Text**, `n: str(order.qty)`, is stored as `"None"`. This is so for any None, in
  `str(x)`, `.format(x)` and `"%s %s" % (a, x)`. Their type should be `str | None`
  where x may be None, though the text stays `"None"` (“None in text”, below).
- **A def with an `if`**, `box: size(order.qty)`, can end the program at startup,
  where every relation is empty. It should be a type error.

### None in text

```python
def str[T: PassesNone](x: T) -> str
```

So `str(3)` is a `str`, and `str(order.qty)` a `str | None`, which can’t be stored
or returned. `.format(x)` and `%s` follow the same rule. `print` and `fail` take a
None, so a message such as `fail("bad order " + str(id))` needs nothing.

- **Only the type changes.** When running, `str(None)` is still `"None"`, so that
  messages keep their text.
- **The default goes inside**: `str(x ?? "-")`. In `str(x) ?? "-"` it would never be
  used, so that is an error, also by way of a variable: `s = str(x)`, then
  `s ?? "-"`.
- **An `Any` doesn’t count** as a value that may be None here.
- `repr(x)`, `%r` and `type(x)` are there to show a None, and stay `str`.

## Which customer

In `on` and in the block, `customer` is the one whose key equals `order.buyer`,
not the one that changed last. It is None only if there is none, and not because
another row is the one that just arrived.

- The comparison has to be with an id field, or the field that `held` names, so
  that at most one customer matches.
- If `customer` were an event (an input without `held`), it would update the
  matching lines only when it arrives. In any other update, `customer` would be
  None in the block.

### What triggered the update

As today, a block compares with `previous` to see what changed. This counts how
often the customer was renamed:

```python
    renames: (previous(line).renames ?? 0) + (1 if ((customer.name != previous(customer).name) ?? False) else 0)
```

`previous(customer)` is the customer with the same key, as it was before the
update. `from(order)` in a block doesn’t say it for a stored row, today either:
it is True whenever the order belongs to the line. An event is None unless it
came in this update.

To read the customer without following it, leave it out of `on` and look it up
in the block, as `customer[order.buyer]`.

### Flags that go back to False

Today, a flag can stay True:

```python
    renamed: (customer.name != previous(customer).name) ?? False
```

A field is worked out again only when something that it reads changes, and
`previous(customer)` doesn’t count. So `renamed` is still True after an update of
the order alone.

**The fix:** a field that reads `previous(…)` is worked out again whenever its row
is updated, unless it reads its own earlier value or an event. So `renamed` says
what the line’s last update did.

- Counts such as `renames` above stay as they are, since they read their own
  earlier value.
- A field that reads an event keeps its value, since the event is gone by the next
  update. A flag on an event (`paid: payment is not None`) can therefore still
  stay True.
- `change: price.amount - previous(price).amount` goes back to 0 when something
  else updates the row, instead of keeping the last difference.
- It doesn’t need joins, and is small. In a trial, 42 programs of this repository
  that use `previous` ran as before.

## Today

| `on` | What happens |
| --- | --- |
| `from(order) or customer.customer_id == order.buyer` | A type error: `order` is None when only a customer came, so the `on` may be None |
| `from(order) and customer.customer_id == order.buyer` | It compiles, but compares with the newest customer only. An order whose customer isn’t the newest gets no line |
| `from(order) and customer[order.buyer] is not None` | An order that comes before its customer never gets a line, and a line doesn’t follow its customer |

The type checker should refuse the second one too. If no customer has come yet,
`customer` is None, and it doesn’t see that. When running, the order is then
refused if the program defines `customer`, and left out if `customer` is a
`held` input.

A left join that follows both can be written, but takes this:

```python
a line on from(order) or (line is not None and customer is not None and
                          customer.customer_id == line.buyer):
    id order_id: order.order_id
    buyer: order.buyer
    name: customer[order.buyer].name ?? "?"
```

## All the columns: `**row`

```python
a line on from(order) and customer.customer_id == order.buyer:
    id order_id: order.order_id
    **order
    **customer
```

- `**order` copies the order’s fields, except `id` and `del`. They are written
  out when compiling, so types and partial updates work as for any field.
- A field that the block defines itself wins. Any other clash is a compile error.
- As with a field template, the row’s fields have to be known when compiling.
- With `or`, the fields of `**customer` may be None, and need no `??`: the `or`
  already says so.

Field templates (`*f: order.f`) stay, for choosing or changing fields.

## What has to change

1. **A missing row in `on`** (small). Its None is an error today, and would mean
   “no line”. Any other None stays an error: a None says where it came from, so
   the program can tell when running, and the type checker takes the rows that
   `on` names to be there. An event that `on` is True for nobody with stays an
   error.
2. **`and` and `or` in `on`** (small when running, medium in the type checker), as
   described above. `not None` is None. The type checker uses a guard only for what
   stands to its right, and only for a variable, not for a field such as
   `order.limit` ([issue 391](https://github.com/raisinlang/raisin/issues/391)). It
   should use `x is not None` in an `and`, and `x is None` in an `or`, for the terms
   on both sides. Other comparisons can’t do that: in `x == 3 and x == 4`, each
   would vouch for the other, and both are None without an `x`.
3. **The key picks the row** (medium), as described under “Which customer”, also
   inside `(…) ?? False`. The type checker has to learn that `customer` is there
   where that is True.
4. **Stored rows that wait** (large). For stored rows, `on` asks whether they
   belong together, not whether one just arrived. Corrections already work
   that way. So `from(order)` in `on` is True also when only the customer changed.
   New is that a customer can make the lines of the orders that waited
   for it, found by an index on `order.buyer`.
5. **A missing row in a block** (small), as under “Where a None may stand”. In a
   trial, 22 fields in 14 programs of this repository needed a `??`, and 4 other
   places in 3. Lookups add 5 fields, all in tests.
6. **None in text** (small to medium). In a trial, 10 places in this repository’s
   own code needed a `??`, about 10 in tests, and none in the examples. None was a
   bug. In a row’s fields it works only together with 5. Following a text through
   variables, for the error on `??`, worked in a trial too.
7. **`**row`** (small to medium). It is useful without the others.

## To check when building

`from(order) and from(payment)`, both stored, takes only those that come in the
same update today. It would become an inner join on the id field that they share,
which is what it says. No program in this repository has such an `on`.

## Guessed decisions

- **A default isn’t a match.** If `customer` is held with a block of defaults, a
  missing customer still counts as missing in `on`. With `or`, the block then
  reads the defaults, as `customer[key]` does, and needs no `??`.
- **`**row` stands in the block**, not in the `on` line.
- **Names are written in full**, `customer.customer_id == order.buyer`. The
  shorter `customer_id == buyer` would have to guess whose fields are meant.
- **A flag goes back at its row’s next update**, not at the next update of
  anything. Only `on` decides when a row is updated, and an extra update would
  reach everything that reads the row.
