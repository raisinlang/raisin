# None surprises

Where, with contagious None on, a variable, parameter or function result
can hold None although the type checker (`typecheck/`) gives it a type
without `| None`; and where the checker gives `Any`. What the checker does
model is described in EXTENSIONS.md ("Fallible operations", "Input that
doesn't fit"); this file lists only what it doesn't.

**When a None appears.** Contagious None turns errors into None in two
situations:

- **Reactive programs**: on startup and while a line of input is
  applied, *every* error becomes a None.
- **Anywhere else**: in a non-reactive program (not compiled with
  `--starlarkcompat`), only errors caused by a None, and Nones that are
  passed along, are silent.

An unhandled None (one that isn't explicit: EXTENSIONS.md, "Errors in a
reactive program") that reaches a reactive definition makes the update
fail, into `x_error`, or startup fail, so reactive variables stay as
typed. The cases below are about the defs, locals and parameters that
run along the way.

Every case was seen in a run: the types are the checker's output
(`bin/raisin --recursion typecheck/main.ray -- --print`), and the None is
what `bin/raisin` printed, with an update on stdin where the case
says "update".

---

## 1. In the checker

### 1.1 `Hashable` and declared open structs (update)

A struct used as a dict key or set element must be hashable, and so must
the fields its row variable (`**R`) turns out to stand for. The checker
keeps that requirement on the row variable, but the annotation language
has no way to write it (`**R` takes no bound), so the `.ray_it` file
doesn't show it. A def whose signature is declared in a `.ray_t` file
(the `.ray_it` used as one, too) has a rigid `**R` without it, and a list
in one of those fields isn't seen:

```python
# keyed.ray_t:  def keyed[T: Hashable, **R](s: struct[a: T, **R]) -> dict[struct[a: T, **R], T]
def keyed(s):
    return {s: s.a}

bad = keyed(struct(a = 1, b = [2]))   # in an update: "unhashable type: list" -> None
```

Without the declaration, that call is a type error.

### 1.2 A name bound by several defs (update)

A def redefined (`--globalreassign`, the REPL) has one function type for
all its definitions, compared exactly. Its defs don't get the marks that
make a def's result optional (a read of an unassigned variable, recursion,
an item assignment that may fail), since a fixed version (`-> int`) would
then not match a failing one (`-> int | None`):

```python
def f(c):
    return 2

def f(c):                  # f: (c: bool) -> int
    if c:
        y = 1
    return y               # f(False) in an update  ->  None
```

### 1.3 Numbers too large for a float (update)

`float(n)`, and `n` in arithmetic with floats (`n * 0.5`), fail for an int
beyond about 1.8e308: "int too large to convert to float". The checker
types them as `float`. So does a result that is too large (`1e308 * 10`,
`math.exp(1000)`). Making every int-to-float conversion, and every `*` and
`+` of floats, `| None` would cost every program for numbers almost none has.

A protobuf field of type `double` that holds an infinity or NaN also reads as
None, and its type is `float`.

### 1.4 A statement that calls a function value, or stores in what is looped over (update)

A call alone on a line that fails makes the def around it give None
(EXTENSIONS.md, "Failed statements"). The checker sees that for a def
called by name, but the type of a function value doesn't say that a
function that returns nothing may fail. Nor does it see a method such as
`.append` failing on a list that is being looped over:

```python
def check(n):
    if n > 100: fail("too big")

def each(xs, f):           # -> int
    for x in xs: f(x)
    return len(xs)         # each([500], check) in an update  ->  None
```

A function value that returns something is fine: `each([500], price)` is
`int | None` where price gives an `int | None`.

### 1.5 Other operations that fail on some values (update)

Each is typed as if it couldn't fail (`(1 // n) ?? 0` needs its default; these
don't ask for one):

- `time.parse_time`, `time.parse_duration`, `.in_location` and `time.time`'s
  `location`, of a text written out in the program that they can't read
  (`time.parse_duration("1")`).
- A duration in a variable, divided by 0 (`d = time.second`, `d / n`): the
  checker knows a duration only where it is written.
- `math.sqrt` and the like as a value (`f = math.sqrt`, `f(-1)`).
- An int beyond 64 bits as a count, an index of a slice, or the end of a
  `range`, and a string or list repeated so often that it doesn't fit.

### 1.6 Text made of a field or an element of an unknown type

`str(v)` is `str | None` where `v` may be None, and a def that returns the text
of a parameter passes that on to its callers. The text of anything else whose
type the def doesn't know is taken to be a `str`:

```python
def limit(o): return str(o.limit)      # -> str
print(limit(struct(limit = {}.get("a") ?? None)))   # None
```

### 1.7 The None of an operation that gets into data unasked

An operation's None needs a `?? None` to be put into data, but some defs put
one there without it. The type of the data says so in each case
(`list[int | None]`), so what reads it is checked:

- a def that is given structs with a None in a field inside a dict, a tuple or
  another struct (one that is given such a struct itself, or a list of them, is
  refused):

  ```python
  def plus(m): return [s.n + 1 for s in m.values()]
  print(plus({1: struct(n = {"a": 1}.get("b") ?? None)}))   # [None]
  ```

- a def that is given a list with a None among its elements, and gives the
  elements to a function value or reads them in a nested def;
- a def that calls itself (`--recursion`) with a None that it was given.

---

## 2. In reactive programs

### 2.1 Input checked against a value that says little (update)

A value from standard input must be of the type of the value it replaces
(EXTENSIONS.md, "Input that doesn't fit"). Where that value says nothing,
anything that isn't None goes: a variable holding None, an empty list or dict
(its elements), the first member of an implicit relation. A value of the
wrong type then makes what definitions and the defs they call do with it
fail, which gives None:

```python
def inc(v):                # def inc[T: (int, float)](v: T) -> T
    return v + 1

xs : [1]                   # xs: list[int]
incs : [inc(x) for x in xs]
```

On standard input, `xs : []` is accepted (a list), and then so is `xs :
["a"]`: the empty list it replaces says nothing of the elements. `xs`, a
`list[int]`, now holds a string, and `inc` (`-> int` here) gives None:
incs is `[None]` (`%incs = [None]`, in the change feed). And the string is what the next value is
checked against: `xs : [2]` is then rejected ("xs[0] should be a
string, not an int like 2").

### 2.2 Fields that only functions read (update)

A member of an implicit relation must have the fields that the relations'
definitions read (except before `??`). A field that only a function reads,
given the members, may be missing, and reading it gives None:

```python
def plus(rs):
    return [r.other + 1 for r in rs]

an order:
    qty: req.qty

plus_one : plus([r for r in req])   # req : struct(id = 1, qty = 2)  ->  %plus_one = [None]
```

---

## 3. Where the checker gives `Any`

With contagious None, every `Any` the checker infers is `Any | None`, and
treated as possibly None. These are the places
it infers one:

| where | code |
| --- | --- |
| `x or y`, `x and y` of different types | `_quiet_join`, typecheck/infer.ray |
| `getattr(x, name)` with a name not written out; `getattr(x, name, default)` unless the name is written out and `x` a known struct | `_sp_getattr` |
| `struct(**d)`: its fields aren't known | `_sp_struct` |
| a type that would contain itself (trees: `kids: list[Any]`) | `bind`, typecheck/unify.ray |
| builtins used as values (`f = max`), and `min`, `max`, `dict`, `zip` called in other ways than their typed forms | typecheck/builtins.ray |
| `proto` without `--descriptor_set`; the `time` module, always | typecheck/builtins.ray |
| gRPC messages nested more than 6 levels; map entries without key or value types | typecheck/proto.ray |
| the rest of an implicit relation's fields (`**Any`) | `_implicit_relations` |
| after a reported error (a missing loaded name, a tuple index out of range, a bad unpacking, a call of a non-function), so that checking goes on (some of these aren't taken to be None) | typecheck/infer.ray |

An `Any` written in a `.ray_t` file (`dict[str, Any]`, and a bare `list`,
`dict` or `tuple`) means a value that isn't None; `Any | None` one that
may be. Either opts the value out of checking: it may be of any type at
run time, and an operation it doesn't support fails, which in an update
gives None where the checker gives a type without `| None`.
