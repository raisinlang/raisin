# None when a program runs

**Status:** proposed.

Three rules say what a None does. Below, `x` is a variable that holds None.

1. **An expression that operates on a None is None.** `x + 1`, `x == 1` and `len(x)`
   are None.
2. **A statement that can’t be carried out because of a None fails.** `if x:` and
   `x.append(1)` stop with an error.
3. **A None that is only stored, passed or looked up is a value like any other.**
   After `d[x] = 2`, `d[x]` is 2.

`x is None` and `x is not None` test for a None, and `x ?? 0` replaces one.

## Expressions

| | |
| --- | --- |
| `x + 1`, `-x`, `x < 1`, `x == x`, `not x` | None |
| `x.name`, `x[0]`, `x()`, `x.upper()` | None |
| `len(x)`, `int(x)`, `",".join(x)` | None |
| `[v for v in x]`, `[v for v in l if x]`, `1 if x else 2` | None |
| `[1, x] == [1, 2]`, `max([1, x])`, `sorted([1, x])` | None: the comparison or the builtin comes upon the None inside |
| `str(x)`, `"%s" % x` | `"None"`: they show a None |

Written out as an operand, as in `x == None`, a None is a compile error: the result
would always be None.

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

### Slices

A bound that is None is one that isn’t given, as in `s.find("c", x)`. So `limit` can
be optional here:

```python
def first(rows, limit = None):
    return rows[:limit]         # first(rows) is all of them
```

## Statements

An expression can be None, but a statement has no value that could be. So these fail:

- `if x:` and `for v in x:`
- `x[0] = 1`, `x.name = 1`, and `l[x] = 1` for a list `l`
- a call on a line of its own that a None keeps from being made: `x.append(1)`,
  `l.extend(x)`

`a = x + 1`, `a += x` and `a, b = x` do have values to assign, which are None.

## Keys and elements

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
None too. If it isn’t there, it is missing as any other value would be: `d[x]` fails,
and `x in d` is False.

So `in` is a lookup, not a chain of `==`: `x in [None]` is True, though `x == x` is
None. In `l[x]`, for a list, `x` is a position and not an element, so that is None.

## In the type checker

- **An operation on a value that may be None** has to be handled before its result is
  tested, stored or returned: `(b and d.get(k)) ?? False`. That includes `any` and
  `all` of elements that may be None.
- **Storing a value that may be None** has to be explicit, for a key as for an
  element: `d[k ?? None] = 2`, `l.append(d.get(k) ?? None)`. A `None` that the program
  writes is explicit already.
- **Looking one up** needs nothing: it stores nothing, and the type of a dict’s keys
  or a set’s elements says whether a None may be among them. `x in l` is a `bool`,
  never None.

## Against Starlark

| | Starlark | Raisin |
| --- | --- | --- |
| `x + 1`, `x.name`, `len(x)`, `max([1, x])` | Fails | None |
| `a, b = x` | Fails | Both are None |
| `x == 1`, `[x] == [1]` | False | None |
| `not x`, `bool(x)` | True, False | None |
| `x or 1`, `1 if x else 2`, `[v for v in l if x]` | None counts as false | None |
| `any([False, x])`, `all([True, x])` | False | None |
| `if x:` | None counts as false | Fails |
| `x == None` | True | Compile error; `x is None` |

Everything else is the same in both: storing, passing and showing a None, keys and
elements, slices, `for v in x:`, and the statements that would change a None.
