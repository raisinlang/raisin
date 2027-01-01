# None surprises

Where, with contagious None on, a variable, parameter or function result
can hold None although the type checker (`typecheck/`) gives it a type
without `| None`; and where the checker gives `Any`. What the checker does
model is described in EXTENSIONS.md ("Fallible operations", "Input that
doesn't fit"); this file lists only what it doesn't.

**We prefer too strict to too lax.** A checker that is too strict costs
the programmer a `??`, a `cast()` or a declaration; one that is too lax
lets a None or a failure through to run time. Each case says which way
the checker is off:

- **Too strict**: the value is never None (or the code can't fail),
  but the checker can't tell, so the programmer must say so, with a `??`
  default, a `cast()`, or a declaration in a `.ray_t` file. The example
  shows that extra handling.
- **Too lax**: the checker gives a type without `| None`, or lets an
  operation through, where at run time there may be a None or a failure.
  Nothing asks for handling, so expect it: in an update the None
  reaches a reactive definition, and the update fails and is undone (the
  relation gets no member, `x_error` gets one, and `transaction.errors`
  says why: EXTENSIONS.md, "Transactions"). The example shows such a
  transaction, a request that is rolled back.

Every case was seen in a run: the types are the checker's output
(`bin/raisin check --print prog.ray`), and the rest is what `printf '...'
| bin/raisin --changes prog.ray` printed, for the lines of standard
input after `# in:`.

---

## 1. In the checker

### 1.1 `Hashable` and declared open structs (update)

**Too lax**: a value that isn't hashable is let through as a key.

A struct used as a dict key or set element must be hashable, and so must
the fields its row variable (`**R`) turns out to stand for. The checker
keeps that requirement on the row variable, but the annotation language
has no way to write it (`**R` takes no bound), so the `.ray_it` file
doesn't show it. A def whose signature is declared in a `.ray_t` file
(the `.ray_it` used as one, too) has a rigid `**R` without it, and a list
in one of those fields isn't seen:

```python
# keyed.ray_t:  def keyed[T: Hashable, **R](s: struct[a: T, **R]) -> dict[struct[a: T, **R], T]
take a request

def keyed(s):
    return {s: s.a}

an order:
    id id: request.id
    qty: request.qty
    by_qty: keyed(struct(a = request.qty, sizes = [request.qty]))   # dict[struct[a: Data, sizes: list[Data]], Data]

# in:  request : struct(id = 1, qty = 2)
#      Error: unhashable type: list
#      %order_error + struct(field = "by_qty", id = 1, order_id = 1, trigger = "request", value = None)
```

The request is undone: order and request get no member. Without the
declaration, that call is a type error.

### 1.2 A name bound by several defs (update)

**Too lax**: a def that may fail is typed as if it couldn't.

A def redefined (`--globalreassign`, the REPL) has one function type for
all its definitions, compared exactly. Its defs don't get the marks that
make a def's result optional (a read of an unassigned variable, recursion,
an item assignment that may fail), since a fixed version (`-> int`) would
then not match a failing one (`-> int | None`):

```python
take a request

def f(c):
    return 2

def f(c):                  # f: (c: Data) -> int
    if c:
        y = 1
    return y

an order:
    id id: request.id
    rush: request.rush
    n: f(request.rush)     # int

# run with --globalreassign
# in:  request : struct(id = 1, rush = True)
#      %order + struct(id = 1, n = 1, rush = True)
# in:  request : struct(id = 2, rush = False)
#      Error: local variable y referenced before assignment
#      %order_error + struct(field = "n", id = 1, order_id = 2, trigger = "request", value = None)
```

### 1.3 Numbers too large for a float (update)

**Too lax**, on purpose: the conversion is typed as if it couldn't fail.

`float(n)`, and `n` in arithmetic with floats (`n * 0.5`), fail for an int
beyond about 1.8e308: "int too large to convert to float". The checker
types them as `float`. So does a result that is too large (`1e308 * 10`,
`math.exp(1000)`). Making every int-to-float conversion, and every `*` and
`+` of floats, `| None` would cost every program for numbers almost none has.

A protobuf field of type `double` that holds an infinity or NaN also reads as
None, and its type is `float`.

```python
take a request

an order:
    id id: request.id
    shares: request.shares
    half: shares * 0.5          # float

# in:  request : struct(id = 1, shares = 10)
#      %order + struct(half = 5.0, id = 1, shares = 10)
# in:  request : struct(id = 2, shares = 1000...0)    (a 1 and 310 zeros)
#      Error: int too large to convert to float
#      %order_error + struct(field = "half", id = 1, order_id = 2, trigger = "request", value = None)
```

### 1.4 A statement that calls a function value, or stores in what is looped over (update)

**Too lax**: the def around the call is typed as if it couldn't fail.

A call alone on a line that fails makes the def around it give None
(EXTENSIONS.md, "Failed statements"). The checker sees that for a def
called by name, but the type of a function value doesn't say that a
function that returns nothing may fail. Nor does it see a method such as
`.append` failing on a list that is being looped over:

```python
take a request

def check(n):
    if n > 100: fail("too big")

def each(xs, f):           # -> int
    for x in xs: f(x)
    return len(xs)

an order:
    id id: request.id
    qty: cast(request.qty, int)
    lines: each([qty], check)     # int

# in:  request : struct(id = 1, qty = 500)
#      Error in fail: fail: too big
#      %order_error + struct(field = "lines", id = 1, order_id = 1, trigger = "request", value = None)
```

A function value that returns something is fine: `each([500], price)` is
`int | None` where price gives an `int | None`.

### 1.5 Other operations that fail on some values (update)

**Too lax**: each is typed as if it couldn't fail (`(1 // n) ?? 0` needs its default; these
don't ask for one):

- `time.parse_time`, `time.parse_duration`, `.in_location` and `time.time`'s
  `location`, of a text written out in the program that they can't read
  (`time.parse_duration("1")`).
- A duration in a variable, divided by 0 (`d = time.second`, `d / n`): the
  checker knows a duration only where it is written.
- `math.sqrt` and the like as a value (`f = math.sqrt`, `f(-1)`).
- An int beyond 64 bits as a count, an index of a slice, or the end of a
  `range`, and a string or list repeated so often that it doesn't fit.

```python
take a request

def side(a):
    f = math.sqrt          # def side[X: (int, float)](a: X) -> float
    return f(a)            # math.sqrt(a) here would make it -> float | None

an order:
    id id: request.id
    area: cast(request.area, float)
    width: side(area)

# in:  request : struct(id = 1, area = -1.0)
#      Error in sqrt: not a finite number
#      %order_error + struct(field = "width", id = 1, order_id = 1, trigger = "request", value = None)
```

### 1.6 Text made of a field or an element of an unknown type

**Too lax**, but nothing fails: the text is "None", not a None.

`str(v)` is `str | None` where `v` may be None, and a def that returns the text
of a parameter passes that on to its callers. The text of anything else whose
type the def doesn't know is taken to be a `str`:

`str(None)` is the text "None", so where the checker would have asked
for the default that says how a None is shown (`str(x ?? "-")`), the
text "None" is shown instead, and nothing is undone:

```python
take a request

LIMITS = {"pen": 5}

def limit(o): return str(o.limit)      # -> str

an order:
    id id: request.id
    cap: LIMITS.get(request.item) ?? None
    shown: "limit " + limit(struct(limit = cap))

# in:  request : struct(id = 1, item = "ink")
#      %order + struct(cap = None, id = 1, shown = "limit None")
```

### 1.7 The None of an operation that gets into data unasked

**Too strict**: the None is in the data's type, so what reads it must
handle it, and `x ?? 0` on its elements is refused.

An operation's None needs a `?? None` to be put into data, and a def that
puts one there is refused where it is called, except in these cases:

- a def that is given structs with a None in a field inside a dict, a tuple or
  another struct (`[s.n + 1 for s in m.values()]`);
- a def that is given a list with a None among its elements, and gives the
  elements to a function value or reads them in a nested def;
- a def that calls itself (`--recursion`) with a None that it was given.

The call is let through, but the data's type says that it may hold a None
(`list[int | None]`), so what reads it is checked. The handling it needs is a
test for None; `sum([x ?? 0 for x in after])` is refused ("expected int, got
int | None"):

```python
take a request

STOCK = {"pen": 5}

def plus(m): return [s.n + 1 for s in m.values()]

an order:
    id id: request.id
    stock: STOCK.get(request.item) ?? None
    after: plus({1: struct(n = stock)})             # list[int | None]
    total: sum([x for x in after if x is not None])   # int

# in:  request : struct(id = 1, item = "ink")
#      %order + struct(after = [None], id = 1, stock = None, total = 0)
```

### 1.8 A reactive definition that reads a None in data (update)

**Too lax**: what reads 1.7's data in a reactive definition is let through,
and the update fails.

Without the test for None, `sum(after)` asks for nothing: `total` is
`int | None`, as any reactive definition that may give None is (`stock + 1`
too), and the update that gives it a None fails and is undone:

```python
take a request

STOCK = {"pen": 5}

def plus(m): return [s.n + 1 for s in m.values()]

an order:
    id id: request.id
    stock: STOCK.get(request.item) ?? None
    after: plus({1: struct(n = stock)})     # list[int | None]
    total: sum(after)                       # int | None

# in:  request : struct(id = 1, item = "pen")
#      %order + struct(after = [6], id = 1, stock = 5, total = 6)
# in:  request : struct(id = 2, item = "ink")
#      update not applied: order.total would be None (after a change of request)
#      %order_error + struct(field = "total", id = 1, order_id = 2, trigger = "request", value = None)
```

---

## 2. In reactive programs

### 2.1 Input checked against a value that says little (update)

**Too lax**: input of the wrong type is taken.

A value from standard input must be of the type of the value it replaces
(EXTENSIONS.md, "Input that doesn't fit"). Where that value says nothing,
anything that isn't None goes: a variable holding None, an empty list or dict
(its elements), the first member of an implicit relation. A value of the
wrong type then makes what definitions and the defs they call do with it
fail, which gives None:

```python
take xs : [1]              # xs: list[int]

def inc(v):                # def inc[T: (int, float)](v: T) -> T
    return v + 1

incs : [inc(x) for x in xs]
total : sum(incs)          # int

# in:  xs : []
#      %xs = []
# in:  xs : ["a"]
#      Error: unknown binary op: string + int
#      %total_error + struct(field = "", id = 1, total_id = None, trigger = "incs", value = None)
# in:  xs : [2]
#      %xs = [2]
```

On standard input, `xs : []` is accepted (a list), and then so is `xs :
["a"]`: the empty list it replaces says nothing of the elements. `inc`
(`-> int` here) gives None for the string, and `total` fails, so that
update is undone: xs stays `[]`, and `xs : [2]` is then accepted. Without
`total`, it stands: `xs`, a `list[int]`, holds a string, incs is
`[None]`, and the string is what the next value is checked against:
`xs : [2]` is then rejected ("xs[0] should be a string, not an int like
2").

### 2.2 Fields that only functions read (update)

**Too lax**: a member without the field is taken.

A member of an implicit relation must have the fields that the relations'
definitions read (except before `??`). A field that only a function reads,
given the members, may be missing, and reading it gives None:

```python
take a req on held id

def plus(rs):
    return [r.other + 1 for r in rs]

an order:
    qty: req.qty

plus_one : plus([r for r in req])
total : sum(plus_one)

# in:  req : struct(id = 1, qty = 2, other = 5)
#      %plus_one = [6]
# in:  req : struct(id = 2, qty = 2)
#      Error: struct has no .other attribute
#      %total_error + struct(field = "", id = 1, total_id = None, trigger = "plus_one", value = None)
```

Without `total`, the second req stands, and plus_one is `[6, None]`.

---

## 3. Where the checker gives `Any`

**Too strict** about None, and **too lax** about the rest of the
type.

With contagious None, every `Any` the checker infers is `Any | None`, and
treated as possibly None, though most never are. So where its None would
stop a def or get into data, the program must say what it is, with a
`cast()` (or a `??` default, or a `.ray_t` declaration with a real type):

```python
take a request

def size(o):
    if o.qty > 10:
        return "big"
    return "small"

an order:
    id id: request.id
    qty: cast(request.qty, int)
    kind: size(struct(**{"qty": qty}))
    # error: argument 'o' of size(): expected struct[qty: _, ...], got Any | None
    # the handling it needs, though struct() is never None:
    #   kind: size(cast(struct(**{"qty": qty}), struct))
```

What the cast says is only that it is a struct: its fields are still
`Any`, so a `qty` that is text (`{"qty": str(qty)}`) passes the checker,
and the update fails on `o.qty > 10`, as in 1.1.

These are the places it infers one:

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
may be. Either opts the value out of checking (**too lax**): it may be
of any type at run time, and an operation it doesn't support fails, which
in an update gives None where the checker gives a type without `| None`:

```python
# o.ray_t:  SIZES: dict[str, Any]
take a request

SIZES = {"pen": 12, "ink": "a lot"}

def size(o):
    if o.qty > 10:
        return "big"
    return "small"

an order:
    id id: request.id
    item: cast(request.item, str)
    kind: size(struct(qty = SIZES.get(item, 0)))     # str

# in:  request : struct(id = 1, item = "ink")
#      Error: if: the condition is None
#      %order_error + struct(field = "kind", id = 1, order_id = 1, trigger = "request", value = None)
```
