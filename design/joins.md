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

**A None in `on` means “not known yet”, and there is a line wherever `on` is
True.** If there is no such customer, the comparison is None, so:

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

Joins combine. Here a line needs its customer, but not its product:

```python
a line on (from(order) or product.sku == order.sku) and customer.customer_id == order.buyer:
```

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
came in this update. A field is only worked out again when something that it
reads changes, so a plain flag (`renamed: …`) can stay True after that.

To read the customer without following it, leave it out of `on` and look it up
in the block, as `customer[order.buyer]`.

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

1. **None in `on`** (small). It is an error today, and would mean “no line”. An
   event that `on` is True for nobody with stays an error.
2. **`and` and `or` in `on`** (small). They give the same answer in either
   order, as in SQL: `None or True` is True, and `None and False` is False.
   `not None` is None. Everywhere else they stay as they are.
3. **The key picks the row** (medium), as described under “Which customer”.
4. **Stored rows that wait** (large). For stored rows, `on` asks whether they
   belong together, not whether one just arrived. Corrections already work
   that way. So `from(order)` in `on` is True also when only the customer changed.
   New is that a customer can make the lines of the orders that waited
   for it, found by an index on `order.buyer`.
5. **`**row`** (small to medium). It is useful without the others.

## Trade-offs

- **A forgotten None is silent.** With `from(order) and order.qty > 5`, an order
  without a `qty` is left out, as in SQL. Today the compiler asks for a `??`
  where it knows that `qty` may be None.
- **Some programs change their meaning.** `from(order) and from(payment)`, both
  stored, takes only those that come in the same update today. It would become an
  inner join on the id field that they share.

## Guessed decisions

- **A default isn’t a match.** If `customer` is held with a block of defaults, a
  missing customer still counts as missing in `on`. With `or`, the block then
  reads the defaults, as `customer[key]` does, and needs no `??`.
- **`**row` stands in the block**, not in the `on` line.
- **Names are written in full**, `customer.customer_id == order.buyer`. The
  shorter `customer_id == buyer` would have to guess whose fields are meant.
