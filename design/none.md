# None

**Status:** proposed.

What a None means, what it does when a program runs, and what the type checker asks
of a value that may be one. A None says that there is no value: nothing was found, an
operation failed, or an input hasn’t come yet.

- **It spreads.** An expression that operates on a None is None, so a missing value is
  never taken for False, 0 or an empty list.
- **It has to be handled.** The type checker knows where a None can come from, and
  asks for a default before the value is tested, stored, or returned after an
  operation.
- **It says where it came from**, as an error does.

In the examples, `x` is a variable that holds None, and `d` is a dict.

## Where a None comes from

| | None when |
| --- | --- |
| `None`, or a function that returns nothing | Always |
| `d.get(k)` | There is no such key |
| An operation on a None | Always |
| A row, as in `order.qty` or `customer[k].name` | There is no such row |
| A trigger | It didn’t fire in this update |
| An operation that fails: `d[k]`, `l[9]`, `1 / n`, `int(s)`, `fail(…)` | In a reactive program, at startup and during an update |

In a program without reactive variables, an operation that fails ends the program,
unless a None made it fail.

No float is infinite or NaN. An operation that would give one fails, so it follows
the last row.

## Testing for one, and replacing it

- **`x is None`** and **`x is not None`** are True or False.
- **`x ?? y`** is `x`, or `y` if `x` is None. Only a None is replaced: `0 ?? 1` is 0.
- **`x ?? None`** changes nothing. It says that a None is meant.
- **`provenance(x)`** lists where a None started and what it passed through.

`x == None` is a compile error, as is any operation on a `None` that is written out,
because the result would always be None.

## When a program runs

1. **An expression that operates on a None is None.**
2. **A statement that can’t be carried out because of a None fails.**
3. **A None that is only stored, passed or looked up is a value like any other.**

### Expressions

| | |
| --- | --- |
| `x + 1`, `-x`, `x < 1`, `x == x`, `not x` | None |
| `x.name`, `x[0]`, `x()`, `x.upper()` | None |
| `len(x)`, `int(x)`, `",".join(x)` | None |
| `[v for v in x]`, `[v for v in l if x]`, `1 if x else 2` | None |
| `[1, x] == [1, 2]`, `max([1, x])`, `sorted([1, x])` | None: the comparison or the builtin comes upon the None inside |
| `str(x)`, `"%s" % x`, `print(x)` | They show it as `None` |

A slice bound that is None is one that isn’t given, as in `s.find("c", x)`. So `limit`
can be optional here:

```python
def first(rows, limit = None):
    return rows[:limit]         # first(rows) is all of them
```

### `and`, `or`, `any` and `all`

`and` and `or` go from left to right and stop when the answer is known. A None that
they come to is the result.

| | |
| --- | --- |
| `False and x`, `True or x` | False, True: they stop before `x` |
| `True and x`, `False or x` | None |
| `x and False`, `x or True` | None |

So `x is not None and x.qty > 5` is False for a None.

`any` is a chain of `or`, and `all` a chain of `and`:

| | |
| --- | --- |
| `any([True, x])`, `all([False, x])` | True, False |
| `any([x, True])`, `any([False, x])` | None |
| `all([x, False])`, `all([True, x])` | None |

