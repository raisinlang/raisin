# None

**Status:** built.

A None says that there is no value: nothing was found, an operation failed, or an input
hasn’t come yet. Four rules say what a program can do with one, and each has a section
below:

1. **An operation on a None is None.** A missing value is never taken for False, 0 or an
   empty list.
2. **It has to be handled once: before the result is returned, stored or tested.** Up to
   there, a calculation needs no checks along the way.
3. **It can be stored, but only on purpose.** `?? None` says so.
4. **Stored, passed or looked up, it is a value like any other.**

The type checker holds a program to the rules. It knows where a None can come from, and gives
such a value the type `T | None`.

**A program that both Raisin and Starlark allow does fundamentally the same in both.**
[The differences](#compared-with-starlark-and-python) are in programs that one of them
refuses or that fail, and in what `print` shows.

In the examples, `d` is a dict, and `v` is a variable that may be None, as after
`v = d.get(k)`. A comment says what an expression gives when `v` is None.

## Where a None comes from

- the `None` literal
- a function that calls `return` without parameters, or that ends without a `return`
- `d.get(k)`, if there is no such key in d
- an operation on a None
- a row that isn’t there, as in `order.qty` or `customer[k].name`
- a trigger that didn’t fire in this update
- in a reactive program, an operation that fails: `1 / 0`, `int("abc")`, looking up an absent entry in a dict or list, or `fail(…)`
- possibly a value of type `Any`, such as an entry of decoded JSON: the checker can’t know, so it
  asks for the same as if it may be None

An operation that can’t fail has a type `T` (as opposed to a type `T | None`): `a / 2`, or
`l[0]` after `if l:`.

In a program without reactive variables, an operation that fails ends the program, so there
it has a type `T`. A float that would be infinite or NaN is such a failure, but one that is too
large isn’t in the type in a reactive program either.

## Testing for one, and replacing it

- **`v is None`** and **`v is not None`** are True or False. After the test the checker
  knows: in `if v is not None:`, `v` is a `T`. `type(v) == "NoneType"` does the same, and is
  the way to write a test that [Starlark allows too](#compared-with-starlark-and-python).
- **`v ?? y`** is `v`, or `y` if `v` is None. Only a None is replaced: `0 ?? 1` is 0.
- **`v ?? None`** runs the same as `v`. It just tells the type checker that None is really
  intended.
- **`provenance(v)`** lists where a None started and what it passed through.

`v == None` is refused, because it would always be None. So is any other operation on a
`None` literal.

## Handling it once

A None travels through a calculation, also by way of variables and functions, and one
`??` where the result leaves is enough:

```python
def bill(d):
    price = d.get("price")          # int | None
    total = price * 2               # int | None
    taxed = total + total // 10     # int | None
    return {"total": taxed ?? 0}    # int
```

**A result leaves** when it is returned, stored, or kept in a global. There, a None that
an operation gave needs a `??`:

| Refused | Fine |
| --- | --- |
| `return v + 1` | `return (v + 1) ?? 0` |
| `return b and v` | `return (b and v) ?? False` |
| `[v * 2]` | `[(v * 2) ?? 0]` |

**A None that is returned as it is needs nothing**: `return d.get(k)`, `return l[i]`, or
`q = a // b` and then `return q`. The function’s type is then `T | None`, and its caller
handles it.

### In a function that is given a None

Inside a `def`, a parameter counts as having a value, so its code needs no checks. What a
call with a maybe-None needs depends on what the function would do with it:

| The function | A call with `v` |
| --- | --- |
| Tests it with `is None`, looks it up, or returns or stores it as it is | Is fine |
| Operates on it in **an expression**, and gives back the result | May be None, like any operation on `v`: a `??` handles it there or later, or a function that can take a None |
| Needs it in **a statement**: `if`, `for`, `x.append(1)` | Needs a `??` around the call itself |
| Stores what an operation on it gives **in data**, or gives it to [an option](#options-of-builtins) | Is refused |

```python
def double(n): return n * 2
def names(l): return [a.name for a in l]
def size(l):
    n = 0
    for a in l:
        n += 1
    return n
def boxed(n): return [n * 2]

n = double(v)               # int | None
(names(v) + ["x"]) ?? []    # fine
size(v) ?? 0                # fine
(size(v) + 1) ?? 0          # fine
return size(v)              # refused, and so is m = size(v)
boxed(v) ?? []              # refused: it would give [None], which ?? doesn’t replace
```

A statement that needs a value can’t be carried out on a None. The function stops there, and
so does one that called it, up to the `??`, which gives its default. What they changed before
that stays changed.

A None in a field of `v`, or in an entry of a dict that is used by its name, counts in the same
way: with `def plus(s): return [s.n + 1]`, `plus(struct(n = v ?? None))` is refused, and so is a
list of such structs for `def each(l): return [s.n + 1 for s in l]`. Either the
field gets a default, or the function says that the None is meant: `[(s.n + 1) ?? None]`.

This holds for a function called by its name. A None isn’t followed into a function that is a
value, or into a nested one, so `v` may not be None there, unless the type of the parameter says
that it may be (it is tested for None, for instance):

```python
def apply(f, x): return f(x)
def outer(x):
    def inner(): return [x * 2]
    return inner()

apply(boxed, v)                   # refused, and so are outer(v) and, with f = fs["boxed"], f(v)
apply(boxed, v ?? 0)              # fine
apply(boxed, cast(o["n"], int))   # fine, for an entry that is never None
```

### Values of type `Any`

An `Any` is held to the same rules as other possible Nones. Raisin uses the `Any` type when it
can't figure out a specific type, for decode JSON for example.
Say `o` is a non-None dict whose entries are `Any`, so
that the entry `o["n"]` may be None. Then `return o["n"]` is fine: it only passes the entry
on, and the caller has to handle it. `[o["n"]]` and `return o["n"] + 1` need a `??`. If `o`
itself may be None, `o["n"]` is an operation on it, and `return o["n"]` needs one too.

So is a function that is given one: `boxed(o["n"])` and `size(o["n"])` are refused, for the
`boxed` and `size` above. To say that an entry is never None, name its type with `cast`:

- `boxed(cast(o["n"], int))` is fine. If the entry is None after all, or a string, the cast
  fails at run time.
- `cast(o["n"], int) ?? 0` is 0 for a None, and `cast(o["n"], int) ?? None` keeps it.

## Expressions

Examples of operations on None which are None:

- `v + 1`, `-v`, `v < 1`, `v == 1`, `not v`
- `v.name`, `v[0]`, `v()`, `v.upper()`
- `len(v)`, `int(v)`, `",".join(v)`
- `[a for a in v]`, `[a for a in l if v]`, `1 if v else 2`
- `[1, None] == [1, 2]`, `max([1, None])`, `sorted([1, None])`: the comparison or the builtin
  comes upon the None inside

### `and`, `or`, `any` and `all`

Generally Raisin short-circuits logical evaluation, like Python and most imperative languages: `and`
and `or` go from left to right and stop when the answer is known. If they arrive at a None,
then the answer is None.

| | |
| --- | --- |
| `False and v`, `True or v` | False, True: they stop before `v` |
| `True and v`, `False or v` | None |
| `v and False`, `v or True` | None |

So `v is not None and v.qty > 5` is False for a None.

`any` is a chain of `or`, and `all` a chain of `and`: `any([True, None])` is True, and
`any([None, True])` and `any([False, None])` are None.

In a relation’s `on`, `and` and `or` have [a rule of their own](joins.md#and-and-or-in-on).

### Options of builtins

In Starlark or Python, a None given for some options means “not given”. For a `v` that
may be None that hides a missing value, so it is refused there, inside an expression too:

| Refused | What a None would mean | How to get that |
| --- | --- | --- |
| `l[:v]`, `l[v:]`, `l[::v]` | To the end, from the start, each one | `l[:v ?? None]` |
| `s.find("c", v)`, and the start and end of `rfind`, `index`, `rindex`, `count`, `startswith`, `endswith` | The whole text or list | `s.find("c", v ?? None)` |
| `s.split(v)`, `s.rsplit(v)` | At white space | `s.split(v ?? None)` |
| `s.strip(v)`, `s.lstrip(v)`, `s.rstrip(v)` | White space (Python only) | `s.strip(v ?? " \t\r\n")` |
| `sorted(l, key = v)`, and `key` of `min` and `max` | The elements themselves (Python only) | `key = v ?? (lambda a: a)` |
| `sorted(l, reverse = v)`, `s.splitlines(v)` | False (Python only) | `reverse = v ?? False` |
| `print(sep = v)` | A space (Python only) | `sep = v ?? " "` |

Another default works as well: `rows[:limit ?? 10]`. The first three rows take a None that is
meant, as Starlark does, so `s.split(None, 1)` is fine too.

The default of `d.get(k, v)`, `d.pop(k, v)`, `d.setdefault(k, v)` and `getattr(a, n, v)`
isn’t such an option. It is a value that is passed on.

### As text

`str(v)` gives `"None"`, but its type is `str | None`, so it can’t be returned or stored
unnoticed. The default goes inside: `str(v ?? "-")`, or `str(v ?? None)` if “None” is meant. `repr`, `.format` and `%s` are the
same. ([More](joins.md#none-in-text).)

`print` and `fail` take a None as it is, and show it.

## Statements

A statement gives no value that could be None, so one that needs a value is refused (for a
parameter, the call is: [above](#in-a-function-that-is-given-a-none)):

| Refused | Fine |
| --- | --- |
| `if v:`, `if v > 1:` | `if (v > 1) ?? False:`, or `if v is not None and v > 1:` |
| `for a in v:` | `for a in v ?? []:` |
| `v[0] = 1`, `v.name = 1`, `l[v] = 1` for a list `l` | After `if v is not None:` |
| `v()`, `v.append(1)`, `l.extend(v)` | The same, or `l.extend(v ?? [])` |

An assignment takes one: after `a = v + 1`, `a += v` or `a, b = v`, the variables are None.

## In data

**Storing.** What goes into a list, dict, set or struct, also as a key, can’t be a possible
None unless the program says that it is meant:

| Refused | Fine |
| --- | --- |
| `[v]`, `{"n": v}`, `struct(n = v)`, `l.append(v)` | `[v ?? 0]`, `[v ?? None]`, `[0, None]` |
| `d[v] = 1`, `d.setdefault(v, 1)`, `s.add(v)` | `d[v ?? None] = 1` |

**Looking up** needs no `??`. A None is found like any other value, and there it equals
every other None, also inside a tuple:

```python
d = {None: 2}
d[v]                  # 2
d.get(v)              # 2
v in d                # True
v in [1, None]        # True
1 in [None, 1]        # True
[1, None].index(v)    # 1
```

`d.pop(v)`, `l.remove(v)`, `s.remove(v)` and `s.discard(v)` look for the None
too. If it isn’t there, it is missing as any other value would be.

So `in` is a lookup and not a chain of `==`: `v in [None]` is True, though `v == v` is
None. In `l[v]`, for a list, `v` is a position and not an element, so that is None.

## In a reactive program

Each update is a **transaction**, and so is code executed on startup.

- **An error becomes a None** that carries it: an expression which fails is None, and a statement
  which fails causes its enclosing function call to be None. The computation goes on, and `??`
  can replace that None as any other.
- **A reactive variable, or a field of a row, needs a value**, [as data
  does](#in-data): `total: v ?? 0`, or `total: v ?? None` if a None is meant.
- **An unhandled None can’t stay.** The types show nearly all of them. If a transaction
  would still leave one in a reactive variable, a row or a global, or write it to a file, it
  is undone as a whole, and what went wrong is reported.
- **In a variable of its own, a None that is waiting may stay:** for a row that isn’t there
  yet, or a trigger that hasn’t fired. The variable is worked out again when that comes. A
  regular row is data and isn’t waiting, so its fields need a `??`.
- **A missing row in `on`** means “not known yet”.

The last two are explained in [joins.md](joins.md#where-a-none-may-stand).

## Compared with Starlark and Python

**For programs that both Raisin and Starlark allow, fundamental behavior is the same**: if
a program without reactive variables passes the type checker and runs in both, what it
returns, stores and decides is the same.

They do treat a None differently inside an expression. The checker refuses the programs in
which that would show, by asking for a `??`, which Starlark and Python don’t have:

| | Starlark and Python | Raisin |
| --- | --- | --- |
| `v + 1`, `v < 1`, `v.name`, `len(v)`, `max([1, None])` | Fails | None |
| `v == 1`, `[None] == [1]` | False | None |
| `not v`, `bool(v)` | True, False | None |
| `v or 1`, `1 if v else 2`, `[a for a in l if v]` | None counts as false | None |
| `any([False, None])`, `all([True, None])` | False | None |

These differences are left:

- **Failing later, or not at all.** Where `v + 1` ends the program in Starlark, Raisin goes
  on, and the None matters only if it is used.
- **How a test for a None is written.** Starlark has no `is`, and Raisin refuses `v == None`.
  A program that has to run in both tests the type:

  ```python
  if type(v) != "NoneType":
      total += v      # the checker knows that v isn’t None here
  ```
- **Floats** that are too large are infinite in Starlark, and a failure in Raisin.
- **What `print` and `fail` show:**

  | | Starlark and Python | Raisin |
  | --- | --- | --- |
  | `print(v == 1)`, `print("found: " + str(v == 1))` | `False` | `None` |
  | `print(v or 1)` | `1` | `None` |
  | `print(v + 1)` | Fails | `None` |

Starlark has no type checker. Python’s, such as mypy and Pyright, also write `T | None` and
learn from `is not None`, but differ in this:

| | Python’s type checkers | Raisin |
| --- | --- | --- |
| `v + 1` | Refused there | `T \| None`, handled at the end |
| `if v:`, `l[:v]` | Fine | Refused |
| `[v]` | A list whose elements may be None | Refused, unless it says `v ?? None` |
| `d[k]`, `l[i]`, `a / b` | A `T`: that it can fail isn’t in the type | A `T \| None` in a reactive program, unless it can’t fail |

What `on` and the fields of a row need is in [joins.md](joins.md#what-has-to-change).