In a relation’s `on`, `and` and `or` have [a rule of their
own](joins.md#and-and-or-in-on).

### Statements

An expression can be None, but a statement has no value that could be. So these fail:

- `if x:` and `for v in x:`
- `x[0] = 1`, `x.name = 1`, and `l[x] = 1` for a list `l`
- a call on a line of its own that a None keeps from being made: `x.append(1)`,
  `l.extend(x)`

`a = x + 1`, `a += x` and `a, b = x` do have values to assign, which are None.

### Keys and elements

A None can be a key of a dict, and an element of a list or set. It is stored and
found like any other value, and equal to every other None there:

```python
d = {None: 2}
d[x]                 # 2
d.get(x)             # 2
x in d               # True
x in [1, None]       # True
1 in [x, 1]          # True
[1, None].index(x)   # 1
```

`d.pop(x)`, `l.remove(x)`, `l.count(x)`, `s.remove(x)` and `s.discard(x)` look for the
None too. If it isn’t there, it is missing as any other value would be.

So `in` is a lookup, not a chain of `==`: `x in [None]` is True, though `x == x` is
None. In `l[x]`, for a list, `x` is a position and not an element, so that is None.

## In a reactive program

Startup is a transaction, and so is each update.

- **An error becomes a None** that carries it: the expression that failed is None, or,
  if a statement failed, the call of its function. The computation goes on, and `??`
  can replace that None as any other.
- **An unhandled None can’t stay.** If a transaction would leave one in a reactive
  variable, a row or a global, or write it to a file, it is undone as a whole, and
  what went wrong is reported.
- **A None that is meant can.** That is one written in the definition (`None`, or
  `?? None`).
- **In a variable of its own, so can one that is waiting:** for a row that isn’t there
  yet, or a trigger that hasn’t fired. The variable is worked out again when that
  comes. A row is data and isn’t, so its fields need a `??`.
- **A missing row in `on`** means “not known yet”.

The last two are explained in [joins.md](joins.md#where-a-none-may-stand).

## In the type checker

A value that may be None has type `T | None`. A `T` can be used where a `T | None` is
wanted, but not the reverse.

**What may be None.** Every source in the table above gives a `T | None`, also an
operation that can fail on some values: `l[i]`, `a / b`, `int(s)`, `max(l)`. It
doesn’t where the program shows that it can’t fail: `a / 2`, or `l[0]` after
`if l:`. A number too large for a float isn’t in the type.

**What needs a value that isn’t None:**

| | For a `v` that may be None |
| --- | --- |
| A test: `if v:`, `if v > 1:` | `if (v > 1) ?? False:` |
| A loop, or a call of a method: `for a in v:`, `v.append(1)` | `for a in v ?? []:` |
| Storing it: `[v]`, `{"n": v}`, `d[v] = 1`, `struct(n = v)`, `l.append(v)` | `[v ?? 0]`, or `[v ?? None]` if a None is meant |
| Returning the result of an operation on it: `return v + 1`, `return b and v` | `return (v + 1) ?? 0` |
| A reactive variable, or a field of a row | `total: v ?? 0` |

**What doesn’t:**

- **Working on:** `v.price * 2` is a `T | None` in its turn, so one `??` at the end is
  enough: `(v.price * 2) ?? 0`.
- **Returning it as it is:** `return d.get(k)`. The function’s type is then
  `T | None`, and its caller handles it.
- **Keeping it in a variable, passing it to a `def`, printing it.** A `def` that needs
  a value that isn’t None says so in its type, and each call is checked.
- **Looking it up.** The type of a dict’s keys, or of a set’s elements, says whether a
  None may be among them. `v in l` is a `bool`.
- **A `None` that the program writes:** `[0, None]`.

**After a test, it is known:** in `if v is not None:`, `v` is a `T`.

**As text**, `str(v)` is a `str | None`, though it gives `"None"` when running. So a
None doesn’t end up in stored text unnoticed. `print` and `fail` take it as it is.
([More](joins.md#none-in-text).)

## Compared with Starlark and Python

**A program without reactive variables that passes the type checker, and that runs in
Starlark too, gives the same result in both.** Where they treat a None differently,
the checker asks for the None to be handled before the difference can decide a test,
or be stored or returned. Two things are left:

- **Diagnostics**: what `print` and `fail` show ([below](#addendum-diagnostics)).
- **A value whose type is `Any`**, such as decoded JSON. The checker can’t see what an
  operation on it may give, except in a test, where it asks for a `??`.

The same, checked or not: storing, passing and showing a None, keys and elements,
slices, `for v in x:`, and the statements that would change a None. The rest differs,
and is what the checker asks about:

| | Starlark and Python | Raisin |
| --- | --- | --- |
| `x + 1`, `x < 1`, `x.name`, `len(x)`, `max([1, x])` | Fails | None |
| `a, b = x` | Fails | Both are None |
| `x == 1`, `[x] == [1]` | False | None |
| `not x`, `bool(x)` | True, False | None |
| `x or 1`, `1 if x else 2`, `[v for v in l if x]` | None counts as false | None |
| `any([False, x])`, `all([True, x])` | False | None |
| `if x:` | None counts as false | Fails |

A test for a None is `x is None`, as in Python. Starlark has only `x == None`, which
is a compile error here. Neither has `??`.

Starlark has no type checker. Python’s, such as mypy and Pyright, also write
`T | None` and learn from `is not None`. They differ in this:

| | Python’s type checkers | Raisin |
| --- | --- | --- |
| `v + 1`, for a `v` that may be None | An error there | `T \| None`, to be handled at the end |
| `if v:` | Fine: a None counts as false | An error |
| `[v]` | A list whose elements may be None | An error, unless it says `v ?? None` |
| `d[k]`, `l[i]`, `a / b` | A `T`: that it can fail isn’t in the type | A `T \| None`, unless it can’t fail |

## Addendum: diagnostics

`print` and `fail` take a None, so what they show can differ from Starlark and Python:

| | Starlark and Python | Raisin |
| --- | --- | --- |
| `print(x == 1)`, `print("found: " + str(x == 1))` | `False` | `None` |
| `print(x or 1)` | `1` | `None` |
| `print(x + 1)` | Fails | `None` |
