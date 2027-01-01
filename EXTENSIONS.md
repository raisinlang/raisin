# raisin extensions

Features raisin has that starlark-go doesn't. The rest of raisin aims
to behave exactly like starlark-go (NOTES.md); everything here is a
deliberate difference, kept apart so the compatible core stays easy to
see and to check.

## Where things go

- **Code:** one file per extension, `compiler/ext/<name>.ray`, registered
  in `compiler/extensions.ray` (the type checker, which is a program of
  its own rather than part of the compiler, is in `typecheck/`, and so is
  the web server, in `serve/`). `codegen.ray` names no extension: it
  calls the hooks in `extensions.ray` at fixed points (a call of a name, a
  call through a value; every expression, condition, assignment and
  statement), and an extension either returns the code to emit
  or None to leave it to the core. Whole-program hooks run once per
  compilation (after parsing, when declaring host imports and runtime
  functions, when building the prelude), `EXT_INTRINSICS` adds primitives
  that only the prelude can call, and generated code may call any prelude
  function, private ones too, as `%prelude.<name>`. A new
  extension that needs another point adds a hook there; helpers it needs
  from codegen are passed in the `cg` dict (`CG` in codegen.ray).
  Runtime support, if any, goes in the extension file or in the prelude
  next to the builtin.
- **Docs:** a section in this file per extension: what it does, how it is
  compiled, what it doesn't cover, how it differs from Python where
  Python is the model.
- **Tests:** `tests/extensions/<name>_*.ray`, each with the exact
  expected output in a `.out` file next to it (modules they load go in
  `tests/extensions/modules/<name>_*.ray`). There is nothing to compare
  against in starlark-go, so the expected output is written by hand and
  checked against Python where the feature comes from Python.
  `tests/extensions.sh` runs them.
- tests/compile/ and tests/errors/ are programs of plain Starlark (`--starlarkcompat`): one there
  must not use an extension.

## dir() with no arguments

starlark-go's dir takes exactly one argument. Here `dir()` returns the sorted names bound at that point in the current scope,
as in Python.

- In a function: parameters, locals already assigned, and captured
  variables (those the function or its inner functions use) that are
  bound. At top level: the module's globals, defs and loaded names bound
  so far (a loaded module's `_private` names included), and in the main
  file the reactive variables and relations defined so far, each with its
  relation of errors (`x` and `x_error`; an implicit relation from the
  start). Names the compiler or the REPL makes up never are: the
  runtime's `%` variables, and the REPL's `_shown<n>_<x>` and
  `_shown<n>_<x>_set`, which echo a reactive variable's new values. Inside a
  comprehension, its variables too (after the first iterable, as Python
  >= 3.12); they don't outlive it. Builtins are never listed.
- Code: compiler/ext/dir.ray (hooks direct_call and dynamic_call).
- Compiled statically: a direct call `dir()` where `dir` is the builtin
  becomes one boundness test per name the scope can hold, appending its
  string constant. No frames or name tables at run time.
- Through a value too (`f = dir; f()`, `s.fn()`, `fns["dir"]()`): when
  the program mentions `dir`, every call through a value with no
  arguments first checks whether the callee is dir's function value
  (one ref.eq) and if so builds the list for that call site's scope,
  as Python does; otherwise it is an ordinary rt_call. Programs that
  never mention dir pay nothing. Not covered: `dir(*[])`/`dir(**{})`
  (whether arguments arrive is only known at run time; still "dir: got
  0 arguments, want 1"), and the prelude never calls a function with no
  arguments, so a builtin can't call dir on your behalf.
- In the REPL, `_` is a module variable, so it shows up once an
  expression has been entered (Python keeps it in builtins).
- `dir(x)` of a relation x, in an expression typed in the REPL (where x
  reads as its list of members), is `[]`, as for a tuple: its members change only by updates,
  so no list method applies. Only a direct call naming the relation (not
  `m = x` then `dir(m)`); inside a definition, where x stands for its
  current member, `dir(x)` lists that member's fields, as for any struct.
  Code: ext/reactive.ray (`_dir_of_relations`, `_r_dir`).
- Tests: tests/extensions/dir_scope.ray (+ modules/dir_mod.ray),
  dir_reactive.ray (reactive variables and relations), and dir() in
  tests/repl/session.in.
  dir_scope.out agrees with CPython 3.13 except that CPython also lists
  `__builtins__` at top level, and a top-level comprehension there sees
  only its own variables (CPython inlines comprehensions only inside
  functions; raisin treats both alike).

## unrepr()

`unrepr(s)` is the value whose `repr()` is s: `unrepr(repr(v)) == v`, of
the same type and with the same repr, for every value repr writes as a
literal. Python has no such builtin (`ast.literal_eval` comes close).

- Values: None, True, False; ints (any size, with a sign); floats as
  repr writes them (with `--starlarkcompat` also `+inf`, `-inf` and `nan`), `infinity` and `-infinity`; strings and bytes
  with repr's escapes (`\n`, `\t`, `\"`, `\\`, `\xNN`, `\uXXXX`,
  `\UXXXXXXXX`, and octal; `\xNN` in a string is that byte, as repr
  writes a string that isn't valid UTF-8), in double or single quotes;
  lists, tuples (`(x,)` for one element), dicts, `set([...])`,
  `struct(name = value, ...)`, `range(...)` and case values
  (`.name(value, ...)`, of cases the program creates). Spaces between tokens and
  a trailing comma are allowed.
- What repr writes as `<...>` (functions, builtins, methods) has no
  literal form: an error, as is anything else that isn't such a value
  ("Error in unrepr: unrepr: ... (at offset N)").
- What it makes is new and not frozen, whatever the value repr was of.
- Code: `unrepr` in lib/prelude.ray (Starlark). Type: `(str) -> Any`
  (typecheck/builtins.ray). The snapshots of reactive programs are read
  back with it (below). Tests: tests/extensions/unrepr.ray,
  unrepr_err.ray.

## sum()

`sum(x, start = 0)` adds the numbers of x, any iterable, to start, as Python's
does: `sum([o.qty for o in order if o.cust == c.id])`. Starlark has none.

- The numbers are ints or floats; anything else is an error, but for a None,
  which is the result ("Contagious None"). A program's own `sum` hides it.
- Floats are added exactly and the total is rounded once, as Python's
  `math.fsum` does, so it doesn't depend on their order: `sum([0.1] * 10)` is
  `1.0`, and `sum([1e16, 1.0, -1e16])` is `1.0` (with `+` in a loop, `0.0`).
  A total too large for a float is None ("Floats are finite"). Ints are added as they are: they are exact anyway.
  So is a running total in a relation, `total: c.total + o.price` ("Rows and
  events").
- To the type checker the numbers and start are of one type. `sum([])` is
  the int 0, whatever the list would hold: `sum(prices, 0.0)` is a float always.
- Code: `sum` in lib/prelude.ray, its type in typecheck/builtins.ray. Tests:
  tests/extensions/sum.ray, tests/types/err_sum.ray.

## Floats are finite

A float is always a number: no float is infinite or NaN ([`infinity`](#infinity) is a value of its own, not a float). What would be one
fails, and so is None where a failure is ("Contagious None"):

- a division by 0: `x / 0`, as `x // 0` and `x % 0`;
- a result too large for a float: `1e308 * 10`, `sum([1e308, 1e308])`;
- a `math` function of a number that it has no value for: `math.sqrt(-1)`,
  `math.log(0)`, `math.acos(2)`; or whose value is too large, `math.exp(1000)`;
- a text that says so: `float("inf")`, `float("nan")`, `unrepr("inf")`, as
  `float("zz")`.

So `x == x`, `x - x == 0` and `x * 0 == 0` hold for every float, any two floats
compare, `int(x)`, `math.floor(x)` and `math.ceil(x)` can't fail, and every
float can be written as JSON.

- In the type: `/` is `float | None`, unless the divisor is known not to be 0,
  and so are the `math` functions with numbers that they have no value for,
  unless the argument is known not to be one ("Facts about numbers"). A result
  too large isn't in the type (as an int too large to be a float isn't), since
  that would make every `*` and `+` of floats a `float | None`.
- A protobuf message may hold an infinity or NaN that its sender put there: it
  keeps it, and its text and bytes have it, but the program reads None
  (`m.price`, an element of a repeated field, a map's value), although the
  field's type is `float`. A number too large for a field of proto type `float`
  is an error.
- With `--starlarkcompat`, floats are starlark-go's: `x / 0` is an error, and
  infinities and NaN exist.
- Code: lib/runtime.ray (`rt_finite`; `rt_add_fin` and the others that end so are a
  program's operators, `rt_add` and `rt_div_ieee` those of the prelude, whose
  own code computes with infinities), compiler/codegen.ray (`arith_fn`),
  lib/math.ray and lib/prelude.ray (`_finite`), lib/proto.ray
  (`_pr_to_value1`), typecheck/infer.ray (`_fallible_op`, `_fallible_math`).
  Tests: tests/extensions/finite.ray, finite_proto.ray, tests/types/fallible_more.ray.

## infinity

`infinity` is a value above every number, int or float, and `-infinity` one
below every number: where a search for the least starts, or a limit that there
isn't.

```python
def nearest(distances):         # -> float | Infinity, for floats
    best = infinity
    for d in distances:
        if d < best:
            best = d
    return best

take limit : infinity
left : limit - used if limit < infinity else infinity
```

- It only compares, with ints, floats and itself (`<`, `>`, `<=`, `>=`, `==`,
  `!=`), and so `min`, `max`, `sorted`, `in` and dict keys work. Unary `-` works.
  There is no arithmetic on it: `infinity + 1`, `x / infinity` and
  `sum([infinity])` are type errors, and, where the types don't say that a value
  is infinity, fail, and so give None.
- Its type goes with the kind of number that a value is otherwise, and says which
  infinity it may be: `infinity` is an `int | Infinity`, `-infinity` an `int |
  -Infinity`, and what may be either an `int | Infinity | -Infinity` (likewise
  with `float`; with None, `int | Infinity | None`; in a .ray_t too). A variable
  that is assigned infinity somewhere has such a type, and so has a def that
  returns it on some path. A value is accepted where what is wanted allows more
  than it may be, an `int` for an `int | Infinity`, but not the other way round.
- A comparison rules out the infinities with which it can't hold. After
  `if x < infinity:`, `if x != infinity:`, or an early `if x == infinity:
  return`, an `int | Infinity` is an `int`, and an `int | Infinity | -Infinity`
  an `int | -Infinity`, still without arithmetic until `x > -infinity` rules out
  the other. So does one with a number (`x < 100` rules out `infinity`, `x ==
  100` both) or with another variable: `x < best` never holds of an x that is
  infinity. Assigning a number rules out both. Testing an entry or a field
  doesn't narrow it: assign it to a variable first.
- `min(limit, 100)` is an `int` for a limit that is an `int | Infinity`, as `max`
  with a number rules out `-infinity`. (In a def, the limit of `min(limit, 100)`
  is inferred to be an `int`, unless something else there shows more or its .ray_t says so.)
- A def takes infinity if it only compares its parameter (`def clamp(n, lo, hi)`,
  so `clamp(n, 0, infinity)`). One that does arithmetic on it takes only numbers,
  unless it tests for infinity itself, and then it takes those that it tests for.
- `type(infinity)` is `"infinity"`; str and repr write `infinity`, and unrepr and
  standard input read it. A variable given on standard input may be infinity if
  its definition is `infinity` or `x ?? infinity`, and `-infinity` if it is
  `-infinity` or `x ?? -infinity`. In JSON it is the
  string `"infinity"`. A protobuf field can't hold it.
- `infinity` is a builtin name, which a program may bind itself. There is none with
  `--starlarkcompat`.
- Code: a Float whose value is infinite, which no float of a program is:
  `rt_infinite` in lib/runtime.ray, `_INFINITY` in lib/prelude.ray. In the type
  checker `T | Infinity`, `T | -Infinity` and `T | Infinity | -Infinity` are type
  constructors, as `T | None` is `opt` (types.ray, `INFINITIES`); narrowing is `_finite_when` in infer.ray. Tests:
  tests/extensions/infinity.ray, tests/types/infinity.ray, err_infinity.ray.

## cast()

`cast(x, t)` is x, if x is of type t; otherwise it fails ("Error in
cast: cast: got list, want dict"). It is the one way to tell the type
checker what a value is when it can't know, as a cast does in Java.

- t is one of the constructors `str`, `bytes`, `int`, `float`, `bool`,
  `list`, `tuple`, `dict`, `set`, `struct`, written in the call (not a
  variable holding one, nor a string). An int is a float too.
- A cast only narrows: the checker must know less of x than t says. Any
  other cast is a type error:

  | the type of x | cast to | |
  |---|---|---|
  | not known (`Any`, `Data`, a def's parameter) | anything | fine |
  | `float`, `int` or `float` | `int` | fine |
  | `int` | `str` | error: it can't succeed |
  | `str` | `str` | error: it isn't needed |
  | `list[Any]` | `list` | error: it isn't needed (it says nothing of the elements) |
  | `str \| None` | `str` | fine: it says that x isn't None |
  | `int` | `float` | error: it widens (`float(x)` converts) |

  In `def g(x): return cast(x, str)`, x may be anything, whatever g is
  called with. The types are those known once the whole program is
  inferred: in `def g(x): s = cast(x, str); return s + x.upper()`, x is
  a str, and the cast is an error. A cast in a component's body is needed
  if one of the component's instances needs it.
- When the program runs, cast checks only the outer type, in constant
  time. The checker takes the result to be of type t. For a container,
  it takes the elements to be what x's elements are: `cast(unrepr(s),
  list)` is a `list[Data]`, whose elements need a cast or a `type()` test
  of their own. A struct's fields are likewise what x's are. So a cast
  can't make a function look like data: `ops : cast(x, list)`, for an x
  made from `[double]`, is still "an element of ops may hold a function"
  (tests/types/err_cast.ray), also where a def does the cast
  (`ops : as_list([double])`, tests/types/err_cast_def.ray).
- A None is not of type t: the cast of one fails ("cast: got None, want
  int"), so the result is never None. As a statement that needs a value
  does (below, "Contagious None"), it ends the function it is in, up to
  the `??` around that one's call. A `??` around the cast itself is as
  near as it goes: with v None, `cast(v, int) ?? 0` is 0, `(cast(v, int)
  + 1) ?? 0` is 0 and `cast(v, int) ?? None` keeps the None. Code:
  `_call` and `_ends_casts` in compiler/ext/none.ray.
- A `type(x) == "list"` test narrows x the same way without failing
  (below, "Static types"); a cast says the other branch can't happen.
- Code: `cast` in lib/prelude.ray; `_sp_cast` and `check_casts` in
  typecheck/infer.ray. Tests: tests/extensions/cast.ray,
  cast_starlarkcompat.ray, cast_err.ray, cast_none_err.ray, tests/types/cast.ray, cast_narrows.ray, err_cast.ray,
  err_cast_known.ray, err_cast_starlarkcompat.ray.

## Functions called as methods

`x.f(y)` is `f(x, y)` where f is a function that the module defines at
top level with exactly two parameters:

    def f(x, y):
        return x, y

    print("foo".f("bar"))     # ("foo", "bar")

- The name alone decides, at compile time: f wins over a method or a
  field of x called f, whatever x turns out to be, and whatever the
  arguments are (`x.f(1, 2)` is a call of f with three). In f's own body
  too, so `def append(l, x): l.append(x)` calls itself ("function append
  called recursively"): give such a wrapper another name.
- Two parameters that can be given by position, with defaults or not; no
  `*args`, `**kwargs` or keyword-only ones. Not a component (it is no
  function at run time), a loaded function, a nested def or a variable
  holding a function.
- `.f` isn't a use of the name f, so a local variable f doesn't hide the
  function (`area = shape.area(2)` in a def). In a field template
  (`*f: x.f(y)`), `.f` is the field that f stands for.
- Only calls: `x.f` without one, and `getattr(x, "f")`, are x's own.
  `math.f(y)`, `time.f(y)` and `proto.f(y)` are the library's, unless
  the module binds that name.
- With `--globalreassign`, code at the top level calls the def before it,
  and functions the last one.
- A None receiver is an argument like any other: f is called with it.
- Off with `--starlarkcompat`.
- How: compiler/ext/method.ray rewrites the calls in each module's syntax
  tree as soon as it is parsed (`discover` in codegen.ray), so everything
  after it, reactive definitions included, sees an ordinary call. The
  type checker (`check_module` in typecheck/infer.ray) runs
  the same pass, so types and errors are those of
  `f(x, y)`. Where a local variable may have the function's name, the
  rewritten call names it `%module.f` (`MODULE_NAME` in resolve.ray).
- Not covered: the REPL's tab completion after `x.` doesn't list such
  functions.
- Tests: tests/extensions/method_*.ray, tests/types/method_calls.ray and
  err_method_calls.ray, tests/repl/session.in.

## Expression statements with no effect

starlark-go accepts an expression statement whatever it is; here one must
have an effect, which only a call can have: `x == 1` alone is a mistake
(an assertion that asserts nothing, or `=` mistyped), and is a compile
error, "this expression has no effect: use its value, or print it
(--starlarkcompat allows it)", at the expression.

- An expression has an effect if there is a call anywhere in it
  (`x == 1 or fail("...")`, `[print(i) for i in xs]`), even in a lambda.
- At the top level of a module, more is asked: an expression statement
  is a call of print, write_file or fail, and nothing else ("at the top
  level, a statement is a definition or a call of print, write_file or
  fail: print this value, or compute it in a definition"). The call may
  be a branch of a conditional expression whose other branch is None or
  such a call (`print(x) if x else None`), or come after `or`/`and`
  (`ok or fail("...")`). So `abs(-1)` is an error there, and so is a call
  of a function for what it does (`log.append(x)`, `run()`): that goes in
  a definition, whose value is printed or kept. (Every effect but print
  is to move to reactive variables; until then this is the whole list.)
  The compiler sees print, write_file and fail by name, unless the module
  defines or binds the name itself.
- A docstring is allowed: a string literal first in a module or a def.
- `--starlarkcompat` (compiler/main.ray, bin/raisin and its REPL,
  bin/raisin serve; the "Starlark compatibility" checkbox in the browser
  REPL) allows them, as Starlark does; it also turns
  contagious None off (below). tests/upstream/ runs starlark-go's tests
  with it, and so do the tests in tests/compile/,
  tests/errors/ and tests/compile_errors/ (plain Starlark programs), and
  raisin's own tools (the compiler, the type checker: plain Starlark,
  which any Starlark interpreter runs too) are compiled with it.
- In the REPL, an expression input that isn't such a call is taken as
  `print(expr)` (`abs(-1)` prints what `print(abs(-1))` does, and its
  value is saved in `_`), and that is the input the session holds:
  `.history` and the browser REPL show it, and errors point into it.
  Reading reactive variables, it is that statement, evaluated once,
  where the session is (what changes later, the REPL echoes from the
  change feed). A call of a method that changes a collection
  (`x.append(3)`, `d.pop(k)`) is not printed but echoed as in Python (its
  repr, unless None, saved in `_`), and held as typed. session/text.ray
  tells these apart by its own look at the text (is_effect, is_mutation).
- Code: check_effects and _top_effect in compiler/codegen.ray, on each
  module as it is parsed (discover), before any extension rewrites it.
- Tests: tests/extensions/noeffect_*.ray, tests/repl/session.in.

## Reactive variables

    load("shapes.ray", "area")

    take width : 3                 # reactive variables: `name : expr`
    take height : 4
    size : area(width, height)

A variable defined at top level with `:` instead of `=` is *reactive*. A
program that has any doesn't exit at the end of its top level: it reads
standard input, where each line assigns new values to the reactive
variables that it takes ("Names that something outside gives values"), in the syntax that defines them (`width : 10`, `width : area(2, 3) + 1`, or `width : 6; height : 2`
to change several at once), and then recomputes every reactive variable that depends on them,
transitively. It stops at the end of standard input. What each line
changes, a host gets from the change feed (`bin/raisin --changes`
prints it: `%size = 40`; "The change feed" below); `print` is for
diagnostics.

- Rules, checked at compile time:
  - A definition whose name something outside the program refers to (a
    page, a proto message) can say so with `give` before it, and is then
    checked against that: see "Names that something outside refers to".
  - What something outside gives values (a form, a gRPC method, standard
    input) is taken, `take width`, `take an order_request`: see "Names
    that something outside gives values".
  - Reactive variables are defined only at the top level of the main file,
    once each, and nothing else (assignment, `for`, `def`, `load`) may bind
    the name.
  - Functions (defs and lambdas, at any depth) may not refer to a reactive
    variable: they get reactive values as arguments, so what a computation
    depends on is visible at top level. A parameter or local of the same
    name is fine. (A def whose body is `return:` + a struct block is a
    component, not a function: see "Components" below.)
  - At top level, a reactive variable may be read only in a reactive
    definition (not in `print(x)`, `w = x + 1`, a default value, an `if`
    or a loop: the top level runs once, at startup, and those would
    silently go stale: "reactive variable x can only be read in a reactive
    definition (name : expr), recomputed when it changes; the top level
    runs once, at startup (to see what each update changes, run the
    program with --changes)"; the REPL evaluates an expression typed once,
    where the session is), and only after its definition (or in it: see self-reference
    below; a definition with triggers, or a relation, may read the value
    that any variable had before the update, a later one's too,
    `previous(x)`: see "Values from before the update"). So there are no
    cycles, and source order is a valid order for recomputing.
- Self-reference: a definition may read the variable it defines, e.g.
  `total : total + n` or, with `b : "foo"`,
  `a : struct(x = (a.x + 1) + (a.x * 10), y = str(a.y + b))`. It reads the
  value from when the variable was last computed (it is not a dependency
  of itself). The first time there is none, and it reads as the
  *identity*: a value that becomes the identity element of whatever it is
  combined with: 0 for `+ - | ^ << >>` and comparisons with numbers (`""`,
  `b""`, `[]`, `()`, `{}`, `set()` with strings, bytes, lists, tuples,
  dicts, sets), 1 for `* / // %`, -1 for `&` (or the set itself); its
  attributes, elements, slices and method results are the identity too;
  it is false (`not`, `if`, conditional expressions); iterating over it
  gives nothing; `str`, `repr`, `int`, `float`, `bool`, `len`, `list`,
  `tuple`, `dict` of it give that type's empty value; `x ?? y` gives y,
  as for a None (`pos ?? start`: the start, until there is a position);
  two identities combine to the identity. So the example's `a` starts as
  `struct(x = 11, y = "foo")`, and becomes `struct(x = 122, y = "foobar")`
  after `b = "bar"`. A value can still end up holding the identity itself
  (`a : [a]`); it prints as `<built-in function _identity>`.
  - Compiled with no change to the core: in a self-referencing definition
    (only), every operation becomes a call of a prelude function
    (`_r_binop`, `_r_attr`, `_r_index`, `_r_truth`, ...: Starlark, in
    RUNTIME) that handles the identity and otherwise does the operation;
    a method call `x.m(...)` becomes
    `[_identity if _is_id(%m) else %m.m(...) for %m in [x]][0]`. Reads of
    the variable become `_r_self(%reactive, "a")`. Error messages are the
    usual ones (the host doesn't name private prelude functions, `_...`,
    as builtins in tracebacks).
- Struct blocks: a definition whose `:` ends the line, followed by an
  indented block of `field : value` lines, is sugar for a struct:

      a:
        b: 123
        c: 456

  is `a : struct(b = 123, c = 456, id = <previous a.id + 1>)` (the
  implicit key, `id`, is described below). One field per line (newlines
  separate fields, not commas; a value can still span lines inside
  brackets), the dedent ends it, blank lines and comments are ignored. A
  field whose `:` ends its line opens a nested block, giving a nested
  struct. The parser builds the `struct(...)` call, so everything
  above applies unchanged: the same rules on where it may appear, field
  values may read reactive variables or the variable itself
  (self-reference), and errors are those of the call (a repeated field is
  `keyword argument "b" is repeated`). `struct` is looked up by name like
  any other, so a module that rebinds `struct` gets its own. A struct
  block only defines a reactive variable: there's no `a = ` form.
  Implicit key: a struct block `x:` with no field `id` gets one, the
  previous value's `id` + 1, read as in a self-reference (so 1 the
  first time); it
  counts how many times the struct has been computed (and, as it differs
  each time, a recomputed struct always counts as changed). Only that
  field is compiled as a self-reference: the block's own fields are
  compiled exactly as without it. The key is an *id field* (see "Id
  fields" below), and so is an explicit one, with or without saying so:
  `id: a.id + 10` means `id id: a.id + 10`. Then nothing is added
  and the struct is exactly as written. Outside x, x's key is `x_id`: a
  field `x_id` in another block, or on standard input, names x's member
  with that `id` (see "Keys" below). Nested blocks get no key, nor does
  a plain `a : struct(...)`.
  Partial updates: when an update recomputes a struct block (lone or a
  relation's), a field is recomputed if a reactive variable that it reads
  changed in this update (directly or through others), or if another field
  of the block that it reads (`x.f`, or f by name) was itself recomputed;
  else it keeps its value from the previous one (for a relation,
  the member being replaced). So `executed: order.executed + (fill.qty ?? 0)`
  adds a fill once, when the fill arrives, and not again when the order's
  request changes. It doesn't matter whether the field that it reads came
  out different: with

      cost: (fill.qty ?? 0) * 10
      paid: order.paid + cost

  two fills of 5 add 50 twice. And with an id written
  `id clordid: (new ?? cancel).clordid`, a cancel recomputes the id,
  though it stays the same, and every field that reads it. So a field that
  adds up is best written to read the event itself, which is None when
  another one comes, and not a variable that keeps its value.
  A field that reads neither a reactive variable nor another field (a
  constant, or a counter like `updates: order.updates + 1` reading only
  itself) is recomputed on every update, as is one that reads the whole
  variable (`str(order)`), and every field of
  a new member or one missing from the previous value. A constant (a field
  that reads no reactive variable, itself included, or only constants) makes
  no other field be recomputed: `n: n + one` with `one: 1` is `n: n + 1`.
  Nor does the implicit id. The fields of a
  nested block follow the same rule each on its own; one that reads another
  field of its own nested block reads it as it was, which recomputes nothing.
  A field that gives the variable to a function reads the fields that the
  function reads, itself or through the functions it gives it on to, as if
  its body were written there: with

      def part(order, qty):
          return qty if order.live else 0

  `order.total + part(order, qty)` is `order.total + (qty if order.live
  else 0)`, and a new `order.status` doesn't recompute it. (So too in the
  order of a block's fields, below.) That is known for a def at top level,
  loaded ones included, that is bound once, given the variable by position
  or by name and doing nothing with it but read its fields (`order.live`)
  or give it to such a def. So `n: start.n if new(count, start) else
  next(count)`, with `next` reading only `count.n`, isn't recomputed when a
  tick updates the count: like `else n + 1`, it must name the tick (there
  is a warning: "Fields that keep their value"). One that compares it, returns it, assigns its
  name, or gives it to a builtin (`hasattr(order, "x")`) reads the whole.
  (Startup, a
  redefinition and an assignment on standard input compute every field.)
  Code: reactive.ray (`_field_deps`, `_partial`; at run time `_r_again`,
  `_r_fresh`, `_r_sub`), ext/reads.ray (what functions read); tests:
  tests/extensions/reactive_partial.ray, reactive_again.ray,
  reactive_function_fields.ray.
  The block so far: a block's fields are computed in dependency order:
  each after the fields of the block it reads (`x.f`, or f by name),
  wherever they are written, and otherwise in source order. In it the
  variable itself is the block so far: the fields computed already as
  just computed, the others (the field being computed among them) as
  they were (the first time, the identity). So a field reads every
  other field as computed in this update, and only itself as it was:
  `qty: request.qty if acked else 0` reads the acked just computed,
  whether `acked: pending == report.id` comes before it or after.
  Fields that read each other (`a: b + 1`, `b: a + 1`) are an error
  ("fields of x read each other: x.a -> x.b -> x.a"), as a cycle of
  reactive variables would be. Only a block's own fields are ordered:
  a nested block's are computed in order, and it comes after every
  field of the enclosing block that any of its fields read. (For a
  relation, the member so far, the same way.) Code: reactive.ray
  (`_field_order`, `_so_far`; at run time `_r_begin`, `_r_put`,
  `_r_lone_self`); tests: tests/extensions/reactive_fields_sofar.ray,
  reactive_fields_order.ray, reactive_fields_order_err_cycle.ray.
  Fields by name: in a block, a field of the block can be read without
  the variable's name: `bar: bar + other.bar` in `a foo:` is
  `bar: foo.bar + other.bar`, the self-reference (so the field computed
  earlier in this update, or as it was). In a nested block its own
  fields come first, then the enclosing block's (`w` in `size:` is
  `foo.size.w`). Only a name that means nothing else is a field, so a
  program means what it did without this: not a name the expression
  binds itself (a comprehension's variable, a lambda's parameter), nor a
  top-level name (a global, a def, a load, a reactive variable: `item:
  item` copies reactive variable item into the field, and any other
  field's `item` is that variable too: write `order.item` for the
  field), nor a builtin's (`len: len(xs)` calls len, on the field xs),
  nor `del`. In a relation's block, `f.attr` with f a field that isn't a
  nested block still reads relation f (an implicit one, which standard
  input fills: `item: item.name` in `an order:`); a nested
  block's (`size.w`) is the field. The type checker reads them the same
  way. Code: resolve.ray (`resolve_fields`, run by reactive.ray's
  `transform` and typecheck/infer.ray); test:
  tests/extensions/reactive_fields.ray.
  Field templates: a line `*f: value` in a block is a field per name,
  `f` standing for the name: in value, `x.f` is x's field of that name
  (whatever x is: `m.f` with m a comprehension's variable too), and a
  bare `f` is the block's own field of that name (the self-reference, as
  fields by name read it: `foo.quantity`, `foo.size.w` in a nested
  block). The names are the fields that every reactive variable the line
  reads as `x.f` has in common, x defined by a struct block (or by
  `struct(...)` with named arguments), but the keys (`id`, and the
  fields `<name>_id` naming another variable's member), `del` and the fields the block defines itself (which win); or those listed: `*f in quantity,
  side: value`. So

      an order on new(order, new) or matching(order, replace):
          *f: replace.f if replace is not None and replace.acked else new.f if new is not None else f
          side: new.side

  with replace's fields clordid, quantity, acked and new's clordid,
  quantity, side, is

      an order on new(order, new) or matching(order, replace):
          clordid: replace.clordid if replace is not None and replace.acked else new.clordid if new is not None else clordid
          quantity: replace.quantity if replace is not None and replace.acked else new.quantity if new is not None else quantity
          side: new.side

  and `*f: f ?? new.f` sets each of new's fields once. The fields are
  written out when compiling, before anything else reads the block, so
  each is exactly what it would be written by hand (partial updates, the
  type checker and all). A name read as `x.f` whose fields aren't known
  when compiling (an implicit relation, a global, a component's
  parameter, `x : f(y)`) is an error unless the line lists its fields:
  then it is substituted like any other (`*f in clordid, quantity:
  replace.f if ... else new.f`, with new an implicit relation). Under
  bin/raisin serve, an implicit relation that the templates' forms post to
  has known fields, the forms' (and `id`, `time`): see "Serving reactive
  programs". In a
  REPL session, a variable defined only in a later input isn't known
  yet: an implicit relation, if the block is a relation's. Other errors:
  a line that reads no variable defined by a struct block and lists no
  fields, no fields in common, a field listed that
  a variable lacks or that the block defines itself, a field written by
  two templates, a template named as a field of the block (`*a` beside
  `a:`), templates whose fields depend on each other (a cycle), and a
  template in a function's `return:` block. (A component's block may
  have templates: they are expanded in its instances, as in any block.)
  Code: ext/field_template.ray (`expand_field_templates`, run by
  ext/component.ray's `expand_components` once instances are expanded)
  and parser.ray
  (`_parse_field_template`); tests: tests/extensions/reactive_template.ray,
  reactive_template_err_*.ray.
  Code: parser.ray (`parse_struct_block`; it sets `implicit_id`) and
  reactive.ray (`_next_id` adds the field). Tests:
  tests/extensions/reactive_struct.ray, reactive_struct_id.ray,
  reactive_struct_err_*.ray.
- Relations: a struct block preceded by `a` or `an` (and whitespace)
  defines a *relation*, a reactive list of structs; the other reactive
  variables are *lone* ones.

      request:
        name: "foo"
        qty: 1
      an order:
        id request_id: request.id
        product: request.name
        size: request.qty
      a product_request:
        id order_id: order.id
        product: order.product
      response:
        name: order.product
        qty: order.size

  After `request : struct(id = 1, name = "foo", qty = 2)`, then the
  same with `id = 2, name = "bar", qty = 3` and with `id = 1, name =
  "foo", qty = 4`, `order` is `[struct(id = 2, request_id = 2, product =
  "bar", size = 3), struct(id = 1, request_id = 1, product = "foo", size =
  4)]`, `product_request` has a member for each of the two orders,
  and `response` is `struct(id = 1, name = "foo", qty = 4)`: each order
  says which request it is of (`id request_id: request.id`), so request 1
  again updates order 1 (tests/extensions/reactive_relation.ray).
  - A relation starts empty, and its definition isn't evaluated on
    startup: only an update evaluates it. So a relation whose definition
    reads no reactive variable (`a fill:` with `qty: 0`) is never
    evaluated: it only declares the relation and its fields, and gets its
    members from standard input.
  - What updates it: its `on`, or if it has none, what its block reads
    that names its members, and which member an event is for: all under
    "Matching events to members", below. A member made or updated goes to
    the end of the
    list (members made in the update after those updated), and the last
    one is the relation's *current member*; the relation counts as
    changed (even if the member is the same as before), so what reads it
    is recomputed. With an `on`, what the block reads and the `on` doesn't
    is read when a member is updated, as in a lone `x from(t):`, and a change
    of it alone doesn't update members: a field `who: user.display` keeps
    the name the user had when the member was made (a page that wants the
    user's name now looks it up in `user`).
  - Keys: a relation x's members are keyed by their field `id`, x's
    implicit id field (as a lone struct block's implicit key is); outside
    x, x's key is called `x_id`, so `order_id` names an order. A new
    member's key is what the block computes for `id` (`id:
    request.name`, or `id id: request.name`, gives a member the name for
    a key: a key can be any value), else the one an event names it by (its `x_id`), else the
    largest int key + 1. An `id` written so is a key like any other: a
    second member with the key of one there is fails the update.
  - Id fields: `id f: value` in a relation's block (`id` and whitespace
    before the field's name) makes f an id field. It is an ordinary field
    (read as `x.f`, typed as usual), with two more rules:
    - its values differ between members: an update that leaves two
      members with an equal f (None aside) fails, as for a None: x_error
      gets a member (field f, a None saying which value is repeated) and
      every variable stays as it was; so does a member assigned on
      standard input;
    - an event or a member with a field of the same name belongs to the
      member with that value ("Matching events to members"; keyed reads,
      below). With `id sku:` in `a stock:`, `sale : struct(id = 4, sku =
      "A1", qty = 2)` belongs to the stock whose sku is "A1"; with
      several id fields, all that the event has must agree on the member.
    The key is an id field without the annotation: `id: value` is `id id:
    value`. Any other field is one only if annotated.
    Only a relation's block has id fields, but for the key, which any
    struct block may write (others in a lone block, or in a nested block,
    are an error; `id del` too). In a nested block, `id: value` is an
    ordinary field. Tests: tests/extensions/reactive_key_plain.ray,
    tests/extensions/reactive_relation_idfields.ray,
    reactive_relation_idfields_disagree.ray, reactive_relation_unique.ray,
    reactive_relation_err_idfield_*.ray.
  - Members are computed field by field, in dependency order, as a lone
    block is (above). In the block, the relation's name is the member
    being computed (a self-reference): its fields computed so far in this
    update, the others as they were (for a new member, the identity). A
    field
    is recomputed as in a lone block ("Partial updates", above): when a
    variable that it reads changed, or a field of the member that it reads
    was recomputed; whenever its member is, if it reads nothing else (a
    constant, its own previous value); a new member's, always. So a field that adds up
    what events bring adds each once, wherever it reads no more than that
    event: `filled: order.filled + (fill.qty ?? 0)`. (When a stored row is
    corrected, a member is worked out again from its rows: "Rows and
    events", below.)
  - Deleting members: a field named `del` (a reserved word anywhere
    else) says whether to delete the member. It is computed as the other
    fields are (after the fields it reads as `name.field`), and must be a
    bool: True deletes the member, False
    keeps it, and anything else fails the update ("x.del is an int, not a
    bool"). A deleted
    member of t is taken out of the members of each relation whose `on`
    took it: they are worked out again without it, and go if nothing else
    made them (a cascade: "Rows and events", below). What refers to t by
    a field that isn't an id field stays. A deletion makes no member, and
    is never refused for what needed the member
    (tests/extensions/matching_delete.ray). A
    member deleted at creation is never seen; one deleted and made again
    (what it is made from comes again) comes back, fresh. An event stays
    what a lone variable is until the next one, so say that it is the
    event which deletes, not that there has been one: `del:
    matching(client, leave)` is True when a leave comes for a client that
    there is, and False for one made after it with the same key
    (tests/frp/c12_junction.ray). `del` isn't a field of
    the member (it can't be read as `name.del`), and it only deletes:
    what it reads is read as any field's is (with `on`, when a member is
    updated: a change of it alone doesn't recompute the members). Only a relation's block has it (in a lone variable's,
    or a nested block, it is an error). The fields are all computed
    before the member is deleted, so they must make sense either way (a
    division by a field that may be 0 needs a guard or a default, as the type
    checker requires: "Fallible operations"); a member deleted
    is deleted before its None fields count, so `del` can say "no member
    while there is nothing to make it from" (`del: (fill.qty ?? 0) <=
    0`). The type checker requires a bool. Tests:
    tests/extensions/reactive_relation_del*.ray,
    reactive_relation_err_del_lone.ray.
  - A field can't have triggers of its own (`f from(t):` in a block is an
    error: "a field of a struct block can't have triggers (on)"). State
    that each member keeps and steps on its own events is the member's
    own fields, stepped by an `on` that is True for each member there is:

        a char on new(char, arrival) or (char is not None and tick.n > char.at):
            id id: arrival.char_id
            at: tick.n
            body: arrival.body if new(char, arrival) else step(char, tick.n)

    makes a character for each arrival, and steps every character on each
    tick, each from what it was (tests/frp/c07_zombies.ray; so does a
    relation of instances: tests/extensions/reactive_relation_instances.ray).
    `at` says which ticks a member has seen, so that an arrival, or
    whatever else `on` reads, doesn't step the others.
  - In the block, iterating over the relation itself (`[z.pos for z in
    zombie]`) gives its members as they were before the update, so every
    member computes from the same picture (all the zombies move at once).
  - An update in which a member has an unhandled None fails as a whole,
    as for any variable (an unfired field is fine).
  - Rules: standard input can't assign a relation that reads reactive
    variables (it is computed). The type checker types the members field
    by field.
  - Code: parser.ray (`parse_struct_def`, `parse_struct_block`,
    `_iterated`), reactive.ray (`_rel_def`, `_no_field_on`; at run time
    `_r_rel`, `_r_key`, `_r_rel_member`), typecheck/infer.ray
    (`_infer_on_relation`, `_on_shape`). Tests:
    tests/extensions/reactive_relation*.ray
    (reactive_relation_on_relation.ray: a relation updated by a
    relation, its state in a component), reactive_relation_err_*.ray.
  - Read in a definition, a relation is its *current member*, the one
    last added; iterated over (a comprehension's `for m in x`, or the
    argument of a builtin that iterates, `len(x)`, `sorted(x)`, ...), it is
    the list of its members there too, and a dependency (in a relation's
    own definition, the list as it was before the update). Read in an
    expression typed in the REPL, it is the list of members.
  - Lookup by key: `x[key]` is the member of relation x whose `id` is
    key, or None, whose provenance says which (`("relation",
    "customer[7]", file, line, col)`, printed as `no customer[7] at ...`).
    A None key gives that None. It is one step, however many members
    there are:

        a line from(order):
            id order_id: order.id
            name: customer[order.cust].name
            boss: customer[customer[order.cust].boss].name ?? "none"

    So a foreign key needs nothing else: an order of a customer that isn't there is
    refused, as `name` would be None. (Deleting a customer that lines
    refer to isn't.)

    - x is the relation's name (or `previous(x)`: the member as it was before the
      update), not hidden by a comprehension's variable. In a definition
      and in an expression typed in the REPL alike (there `x[0]` isn't the first
      member: `x[:1][0]` is).
    - It isn't matching: x is no event by it, in a relation's block or
      `on`, so an update of x alone neither updates members nor makes them. A
      lone variable that reads it is computed again, as with any read.
    - In x's own block, it is the member as it was before the update, as
      those iterated over are.
    - An input needs `held`, as to iterate over it. `take a x on held id` and `x[key]`
      make x an input, also where no field of it is read.
    - Where a member is worked out again after a correction, it reads
      what it did when the row came ("Rows and events"): the step holds
      what each field looked up, by key. So a key that is new is read as it is now.
    - Its type is the member's or None. The key's must be that of x's
      `id`. `x[key] is not None` narrows it, if key is a name, a field
      of one or a literal.
    - Code: compiler/ext/matching.ray (`mark_lookups`), reactive.ray (`_lookup`;
      at run time `_r_lookup`, and `_r_rows_noted` for what is kept),
      typecheck/infer.ray (`_infer_lookup`, `lookup_path`). Tests:
      tests/extensions/lookup*.ray, tests/types/err_lookup.ray,
      tests/rework.mjs.
  - Automatic indexes: where a comprehension over a relation goes on with an
    `if` that compares a field for equality, the members are found by an index
    on that field, not by reading each:

        orders: [o.id for o in order if o.cust == customer.id]
        pairs: [(o.id, c.name) for o in order for c in customer if c.id == o.cust]

    It is the same result, in the same order; nothing is declared.

    - The `if` comes right after the `for`. The equality is all of it, or one of
      the tests that `and` joins (it may have a `?? False`, in parentheses).
      Tests before it may only read fields and plain values, compared or not
      (`o.open and o.qty > 2 and o.cust == c.id`): any other could fail for a
      member that the index would leave out, so then every member is read. Of
      several equalities, the one that finds the fewest members is used.
    - The value compared with is a name, a field, a member looked up by key,
      or a literal, that reads nothing of the member itself. If it is a None, or neither a number, a string,
      a bool nor bytes (a tuple), every member is read.
    - In a relation's `on`, an equality of any of its fields finds the
      members to ask: `from(order) or (page is not None and customer is
      not None and customer.id == page.cust)` asks only the pages of the
      customer that changed. The other side may be any expression that
      doesn't read the relation.
    - The definition still depends on the whole relation: a change of any
      member computes it again, by the index.
    - `previous(x)` iterated over has no index, nor has a loop in a `def`.
    - An index is made when it is first needed, and kept up to date by each
      update from then on, at a cost that doesn't depend on how many members there
      are.
    - Code: reactive.ray (`_wheres`; at run time `_r_where`, `_r_eq`,
      `_r_ask_where`), matching.ray (`_ways`). Tests:
      tests/extensions/index*.ray, tests/index.mjs (random changes, with
      an index and without).
  - Lists that are kept: a list made from a relation's members in a lone
    variable's definition, in the order of the members or sorted, isn't made
    anew by each update. The last one is kept, and the members that changed
    are taken from their places in it and put where they belong now:

        bids : sorted([o for o in order if o.queue == "buy"], key = lambda o: (-o.price, o.id))
        waiting : len([o.id for o in order if o.open and o.qty > least])

    So an update costs what it changes, and copying the list, where it was a
    test for each member and sorting them. It is the same result; nothing is
    declared.

    - Where: a comprehension with one `for`, over a relation, alone or as the
      first argument of `sorted` (`key`: a lambda; `reverse`: True or False), in any part of
      the definition but a function or another comprehension. Its tests, its value and the key may read
      the member's fields, literals and the values of variables and constants (numbers,
      strings, bools), and combine them by operators, `x if c else y`,
      tuples, `struct`, `len`, `str`, `int`, `float`, `abs`, `min` and
      `max`. A call of the program's own `def` isn't looked into: that list is made anew.
    - When another value that it reads changes (`least`), when a None or an
      error is among what it reads, when keys have different types, and for fewer than 16
      members, it is made as it is written.
    - Not in a relation's fields, nor in a definition that reads itself.
    - Code: reactive.ray (`_lists`, `_own`; at run time `_r_made`, `_r_differs`,
      `_r_ix_log`). Test: tests/lists.mjs (random changes, with lists that are kept and
      without).
  - Keyed reads: in the definition of a relation x, when the member
    computed has a key (above), a relation y that it reads is instead y's
    member *for* that member: the last one whose fields named as x's id
    fields are seen from outside (`x_id` for `id`, f for `id f`) equal
    x's member's (as computed so far, else as it was); x's id field
    `y_id` (`id order_id: fill.order_id`) finds the y member with that
    `id`. If no member of y has any of these fields, y reads as its
    current member; if some do but none matches, as no member. Id fields
    of a y member that disagree make the read a None (and so the update
    fail, when it isn't handled). So with

        an order from(order, request) or matching(order, fill):
            id id: request.order_id if request is not None else order.id
            qty: request.qty if request is not None else order.qty
            executed: order.executed + (fill.qty if fill is not None else 0)
        a shipment from(shipment, fill):
            id order_id: fill.order_id
            of: order.qty

    `fill : struct(id = 2, order_id = 5, qty = 30)` updates order 5 (its
    field `order_id` is order's `id` seen from outside) and makes a
    shipment whose `of` is order 5's quantity, not the latest order's.
    What came for the member is always found. A
    new member made without a key reads current members, as lone
    definitions do.
  - No member: a relation that has no member for the update (it is
    empty, or none matches the key) reads as None in a definition, whose
    provenance says so (`("relation", "fill", file, line, col)`, where the
    read is). `??` replaces it (`fill.qty ?? 0`); a relation's field left
    None (where it doesn't end in `?? None`) makes the update fail, and
    its `x_error` member says which field and why (see "No None fields").
    A lone variable (or a field of its block) that is None because it
    reads an empty relation holds an explicit None (see "Contagious
    None"): `last : order.item` is None, on startup and after, until
    order has a member, and what reads it is computed with that None. Test: tests/extensions/reactive_relation_keyed.ray.
  - A lone struct block that reads a relation is always "updated" by the
    relation's member: its implicit key is the current member's key of the
    first relation it reads that changed (else of the first one it reads),
    whatever it was before.
  - Self-reference in a relation reads the member being updated, or the identity if there is none (the member is
    new). So `balance: account.balance + deposit.amount`
    keeps a balance per id.
  - Standard input can assign a relation (`order : struct(id = 3,
    ...)`): the value is added as a member like an evaluated one (without
    a field `id`, it gets the next free one), replacing the one with
    its key; its id fields must be unique as for an evaluated one.
  - Only struct blocks can be relations: `an x : expr` is an error, "a
    relation (an x) must be defined by a struct block".
  - Implicit relations: a name that a relation's definition (its block
    or its `on`) reads and that nothing defines is a relation
    too, one without a definition:

        an order:
            id request_id: request.id
            product: request.name
            size: request.qty

    is a whole program, with `take a request` before it: `request` is a
    relation that is empty until standard input assigns it members (`request : struct(id = 1,
    name = "foo", qty = 2)`; without a field `id`, it gets the
    next free one),
    each of which updates
    `order` as a member of a relation defined in the program would.
    "Nothing defines it": no reactive definition, no other top-level
    binding (an assignment, a def or a load, anywhere in the file), no
    builtin; and the read isn't of a comprehension's variable or a
    lambda's parameter; and the definition reads a field of it
    (`request.name`) and doesn't call it. Any other undefined name is
    "undefined", as without relations: `total(x)` with no `total`, or a
    bare `qty` (in `qty: request.qty ?? qty`, meaning the previous value,
    which is `order.qty`). A member is a struct, and a misspelling
    shouldn't silently become a relation that never has a member. An implicit relation is there from the start of the
    program, so any definition may read it, even above the relation that
    makes it one. So is a name that a lone definition reads a field of, if a relation
    reads that definition, itself or by way of others (`fill:
    executionreport if executionreport.qty > 0 else None`, for `an order`
    that reads `fill`); one that only other lone definitions read is
    still "undefined". It has its newest member only, once an update is
    over, unless the program says `take a request on held id` ("Which events are kept").
    Else it is a relation like any other: it has its relation of errors (`request_error`), and the type checker
    gives it the fields that are read (`request: list[struct[name: Any,
    qty: int, **Any]]`). With contagious None, a member must be a struct
    with every field that the relations' definitions read from it other
    than in the left operand of a `??` (`request.qty`, not `request.note ??
    "-"`); the fields read only there are optional to the type checker
    (`note: str | None`). A member without such a field, or with a None
    in a field (see "Input that doesn't fit" below), makes the update fail,
    and `request_error` gets a member that says why. In the REPL, where an input is compiled when it
    is typed, a name bound only after the relation that reads it is
    implicit too, so that `request : value` (or a struct block `request:`)
    typed after the relation gives it a new value, a member, instead of
    defining a lone variable that the relation would read before its
    definition (the compiler's `--repl`), with or without
    `--globalreassign`.
    Code: reactive.ray (`transform`, with `free_names` of resolve.ray
    and codegen's `is_builtin`), typecheck/infer.ray
    (`_implicit_relations`), session/program.ray (`reactive_names`). Tests:
    tests/extensions/reactive_relation_implicit.ray,
    reactive_relation_err_implicit*.ray, the end of tests/types/reactive.ray
    and of tests/repl/session.in.
  - No None fields: a member that would have None in one of its block's
    fields (a nested block's fields too), where the field doesn't end in
    `?? None`, makes the whole update fail (see "Atomic updates"): every
    reactive variable stays exactly as it was. The same goes for a member
    assigned on standard input, for one whose definition fails
    altogether, and for any of the members an update would recompute or
    add. Lone struct blocks and plain reactive variables
    are held to the same rule. This needs contagious None (the default in
    a reactive program: only there is a None something that went wrong;
    with `--starlarkcompat` a None field is a value like any other).
  - Input that doesn't fit (with contagious None): a value given on
    standard input (or in the REPL, or by bin/raisin: a form, a gRPC
    request) may not have a None inside it, an element, a dict's key or
    value, a field at any depth, unless its definition allows one there
    (`?? None` on the field) or writes a None in its value; and it must be
    of the type of the value it replaces, as far as that shows (an int may
    be given for a float; of a struct, the fields both have; an empty
    list or dict says nothing of its elements), which for a relation is
    its members'. Else the update fails as for a None: `<x>_error` gets a
    member, with the field (`"[1]"` for an element) and, for a wrong type,
    a None that carries the reason (`provenance`), which is printed on
    stderr too (`<stdin>:3:5: q should be an int, not a string like
    "x"`; for a field, `req.qty should be ...`; the column
    where the part that doesn't fit starts, or the value around it that
    the line gives, say a value a constructor takes by position: `_r_col`;
    in the REPL, where it is in what was typed, a struct block's line
    and column too: `map_positions`). So the
    types the checker gives reactive variables hold for what standard
    input gives them. Code: reactive.ray (`_r_input_bad`,
    `_r_inner_nones`, `_r_mismatch`, `_needed`, `_none_inside`); test:
    tests/extensions/none_reactive_input.ray.
  - Errors: each reactive variable `x` (with contagious None; else each
    relation) implicitly defines a relation, `x_error` (`order` gives
    `order_error`), right after it. Whenever an update fails because of
    a None in x, x_error gets a new member for that None, in an update of
    its own (shared by all that failed: "Atomic updates"):

        struct(id = 3,              # 1, 2, 3...: each is a new member
               order_id = 7,        # the key of x's value (for a relation,
                                    # the member) not applied, if it has one
               trigger = "request", # the reactive variable whose change
                                    # caused the update
               field = "price",     # the field that would have been None
               value = None)        # that None itself

    `<x>_id` is x's key, as seen from outside x, so it names x's member
    (a relation defined from x_error with `id id: order_error.order_id`
    is keyed by it; an event that is for no member, or a match that
    is for several, is a None of the field `on`); `trigger` is the name of the
    first variable the definition reads that changed in
    this update, or x itself when the member was assigned on standard
    input; `field` is `"cost.total"` for a field of a nested block, and
    `""` when the definition failed as a whole, so
    that there is no member; `value` is the None, with its provenance
    (`provenance(order_error.value)`: where it came from, the error it
    carries). x_error is a relation like any other: the change feed has
    its members, a definition reads its current member (None until there is one), it
    counts as changed when it gets a member, and standard input
    can assign it. Its own members hold a None by design, and always
    apply; it has no relation of errors of its own. Defining `x_error`
    yourself is a compile error ("defined twice"). In the REPL, a new
    member is echoed as `order_error = struct(...)`, with a comment that
    says where its None started (with contagious None): `# order.quantity
    was None: replace.acked was None (replace has no matching member),
    at <input 4>:2:32` (the source text at the provenance's first entry,
    for a relation read; else what it was: an error and its message, a
    None written, a function that returned None...; `why_comment` in
    session/feed.ray).
    When nothing in the program reads x_error (no definition), the
    rejected update is also reported on stderr, one line
    per None, so that a line that changed nothing doesn't pass
    unnoticed: `<stdin>:3: update not applied: sale would be None
    (after a change of phase): it reads its own previous value, and has
    none yet`, or, for a None that started elsewhere, where it did
    (`builtin get at prog.ray:18:8`, `relation bite at
    prog.ray:16:32`). A None that came from an error is reported with
    the error's traceback instead, whether or not the program reads
    x_error (the traceback is printed only now: an error whose None isn't
    rejected isn't reported at all). Either is followed by the way the
    None went, a line per place:

        prog.ray:14: startup failed: total would be None: builtin get at prog.ray:13:9
          via reactive price at prog.ray:13:9
          via * at prog.ray:6:14
          via function double at prog.ray:6:5
          via * at prog.ray:14:23

    The way a None went: its trace (`provenance`, below) after the first
    entry, the place it started, which the report names; an operation
    shows as itself (`*`, `.qty`, `len()`, `if-else`), anything else as
    its kind and name; the last entry is left out when it is the
    variable the report names (`reactive total`). Code: reactive.ray
    (`_r_trail`, `_r_place`). Not for an input that doesn't fit
    (reported as such, see above). In the REPL the positions are `<input N>`'s; there, a
    relation's errors are echoed instead (the echo reads them).
    Code: reactive.ray (`_r_report`, called by `_r_transact`;
    none.ray's `_n_origin`). Test:
    tests/extensions/reactive_rejected.ray.
    Code: reactive.ray (`transform` registers x_error; `_shape` records
    each block's fields in `%rstate["relations"]`; at run time `_r_nones`,
    `_r_reject`). Test: tests/extensions/none_reactive_relation.ray,
    reactive_relation_err_errors.ray.
  - In the REPL, the echo of a relation computed from others prints the
    member just added (`order = struct(id = 1, ...)`), on every update that
    adds one.
  - Code: parser.ray (`starts_relation`, `parse_struct_def`; it sets
    `relation`), reactive.ray (`transform`; at run time `_r_relation`,
    `_r_upsert`, `_r_tid`, `_r_rel_id`, `_r_lone_id`, `_r_rel_self`,
    `_r_rel_do`; keyed reads: `_r_read`, `_r_member`; matching: see
    below). In a
    self-referencing definition the `_r_*` operations pass a None
    through, as any operation does. Values: `%reactive["x"]` is the
    current member (the prelude's `_unset` while there is none, which a
    read turns into a None), `%reactive["x[]"]` the list, or
    None when it has to be made again: an update changes only the index
    (`_r_ix`) and notes what each member was, and a failed one puts those
    back (`_r_ix_undo`). So an update costs what it changes, however many
    members there are, unless a definition reads all of them (`_r_all`:
    `[m for m in x]`, `len(x)`).
    Tests: tests/extensions/reactive_relation*.ray, the end of
    tests/repl/session.in.
- Matching events to members (ON.md is a guide to it): a relation's `on` says which members an
  update is for, and whether it makes one.

      an order on new(order, newordersingle) or matching(order, executionreport):
          id clordid: (newordersingle ?? order).clordid
          qty: (newordersingle ?? order).qty
          status: executionreport.status ?? "new"

  - `on` is one expression, an ordinary one, True or False (a None or
    anything else is an error). When something it reads changes, it is
    asked, in effect, of each member x that there is, and once more with x
    None, which stands for a member that doesn't exist yet: where it is
    True, the block is computed, and the member updated, or made.
    Everything that the update brings is there at once, so a member is
    updated once, whatever came for it.
  - `from(x, y)` is True if x is the member that y belongs to: the one
    whose id fields equal y's fields of the same names, as both are seen
    from outside (x's own `id` as `x_id`, y's own as `y_id`), of the fields
    that y has and that aren't None; or None, if there is no such member.
    So with x None it says that y belongs to no member. If y is None it is
    False; if y belongs to several members (two id fields that disagree),
    the update fails. x and y with no id field name in common are a
    compile error (or, where the program doesn't say what fields y has, an
    error when it comes). y may be any expression, x also a field that
    holds a member (`matching(order.replace, executionreport)`). `from` is
    a reserved word, so nothing else has the name.
  - Every program has the functions

        def matching(x, y): return x is not None and from(x, y)
        def new(x, y): return x is None and from(x, y)

    In x's own `on`, the first argument may be left out: `an order on
    new(order_request) or matching(fill):`. And where an `on` begins with
    `from(`, the word `on` may be left out: `a line from(order):` is `a line
    on from(order):`. (Only for the reserved word `from`, not for new or
    matching; a lone variable's too, and one named `on` needs it. Code:
    `_at_on` in compiler/parser.ray, `_on_header` in session/text.ray,
    web/github/definitions.js. Test: tests/extensions/reactive_from.ray.)

    (unless it binds the name itself), and may define more: a def whose
    body is one `return` of an expression with `from` in it is put where it
    is called. It isn't a value, and `from` is only for a relation's `on`
    and block.
  - In `on`, what shares an id field with x is an *event*: it reads as
    None unless it came in this update. Anything else (a price, a clock, a
    lone number) reads as it is, whether it changed or not, and a change of
    it asks `on` too. An operation on a None is a None, as everywhere:
    outside new, matching and from, test for it, or give a default:
    `(replace.origclordid == order.clordid) ?? False`.
  - In the block, an event is what came for the member, else the member of
    it that matches this one, whether `on` names it or not (if it isn't in
    `on`, a change of it alone doesn't update x). (Of an input that the
    program neither defines nor keeps, only what came: the others are
    gone, "Which events are kept". Of a stored row that `on` names, the last
    that the member took: "Rows and events", below.) So `t is not None` doesn't always say
    that t came just now; `new(x, t)` says that the member is
    being made from it, and a field that reads t is computed again only
    when t, or something else that it reads, changed.
  - Without `on`, it is `from(x, y1) or from(x, y2) or ...`, over
    everything the block reads that shares an id field with x: an event
    updates the member that it belongs to, or makes one. If nothing that
    the block reads shares one, each change of anything it reads makes a
    member:

        a log:                        # one for each message
            text: message.text
        an order:                     # one for each request: one again changes its order
            id request_id: request.id
            qty: request.qty

    An `id id: request.id` alone gives an order its request's key, but
    doesn't match them (request's key is `request_id`, order's `order_id`):
    a request that comes again would make a second order with that key,
    which fails. To keep the key and match, write both (`id id:
    request.id` and `id request_id: request.id`: examples/order/order.ray).
  - An event, or a new stored row, that `on` is True for no x with is an error: the update
    fails, and x_error gets a member (field `on`) that says what came. (An
    order that there is already, for `new`; a report for an order that
    there isn't, for `matching`.) What shares no id field with x is
    ignored where it is for nobody. A stored row (below) that from, new or
    matching is True for, but the rest of `on` False, is filtered out,
    without an error: `from(order) and order.qty > 0`. An event that isn't to count is
    filtered in a variable of its own, where None is no event:

        fill: executionreport if executionreport.qty > 0 else None
        an order on new(order, newordersingle) or matching(order, fill):
            ...

    So is a key that goes by another name, in a variable with a field that
    has the member's, which holds everything the member needs (one whose
    value is the same as before is no change):

        change: struct(clordid = replace.origclordid, to = replace)
        an order on new(order, newordersingle) or matching(order, change):
            ...
  - An event is found by its id fields: each has an index, so an event
    costs a lookup for each id field it has, however many members there
    are. `on` is asked of every member only where it can be True for one
    without an event that belongs to it, or an equality with one of its
    fields (`x is not None and tick.n > x.at`; "Automatic indexes", above).
  - Code: compiler/ext/matching.ray (`expand_matching`, `on_info`,
    `shares`), reactive.ray (`_on_uses`, `_froms`; at run time `_r_rel`,
    `_r_ask`, `_r_from`, `_r_block_from`, `_r_owners`, `_r_ix`),
    typecheck/infer.ray (`_infer_on`). Tests:
    tests/extensions/matching*.ray, reactive_relation_on_*.ray,
    tests/types/err_reactive_on.ray.
- Rows and events: what a relation's `on` takes is either a *stored row*,
  a member of a relation that the program defines or of an input with
  `held`, or an *event*: any other input, or a lone variable. A row can
  be corrected, moved and deleted later; what an event did is final.

      take an order on held id

      a customer from(order) and order.qty > 0:
          id cust: order.cust
          total: customer.total + order.qty

  - A stored row that comes again with the same key is a *correction*. The
    members that it belonged to, and that it belongs to now, are worked
    out again: they become what they would be if it had always been like
    that. So `total` stays the sum of the customer's orders, whatever
    becomes of these. One with the same content as before changes nothing.
    Nor is a member updated that comes out as it was: it keeps its place
    in the list, and what reads it isn't recomputed.
  - A member's rows are those that `on` accepts for it, asked in the order
    in which they first came, of the member as it is at that point. A
    corrected row keeps its place in this order. (In its own relation's
    list it moves to the end, and is the current member, as any member
    updated.)
  - A deleted row is taken out in the same way. A member that has no rows
    left goes, unless an event made it, or did something to it.
  - Fields: one that reads its own value (`customer.total`) takes a step
    for each row. Any other is computed from the last row of each
    relation that it reads (None if there is none, also where a row was
    filtered out). One that reads `previous(...)` steps once for
    each update, and is never worked out again from rows, so
    `version: (previous(order).version ?? 0) + 1` counts changes.
  - What the block reads and `on` doesn't name (`rate` in `total:
    bill.total + order.qty * rate`) is read when the row comes, and kept with
    it. A correction reads it again only if it changes a field of the row
    that is used with it in the block. So is a member looked up by key
    (`product[order.item].price`), for each key.
  - A correction that leaves another row without the member that it
    belongs to (`matching(entry)` where the account's opening moves away) is
    refused: the update fails, and x_error gets a member (field `on`). A
    deletion takes such rows out instead.
  - A correction that needs an event worked out again is refused, with a
    message that says what to `held`: where a field that adds up reads both the
    corrected row and the event, or `on` reads a field that an event
    changed. A field that reads only events keeps what it has.
  - A row names its member by the ids that the member had when the row came: a
    report from before a `replace` gave the order another id can still be
    corrected (tests/extensions/rows_rename.ray). One that moves to
    another member is looked up by the ids that members have now.
  - A field that reads its own value where a member can only have one row
    (`version: line.version + 1` in `a line from(order)` with
    `id order_id: order.id`) is a compile error that says to use `previous`: worked
    out again, it would always start afresh.
  - Cost: a new row takes one step, as an event does. A correction or a
    deletion takes one for each row of the members concerned (about 0.01
    ms each), however large the relation is. If a member's fields only
    add up numbers, it takes a step for each corrected row instead: what
    the row added is taken off, and what it adds now is added. That is so
    where, for a member of 8 rows or more,
    - each field that reads its own value is that value plus or minus
      something (`total: customer.total + order.qty * order.price`) that is an
      int or a float, and reads at most one relation that `on` names. The others read rows, looked up members and
      other fields, not `previous(...)`, nor a relation iterated over; there
      is no `del`;
    - `on` is made of `from`s and tests of the row (`from(order) and
      order.qty > 0`), and doesn't read the member;
    - the correction doesn't change the member's ids, nor, where `on` names several relations, its first row,
      nor takes its last row of a relation; and no total is too large for a float. The program remembers, for
    each such member, which rows it took: in memory, and in snapshots
    and saved states. (Of events it only remembers that they came, and how many.) One saved before raisin did so has no such record,
    and starts one from the members and rows that there are.
  - A field that adds floats up so (`total: customer.total + order.price`)
    keeps its total exactly, and is that rounded once, as `sum()` is: 0.1, 0.2
    and 0.3 make `0.6` in any order (with `+`, `0.6000000000000001` in this
    one), and taking a row's part off again gives back the total there was.
    What a row adds is worked out first, as written (`order.qty * rate`), and
    then added exactly. The exact totals are kept beside the members
    (`x~exact[]`), in snapshots and saved states too; where one is missing,
    or no longer fits the field, it starts again from the field's value. (So a program's totals may
    differ in their last digit from what an older raisin made of them, and
    from what it sent then.)
  - Code: reactive.ray (compile time: `_rows_meta`, `_one_row`, `_exactly`; at run
    time `_r_rework`, `_r_rows_quick` for sums, `_r_adds` for exact ones, and `_r_rows_*`, whose log is the value
    `x~rows[]`). Tests: tests/extensions/rows*.ray, tests/rework.mjs (random
    changes against a run of the last rows alone), rows_floats.ray. The rules, and why:
    design/database.md.
- Repeated events: a system that isn't told that its event arrived sends
  it again, and what adds up events (`filled: order.filled + fill.qty`)
  would count it twice. `unique` says which field of an input names its
  events, and one that has come before is then ignored:

      take a fill on unique id

      an order on new(order, request) or matching(order, fill):
          id clordid: (request ?? order).clordid
          filled: (order.filled ?? 0) + (fill.qty ?? 0)

  - An event with the same id and the same content (its other fields) as
    one that has come changes nothing: no definition is computed,
    `fill` hasn't fired, and `transaction` gets no value. It isn't an
    error. The change feed says so (`%fill ~ 7`), and the REPL in a
    comment.
  - The same id with another content is an error: the update fails, and
    `fill_error` gets a member (field `id`) that says which fields differ.
    So does an event without an id, which couldn't be told from
    another (it isn't given one). So an input whose events
    are edited by sending them again (order_request in
    examples/order/order.ray) isn't one for `unique`.
  - An event whose update failed was undone, so it hasn't come: sent
    again, it is taken as new.
  - Any field will do: `take a fill on unique exec_id`, for one whose name isn't
    `id`. The key that such an event is given isn't part of its content;
    one that it brings is, for an input that is kept, and may not be
    another event's.
  - An id is known for ever, though the event is gone ("Which events are
    kept"), unless `take a fill on unique id for 7 * DAY` says for how long: after a
    restart too, from the journal or a snapshot.
  - On a line that gives several values, only the repeated event is left out
    (`time : 5; fill : ...` moves the time all the same).
  - `unique` is said on the input's take line, after `on`, beside `held` or
    alone, in either order (`take a fill on held id, unique exec_id`). In
    the REPL it holds for the events after it. The word is an ordinary
    name anywhere else. (A program that says `once fill.id` is told to write
    it on the take line.)
  - A POST that repeats an event has the answer of one that works, with
    the member that there is, or, if it is gone, what was sent, with
    the first one's key (without `transaction`, nor messages); one
    with another content is a 409. A field `time` that the
    server gave the first doesn't make the second differ. A gRPC request
    that repeats one (`take a Place_request on unique order_ref`) has its answer, when
    it comes if it hasn't yet; one with another content is
    `ALREADY_EXISTS`.
  - Code: compiler/ext/once.ray (`once_fields`, `once_errors`),
    parser.ray (`_parse_take`, which makes a "once" statement of `unique`), reactive.ray (at run time `_r_once`,
    `_r_repeated`), serve/serve.ray (`_came`, `_post`), serve/grpc.ray
    (`request`). Tests: tests/extensions/once*.ray, tests/types/once.ray,
    err_once.ray, tests/serve/once/,
    tests/grpc_once.sh.
- Which events are kept: an input that the program doesn't define (an
  implicit relation) is a stream of events, and what matters of them is
  what the program made of them. So each is gone once it is used: when
  an update is over, such an input has its newest member only. `held`
  says otherwise:

      take a request on held id
      take a quote on held symbol for 30 * DAY

      an order on new(order, request) or matching(order, fill):
          id order_id: (request ?? order).order_id
          filled: (order.filled ?? 0) + (fill.qty ?? 0)

  - `held` names the field that tells the events apart, as `unique` does. An
    event that has the same value there as one that is kept is that one,
    corrected ("Rows and events"). `held` without a field is an
    error.
  - The key: with `take a request on held id`, an event without an `id` is given a
    new one, and so is another event.
  - Another field: with `take a report on held exec_id`, a report with the
    `exec_id` of one that is kept gets that one's `id`, and replaces it.
    So what adds up reports counts it once, and `[r for r in report]` has
    it once. An event without the field is an error. So is one that brings
    an `id` of its own, if that isn't the one that the report with that
    `exec_id` has, or is that of a report with another. `report[key]` is
    by `exec_id` too: `report["e7"]`.
  - Defaults: a held relation may have a block under its take line, the
    values of its fields where an event leaves one out, which also stands
    in for a key that no member has:

        take a price on held symbol:
            px: 0.0

    `price["IBM"]`, and the price that a position with symbol IBM reads in
    its block, is `struct(id = None, px = 0.0, symbol = "IBM")` until a
    price for IBM comes (its `id` a None that says that there is no such
    member). It is no member: `[p for p in price]` and `len(price)` leave
    it out, and it is never an event. So the checker doesn't take such a
    lookup to be maybe None. The block reads no reactive variable; a field
    that it gives the one it is held by only says its type (`id id: ""`:
    keys that are strings). Only a held relation has a block, and a name
    that is taken isn't defined besides: what a relation of the program
    with a block of constants did is `take a fill on held id:` with the
    block (tests/extensions/take_held.ray).
  - What was made from an event stays: forgetting `request` 1 deletes no
    order (it isn't a deletion, which `on` sees), and recomputes nothing.
    A relation that the program defines (`an order:`, `a user:`) keeps
    its members, as do relations of errors.
  - The newest is there to read, whatever changes: `last : fill.price`,
    `scaled : factor * fill.price`.
  - In a relation's block, one that shares an id field with it is None
    unless it has just come (as in `on`). An input that is kept is its
    stored member that matches ("Matching events to members"). So this,
    which looks a request up when a fill comes, needs `take a request on held id`:

        left: (request.qty ?? 0) - (fill.qty ?? 0)

    Without it, `request` is None when a fill comes, and `?? 0` makes the
    field -30 for a fill of 30, without an error: a field that is
    computed for one event from another one must have that one kept, or
    in a field of its own (`qty: (request ?? order).qty`). Without
    the `??`, it is a type error, "request may be None here".
  - What needs the old ones is a compile error that says to write `held`:
    listing them (`[f for f in fill]`, `len(fill)`), and
    `previous(fill)` in a block that matches it. A REPL expression, the
    admin's pages, /api and the templates show the newest.
  - A key is never given twice: an event without one gets one more than
    the largest there has been, forgotten or not. An event with a
    forgotten one's key is as any with that key: it updates what was made
    from the other.
  - `for` takes a number of seconds (an int or a float, computed at
    startup), by the program's `time`, which it must have: never the
    clock, so a journal's replay forgets the same events. An event is as
    old as the `time` when it came. They go when an update moves the
    time, or when the next event comes, before that is listed. The
    newest always stays.
  - `take a fill on unique id` still knows every event that has come: their ids stay,
    each with a hash of the content. `take a fill on unique id for 7 * DAY` forgets
    those too, and an event sent again later counts as new. An event's
    `time`, and its key if `unique` names another field, aren't compared
    then (a retry may have others), and an event with another content
    is said to have "different content" once the first is gone. (32 bits
    of hash: of 4 billion such mistakes one is taken for a repeat. Two
    different ids are never taken for one.) An input that is kept needs no
    `for`: it has its events.
  - bin/raisin serve doesn't start if a form changes an event that is gone
    (one with an input `id`): the member's other fields, and who posted
    it, would be too. So examples/order and examples/tasks say
    `take an order_request on held id` and `take a task_request on held id`. In a program with users,
    a POST that names such an event by `id` is a 404 but for the admins.
    A page that lists one (`$for="fill"`) gets a warning. The admin has
    no delete button where `del` is asked by such an input.
  - `held` is said on the input's take line, after `on` (with `for`, if it is
    for a time). The word is an ordinary name anywhere else. In the REPL,
    whose session runs again from its start, a `held` typed later brings
    back those that came before it. (A program that says `keep fill.id` is
    told to write it on the take line.)
  - A journal has every event still, and its replay gives the same
    state. A snapshot (or a saved state) has what the program has: with
    `held` added to the program later, those forgotten before the
    snapshot don't come back.
  - The change feed (`--changes`) says nothing when an event goes because
    the next has come: a host knows that a `+` of such an input replaces
    what it had. One that `for` lets go is a `-`.
  - Code: compiler/ext/keep.ray (`forgotten`, `keep_errors`, `keep_fields`,
    `keep_reads`), parser.ray (`_parse_take`, which makes a "keep" statement
    of `held`), reactive.ray (at run time
    `_r_named`, `_r_forgets`,
    `_r_forget`, `_r_upsert`, `_r_matching`, and for defaults `_r_default`,
    `_r_lookup`), typecheck/infer.ray
    (`_infer_on_relation`, `_infer_lookup`), serve/serve.ray (`_check_edits`). Tests:
    tests/extensions/keep*.ray, take_held.ray, tests/types/keep.ray, err_keep.ray,
    tests/serve/keep/.
- Redefinitions: with `--globalreassign` (in the browser REPL, "allow
  redefining globals"), a reactive variable may be defined again, and the
  last definition replaces the earlier one everywhere:

      a : 1
      x : a + 1
      y : x * 10
      x : a + 2      # y is now 30, and follows a + 2 from here on

  - On startup each definition runs where it is, as written; a
    redefinition's value counts as a change of x, so what reads x
    (definitions, wherever they are) is recomputed right
    away, as for standard input.
  - From then on updates evaluate the new definition only, and in an
    order where each definition comes after the variables it reads (not
    source order: `y` above, defined between the two, runs after the new
    `x`). So the definitions in force may not form a cycle: with `y : x +
    1` in between, `x : y * 2` is a compile error, "reactive variable x
    would depend on itself: x -> y -> x".
  - A relation stays a relation, and a lone variable lone ("can't be
    redefined as a relation", or "as a lone variable"). A redefined
    relation keeps its members (only new updates use the new block), and
    its `x_error` is unchanged.
  - The type checker types the variable by its last definition.
  - In the REPL, `x : value` (one line, or a struct block) for a reactive
    x whose definition reads no other reactive variable always gives it a
    new value (below), even if the value reads one (an error). For an x
    computed from others it never does: with redefining allowed it is a
    redefinition (so `x : 5` makes x a source, which later `x : value`
    lines update), and without, standard input's error. A redefined variable is echoed once, as before.
  - Without `--globalreassign`, a second definition is still "reactive
    variable x defined twice".
  - Code: reactive.ray (`transform`, `_cycle`; at run time `_r_add_node`,
    which replaces the node and reorders `%nodes`, `_r_redefine`,
    `_r_meta`), typecheck/infer.ray (`collect_bound`, `_infer_reactive`),
    session/program.ray (`forms`, `_echoed_names`). Tests:
    tests/extensions/reactive_redefine.ray, reactive_err_redefine_*.ray,
    tests/types/redefine.ray, tests/repl/redefine.in (run with
    `--globalreassign`).
- Startup: the program runs top to bottom as written; `x : e` just sets
  x there. Errors and tracebacks are those of the same program with `=`.
- Freezing: once startup reaches the end of the top level, the main
  module is frozen, as a loaded module is once it has run: every
  non-reactive top-level variable and function is deep-frozen (lists,
  dicts, sets, structs, function defaults, closures' captured variables).
  So what updates run (definitions, the functions they call, input
  expressions) can't mutate non-reactive state: `log.append(x)` in a
  definition fails with "append: cannot append to frozen list", like any
  update error (reported, rolled back). Startup itself mutates
  freely, and so may updates applied at sync points before the end (the
  REPL's replay: an update that succeeded live, frozen, also succeeds
  there). Reactive values aren't frozen unless they are (or hold)
  non-reactive values, and new values made in an update are mutable.
  Code: transform adds `%prelude._r_freeze()` before the final
  `_reactive_input(..., 0)`; reactive.ray's `direct_call` hook compiles
  it to `rt_freeze` of each of the main module's globals and function
  values, except the runtime's `%` variables. Test:
  tests/extensions/reactive_frozen.ray.
- Mutation: the type checker (`bin/raisin check`) requires that a
  reactive definition (its value), or a component that is asked, never mutate
  a collection that existed before it was computed. That covers:
  - a global, or a loaded module's value;
  - another reactive variable's value (`e : pair.append(n)`), which
    freezing doesn't protect;
  - a parameter's default value;
  - a variable a closure captured.

  The rule holds whether the definition mutates directly
  (`counts.update(n = n)`), through a function it calls, transitively
  (`via(n)`, where `via` calls `record`, which calls `log.append`), or by
  passing to a function a collection the function mutates
  (`fill(log, n)`). Startup, which freezing doesn't cover, is
  checked the same way. A definition may build and fill collections of
  its own: `fill([], n)`, or a function that makes a list, appends to it
  and returns it.

  The analysis follows where each collection comes from:
  - made here;
  - passed in as a parameter;
  - a global;
  - unknown, which counts as not made here.

  Each function gets a summary of which parameters it mutates and
  whether it mutates anything else. Globals that the inferred types say
  hold numbers, strings, bools or None are never collections. Passing,
  storing or returning a function that mutates counts as mutating, as it
  may later be called with anything. So does a top-level variable that
  may hold one: a top-level statement binds it to one
  (`bump = make_counter()`) or puts one in its collection, itself
  (`hooks.append(f)`), through a function it calls (`_a = register(f)`,
  where `register` does `hooks.append(f)`) or by another name of the
  collection (`h = hooks`), unless the variable's inferred type says that
  it holds no function. A mutating method got as a value
  counts too, called or not: `xs.append` and `getattr(xs, "append")`
  mutate xs, as does `getattr(xs, name)` with a name computed if the
  inferred types say xs may be a list, a dict or a set (not if it is a
  struct, whose fields getattr gives).

  Where the analysis can't tell a correct program from a wrong one, the
  note says how to write it so that it can: a collection that a call of a
  function it can't follow returns (a parameter `f`'s) may have existed
  before, so copy it first (`list(f())`); a local variable assigned more
  than once has, to it, any of its values at every use, so give a
  collection of its own a name of its own; and the receiver of `getattr`
  with a computed name, if its type isn't known, may be a list, so
  annotate it as the struct it is.

  Each error has notes down the chain of calls to the mutation itself.
  (Freezing would catch a definition mutating a global at run time, but
  not one mutating a reactive value, which isn't frozen: it would change
  the state behind the update's back, and, being frozen nowhere, without
  a trace in the journal.) Top-level statements run once, at startup,
  and may mutate globals. Builtins whose result is a number, string or bool (`len`,
  `str`, ...) give no collection.

  Code: typecheck/mutation.ray (run by `check_module` in
  typecheck/infer.ray). Tests: tests/types/mutation.ray,
  err_mutation.ray, stored.ray, err_stored.ray, modules/journal.ray.
- Reading the clock or a file: the type checker also requires that a
  reactive definition never call `time.now()` or `read_file()`, directly
  or through a function it calls. Its value would depend on when it was
  computed, and a journal's replay would compute another. What to do
  instead:
  - for the time, a source named `time` ("Time", below), which the host
    moves and the journal records. It hides the `time` module in the main
    file; a loaded module's functions still have it, to format a time, say;
  - for a file, `text = read_file(path)` at the top level, if startup can
    read it; else its contents, given as an input.

  Top-level statements may read both, as they run once, at startup. A
  restart runs them again, before it replays the journal or restores a
  snapshot: a program whose startup reads the clock, or a file that has
  changed, may not get the same state back (nor does one whose source or
  arguments have changed).

  It is the mutation analysis's summaries again: a function that reads is
  followed through calls, and passing, storing or returning it (or
  `read_file`, `time.now` or the module `time` itself) counts as calling
  it. A top-level variable that may hold one, as above, counts too
  (`now = time.now`, or `hooks` after `_a = register(time.now)`), but not
  `page = render(name, vars, read_file)`, a string. Which element of a
  collection it is isn't known: with one that reads in `hooks`, a
  definition may call none of them.

  Not covered: the host's time zone, which `time.from_timestamp` and the
  location "Local" use (`.in_location("UTC")` doesn't depend on it).

  Code: typecheck/mutation.ray (`READERS`). Tests: tests/types/reads.ray,
  err_reads.ray, stored.ray, err_stored.ray, modules/clock.ray.
- Input lines: `name : value`, several separated by `;` (`name = value`
  is refused: "want : after name"); blank lines and `#` comments are
  ignored. A line is one update, so it gives a lone variable at most one
  value (`x : 1; x : 2` is refused: "x is given a value twice on this
  line"), and a relation at most one member. Different variables on a line
  are one update. Test: tests/extensions/reactive_input_twice.ray. A
  line gives values only to what the program takes (`take qty`, `take a
  fill`), and to `time`: "qty isn't taken: only what the program takes
  can be given a value from outside (`take qty`)". A value is a literal, nothing else: an int or float (with an
  optional sign; any Starlark spelling, `0x10`, `1e2`), a string (any
  quoting, raw or not), `True`, `False`, `None`, a list of values
  (`[1, "a"]`), `struct(name = value, ...)`, or a case `.name(value, ...)`
  that the program creates ("Case values and match"). No expressions, names,
  calls, tuples, dicts or bytes ("want a value (...), got ...").
- Constructors: a reactive variable defined by a struct block that reads
  no reactive variable (a source: `request:` with `item: "apple"`, `qty:
  1`; a relation's too, `a fill:` with `qty: 0`) takes the value as the
  arguments of a constructor for that block. A struct gives fields by
  name, a list gives them in the block's order, any other value is the
  first field; the fields not given are the block's (as written, not
  the variable's current value), and a field that is a nested block is
  constructed the same way from what is given for it. So `request :
  ["pear", 2]` and `request : struct(qty = 2, item = "pear")` are the
  same, and `request : struct(qty = 5)` is `item = "apple"`. A struct
  may give fields the block doesn't have (a reference such as
  `order_id`), but a list no more values than the block has fields
  ("request takes at most 2 values (item, qty), got 3"). Other reactive
  variables take the value as given. Test:
  tests/extensions/reactive_input_ctor.ray.
- A struct assigned
  without its key gets one as a struct block would: for a relation x
  the next free `id` (a new member), for a lone variable whose value has
  an `id`, that + 1. Only a reactive variable whose (active)
  definition reads no other one can be set; one computed from others
  (relations too) is never updated:
  "x is computed from other reactive variables (a, b): it can't be given
  a new value". A line that isn't valid (not a reactive variable,
  syntax, not a value) is reported on stderr as
  `<stdin>:line:col: message` and ignored; nothing on it is assigned.
- Updates: the assigned variables count as changed. Then each reactive
  definition and observing expression statement is visited in source
  order; one that reads a changed variable is recomputed (re-run). A
  recomputed variable counts as changed only if its new value differs
  (`!=`) from the old, so `big : size > 20` stops propagation when it
  stays the same.
- Merges: a definition that is only `??` between lone reactive variables,
  `x : a ?? b ?? c` (at least two operands, each a bare name, none of
  them x or a relation), is a merge of events: x is the operand that
  last changed, not the first that isn't None.

      bar:
          x: 1
      baz:
          x: 2
      foo : bar ?? baz        # first bar; after baz : struct(x = 3), that baz

  - In an update, x is the first operand that changed in it and isn't
    None, in the order written (so when several change at once, the
    leftmost wins, whatever the order of the input line). Its value is
    the operand's, its key and all (bar's `id` or baz's). To the type
    checker, `a ?? b` of two structs with different fields (in a reactive
    program) is a struct of the fields both have, and, optional, those
    only one has (reading a field the value lacks is an error, which
    gives None): with a field `note` in baz only, `bar ?? baz` is
    `struct[id: int, x: int, note: str | None]`, so `foo.x` is an int. Code:
    typecheck/infer.ray (`_merge_structs`); test:
    tests/types/reactive_merge_structs.ray.
  - If each operand that changed is None (no event), x keeps its value
    and doesn't count as changed: what reads it isn't recomputed.
  - On startup nothing has changed yet: it is plain `??`.
  - What counts as a change is as in "Updates": an assigned variable is
    changed even with the same value (the same event again), a computed
    one only if its value differs.
  - Any other `??` is the plain one: with an operand that isn't a bare
    name of a lone reactive variable (`a ?? (b + 0)`, `a ?? None`,
    `a ?? (b ?? c)`), in a struct block's field, or in a relation. So a
    fallback between two reactive variables, `display : nickname ??
    real_name`, is a merge: a change of real_name shows it even while
    nickname is set. For the fallback, write one operand as something
    other than a bare name, e.g. `nickname ?? (real_name + "")`.
  - Code: reactive.ray (`_merge_operands`; at run time `_r_merge`).
    Test: tests/extensions/reactive_merge.ray.
- When a lone definition is computed: `x on E: expr` (or `x on E:` and a
  struct block), E one expression, True or False. An update in which
  something that E reads changes asks E, and x is computed if it is True.
  Otherwise x stays as it is, and isn't changed. What only expr reads
  doesn't ask: it is read as it is now (a snapshot, not a dependency).
  In E, `from(y)` is True if y came in this update (`from(x, y)` in full:
  the first argument of from, new and matching is x itself; new and
  matching are for relations, "Matching events to members"). An E that
  begins with `from(` needs no `on`: `x from(y):` is `x on from(y):`. The y's of
  the from(y)s are x's triggers: a definition with any is an event.

      click:
          n: 0
      count from(click): count + 1              # counts clicks, from 0
      latin from(translate): latin_of(english)  # english, translated on a click
      total from(click) or from(price): (click and (count * 100)) ?? price

  - In expr, a y of a from(y) that didn't come in the update reads as None
    (its provenance: `("absent", t, file, line, col)`): `paid
    from(card) or from(bank):` with `*field: card.field if card is not
    None else bank.field` takes the fields of whichever came
    (examples/payment/payment.ray). If expr is None only because of that,
    x keeps its value and doesn't count as changed; in a struct block,
    each field that is keeps its previous value (a field with none yet,
    whose trigger hasn't fired, is None). So `total` above is `count *
    100` on a click and the price on a change of price.
  - `from(y) and c`, in either order, is a filter: `big from(reading)
    and reading.v > 100: reading.v`. c is asked only when y came, so y
    isn't None there, and the value may count on c: `inverse from(n)
    and n != 0: 100 // n`.
  - Without a from, E is asked whenever what it reads changes, and once on
    startup: `value on n >= 0: n` follows n while it is not negative, and
    keeps its value otherwise. In `shown on enabled: price`, a change of
    price alone does nothing. Until E is first True, x is a None that says
    so, as an unfired variable's (`_r_kept`; `_r_guarded` lets `_r_init`
    and `_r_bad` take it), and reads itself as the identity: the type
    checker makes x a `T | None`. A struct block's implicit id counts the
    updates it took.
  - The two mix: `x from(click) or enabled` is computed when click
    comes, and when enabled changes and is True. A definition with a from
    anywhere isn't computed on startup.
  - E is a bool, as a relation's `on` is: the type checker refuses `x on
    n: ...` for an int n, and says to write `from(n)`. For a bool the two
    differ: `x on enabled:` is computed when enabled becomes True, `x
    from(enabled):` when it becomes False too. An E that reads no reactive
    variable is an error.
  - A None written in the program as the whole value is "no event" too: x
    keeps its value: `big from(reading): reading.v if reading.v > 100
    else None`. (A None from an error is not: the update fails, as for any
    None.) A conditional expression needs its else everywhere, as in
    Starlark: as the whole value of a definition its message says to put
    the condition in the `on`, and in a struct block's field what to write
    (`else None`, `else x.f`).
  - Not allowed: a condition (anything but from(y)s joined by `or`) for a
    definition that is redefined (--globalreassign). `x if cond:`, the older form, is an error that
    says how to write it, as is `x on t1, t2:`.
  - When x is computed, it counts as changed even if its value is the
    same: `cleared from(click): ""` fires on every click.
  - x isn't computed on startup (nothing has fired). Until a
    trigger fires it reads as None (`("unfired", x, file, line, col)`), so
    `count ?? 0` gives a value till then; in x's own definition it reads
    as the identity, as any first self-reference, so `count + 1` counts
    from 0. A definition that reads x before it fires is None too, an
    explicit None (see "Contagious None"), on startup and after, until x
    fires: write `x ?? default` for a value till then.
  - Values from before the update: `previous(x)` is the value that
    reactive variable x had before the update, wherever x is defined, and
    not a dependency. That closes loops, as Sodium's CellLoop does,
    without cycles: a keypad whose gate reads `previous(active)`, where
    active is computed below from the keypad's own value (`value from(key):
    ... if previous(active) else None`, then `active : value < 100`), sees
    it as it was before the key. A plain read of a later variable is an
    error, "used before its definition", so moving a definition can't
    change what another one means.
    - It is for definitions with triggers, and relations (`on` and
      block): those aren't computed on startup, so there always is a
      value from before. In any other definition it is an error, but for
      x's own, where it is a self-reference (the identity, the first
      time).
    - In a struct block, x is the block so far, `previous(x)` the block
      before: `a: previous(fib).b` and `b: previous(fib).a +
      previous(fib).b` aren't a cycle.
    - In a relation's block, `previous(y)` is y's member that matches the
      member being computed, and `previous(x)`, x the relation, that
      member itself, as they were: `qty: order.qty - (previous(order).qty
      ?? 0)`. None if there was none. In `on`, `previous(y)` is y's value
      (its current member) before the update, never an event. `[m for m
      in previous(y)]` is the list of its members before.
    - A field that reads nothing but `previous(...)` is computed each
      time its member is, as any that has no dependency.
    - Its type is x's, or `T | None` where a member may not have been
      there: x a relation, or matched by an id field.
    - A def that is one return of an expression with `previous` is put
      where it is called, as those made of `from` are ("Matching events
      to members"): `def rose(x): return x > previous(x)`. A program that
      binds `previous` has its own.
    - Code: compiler/ext/matching.ray (`expand_previous` gives
      `previous(x)` a name of its own, which no other analysis takes for a
      read of x; `check_previous`), reactive.ray (`_previous`; at run time
      `_r_prev`, `_r_was`, `_r_matching`), typecheck/infer.ray
      (`_infer_previous`). Tests: tests/extensions/previous*.ray,
      reactive_on_forward.ray, tests/types/previous.ray, err_previous.ray.
  - Its type is `T | None`; in its definition, with
    several triggers, each is `T | None` too (a lone trigger has always
    fired), and x itself, read as its previous value, is `T`.
  - Rules: what E reads is defined before x (its from(y)s are of other
    variables than x), and x isn't redefined; this needs contagious None (the default
    in a reactive program). Standard input can't assign x (it is
    computed), nor can bin/raisin serve's forms. `on` is a keyword
    only in a definition's head: a relation named `on` (`an on:`)
    is as before.
  - Code: parser.ray (`parse_on_def`; `_on_triggers` takes E apart into
    `on`, the triggers, and `cond`, the rest, with `y is not None` for
    from(y); `asks`, `maybe`), reactive.ray (`transform`: the `on` checks;
    `_guard` makes the value `v if cond else _r_skip(...)`, a None that
    says no event, which `_r_on` keeps x's value for; `state["asks"]`,
    what asks it besides its triggers; `_top_uses` wraps the triggers' reads in `_r_fired`; at
    run time `_r_on_def`, `_r_unfired`, `_r_fired`, `_r_on`, the
    triggers in `_reactive_update`), typecheck/infer.ray
    (`_infer_reactive`), session/text.ray (`reactive_defs`),
    serve/serve.ray (`analyze`). Tests: tests/extensions/reactive_on.ray,
    reactive_on_lone.ray, reactive_on_err_*.ray, reactive_guard*.ray,
    tests/types/reactive_guard.ray, err_reactive_guard.ray, err_lone_on.ray.
- Several from one: `x for v in list if cond: value` makes one x for each
  element of a list, with the clauses of a comprehension (several `for`s
  and `if`s, `for i, v in enumerate(list)`). It takes the place of the
  `on`, for a relation (`an x for ...:`) and for a lone variable:

      take an order_request on held id
      an order_line for line in order_request.lines if line.qty != 0:
          id place: (order_request.id, line.sku)
          qty: line.qty

      packet : []
      total for n in packet: total + n

  What an element is follows from what the list is in. In a member that
  stays (of a relation that the program defines, or of an input with
  `held`), it is a *row*. In anything else (an event, a lone variable) it
  is an *event*. A lone x takes events, whatever the list is in. ("Rows and
  events" says what these two are.) The language has no other way to do it
  (a value that begins with `*` is an error that says how to write it).
  - Rows (order_line, above): there is one for each element, for as long as the
    member is there and its list has the element. All of them change in the
    update that changes the member, or none does. When the
    order comes again, the lines that its list still has are corrected and
    keep their `id`, new ones are made and the others go; when the order is
    deleted, so are they. Everything made from them (`a product_total
    from(order_line)`) follows as from any row.
    - An element is the same one as before if it has the same id fields. So
      the block needs one, which mostly holds the member's key and
      something of the element. They are worked out with the list, and may
      read only the member, the loop's variables and what isn't reactive or is named in
      the list.
    - Two elements of a list with the same id fields are an error, as the last
      would take the other's place, unless a field of x adds up
      (`qty: product_total.qty + line.qty`): then each is a step.
    - An element that a correction adds comes after all the rows before it, also where it
      is first in its list. It matters to a field that depends on the order of
      the rows.
    - If the list, its conditions or an id field read something else that is reactive (`if line.qty >
      least`), the lists of all members are worked out again when that
      changes. They can't read `previous(...)`.
    - With `take an order_request on held id for SECS`, what came of an order that is
      forgotten stays, and can no longer be corrected.
  - Events (total, above): each element is an update of its own, right
    after the one that made the list and before the next input line, in
    order. Sending `[100, 15, 60]` gives totals 100, 115, 175. What is
    downstream deals in single events and knows nothing of the batch: an accumulator,
    a relation (`a zombie for s in spawns:`, one member for each), a
    component. The change feed has each.
    - An element's update may make a list of its own (lines, then each
      line's words): its elements come right after it, depth first. Can it
      loop? An element updates only what is defined after the `for`, whose
      list reads only what is defined before it, so no.
    - All that an input line does stands or none of it: if an element's
      update fails, so do those before it and the line's own. x_error gets a
      member for it, `transaction` speaks once for the line, with all its
      errors, and files are written at the end.
    - The block reads the event that has the list as it was when the list was made
      (`note: msg.note`), and any other variable as it is at the
      element's turn.
    - A lone x isn't computed on startup, and reads as None until an element
      comes. In the update that makes the list it doesn't change. The list
      isn't made on startup either, so it may read `previous(...)`.
  - A None in the member, such as a line without a `qty`, refuses the
    member, not the line only.
  - A None as the list, where the program says that it may be one (`... if
    cond else None`, `?? None`), is an empty list. One from an error
    fails the update.
  - The same event twice: where an id field has the input's own `id`
    (`id place: (order_request.id, line.sku)`), the program has to say what the
    same id again means, with `take an order_request on held id` (a correction) or `take an order_request on unique id` (a
    repeat, ignored), else it doesn't compile. Without the input's `id` in
    its key, or in a lone x, the elements of an event add up as events do,
    and nothing need be said. The compiler can't know that another field, `clordid` say,
    identifies the event: `take an order_request on held clordid` says so.
    (The REPL doesn't ask, as there `held` is typed after what reads the
    input.)
  - Errors, all when compiling: a list that reads no reactive variable, or
    x itself; an `on` as well; a list over a whole relation, `for o in
    order` (that is `an x from(order):`); rows whose list reads several
    relations (a member of another is read by its key, `product[line.sku]`).
  - Code: parser.ray (`_parse_loop`), compiler/ext/loop.ray
    (`expand_loops`: x becomes a hidden definition `x~for`, with the
    elements, and an x that is `from` it), reactive.ray (at run time
    `_r_loop` for rows; `_r_spread` for events, whose updates `_r_transact`
    runs as one group, undone together), typecheck/infer.ray (`_infer_rows`). Tests:
    tests/extensions/for_*.ray, tests/rework.mjs (`lists`: random changes
    against a run of the last rows alone), tests/types/for.ray, err_for.ray.
- Time: a program that declares a source named `time` (a number: the
  time, in whatever unit the program and its host agree on; bin/raisin serve
  uses seconds) and defines a variable named `alarm` (the time it next
  wants to wake, or anything that isn't a number for none) has its alarms
  fired at exactly their time:

      time : 0
      ticks from(time): (ticks if ticks else 0) + 1 if time >= ((ticks if ticks else 0) + 1) * 1000 else None
      alarm : ((ticks ?? 0) + 1) * 1000         # a tick every 1000

  - Before applying an input that moves `time` forward to t, the runtime
    applies `time : a` as an update of its own for each alarm a due by
    then (time < a <= t), in order, `alarm` being recomputed after each.
    So a timer fires at 1000, 2000, ... however the input samples time,
    and a journal's replay fires the same alarms again. An input that
    doesn't move time fires nothing: time only advances when the host
    says so.
  - The host moves time. On standard input that is `time : t` lines (or
    `time : t; x : value`, an event with its time). bin/raisin serve sends
    the time (Unix time: seconds since 1970, UTC; on startup too) with
    every update it makes, and,
    every few milliseconds, checks whether the program's alarm is due and
    then sends it the time: so `debounce`, timeouts and animations run in
    real time.
  - The names are the protocol, as `M_call` is for gRPC: `time` must be a
    source (nothing else sets it), and `alarm` may be any definition.
  - Code: reactive.ray (`_r_alarms`, called by `_reactive_input`),
    serve/serve.ray (`tick`, the time sent with each update),
    host/zig/serve.zig (the time, the ticker). Test:
    tests/extensions/reactive_time.ray.
- Components: a component is a struct block with parameters, a piece of
  reactive logic that the program instantiates as many times as it
  likes:

      def spinner(plus, minus, init = 0):
          """+ and - buttons and a value."""
          return:
              value: (value ?? init) + (1 if plus is not None else 0) - (1 if minus is not None else 0)
              text: "[%d]" % value

      s1 from(plus1) or from(minus1): spinner(plus1, minus1)
      s2 from(plus2) or from(minus2): spinner(plus2, minus2, init = 10)
      print(s1.text ?? "[0]", s2.text ?? "[10]")

  - A component is a `def` whose body is `return:` + a struct block (a
    docstring may come first; nothing else). Its parameters are named
    (no `*args`).
  - An instance is a reactive definition whose value is a call of the
    component: lone (`x: f(args)`, `x on E:
    f(args)`) or a relation (`an x: f(args)`, `an x on cond: f(args)`).
    It is expanded where it stands, at compile time, into that
    definition with the component's struct block as its value, the
    arguments in place of the parameters: `s1 on plus1, minus1:` + the
    block. From then on it is an ordinary struct block (or relation's
    block), with every rule of one: every definition of the component
    is a field of the value or of each member (`s1.value`), so an
    instance has no hidden state; a field reads the others by name, and
    itself as it was (`value ?? init`: the identity, the first time); a
    field has no triggers of its own (the instance's header names them,
    and a trigger that didn't fire for an update reads None); like any
    `x from(t):`, an instance with triggers is None until one fires (`s1.text
    ?? "[0]"`). A field of the block that is itself an instance (`sp:
    spinner(plus, minus, init = x)` in `labeled`) is a nested block
    (`l1.sp.value`), which can't have `del`, `id` or id fields.
  - The arguments replace the parameters wherever the block reads them:
    a reactive variable given is read by reference (a dependency, or,
    named in the instance's header, a trigger); any other expression is
    put where the parameter is read (an expression has no effects, so it
    is the same value wherever it is read); a parameter with a default
    may be left out. Names bound inside the block (a comprehension's, a
    lambda's) aren't replaced, and a name that is neither a parameter
    nor a field is the program's (a reactive variable or a global). An
    argument may not read a name that is a field of the block (it would
    read the field: "argument x of c reads d, which in c's block is its
    field"), nor a field share a parameter's name.
  - A component may instantiate components, but not itself. A component
    isn't a function: the program can only instantiate it, not call it (else
    "component c can only be instantiated by a reactive definition").
    The old forms are errors: a def holding reactive definitions and
    returning a struct ("a component is a struct block with
    parameters"), `return on from(t):` ("a component's block has no
    triggers"), and a field with triggers.
  - Relations of instances: `a name on cond: component(args)` is the
    relation whose block is the component's, each member an instance
    made and deleted as the program runs (Sodium's switch:
    flatMapLatest's drag that exists only while dragging, a game's
    screens, a TV's channels):

        def dragging(press, mouse):
            return:
                x0: press.x
                y0: press.y
                moves: moves + 1 if mouse.kind == "move" else (moves ?? 0)
                by: (mouse.x - x0, mouse.y - y0) if mouse.kind == "move" else (by ?? (0, 0))
                del: mouse.kind == "up"

        a drag on new(drag, press) or (drag is not None and mouse.kind != "none"): dragging(press, mouse)

    Which events make a member, and which update those there are, is the
    relation's `on` (press has a `drag_id`): a press makes a drag; the
    mouse, which names no drag, is for each that there is, and is nobody's
    business when there is none; `del` ends one. `x0: press.x` is
    recomputed only when a press comes for the drag, so it keeps where the
    drag began. (tests/extensions/reactive_relation_instances_drag.ray)
  - Logic that exists only for a while, one of a known set, is a relation
    of zero or one instances: an event makes it, keyed so that there is
    at most one (`pick from(button): struct(tuned_id = button.channel, ...)`,
    for `a tuned on new(tuned, pick) or ...:`, tests/frp/c07_tv_remote.ray),
    or an `on` that makes one only where there is none (`a dr on (dr is
    None) == (mouse.kind == "down" and grab != ""):`,
    tests/frp/c10_battle.ray), and `del` ends it.
  - For now components are defined in the main file only.
  - Code: compiler/ext/component.ray (`expand_components`, run first by
    reactive.ray's `transform`, and by the type checker's
    `check_module`; field templates are expanded after it, so a
    component's block may have them). Tests:
    tests/extensions/reactive_component*.ray,
    reactive_relation_instances*.ray, tests/frp/c07_*.ray.
- Errors during an update: by default (contagious None, below, is on in a
  program with reactive variables) an error doesn't stop the program: it
  is printed with its traceback on stderr, and what failed gives a None
  that carries the error. A definition that gets a None it doesn't allow
  (`... ?? None`) makes the update fail as a whole: see "Errors in a
  reactive program" and "Atomic updates" below. With
  `--starlarkcompat` an error ends the update instead: it is reported
  with a traceback on stderr (the frame of the definition or statement
  shows as `<toplevel>`), every reactive variable gets back its value
  from before the line, and the program carries on with the next line;
  output already printed during that update (`print` in a definition)
  stays printed.
- Journal: `bin/raisin --journal=FILE prog.ray` (or `prog.wasm`)
  appends every line of standard input to FILE (each with `\n`, synced
  to disk before the line is applied, so nothing applied is missing from
  it), and at the start replays FILE's lines before reading standard
  input, so a restarted program gets back the state it had (and prints
  again what those updates printed; `<stdin>` line numbers continue). Only
  lines ending in `\n` are replayed: anything after the last one may be a
  line cut short (a crash mid-write) and is removed from FILE before
  anything is appended. If a line can't be journaled, it's cut back off
  and the program stops (an internal error, exit status 3) without
  applying it. Programs without reactive variables never open FILE. Code:
  host/zig/journal.zig; test: tests/journal.sh.
- `.echo TEXT`: a line of standard input that bin/raisin doesn't pass on
  to the program (nor journal, nor count in `<stdin>` line numbers): it
  prints TEXT on standard output when the program asks for its next
  line, i.e. after the output of the lines before it. So whoever feeds
  the program can tell where a line's output ends without an update
  (which would be an event: "Transactions"); bin/raisin serve does. Code:
  host/zig/plain.zig.
- Asking a component: a page, `/api` or the REPL gives a component
  ("Components", above) its arguments, and gets the struct of what its
  fields are for them now. Nothing keeps that answer up to date.

      give def orders_of(who, least = 0):      # (`give`: a page asks it)
          """The orders of customer who, of at least that many."""
          return:
              rows: [struct(id = o.id, qty = o.qty, name = customer[o.customer_id].name ?? "?")
                     for o in order if o.customer_id == (int(who) ?? 0) and o.qty >= least]
              total: sum([r.qty for r in rows])

      ann : orders_of(1)     # the same component as an instance, kept up to date

  - Any component can be asked, whether or not the program has an instance
    of it, but one that needs an event or a past (below). It is worked
    out when it is asked, and costs nothing until then. The program itself
    can't ask one: a value that it got would go stale.
  - The fields read what an instance's would: the parameters, each other,
    and the program's variables, wherever they are defined. A relation is
    the list of its members, `customer[key]` is "Lookup by key", and
    "Automatic indexes" work, so a question about one customer's orders
    doesn't go through all of them. A loop goes in a def that a field
    calls.
  - Parameters: what a page or a URL gives is text. The default says what
    it is converted to (`least = 0`: an int; `0.0`, `False`, `"name"`);
    without one, or with None, it is text, and `o.id == who` would compare
    a number with text and be False: `int(who) ?? 0`, which works for the
    1 of an instance too.
  - It can't be asked, and whoever asks is told why, if it keeps a value
    from one event to the next (`n: (n ?? 0) + 1`); if it reads
    `transaction`, `previous(x)`, `new`, `matching` or `from`, or an input
    whose events are gone once used ("Which events are kept"; write
    `take an order_in on held id`); if a parameter is an event or a row (it reads
    `press.x`: text has no fields); if a default isn't a number, a string,
    True, False or None; if it has id fields or `del`, writes files, or
    has a field template. That is no error of the program's: such a
    component is for instances. Nor can one be asked whose name is also a
    variable's (`busy : busy(order)`): the name is the variable's.
  - The type checker checks a component as it is asked, with text for the
    parameters without a default (and with a number that may be 0), if
    nothing in the program instantiates it, if each parameter has a
    default other than None, or if another component asks it in an
    expression (`[orders_of(str(c.id)).total for c in customer]`, which only
    one that is asked itself can do). Any other may be meant for instances
    alone: a wrong type in it shows up when it is asked. One that is checked
    can't change what the program holds either (`o.tags.append(1)`:
    "Mutation", above).
  - No answer: a def that a field calls can refuse with `fail("...")`, and
    whoever asked is told why (`ok: not_negative(least)`, a field for it
    alone, will do). Any other error, or an unhandled None that the
    component came upon (`customer[9].name` where there is none), is said on
    standard error, with where it comes from. A None that is meant is
    written (`?? None`), and one that a member holds is one of its values.
  - Who asks: a page and `/api` ("Serving reactive programs"); an
    expression typed in the REPL, `orders_of("3", least = 5).rows`; and a
    line of standard input of bin/raisin, with every argument by its name:

        .ask orders_of(who = "3", least = 5)

    It prints `%orders_of = struct(...)` on standard output, after what the
    lines before it print, or `%orders_of !` if there is no answer. With
    ` as "ann"` after it, the component sees what the user ann does
    ("Users": of members with a field `owner`, or `user`, only hers; ` as
    None`: nobody logged in). It isn't an update, so it isn't in the
    journal.
  - Code: compiler/ext/ask.ray (`asked_def`, the def made of the
    component's block; `settle`, what it can't read), component.ray,
    reactive.ray (`_ask_def`; `_r_ask_component` answers the command
    `\0ask`). Tests: tests/extensions/component_ask*.ray,
    tests/types/component_ask.ray and err_ask.ray, tests/journal.sh,
    tests/serve/ask/.
- The change feed: what each update changed, which the program tells its
  host on a channel of its own (Wasm fd 4: `_hprint` in
  compiler/ext/reactive.ray, the `host` option of host/wasmhost.mjs's
  runModule), once the host asks for it (the command `\0changes`).
  `bin/raisin --changes` prints it on standard output, among the
  program's own lines (host/changes.mjs):

      %size = 40                       a lone variable's new value (repr)
      %order + struct(id = 2, ...)     a relation's member, added or changed
      %order - 2                       the member with id 2, removed
      %fill ~ 7                        an event ignored: it repeated the member with id 7 ("Repeated events")

  First every variable, with its value (a relation's list of members:
  `%order = []`), in the order they are defined in; then, after each
  update that stands (startup's too, and transaction's own: "Transactions"),
  every variable it changed, in that order: a lone variable whose repr
  differs from before (one recomputed to the same value isn't there: the
  feed is calm: tests/frp/c12_calm.ray), and each member of a
  relation that the update added, changed (its repr differs) or removed.
  A failed update changes nothing; its relations of errors' members are
  an update of their own, which the feed has. After a restore from a
  snapshot every variable is listed again, as at the start. A line the
  program prints that starts with `%` gets another `%` before it, so
  the feed's lines are told apart. A host can keep every value up to
  date from it: bin/raisin serve does ("Serving reactive programs"), and
  so does the REPL (its echoes). Two options say less, for a host that only wants what is
  so now: with `--changes=live` the journal's replay isn't told, only every
  value after it and then each update's changes; and `--changes_of=order,total,*_error` tells of those
  variables only (`*_error`: every relation of errors), by the command
  `\0changes order,total,*_error`. A line `.changes order,total` of
  standard input, which isn't an event nor journaled either, has the feed go
  on with those variables, after their values now, and `.changes` with all
  (bin/raisin serve does both: "Pages beside gRPC"). Tests: tests/extensions/*.ray with `# option:changes`,
  tests/frp/ (run with --changes), tests/journal.sh, tests/snapshot.sh.
- Snapshots: a line `.snapshot` on standard input (not an update: it isn't
  journaled, nor counted in `<stdin>` line numbers) records the
  program's state in FILE.snapshot, and the journal goes on from there:
  a restart restores the snapshot, then replays the lines after it, so
  it doesn't replay (nor print again) what came before. `.snapshot` may
  be given any number of times; each replaces the snapshot before it.
  - It doesn't hold up the updates: the journal so far is renamed to a
    segment, FILE.<n>, a new FILE takes the lines after it, and a worker
    thread runs the program's module again, apart (its output dropped,
    and no files written), on the old snapshot and the segments up to n,
    then asks it for its state, has that be FILE.snapshot, whole at once, and
    removes those segments. Meanwhile the program
    goes on reading and applying lines; snapshots asked for meanwhile are
    taken in turn. When standard input ends, the program waits for the
    snapshots asked for. A snapshot that fails is reported on stderr
    ("raisin: snapshot of FILE failed: ..."), and its segments stay.
  - On start: FILE.snapshot's state, then the segments it doesn't hold
    (left by a crash before a snapshot was written), in order, then
    FILE. FILE.snapshot's first line, `raisin snapshot 1 <n>`, says
    which segments it holds: one it holds that a crash left behind is
    ignored, and removed. So each step can be cut short, and the state is
    the same as with one run on all the input, never restarted, and as
    with a restart replaying the whole journal (tests/snapshot.sh checks
    the three).
  - The state: the program prints it, and restores it, on commands from
    the host, lines that start with a NUL byte (the host never passes on
    such a line of standard input: it is dropped, with a message):
    `\0dump` tells the host (on the change feed's channel) `snapshot `
    and the state, `\0restore <state>` puts it back (`_r_command` in compiler/ext/reactive.ray, "snapshots"). The
    state has the reactive values (every variable, each relation's
    members and their hidden fields) and the number of input lines read
    so far (positions count them), with the provenance of each None in
    the values, which lists, dicts and sets are frozen, where the
    runtime's own marks are (a relation with no member yet), and where a
    list, dict or set is reached again (two variables, or two members,
    holding one list; a list that holds itself), so it comes back as one,
    shared as before (a cycle too:
    tests/extensions/reactive_snapshot_shared.ray). A frozen one is
    written at each place, linked only inside itself: it can't change, so
    sharing it makes no difference. It is one line of text, but not meant
    to be read: numbers are written 5 or 6 bits a byte, and each string, and
    each list of a struct's field names, once (compiler/ext/pack.ray has
    the format). The runtime writes and reads it itself: 100,000 orders of
    10,000 customers take 11 MB, 0.5 s to write and 0.3 s to read. A state
    from before that, `repr` of a dict, is still restored. The rest of the runtime's state is the top level's,
    run again on a restart, or set afresh by each update. A function
    can't get into the state: the type checker, which runs first
    (there is no way around it), rejects a program that could put one in
    a reactive variable's value ("Static types": a reactive variable's
    value is data), and standard input gives only literals. The run time
    doesn't look again (walking every new value cost more than the rest
    of an update did). A value with no literal form (a function in a
    program the checker didn't see: a .wasm file run as it is; a `time`
    value, a proto message) fails the snapshot ("... holds a function"),
    as does one nested more than 1000 deep. Without `--releases`, a
    snapshot with a reactive variable the program doesn't have (the
    program has changed) fails the restart, and a variable the snapshot
    doesn't have keeps its value from startup; with it, a changed program
    goes on from the state as after an upgrade ("Upgrading a server").
  - The state also notes, for each row, how many steps had been taken when
    it first came, so that a changed program can take the rows in that order
    (`~came[]` in compiler/ext/reactive.ray).
  - Without `--journal`, `.snapshot` is refused (a message on stderr).
  Code: host/zig/journal.zig, journal/states.ray;
  test: tests/snapshot.sh.
- Saved states: with `--journal=FILE --savestate` (bin/raisin serve gives
  it), the program's state is written to FILE.state now and then, in the
  background, and a restart starts from it and replays only the lines
  after it. Unlike a snapshot, it takes nothing out of the journal: FILE
  keeps every line, and FILE.state may be deleted at any time.
  - It is used only where replaying the lines it holds would give the same
    state: the same program (as compiled), arguments and files read by the
    top level (by their contents), the journal still starting with those
    lines, and no `.snapshot` since. Else a restart replays the whole
    journal, but for a changed program with `--releases`, which goes on from
    the state in another way ("Upgrading a server"). A program whose top level reads
    the clock has no saved states.
  - What the lines it holds printed isn't printed again, nor the files they
    wrote written again. Nor are those that reactive variables' values at
    startup write, which the restored state supersedes: the files stay as
    the program left them.
  - One is made once the program has spent 10 s on the lines after the last
    (`--savestate=SECONDS`: another time; 0: after each line), so a
    restart takes the time to load a state and about 10 s at most: with
    100,000 orders of 10,000 customers, 0.6 s when the state has them all,
    where replaying the journal takes 28 s (a server, which reads the rows
    too, is up in 3 s). A state that takes longer than
    that to load and write is made only once the lines took as long.
  - A worker makes it, which runs the program apart, as for a snapshot,
    from the last one. One that fails is reported on stderr, and that run
    makes no more.
  Code: host/zig/journal.zig, journal/states.ray; tests: tests/savestate.sh, tests/prompt.mjs.
- Releases: with `--journal=FILE --releases` (bin/raisin serve gives it),
  running a changed program on a journal is a new release, and
  FILE.releases keeps what going back to the one before it takes ("Rolling
  back", below).
  - A release is the program as compiled, its arguments, and the files given with
    `--release_with=FILE`: bin/raisin serve gives the program's
    source, its templates, the files served as they are (but .txt, .json
    and .pdf files beside the templates, which may be data) and the
    descriptor set. The other files the top level reads are kept too, as
    of the last start, but a change of one is no release: the program may
    have written it.
  - A changed program goes on from the state that the release before it
    ended with, as an upgrade does, by the same rules ("Upgrading a server"),
    and one that they refuse isn't run. With `--replay` it works out all
    events again instead, as if it had always run.
  - It begins before the new program takes a new event; one that fails
    before that leaves no trace. Then
    the state that the release before it ended with is saved, by running
    that release's own program, with the files and the clock its top level
    read, on the journal (or from FILE.state). If that can't be done
    (say, a variable holds a `time` value, which has no literal form), the
    new program isn't run, as it couldn't be rolled back; without
    FILE.releases it runs, and begins the record again.
  - A release that went on from the state begins the journal again, empty,
    with the state in FILE.snapshot. The events from before are in
    FILE.releases/events-<n>-<date>, and stay there: `--replay`, play mode and
    a backup use them. A release recorded by a version of raisin that didn't
    keep its source can't be compared, and is replayed.
  - A native program (`bin/raisin build`) has the same options, and keeps itself in its releases. A journal goes over to one from a
    program that V8 runs with `bin/raisin --journal=FILE --releases PROGRAM`
    (a server's: `bin/raisin serve --journal=FILE SERVER`; design/native.md, "Native programs"). V8 can't run a native release, nor roll back to one.
  - A `.snapshot` keeps the segments with the current release's events,
    so the journal's files grow until the next release.
  - The events aren't marked as accepted or refused, nor with the keys
    they were given: running the release again on them tells (with the files its top
    level read at its last start).
  - What the program had sent to other systems can't be found again so, and
    is recorded: before bin/raisin serve makes a gRPC call or answers one,
    the values of `M_call` and `M_response` it sends (or the failure it
    answers) are written to FILE.releases/<n>/sent, with the place in the
    journal, and synced to disk. The line `.sent {"NAME": ["VALUE"]}` of
    standard input does it. Pages, `/api`, the change feed and printed
    output aren't recorded.
  - What each file held before the release first wrote it is recorded too.
  - The current release and the one before it are kept. If FILE is replaced
    by another journal, or removed, they are forgotten, with a message.
  Code: host/zig/command.zig, journal/recording.ray (whose header has
  the layout of FILE.releases), release/record.ray,
  `sending` in serve/serve.ray; tests: tests/releases.sh,
  tests/grpc_refire.sh.
- Rolling back: `bin/raisin serve --rollback shop.ray` (or
  `bin/raisin --journal=FILE --rollback`) goes back to the release before the current one,
  and keeps the events received since. A server that runs goes on
  meanwhile, and then serves the old release, without a restart; a program
  run by bin/raisin has to be stopped first, and started again
  afterwards.
  - The old release's program goes on from its own state, as saved when the
    current one began, and is given the events since then that the current
    one accepted, with the keys it gave them. The current one's state is
    never converted.
  - It is all worked out apart first, with nothing written, sent or
    printed, and nothing is changed if there is a problem:
    - an event that the current release accepted and the old one doesn't,
      or only in part, or whose outcome isn't known, as it ended the
      program;
    - something sent to another system (a gRPC call or answer) that the old
      release would have sent otherwise or not at all, or that doesn't fit
      its variable; or something that it would have sent besides.
    `--rollback=check` only does this. It may be given while the program
    runs, and then says up to which event it holds.
  - Problems get a list id. `--rollback=accept:LIST` goes ahead all the same,
    if the problems are exactly those, and are still there. Events that can't be applied
    are then set aside, in FILE.releases/<n>/aside.
  - A value that was sent stays as it was sent: it takes the place of the
    old release's own, in the update that computes it, so that what is
    computed from it agrees with what the other system was told. Nothing is
    sent again.
  - Differences in the variables are listed, and are no problem.
  - A file that the old release writes gets what it would have written; one
    that something else has changed since is left alone, and one that only
    the current release wrote stays. Both are listed.
  - The rollback is a new release, that runs the old program. While the
    program given at a start is still the one rolled back, that one runs
    instead, from what was recorded (its pages too, with bin/raisin serve),
    and says so. A changed program is a release as ever; `--release` runs
    the program given though it was rolled back.
  - Nothing is lost: the journal up to then is in FILE.releases/events-<n>-<date>,
    and another `--rollback` undoes the rollback. Only one release back can
    be gone to.
  - A server that runs is asked over a Unix socket, which
    FILE.releases/server names (only its own user can use it). The events so
    far are worked out while it takes more; then it is paused (requests
    wait), the last ones are, and it goes on: with the old release, or,
    after a problem, as before. What the pause takes grows with the size of
    the state, not with the number of events. gRPC requests that wait for an
    answer go on waiting, for the old release's; Ctrl-C gives up, until
    the switch begins.
  - A field of an event that the current release reads and the old one
    doesn't (`coupon: ask.coupon ?? ""`, new) is ignored, which is no
    problem, but is listed with how many events give it. Reading is what
    the program does: a field that only a page shows (a template,
    `/api`) counts as not read. Where a program may read any of them, as
    it hands the whole event to a function, none is listed.
  - A release says at its start, on standard error, what a rollback of it
    would lose: which variables it takes events of and the release before
    it doesn't, which fields the one before needs and it doesn't (events
    without them would be set aside), and which it reads and the one before
    doesn't:

        raisin: release 2 takes events that release 1 wouldn't take whole, if it were rolled back:
          ask.qty: release 1 needs it, so events without it would be set aside
          ask.note: release 1 doesn't read it, so it would be ignored
          gift: release 1 takes no events of it, so they would be set aside

    What can be told from names only: not that a field's type changed, nor
    what a definition refuses. To keep a rollback safe, release a program
    that takes the new events first, then another, and only then send
    them. Nothing is said if either release was recorded before raisin
    had this.
  - A release recorded by a version of raisin before this can't be gone back
    to: its program doesn't have the commands that this takes. Nor can one
    that ran with `--shards`, an option that raisin no longer has. A changed program
    takes `--replay` to go on from the journal of one.
  - Of a server with groups ("Groups"), or several, give it once, beside any that has a copy
    ("Backups"). With groups also `--rollback=check`, so the
    server has to run. All groups are checked first, and if one has a problem,
    none goes back. The list id is then of all groups' problems together. Then
    each group goes back at its own event, those that one server leads one after
    another, so for a while some groups run the one version and others the other.
    If one fails then (most of its servers are away, say), the command
    says which, and given again it brings back only those. In the same way it ends
    an upgrade that only some groups made: those go back to what the others
    run. Once all have gone back, another `--rollback` undoes it, as ever.
  - Exit status: 0 if there is no problem, or the list was accepted; else 1.
  - After an upgrade, it is the state that the release before ended with, and
    the events since the upgrade, as ever. The values that the upgrade worked
    out again are the old ones then.
  Code: release/back.ray, release/rollback.ray (what it comes to, and the
  report), release/again.ray (which runs a release again, and has the
  warning), `finish_pending` in journal/recording.ray,
  host/zig/live.zig (a server that runs), cluster.zig (several copies), release/together.ray (groups),
  `\0results`, `\0inputs`, `\0given`, `\0sent` and `\0settle` in compiler/ext/reactive.ray;
  tests: tests/rollback.sh, tests/rollback_grpc.sh,
  tests/copies.mjs.
- Backup and restore: `bin/raisin serve --backup=DIR shop.ray` copies
  the journal, and what is beside it, to DIR, while the program runs or
  not; `--restore=DIR` makes a journal from it again (or `bin/raisin`
  with `--journal=FILE` in place of the program).

      bin/raisin serve --backup=/backups/shop shop.ray
      bin/raisin serve --backup=check:/backups/shop
      bin/raisin serve --restore=/backups/shop shop.ray
      bin/raisin serve --restore=/backups/shop --until="2026-12-24 14:05" shop.ray

  - The program doesn't wait, nor hear of it: a journal is only added to, so
    its whole lines at one moment are all it takes. A second backup to the
    same DIR adds what is new, so it can be made every minute, by cron say
    (with 100,000 orders, the first takes 0.8 s and 5 MB, the next 0.1 s).
    DIR may be on another disk, or be copied elsewhere by any means, but not
    while a backup is being made.
  - It has the journal, compressed, the last saved state, the current
    release and the one before it, the calls to other servers, and the
    admin's history. It leaves out FILE.secret, the key that signs logins, and
    says so: without it people log in again. Files that the program wrote with `write_file`
    aren't in it, nor the program's source as a directory of yours: only what
    a release keeps. It has all the data, password hashes included, so keep
    it as safe as the journal. A DIR that it makes is for its owner only.
  - `--restore` never overwrites anything: if FILE, or a file beside it that
    it would write, is there, it says so and does nothing. Then start the
    program on FILE as usual. If it is cut short, by a power cut say, all of
    the files are there or none: starting the program puts the last of them in
    place, or says that the restore has to be done again.
  - `--until=TIME` takes only the events that came before that time, a
    whole second: `"2026-12-24 14:05"` or `"2026-12-24 14:05:30"`, as this
    machine's clock says, or with a `Z` or `+02:00` after it. `--until=N`
    takes the first N events, i.e. lines of the journal. Either way it shows
    the last event taken and the first left out, so that a few tries, each to another
    `--journal`, find the one that did the harm. A release that began
    later is left out too. So are later replies of other servers: the
    program is told that those calls failed, as after a crash ("gRPC").
  - The times are in FILE.times, which the program's host writes beside the
    journal: a line for each second in which events came. Nothing else reads
    it. Those of events from before raisin kept them aren't known, and
    `--until` says so.
  - After going back with `--until`, make the next backups in another
    directory: DIR has events that the journal no longer has, and is refused
    for it, as for any other journal.
  - When a rollback, an upgrade or a `.snapshot` has begun the journal again, DIR keeps
    the events from before, and `--until=TIME` can still go back to them
    (`--until=N` counts from where the journal last began).
  - `--backup=check:DIR` reads all of it, restores it apart, in the temporary
    directory, runs its release on the journal from the start, and compares
    what comes out with the saved state. It exits with status 1 if a file is
    damaged, the state is another, or the program fails. That takes as long
    as replaying the journal (28 s with 100,000 orders), and touches nothing
    else.
  - Of several copies ("Backups"), any one can be backed up. To go on
    from a backup, restore it for one of them, and have the others join that one.
  Code: journal/backup.ray, whose header has the layout of DIR, release/backup.ray
  (the check) and journal/times.ray;
  tests: tests/backup.sh, tests/backup_serve.sh, tests/journal_files.mjs.
- Upgrading a server: `bin/raisin serve --upgrade shop.ray`,
  run beside the server on the same journal, has it go on with that program, without a
  stop.

      $ bin/raisin serve --upgrade shop.ray
      shop.ray:9:5: order.fee keeps its old values: it refers to order_in, which isn't derived
      order.channel: "web" in 100,002 of 100,002 rows
      Upgraded: release 5 takes the place of release 4. --rollback goes back to it.
      The server goes on; it was paused for 1.1 s.

  - The new version goes on from the state of the old one, i.e. from its
    rows and variables. The events aren't worked out again. A start of the
    server (or of bin/raisin with `--releases`) with a changed program does
    the same.
  - **The rule:** fields are recalculated if all their direct references, in
    the new release, are to derived values. In contrast, fields are
    initialized with their value from the previous release if they directly
    refer to any non-derived value.

        an order on new(order_in) or matching(fill):
            id order_id: order.order_id ?? order_in.order_id
            qty: order.qty ?? order_in.qty
            fee: order.fee ?? order_in.qty * 6         # was * 5: old orders keep the fee they had
            cum: (order.cum ?? 0) + (fill.qty ?? 0)
            leaves: max(0, order.qty - order.cum)      # had no max(): recalculated for all orders
            channel: order_in.channel ?? "web"         # new: "web" for old orders

        a total from(order) and order.leaves > 0:      # new: worked out from all orders
            id sku: order.sku
            n: (total.n ?? 0) + 1

    So what happened stays: the fee that was charged, the trades that were
    made. What only follows from it is as the new version says. In doubt a
    value is kept, and every field whose definition changed and that keeps its
    old values is listed.
  - *Derived* is what is calculated and stored in a relation (`order.qty`),
    and what is calculated from such values only (`bids: sorted([o for o in
    order ...])`). Not derived is an input, with `held` or without; what is
    calculated from one and not stored (`cancel: struct(id = Cancel_request.id)`);
    `previous(x)`; the earlier value of a variable outside a relation (a
    counter); and, in a relation's field, a variable outside one (`time`, a
    limit that an admin sets), as well as a whole relation that is gone
    through (`len(order)`), since the row was made with what they were then.
  - A field that adds up over its rows (`total.qty + order.qty`) is worked
    out by taking them again, in the order in which they first came. If what
    it adds up is partly kept, it is kept too.
  - A new field that refers to an event gets what it is without one, i.e.
    what comes after its `??`, and the upgrade says how many rows got that.
    One that refers to an input with `held` is read from its stored row. One that looks something up
    (`product[order.sku].price`) gets today's value; an old one keeps what it
    had looked up.
  - A new relation, or one whose `on` has changed, is worked out from the rows
    if its `on` names only stored ones. If it names an event, a new one starts
    empty, and an old one keeps its members: the new `on` holds from the next
    event on.
  - What was sent to other systems (`M_call` and `M_response` of gRPC, and
    `--publishes`) keeps its values, whatever they refer to, and no row of it
    is taken out. Nothing is sent again. A new
    relation of that kind starts empty, and rows from before the upgrade never
    make a member in it, also when they are corrected later.
  - A field or variable that the new version doesn't have goes, with its
    values, which is said. A renamed one is a removed one and a new one.
  - A variable that standard input sets (`limit: 5`) keeps the value it has,
    also if the program says another now.
  - It is one step between two events, for all variables at once: `previous()` doesn't step, no
    alarm goes off, nothing is printed.
  - The implicit `id` of rows that are worked out again can be another than a
    replay would give them.
  - A process apart works out the state, while the old version goes on
    answering, and what comes in meanwhile. For the last events the server is paused: requests wait,
    and none is refused. Then the new version takes over, with its state, its
    pages and what it writes with `write_file`.
  - The pause grows with the size of the state, not with the number of
    events: with 100,000 orders of 10,000 customers it is 1.1 s. Memory use
    doubles until then, and one more core is busy.
  - If the program has type errors, can't go on from the state ("Checking a
    release", below), fails on the way, or can't be served (a
    form of its pages that doesn't fit it, say), the old version stays, and
    nothing has changed. The command says why, and exits with status 1.
  - `--upgrade=check` works it all out, says what it would do, and changes nothing.
  - `--replay` has the new version work out all events that ever came
    instead, as if it had always run. That gives old rows new facts: other fees, and,
    where a matching rule has changed, other trades than were reported.
  - The new version is a release as any other, so `--rollback` goes back
    ("Rolling back", above). The one that was rolled back is taken again only
    with `--release`.
  - `--templates=DIR` is where its pages are (default: next to the program),
    and `--descriptor_set=FILE` its descriptor set, if it has another one.
    The server's other options can't change: restart it for those.
  - gRPC: calls and answers that were sent stay as they were sent, and none is
    made again, also where the new version would have sent others. A request
    that waits for its answer gets the new version's.
  - The next start of the server should name the new program: the old one
    would be a changed program again. So the usual way is to put the new
    version where the old one was, then `--upgrade` with the same path. The
    server doesn't read the program again until then; it does read its pages,
    so put new pages there last, or in a directory of their own.
  - A program whose top level reads the clock, or a file that it writes
    itself, would come to another state at each start: it is refused.
  - Of several copies ("Backups"), give the command beside any one. The one
    that leads works it out, sends the others the new release with its state, and
    once most have that on disk, all go over at the same event, or none does. One
    that is away follows when it is back. The others get the program itself
    from the one that leads, but put the files there too, for its next upgrade: the command
    refuses a program that isn't the same where it is given and where the leader is.
  - A copy that is started with another program than the copies run doesn't
    bring it in: it runs what they do, and says so, until `--upgrade`. (Only its
    pages, if they are all that differs, are its own.)
  - Of a server with groups ("Groups"), or several, give it once, beside any that has a copy ("Backups"). All groups are checked first, and if one can't go over, none
    does. Then each does, at its own event, those that one server leads one after
    another: a few seconds each, in which the server goes on, but for the pause. So for
    a while some groups run the new version, and others the old. If one fails
    then (most of its servers are away, say), the command says which, and can be given
    again. A server shows the new version's pages once all groups have gone over.
  Code: release/compare.ray (the rule, as a plan),
  `_r_upgrade` in
  compiler/ext/reactive.ray (`\0upgrade`, which carries it out),
  release/upgrade.ray, `switch_to` in release/record.ray, host/zig/live.zig
  (the server's part), cluster.zig (several copies), release/together.ray and host/zig/groups.zig (groups);
  tests: tests/upgrade_state.mjs (against replays), tests/upgrade.sh,
  tests/upgrade_grpc.sh, tests/copies.mjs, tests/groups_upgrade.mjs.
- Checking a release: whether a changed program can take the place of the
  last release is found by comparing the two definitions by definition, before
  it runs, so an upgrade doesn't fail halfway. `--mode` says what it has to
  meet:

      play         nothing ("Trying things out", below)
      releasable   it can go on from the state of the last release, whatever
                   is in it (the default)
      safe         and: what the last release could be given has the same
                   effect as before

  - It says no wherever it can't be sure:
    - a new field that has no value for old rows (`note: order_in.note`),
      or a kept one that may be None now: say what it is then,
      `(...) ?? value`;
    - a value that is worked out for the rows that are there and may fail
      (`fail()`, `x[i]`, a division by what may be 0, `int()` of text, `max()` of
      a list that may be empty): the same;
    - a kept field that has another type now (one more case is
      fine, one less isn't): give it another name, or keep the old one for a
      release and work the new one out from it;
    - another key of a relation that has kept fields, or whose members
      events made, or another field after `held`: a new relation, worked out
      from the old one;
    - other id fields of rows that were made from events: a new relation too;
    - an `on` that has to be asked again about the old rows, and reads a kept
      field of its own relation, or takes two rows that came in the same event;
    - a new field that adds up what events set;
    - a kept total of something in events and of something that is worked out
      again (`(account.balance ?? 0) + (order.fee ?? 0) - (payment.amount ?? 0)`,
      with other fees now): add up each in a field of its own, and a third from the two;
    - a relation that is a single value now, or the other way round, and an
      input that is defined now;
    - a kept value that has a block of fields now and had none, or the other
      way round;
    - a program that reads the clock when it starts.
  - No release is made of a program that is compiled with `--recursion`,
    the first one included: a function that calls itself may never end, and
    an upgrade works out values of the state. A server that starts so is
    refused at once, before there is any data (`--mode=play` runs it). One
    that runs a release made before this rule goes on with it, but can't
    upgrade.
  - A definition or input that is gone takes what it held with it. That is no
    error, as it may be meant: the upgrade says so, and the check warns
    (`warning: total is gone, with what it held, which the next upgrade drops`).
  - Where the type of a value isn't known when compiling, as for the fields of an
    input that only the program's use of them describes, the values that are
    there are looked at in the upgrade itself, which is refused if one doesn't fit.
  - The last release is in a small file beside the program, `shop.release`
    for shop.ray: its definitions, their types, its inputs and what it sends.
    It is written when a release begins. Commit it with the program: then
    each start, and `bin/raisin check --mode=releasable shop.ray`, on
    a laptop or in CI, says at once what the next upgrade would refuse, with its place.
    `raisin check --write_release` writes it for the program as it is.
    A program without one passes. The journal's own last release counts for more
    than the file, which may be from another server. If a changed example or
    trial isn't meant to follow on what was released, remove the file.
  - `safe` promises that a client who changes nothing sees no change, and that what is
    new is set off by a field, an enum value or an input that the last release
    couldn't be given. It is told by simplifying both programs as if nothing new ever
    came: `order_in.channel ?? "web"` is `"web"`, and with a new kind of order,

        shown: 0 if order.kind == .ICEBERG and cancel is not None else order.leaves

    is `order.leaves`, as no order's `kind` can be `.ICEBERG`. That is followed
    through functions, stored rows and `for`. What is left has to be the same, but
    for names of local variables. If so, it is safe for certain. If not, it says for which
    definition it can't tell: one that is written in another way may do the same.
  - What is new, for `safe`:
    - a field that the last release's .proto file didn't have. Whether
      someone sent it doesn't count: the last release never got to see it;
    - an enum value that it didn't have, if the last release refused every
      event with a value there that it didn't know (which it gets as
      `.UNRECOGNIZED(number)`). If it took such events, it is a change to treat
      them otherwise now, and not safe;
    - without a .proto file, a field that the last release neither read nor
      stored, as it does with all of an event that it keeps (`held`) or puts in a field.
      It has to be read with a `??`: an event without it would be refused;
    - an input that the last release didn't have.
  - New definitions may work on old events, if they can't fail, refuse an event or send
    something, and write no file. New fields may be seen where all of a row is
    shown: in `/api`, the change feed and `.print`ed rows. They may not be in what is
    sent by gRPC. The pages themselves (.html) aren't compared.
  Code: release/ (compare.ray; safe.ray, on what facts.ray can tell of a
  program's values; file.ray, which keeps PROGRAM.release), typecheck/definitions.ray (what
  a program defines, as data); tests: tests/safe.mjs (which
  changes are safe, and that those are, on random events),
  tests/upgrade_state.mjs, tests/play.sh.
- Trying things out: with `--mode=play` any program runs on any journal, also
  one that can't be released. It is given all events again.

      bin/raisin serve --addr=localhost:8081 --journal=shop.journal --mode=play new/shop.ray

  - On a real journal, a server's say, it plays on a copy, shop.journal.play,
    of all events that ever came. The real one isn't touched, and its server can go on
    running (at another address). The next `--mode=play` goes on with the copy; `--fresh`
    makes a new one. If `raisin serve` has no journal yet, it begins such a copy without
    data, and leaves the real name free.
  - Calls to other systems (`M_call`) aren't made on such a copy: they fail
    as if the other server couldn't be reached. `--calls` makes them.
  - A journal that was ever run so is marked, by a file FILE.mode beside it, and no
    release can be made from it. The same is true of one that began in
    play mode: begin the first release with a new journal.
  - It writes no `shop.release`, and isn't for several copies.
  Code: journal/copy.ray, and `uncalled` in host/zig/grpc.zig; test: tests/play.sh.
- In the REPL, an input giving reactive variables new
  values (`x : 5`, `x : f(2)`, or a struct block `x:` + `field: value`
  lines, sent as `x : struct(field = value, ...)`) is sent to the program
  as a line of standard input. (`x = 5` is an error, "cannot assign to
  reactive variable x".) Its values must be literals: one that isn't
  (`acked: True if ...`) is reported as such, with its place in what
  was typed ("sending as a reactive update to `x`, so only literals
  allowed, not `if execution_report.clordid` etc": `_wants_literal`,
  `_literals_only` in session/updates.ray).
  Replay keeps it in the session as an update and delivers it right after
  the inputs it followed (see sync points below), so later inputs see the
  new value. A failing update is not kept (with
  contagious None, the default here, an update doesn't fail on an error:
  the REPL shows the traceback, and the variables that couldn't be
  computed are echoed as None). Updates don't recompile
  anything: the program of a session with reactive variables
  (host/zig/repl.zig) stays alive at the end of its top level,
  waiting for input, and the REPL just sends it the line. (After a failed
  update that program is dropped, and the next input replays the session
  to get a new one.) Whenever a reactive variable
  computed from others is recomputed to a new value, the REPL prints it
  as `name = value` (e.g. `b = 12` after `a : 2`, with `b : a + 10`), from
  the program's change feed (a hidden marker after the definition says
  which: session/feed.ray); variables defined by literals
  change only when assigned, which isn't echoed. An expression typed at
  the prompt that reads reactive variables is `print(expr)`, evaluated
  once, where the session is (and not saved in `_`); any other statement
  that reads one is an error, as in a program.
- `.snapshot` in the REPL (terminal or browser) replaces the updates at the
  end of the session, back to the last input of code, with the state they
  leave (a snapshot, as above), so that a replay of the session doesn't
  run them again, and the browser's localStorage keeps the snapshot
  instead of them. The updates before an input of code stay: that input
  saw the state they left (`c : b * 2` read b then), which a later
  snapshot doesn't hold; a replay restores each snapshot at the sync point
  where those updates were. It is the state of the
  session's program as it is (which is run first, if none is alive); it
  takes the place of the updates, and of any snapshot before it
  there, and the REPL says so ("snapshot: 3 updates replaced by the state
  after them"). Its place in the session is shown by .history
  (`# <input 4> snapshot: the state after 3 updates`), and an input
  before it can no longer be edited. Code: `snapshot` in
  session/session.ray; test: tests/repl/snapshot.mjs (the state, and what
  later inputs print, the same with or without snapshots, before and
  after a restore from the journal).
- Code: compiler/ext/reactive.ray (hooks transform, imports, runtime,
  prelude; parser.ray parses `name : expr` as a "reactive" statement). Nearly all of it is Starlark:
  - At compile time, on the AST: the checks above, then a rewrite of the
    main module. The values live in a dict (module variable `%reactive`;
    `%` names can't be written in source); reads of x become
    `%reactive["x"]`; `x : e` becomes `%reactive["x"] = e` in place; each
    definition or observing statement that reads reactive variables also
    gets a function `%r.<n>` evaluating a copy of its expression, appended
    right after it to `%nodes` as (name or None, function, names read), so
    `%nodes` lists what has run so far, in source order. The last
    statement calls `%prelude._reactive_input(..., 0)`.
  - Sync points: each top-level statement after the first reactive
    definition is preceded by `_reactive_input(..., L)` (L: its line),
    which applies the input lines the host says are due before line L.
    bin/raisin has none due (all input comes after the top level); the
    REPL uses them to deliver each update after the code entered before
    it.
  - At run time: `_reactive_input` (Starlark, in the extension's RUNTIME
    string, added to the prelude) reads lines, parses their values (a
    small recursive-descent parser in Starlark, `_r_value`), gives them
    to constructors (`_r_construct`, recorded by `_r_ctor` at each
    definition in `%rstate["ctors"]`) and propagates changes over
    `%nodes`.
  - Wasm and host: primitives that only the prelude sees, among them:
    `_read_line(before)` (host import read_line, from the host's
    `readLine(before)`: bin/raisin reads stdin, the REPL serves the session's updates), `_eprint(s)` (stderr),
    and `_try(f)` (host import try_call, which calls f through the
    `reactive_call0` export inside a JS try/catch and prints the Starlark
    error's traceback, cut to the frames inside f).
  - A host can call the program instead of being asked for lines, which
    needs a thread that can wait: the last `_reactive_input` offers it a
    function (`_keep(f)`, host import keep, the `keep` option of
    host/wasmhost.mjs's runModule). A host that takes it finds the program
    done with its top level, and still there: each call applies the lines
    that `readLine` then gives, until it gives null. host/serve_web.mjs runs
    programs so in a browser (NOTES.md, "Serving in a browser");
    tests/called.mjs checks that they do the same both ways.
  - Such a host may want the feed's values and not their text ("The change
    feed"): `_told(v)` (host import told) gives it one, or says that text is
    wanted. Whether an update changed a value is asked without making its
    text either (`_same(a, b)`: is repr(a) == repr(b)?), so a long list costs
    what changed in it, if the rest are the same members as before.
  - Programs without reactive variables pay nothing: the imports,
    primitives and runtime are only added when the main file has one.
- Dialect: reactive variables work the same in starlark-go's default
  dialect (no rebinding top-level names, no while, no top-level if/for, no
  recursion) and with `--globalreassign` and/or `--recursion`. A reactive
  variable is never a module variable (its definitions become
  `%reactive["x"] = ...`), so defining one is not a top-level binding; the
  rewrite binds each of its own top-level names once and adds no
  top-level control flow, and the runtime (`_reactive_input` and the `_r_`
  helpers) is in the prelude, which is always compiled with every option
  on. The rule that nothing else binds the name holds in every mode; with a
  plain binding first (`x = 1` then `x : 2`, or a struct block) the error
  is "cannot define reactive variable x: x is already bound", at the
  definition. test.sh runs tests/extensions.sh in the default dialect and
  with `--globalreassign`.
- Not covered: dependency cycles (impossible as written, since a variable
  must be defined before it is read); reactive variables in loaded
  modules; a loop or
  comprehension cut short by an error in an update leaves its list or
  dict marked as being iterated (as test_catch does), so later mutations
  of it fail.
- Tests: tests/extensions/reactive_basic.ray (with .in input and .err
  expected stderr; modules/reactive_mod.ray), reactive_self.ray
  (self-reference), reactive_eof.ray, and
  reactive_err_*.ray (compile errors). tests/extensions.sh now feeds
  `<name>.in` as standard input, compares stderr with `<name>.err`, and
  treats a test starting with `# error: <text>` as a compile-error test.
  REPL updates: the end of tests/repl/session.in.

## Contagious None

    x = None
    x + 1          # None
    x.foo          # None
    x > 1          # None
    x == x         # None
    abs(x)         # None
    x or 1         # None: a None is not taken for False (a type error)
    [v for v in x] # None: nor for an empty list
    x ?? 1         # 1: the coalescing operator replaces a None
    x is None      # True: the test for None (x is not None: False)
    if x: ...      # error: if: the condition is None (a type error, too)
    for v in x: ...  # error: for: cannot iterate over None
    x == None      # compile error: an operation on None is always None
    x is 1         # compile error: only None may follow is
    None + 1       # compile error, likewise
    provenance(x)  # [("literal", "None", "prog.ray", 1, 5)]

Four things about None: an operation on it gives None instead of an
error; it is never coerced, to False or to an empty sequence (in an
expression that is None again, in an `if`, `while` or `for` statement an
error), and `??` is how a program replaces it (`is None` how it tests
for one); a None knows where it
comes from; and in a reactive program, every error becomes such a None
(see "Errors in a reactive program").

### Errors in a reactive program

Contagious None is on in every program with reactive variables, and they
need it: compiling one with `--starlarkcompat` is an error ("reactive
variables need contagious None"). Without contagious None a program is
plain Starlark. The rules below are for a reactive program.

A reactive program's code runs in two ways: on startup (the top level,
once), and in reaction to an event (a line of standard input, or, in
the REPL, an assignment to a reactive variable: an update). Each is a
transaction.

**Explicit and unhandled Nones.** A None is *explicit* if

- it is a literal `None` written in the definition itself (`x : None`,
  `view : None if closed else "open"`, a field `note: None`; also a
  field of a component's block, or an argument written in an instance,
  which is substituted into its block); not a None that
  reaches it another way: from a global (`NOTHING = None`, then `x :
  NOTHING`), a parameter, or what a function returns;
- or the definition (or the field of its struct block) allows it, by
  ending in `?? None` (`sale : prices.get(item) ?? None`), whatever it
  came from;
- or it is in a lone variable (or a field of its block) and comes from
  a relation with no member (`last : order.item`, `y : last + "!"`:
  waiting for input, by design);
- or it comes from a trigger that hasn't fired (`doubled : count * 2`
  with `count from(click): ...`), or didn't fire in this update.

Any other None is *unhandled*: one that came from an error, or that was
passed along (`{}.get(k)`, a function that returns None, a field of a
relation that reads an empty relation).

**The rules.**

1. Every Starlark error becomes a None, on startup and in reaction to
   an event.
2. A transaction fails if, when it ends, an unhandled None would remain
   in a reactive variable or a relation's member (a field, a nested
   block's field), in a global (on startup: globals are frozen after
   it), or given to `write_file`. (Not in the REPL's `_`, the last
   value, unless the None came from an error: `xs.append(3)` is fine
   at the prompt.)
3. So a None that lasts past its transaction is an explicit one.
4. A lone reactive variable may hold an explicit None; so may a field of
   a relation's member, but never the member itself (a relation has no
   member rather than a None one).

**An example.**

    def nth(xs, i):
        return xs[i]             # line 2

    n : 4
    items : [10, 20, 30, 40, 50]
    item : nth(items, n)         # line 6
    safe : nth(items, n) ?? 0

Sending `n : 9` on standard input (to `bin/raisin --changes`)
prints, on stderr,

    Traceback (most recent call last):
      prog.ray:6:11: in <toplevel>
      prog.ray:2:14: in nth
    Error: list index 9 out of range [-5:4]
      via function nth at prog.ray:2:5

and no change: `item` gets the error's None, which its definition
doesn't make explicit, so the update fails as a whole: every reactive
variable keeps its value (`n` is still 4), and `item_error` gets a member
that says why (see "Atomic updates" below). The program then waits for
the next line, and `n : 2` gives `%item = 30`. `safe` got the same
error, but `??` replaced its None: had `item` been defined as `nth(items,
n) ?? None`, the update would stand, with `%item = None`, and nothing
would be reported.

- What: every Starlark error: an index out of range,
  a key not in a dict, a wrong type, a missing field or method, a wrong
  number of arguments, a failed unpacking, a frozen value, `fail(...)`,
  too deep a recursion.
- What it becomes: the smallest thing around the error that can be
  given a value gets None, and the computation goes on from there, with
  the None contagious as ever:
  - an operator, an index, a slice, a field, a builtin call: that
    expression is None (`xs[i]` above);
  - anything else in a function (a statement: an unpacking, an
    assignment to a frozen list, `fail`, or a call alone on a line that
    fails: "Failed statements" below): the call of that function is
    None;
  - anything else in a definition: its value is None; in a relation's
    `on`: a None, which fails the update (`on` is True or False).
  - An error in a statement of the top level, such as `if` or `for` on a
    None, has no value to become: it fails the transaction as an error, with
    its traceback.
- When it is reported: only when its None is rejected, at the end of
  the transaction, with the same traceback as if it had ended the
  program (where the error happened). An error whose None is replaced
  (`??`), dropped (`print`'s argument, a value assigned in a function
  and not used), or allowed (`?? None`) isn't reported at
  all. The runtime's host keeps each error's traceback until the
  transaction ends (`caught` and `report_error` in host/wasmhost.mjs).
- In a REPL session without reactive variables, an error is caught too
  while an input runs, and `(1 // 0) ?? 5` is 5, as its type says. One that
  nothing replaced ends the input, with its traceback: `1 // 0`, `y =
  xs[9]`. (compiler/ext/none.ray, `_mark_caught`; tests/repl/fails.in.)
- **Failed statements.** A None from an error isn't dropped by a
  statement that is only an expression: the statement fails with that
  error. So a check can be a call alone on its line, as in Starlark:

      def check(n):
          if n > 100: fail("too big")

      def price(n):
          check(n)             # price(500) stops here
          return n

      p : price(request.qty)   # a qty of 500 is refused, with "too big"

  `check(500)` is None, with the error; so then is `price(500)`, with the
  same error (its traceback is the first one's: `check`, called by
  `price`), and so on up to the definition, or to a `??`.
  - Only a None that came from an error (its provenance starts with an
    `"error"`) counts. Any other is dropped: a function that returns
    nothing, `xs.append(3)`, `d.get(k)`.
  - A builtin's call counts as a def's does: `xs.pop(9)`, `xs.remove(v)`
    of a v not in xs, `LOG.append(x)` in an update, LOG being a frozen global.
  - So does an expression around the call that is that None
    (`n > 5 and check(n)`), and each element of a list, a tuple or a list
    comprehension that is a statement (`[check(x) for x in xs]`).
  - `check(n) ?? None` as a statement goes on after a failure, and so
    does `ok = check(n)`, whose value is used, or not, later.
  - A call of `print` never fails so, whatever it is given.
  - At the top level, on startup, there is no call to become None: the
    program ends there, as for a failed `if`, with the error's traceback
    and exit status 1. (The type checker finds most of these first: what
    `x if c else None` tests can't be None.)
  - In a program that isn't reactive an error ends the program anyway,
    but for one about a None (above), whose None a statement drops.
  - The error leaves the function by the `throw` that any error in it
    does: a `for` loop it cuts short is as after any other (below).

  Code: compiler/ext/none.ray (`_mark_dropped`, `rt_none_pass`);
  typecheck/infer.ray (`_dropped`: such a def may give None, so its result
  is `T | None`). Tests: tests/extensions/reactive_statement_fails.ray,
  reactive_statement_startup.ray, tests/types/reactive_statement_fails.ray.
- `print` is for diagnostics: it prints what it is given, a None as
  `None`, and never fails a transaction or undoes one. A file written
  with `write_file` is an effect: it is written only once the
  transaction succeeds (the host holds it till then), dropped if it
  fails, and an unhandled None given to `write_file` fails it
  (`_r_write_file`, in the main module). If it can't be written then,
  see "Files that can't be written" below.
- Startup: the top level runs as written, with every error turned into a
  None (rule 1). At its end, an unhandled None in a reactive variable
  (`sale : struct(n = 1) if phase == "POS" else sale` before a sale: it
  reads its own previous value, and there is none), in a global the
  main module assigns at top level (one whose assignment doesn't say
  `?? None`; a literal None written in a top-level statement that
  assigns or changes it, `g = ...`, `g[k] = ...`, `g.append(...)`, is
  explicit, as in a definition), or given to `write_file` makes startup
  fail: each is
  reported (`prog.ray:8: startup failed: sale would be None: it reads
  its own previous value, and there is none on startup`; an error's
  traceback), with the way its None went (see "The way a None went"
  below), what was printed stays printed, the files written are
  dropped, and the program ends with exit status 1. In the REPL, the
  input is refused. Code: reactive.ray (`_r_start`, `_r_init`,
  `_r_globals`, `_r_startup`); tests:
  tests/extensions/reactive_startup_fail.ray, reactive_explicit.ray.
- Atomic updates: an update (a line of standard input, or a
  redefinition with `--globalreassign`) applies as a whole or not at all.
  If a variable gets an unhandled None, or a field of its struct block
  does (a nested block's too), the update fails, and is undone:
  every reactive variable gets back the value it had before the line,
  the line included (an input that leads to such a None is rejected),
  and the files written are dropped. The variable's relation of errors,
  `<name>_error`, then gets a member for that None, in an update for all
  the errors (which recomputes what reads them); see "Errors" under relations:
  every reactive variable has one. So a variable never holds an
  unhandled None, and what reads it can count on that (the type checker
  does: "Fallible operations" under "Static types"). (If the update of
  the errors fails as well, it is reported on stderr and nothing more is
  done.) An update in which every None is explicit stands, whatever
  errors made them.
  - What else the update changes is computed all the same before it is
    undone, so that its errors are found too: a price and an address that
    are both wrong are both reported, whichever variables check them. But
    what reads a variable that failed is left out, and so is what reads
    that: whether it would fail by itself isn't known, so mending the
    errors can bring another. (So in `a : T[n]`, `b : T[n]`, `c : a + 1`,
    a bad n gives a and b an error, and c none.) A relation's members are
    computed each, whatever the others do. Of a line that gives several
    variables values, each value is checked. A failed update takes as long
    as one that succeeds, and definitions that `print` do so after an error, too.
  - The change feed has what an update changed once it has succeeded;
    one that fails changes nothing (the error update gives the relations
    of errors their members, which the feed has).
  - `x ?? None` is x itself, its None and where it comes from included:
    it only says that x may be None.
  - A relation that must wait for another (no shipment until there is a
    fill) does so by deleting its member until then (`del: (fill.qty ??
    0) <= 0`), which adds no member, rather than with a None, which
    would reject what triggers it.

  Code: ext/reactive.ray (`_r_transact`, `_r_bad`, `_r_reject`,
  `_r_explicit`, `_r_init`, `_nullable`), ext/none.ray (`??`). Tests:
  tests/extensions/none_reactive.ray, none_reactive_errors.ray,
  reactive_errors_all.ray, none_reactive_relation.ray, reactive_relation_keyed.ray,
  reactive_explicit.ray.
- The original error, for the programmer, in two places:
  - on stderr, when its None is rejected (above);
  - in the None: its trace starts with the entry
    `("error", message, file, line, col)`: the error's message, and the
    file, line and column of the innermost frame of that traceback, i.e.
    where it happened. So the provenance of the None `item` got above is
    `[("error", "list index 9 out of range [-5:4]", "prog.ray", 2, 14),
    ("function", "nth", "prog.ray", 2, 5), ("reactive", "item",
    "prog.ray", 6, 8)]`: what went wrong and where, then how the None got
    here. A program can act on it, where the None is allowed:

        got : nth(items, n) ?? None
        cause : [e for e in provenance(got) if e[0] == "error"]
        why : ("nth failed: " + cause[0][1]) if cause else ""

- What can still stop it: a startup that fails; an internal error (a
  Wasm trap, such as the engine's own stack overflowing: exit status 3);
  the end of standard input, which is how it ends normally. A line of
  input that isn't valid (syntax, an unknown variable) is reported and
  ignored, as before.
- Left as it was by an error: output already printed; changes already
  made to mutable reactive values (a list appended to before the error);
  and a `for` loop cut short by an error leaves the list or dict it was
  over marked as being iterated, so later changes to that value fail
  (and give None).
- Not covered yet: the globals of loaded modules (an error while one
  runs, on startup, becomes a None too, but a None left in its globals
  isn't checked), and `write_file` called from a loaded module (it isn't
  held, nor checked for a None).

### Files that can't be written

The files that an update writes are written once it has succeeded, all of
them or none: if one can't be (no such directory, no permission, a full
disk), the others are left as they were, or not made. The update stands,
and the program goes on. That is said on standard error,

    <stdin>:3: files not written: cannot write out/b.txt: ENOENT: no such file or directory

and, if the program has a source named `write_failed`, that gets a value,
in an event of its own after the update's (and those of the elements of
its lists: "Several from one"):

    a problem:
        id id: write_failed.id
        id write_failed_id: write_failed.id
        files: write_failed.paths       # all the files the update wrote, none of them written
        why: write_failed.message       # "cannot write out/b.txt: ..."

(or a lone one, `write_failed : struct(paths = [""], message = "")`).

- Why the update isn't undone: its state would then depend on what the
  disk did, which isn't an input, and a journal's replay, on another day,
  could give another state. As an event, the failure is an input: the
  host gives it as a line of standard input (`write_failed : struct(message
  = ..., paths = [...])`), which `--journal` records like any other.
- A replay writes the files again. One that can't be written then is said
  on standard error only: the journal has the events of the run it
  recorded. (Except for the journal's last line: a crash may have come
  between it and its event, so its failure does give one.)
- An update made by a `write_failed` event that can't write its files
  gives no other event (standard error says it), so a program that logs
  its failures to a full disk ends.
- `transaction` gets no value for a `write_failed` event: it goes on
  saying what the event before did (bin/raisin serve shows it as the
  answer to a POST).
- On startup, a file that can't be written makes startup fail (exit
  status 1), and none is written. In the REPL, the input is refused.
- In a program that isn't reactive, `write_file` is done at once, and
  fails as any builtin does: `write_file: cannot write out/b.txt: ...`.

How all or none: each file is first written beside its target, as
`.raisin-<...>.tmp`, and then all are renamed; if a rename fails, those done
are undone. What that doesn't cover:

- a crash or a power cut between two renames leaves the first files new
  and the others old (each of them whole), and maybe temporary files; with
  `--journal`, the replay writes them all again;
- another process may read the files between two renames;
- a file with other names (hard links) or another owner, or in a directory
  that can't be written, is written in place, so a crash can cut it short
  (a failure is undone, if the file can be read);
- a pipe or a device (`/dev/stdout`) is written last, and can't be undone;
- in a browser, and with a host's own `writeFile`, files are written one by
  one: those before one that fails stay written, and the message says so.

Code: `writeAll` in host/zig/files.zig (and its test), `_r_unwritten` in
ext/reactive.ray. Tests: tests/write_failed.sh, write_failed.ray.

### Transactions

`transaction` is a reactive variable that the program doesn't define:
raisin gives it a value after each event (a line of standard input, an
assignment in the REPL, an alarm's time), once the event's updates are
done (those of the elements of its lists too: "Several from one"), whether
they stood or failed:

    struct(event = 3, event_name = "count", errors = [])

- `event`: the value the event gave (for a struct given to a relation,
  with the key it was given: `struct(id = 4, qty = 3)`);
- `event_name`: the variable it gave it to (of a line that gives several
  their values, `a : 1; b : 2`, which is one event, the last one: here
  `b`);
- `errors`: the unhandled Nones that made the event's update fail, in
  order; `[]` if the event succeeded. There is one for each field that
  would have been None, of each member, of every variable that failed by
  itself; what reads a variable that failed isn't computed, and has none
  ("Atomic updates"). Each is what the
  member of the variable's relation of errors, `x_error`, says, but with
  the variable as a field of its own, so that all have the same fields:

      struct(variable = "order", variable_id = 2, trigger = "request", field = "cost", value = None)

  `variable_id` is the key of the member that wasn't applied (`x_error`'s
  `x_id`; None for a lone variable), and `provenance(e.value)` says why it
  would have been None (its first entry: where the None started, with the
  message if that was an error). There is no `id`: the key of the member in
  `x_error` is that relation's own. A None given to `write_file`, for which
  no relation of errors gets a member, is there too, with the variable
  whose definition gave it and `field = "write_file"`.
  Ask whether an event failed with `len(transaction.errors) > 0`:
  `transaction.errors != []` is a type error, since the entries hold Nones.

It is None until the first event (it hasn't fired), so what reads it
tests that first (`transaction is not None and ...`, or a trigger:
`from(transaction)`, which fires after every event, even one that failed).
Its type is `struct[event: Data, event_name: str, errors:
list[struct[variable: str, variable_id: Data | None, trigger: str, field:
str, value: None]]] | None`. A program that reads it nowhere doesn't have
it (nothing is done for it); one that defines `transaction` itself has its
own, an ordinary variable. Standard input can't give it a value ("transaction is given
its value after each event, by raisin: it can't be given one"). Giving
`transaction` its value is an update of its own, after the event's:
what reads it is recomputed then; if that update
fails, `transaction_error` gets a member, and `transaction` keeps its
value. So an event that fails can still have an answer, made from its
`transaction`, though the event itself was undone:

    an order:
        id id: request.id
        qty: request.qty
        cost: COSTS.get(request.qty)       # None for a qty without a cost: the update fails

    failed from(transaction) and len(transaction.errors) > 0:
        refused_id: transaction.event.id ?? 0   # (an event that wasn't a struct with a key: 0)
        what: transaction.event_name
        why: ", ".join(["%s.%s" % (e.variable, e.field) for e in transaction.errors])
    a refused:
        id id: failed.refused_id
        what: failed.what
        why: failed.why

After `request : struct(qty = 0)`, order has no new member, order_error
has one, and refused gets `struct(id = 2, what = "request", why =
"order.cost")`. (A failed request's key is free again: the next request
gets it. bin/raisin serve's gRPC requests are given keys of their own,
"gRPC", for that reason.)

bin/raisin serve gives each page the transaction of the POST it answers
("Serving reactive programs"), and gRPC can answer a request whose update
failed with a response made from `transaction` ("gRPC").

Code: ext/reactive.ray (`_r_event`, `_r_transaction`, `_r_transact`,
`_reactive_update`), typecheck/infer.ray (`_implicit_transaction`). Tests:
tests/extensions/reactive_transaction.ray, reactive_transaction_write.ray,
tests/types/reactive_transaction.ray, reactive_transaction_errors.ray.

### The rest

- Activation: on in every program, but one compiled with
  `--starlarkcompat` (compiler/main.ray, bin/raisin and its REPL,
  `raisin serve`, `raisin check`; the "Starlark compatibility"
  checkbox in the browser REPL), which also allows expression statements
  with no effect (above) and can't have reactive variables. There is no
  other switch (`--contagiousnone`, which turned it on in a program
  without reactive variables when that was off by default, is gone). It
  applies to the whole program: the main file and the modules it loads.
  Off, None is starlark-go's and `provenance` is undefined.
- Contagion: the result of an operation with a None operand is that None
  (the first one, left to right; the operands are all evaluated, and the
  operation itself isn't done). No operation on None stops the program.
  - Operations: the binary operators (arithmetic, `%`, bitwise,
    comparisons; `%`, but for the values that `%s` and `%r` show), the
    unary ones (`-`, `+`, `~`, `not`), `v in x` and `v not in x` (x),
    `x.name`, `x[i]` (x, and i but for a dict), `x[i:j:k]` (x), a call
    `x(...)` or `x.method(...)` of None, `f(*x)` and `f(**x)`, and a call
    of a builtin function or method with a None argument: `abs(x)`,
    `len(x)`, `bool(x)`, `",".join(x)` are all None, and the builtin
    isn't called (but see the arguments that take a None, below).
  - `==` and `!=` are operations like the others: `x == x`, `x == y`
    and `x != 1` are None when x is. There is no exception for `None`
    written out: see the next point.
  - None written out as an operand is a compile error. Such an operation
    would be None wherever it runs, whatever the program does, so it is a
    mistake, most often a test for None that can't work: `print(x ==
    None)` on line 3 fails with `prog.ray:3:12: == None: an operation on
    None is always None (contagious None)` (the position is the
    `None`'s). All of the
    operations above are checked: `None + 1`, `x != None`, `x in None`,
    `-None`, `not None`, `None.foo`, `None[0]`,
    `None()`, `None.upper()`, `f(*None)`, `f(**None)`, a builtin function
    or method given a `None` it doesn't just store nor take as Starlark
    does (`len(None)`, `",".join(None)`), and the statements below: `for v
    in None` (a comprehension's too), `a, b = None`, `y += None`,
    `None[i] = v`; and the tests of a None's truth: `None or 1`, `None
    and 1`, `a if None else b`, a comprehension's `if None`, and the
    statements `if None:` and `while None:` (these two and `for v in
    None:` would fail rather than be None: "it is always an error"). Only
    the literal is checked, and only as a direct
    operand: a variable that holds None (`x == x`), and a None inside
    something (`[None][0] + 1`, `x == [None]`) are computed, to None, as
    ever. None written anywhere else is fine: `x = None`, `return None`,
    `[None]`, `{k: None}`, a default `v = None`, `f(None)` for a def,
    `x or None`, `a if c else None`, `None ?? 1`, `x is None`, the
    arguments a builtin only stores (`l.append(None)`, `d.get(k, None)`),
    what is looked up (`d[None]`, `None in l`) and an option for which
    Starlark takes a None (`x[None:2]`, `s.split(None, 1)`).
  - No coercion: a None is never taken for False, nor for an empty
    sequence. Where an expression tests a value's truth or iterates over
    it, and it is None, the expression is that None:
    - `x or y` and `x and y` are x when x is None (y isn't evaluated);
      `a if x else b` is x when x is None (neither a nor b is
      evaluated). `0 or x` and `a if c else x` just give x, as ever.
    - `any` is a chain of `or` and `all` one of `and`: `any([1, x])` is
      True, `any([x, 1])` and `any([0, x])` are None (lib/prelude.ray).
    - A comprehension whose iterable is None is that None, as `list(x)`
      is: `[v for v in x]`, `{k: 1 for k in x}`. So is one that meets a
      None further in, in the iterable of an inner `for` or in an `if`
      condition (`[y for x in xs for y in x]` with a None among xs, `[v
      for v in vs if v > limit]` with limit None): the first one met.
      The comprehension isn't cut short for it: the loops run to their
      end (a None iterable as an empty one, a None condition as false),
      and then the result is the None instead of the list.

    In a statement there is no value to be None, so it is an error:
    `if x:` and `while x:` fail with `if: the condition is None` (`while:
    ...`) when the condition is None, which every condition computed from
    a None is (`if x > 1:`, `if not x:`), and `for v in x:` fails with
    `for: cannot iterate over None`. They are errors like any other: with
    a traceback, ending the program, or, during a reactive program's
    updates, becoming a None that carries the error (above).

    In a call in the left operand of `??` they end nothing but the
    functions called there: `size(x) ?? 0` is 0 for a `size` that loops
    over x, and `(size(x) + 1) ?? 0` too. The failure goes through each
    function (and builtin, as in `sorted(l, key = f)`) up to that call,
    which is None. What they changed before that stays changed. Code:
    `_stop`, `_mark_stops`, `rt_none_stop` and `rt_none_caught` in
    ext/none.ray; test: tests/extensions/none_basic.ray (`stops`).
  - `??` replaces a None: `x ?? y` is y if x is None, else x (see "The
    coalescing operator" below). So `x ?? default`, `if x ?? False:`,
    `for v in x ?? []:`, `[v for v in x] ?? []`, `(a.b.c + 1) ?? 0`.
  - Telling a None, then: `x is None` and `x is not None` (below), `x ??
    default` for a value, or `type(x) == "NoneType"`, which Starlark allows
    too. `provenance(x)` says where a None comes from.
  - `x is None` is True if x is None, else False, and `x is not None` the
    opposite: a test, not an operation, so it is a bool even when x is
    None (`(x + 1) is None` is True when x is None), in every program,
    with contagious None or without. Only `None` or `not None` may follow
    `is`: `x is 1`, `x is y`, `x is (None)` and `x is None + 1` don't
    compile ("is must be followed by None or not None"), so `is` never
    compares identities, and a None held in a variable can't be compared
    with (`x == missing` is None when missing is). `is` and `is not` are
    comparisons: they bind as `==` does and don't chain (`x is None ==
    True` is an error). An unfired trigger, a relation with no member for
    the update, and in a self-referencing definition the variable with no
    previous value (the identity) are None to it, as to `??`: `log: [] if
    log is None else log + [x]`. The type checker narrows on it, as on `x ==
    None` without contagious None: `if v is not None: return v + 1` takes
    v as an int there (and an unannotated v as `int | None`). Code:
    parser.ray (`parse_binop_expr`), ext/none.ray (`_is_test`),
    ext/reactive.ray (`_r_is_none`), typecheck/infer.ray; tests:
    tests/extensions/none_is*.ray, none_err_is_*.ray,
    reactive_is_none.ray, tests/types/is_none.ray.
  - Storing, printing or passing a None is no operation: `[x]`, `{k: x}`,
    `y = x`, and calling a def (or lambda) with it: the function runs,
    and what its body does with the None follows these rules. The same
    for the arguments a builtin only stores, prints or gives back:
    `print(x)` prints None, `l.append(x)`, `l.insert(i, x)`, `s.add(x)`,
    `d.get(k, x)`, `d.setdefault(k, x)`, `d.pop(k, x)`,
    `getattr(o, name, x)`, `struct(a = x)`, `dict(a = x)`,
    `d.update(a = x)`, `fail(x)` (which fails, as asked) and
    `provenance(x)` (`TOLERANT` in none.ray). So do those that Starlark
    takes a None for: the builtin is called with it, and does what
    Starlark does: `str(x)` and `repr(x)` are `"None"`, `type(x)`
    `"NoneType"`, `dir(x)` `[]`, `hasattr(x, n)` False, `getattr(x, n,
    d)` d; `s.split(x)` and `s.rsplit(x)` split at whitespace; a string
    method's start and end (`find`, `rfind`, `index`, `rindex`, `count`,
    `startswith`, `endswith`; a list's `index`) and the bounds and step of
    a slice are as if not given; `.format` shows it, as `%s` and `%r` do
    (also `TOLERANT`; the type checker's `NONE_OK`). Through a value
    (`f = abs; f(x)`, `m = l.append; m(x)`) it is the same, decided when
    the call happens: a builtin isn't called, a def is.
  - Looking a None up is no operation: as a key or an element it is
    found as any other value is, and there it equals every other None,
    also inside a tuple: `d[x]`, `d.get(x)`, `d.setdefault(x, v)`,
    `d.pop(x)`, `x in d`, `x in l`, `l.index(x)`, `l.remove(x)`,
    `s.remove(x)`, `s.discard(x)` (`LOOKUP` in none.ray). If it isn't
    there, it is missing as any other value would be. In `l[x]`, for a
    list, x is a position, so that is None, and so is `"a" in x`.
  - Other statements: `a, b = x` gives each target that None, and `y += x`
    makes y None. One that changes a value needs it, and fails as `if x:`
    does: `x[i] = v`, `x.name = v`, `x.append(v)` and `l.extend(x)` when x
    is None, and `l[x] = v` (but `d[x] = v` stores under the key None, in a
    dict).
- Comparisons look inside: a comparison written in the program (`==`,
  `!=`, `<`, `<=`, `>`, `>=`) that meets a None among
  the elements of its operands, at any depth, is that None, exactly as if
  the None were an operand: `[x] == [None]`, `[x] == [y]`,
  `(1, x) != (1, 2)` and `{"a": [x]} == {"a": [1]}` are
  all None when x is. So Nones are never equal to anything in a
  comparison, however they are wrapped (`x in l` looks x up, above). A
  comparison that ends before reaching the None is as ever (`[1, x] ==
  [2, x]` is False). (The runtime's rt_eq_d and rt_lt_d throw the None
  they meet while the global `none_strict` is set, which it is only
  around such a comparison; the comparison's `try` catches it.)
- None further in: a None inside a container handed to a builtin or an
  operator doesn't stop the program either, in any program with
  contagious None, startup included. `sorted([1, None])`,
  `max(l)`, `",".join(["a", None])`, `"%d" % (None,)`, `[None] < [1]`,
  `abs(*[None])`, also through a value (`f = sorted; f(l)`): what would
  fail because of the None gives None instead (false, in a condition),
  silently; the None carries the error it replaced (`"error"`, below).
  The builtin does run, up to the failure: a callback (`key = f`) may
  have been called, and a list it was changing may be half changed.
- Provenance: `provenance(v)` returns what a None passed through, oldest
  first, as a list of tuples `(kind, id, file, line, col)`; `[]` for
  anything that isn't None. The column counts from 1 (0 where it isn't
  known: a None the runtime makes with no place of its own); for an
  expression it is where the expression starts, as in tracebacks for an
  error (where they point at an operator: `a // b`, at `//`). The kinds:
  - `"literal"`, id `"None"`: where it was written (`<stdin>`, the
    input line and the column, on a reactive program's standard input);
  - `"function"`, id the function's name (`"lambda"` for a lambda): the
    line of the `return` it left by; for a function that returns nothing,
    which is where a None starts, the line of the bare `return`, or of the
    `def` if it ran off the end;
  - `"builtin"`, id the builtin function's or method's name: the line of
    the call that returned it (`d.get(k)` with no such key, `l.append(1)`,
    or a None that was stored and is given back);
  - `"error"`, id the error's message: an error that was turned into
    this None, with the file and line where it happened (the innermost
    frame of its traceback). It is the first entry of the trace: the
    None starts there. See "Errors in a reactive program" above, and
    "None further in";
  - `"op"`, id the operation: one that the None made None, contagion
    (`x + 1`), where the operation is, as tracebacks point: a binary or
    unary operator (`"+"`, `"not"`), at it; a field (`".qty"`), at its
    `.`; an index or slice (`"[]"`, `"[:]"`), at its `[`; `"and"`,
    `"or"`; a conditional (`"if-else"`), at its `if`; a comprehension
    over None or with a None condition (`"comprehension"`); a builtin
    not called because an argument is None (`"len()"`), a method of
    None (`".upper()"`) and a call of None (`"call"`), at the `(`; an
    augmented assignment (`"+="`). Added only where a None comes out, so
    other values pay nothing (ext/none.ray: `_spread`, `_passed`);
  - `"relation"`, id a relation: read in a definition while it had no
    member for the update (it was empty, or no member matched the key;
    see "No member" under relations), where the read is (`replace` in
    `replace.acked`);
  - `"reactive"`, id the reactive variable: the line of its definition,
    each time it is computed to None; for a field of a struct block,
    `"order.cost"` and where the field's value starts; and file
    `<stdin>` with the input line and the value's column, when it is
    assigned there.

  For example, with `return x * 2` in `double` on line 6, `price :
  prices.get(item)` on line 13 and `total : double(price) * qty` on line
  14, `provenance(total)` is `[("builtin", "get", "prog.ray", 13, 9),
  ("reactive", "price", "prog.ray", 13, 9), ("op", "*", "prog.ray", 6,
  14), ("function", "double", "prog.ray", 6, 5), ("op", "*",
  "prog.ray", 14, 23), ("reactive", "total", "prog.ray", 14, 9)]`.
  Each entry is listed once, where the None first passed:
  a None going round a loop, or a reactive variable recomputed from
  itself, doesn't grow. A None from elsewhere (inside the prelude, say a
  missing optional result) has an empty trace until it passes through
  something.
- With reactive variables: a None doesn't fail an update, and nor does
  an error (above); the None flows
  through the definitions that read it.
  On standard input a value is a literal (no expressions), so `qty :
  None` gives qty a None (provenance: `("literal", "None", "<stdin>",
  line, col)`), which fails the update unless qty's definition allows it, and
  `qty : None + 1` is a bad line.
  A variable recomputed to a None that came another way than the one it
  held counts as changed, so what reads it is recomputed and holds the
  current trace. In a self-referencing definition (`total : total + n`)
  None wins over the identity.
- Code: compiler/ext/none.ray.
  - transform decides whether it is on, then marks the ASTs of the
    user's modules: return values and lambda bodies (they pass through
    the function), an added `return` at the end of each def, the values
    reactive.ray notes as a variable's (`defines`), loops' iterables
    and the conditions of `if`, `while` and comprehensions (`%iter`,
    `%must`).
  - The hooks expr, cond, assign and stmt (new hook points, called for
    every expression, condition, assignment and statement) put the test
    in front of each operation: the operands are evaluated into Wasm
    locals and tested with `ref.test`, and codegen compiles the operation
    itself from a copy of the node whose operands read those locals. So
    the core's code, errors and positions are unchanged, and a program
    whose values are never None prints exactly what it does without the
    extension. The prelude is compiled as ever, so builtins written in
    Starlark keep their meaning; the tests are in the callers.
  - No coercion: the expr hook compiles `and`, `or` and `if`-`else` with
    a test of the first operand (the condition) in front, as for any
    operation. A marked condition is compiled as a value by the cond hook
    and a marked iterable by the expr hook, which then fail (`rt_fail`,
    at the condition or iterable) in a statement, or, in a comprehension,
    store the None in a local of that comprehension, null when it starts,
    which replaces the result at the end if it isn't null. (Leaving the
    loops at once would skip the bookkeeping that ends an iteration over
    a list; so they run on.) The failures' messages don't mention
    `NoneType`, so outside updates they aren't caught (below).
  - The same hooks report None written out as an operand (`_block`, at
    each place a test would go in front of the operand), so the check is
    exactly as wide as the contagion; `_r_none_ops` in reactive.ray does
    it for a line of standard input, when the line is parsed.
  - A None is a `$NoneType {via, prev}` struct: `via` the entry it last
    passed through, `prev` the None it was before. The plain None, the
    only one when the extension is off, has neither; so the core's "is
    None" is a type test now rather than `ref.eq` with the global, and
    all Nones are equal to each other in the prelude and inside
    containers. `rt_none_via(v, entry)` makes the new None; entries and
    the Nones that start at a place are created once, in globals.
  - Catching: each operation (operators, index, slice, field), builtin
    call, call of a def and call through a value in the user's modules
    runs in a Wasm `try` (`_protect`), with the global `catch_depth`
    raised. While it is, `rt_fail_ex`, where every runtime error ends
    up, doesn't end the program if the message mentions `NoneType` (as
    every error about a None does; but not the program's own `fail()`,
    whatever it says: `rt_fail_args` passes bit 2 of `plain`;
    tests/extensions/none_fail_message.ray) or if the global `catch_all`
    is set:
    it asks the host for the place (host import `caught`, which maps the
    stack to source positions as for a traceback, and prints the
    traceback if `catch_all`), and throws `("error", message, file,
    line)` (exception tag `$caught`). The `catch` makes the None from
    it, and puts back the call depth and the iteration counts of the
    arguments (a builtin cut out of a loop over a list would leave it
    unchangeable). `catch_all` is set by `rt_none_try` (the prelude's
    `_n_try`), which the reactive runtime uses to evaluate each input
    expression and definition of an update, and which is the
    outermost `try`: what no inner one caught makes that whole
    evaluation None. Outside a `try`, and for other messages when
    `catch_all` isn't set, errors and their tracebacks are as ever. The
    encoder (lib/wasm.ray) gained tags, `throw` and `try_table`
    (lib/dsl.ray's `try_`): the standard's instructions, not the older
    `try`/`catch`, which Wasmtime, say, refuses. Node has them since
    22.19 and 24.15.
  - Calls through values ask `rt_none_skip` whether the callee is a
    builtin given a None it doesn't just store. The reactive runtime's
    runtime calls the prelude's `_n_none`, `_n_skip`, `_n_tag`,
    `_n_changed`, `_n_try` and `_n_try_at`, which do nothing when the
    extension is off.
- Not covered:
  - The compile error for a builtin method's `None` argument needs the
    method to be sure: in a program with structs, `s.strip(None)` is
    reported only when `s` is written as a string, list, tuple or dict
    (a struct may have a field `split` holding a def, which takes None
    as any argument). A call through a value (`f = abs; f(None)`) is
    never reported: what `f` is is known when it is called.
  - Nones are equal to each other only where the program doesn't
    compare: as dict keys and set elements (a dict has one key None;
    reading it, `d[x]`, is an operation on None, so None all the same,
    but `d.get(x)` finds it, as in Starlark), and inside builtins (`[x].count(None)` is a
    call with a None argument, so None, but `sorted` and the like treat
    two Nones as equal).
  - Outside updates, errors that aren't None's doing are errors still,
    also when a None is around: `sorted([1, "a", None])` may fail on
    `int < string`, and `[1, 2].index(x)` with x None is "value not in
    list".
  - An error for a None condition or iterable replaces the None: the
    None that the failing call becomes during an update carries the
    error (`if: the condition is None`, and where), not the trace of the
    None that was tested.
  - A slice bound that is None, which starlark-go reads as "not given"
    (`x[i:None]`), is an operation here: the result is None.
  - A builtin's result gets a `"builtin"` entry only when it is called by
    name (`d.get(k)`, `len(x)`), not through a value.
  - The type checker (below) knows nothing of it.
  - Programs compiled without it pay one thing: None is tested by type.
    With it, each operation tests its operands, and a function's None
    result allocates a small struct the first time it leaves by a given
    `return`.
- Tests: tests/extensions/none_basic.ray (contagion),
  none_provenance.ray (+ modules/none_mod.ray), none_reactive.ray
  (the default, with reactive variables and standard input),
  none_nested.ray (None inside containers), none_reactive_errors.ray
  (errors during updates, with their tracebacks in the .err file),
  none_reactive_off.ray (`--starlarkcompat`), none_err_provenance.ray,
  none_err_literal_*.ray (None written out as an operand: the compile
  errors), coalesce.ray (`??` without contagious None);
  a test with a line `# option:starlarkcompat` is compiled with it.

## Names written as strings

    @"report.txt": "..."       # a reactive variable whose name has a dot
    s = struct(@"a-b" = 1)      # a field with a dash
    @"match" = 2                # a word that the grammar uses

As in Zig, `@` and a string literal is a name: the string's value, with
its escapes. So a name can have a dot, a dash, a space or any other
character in it, or be a keyword. `@"order"` is the same name as `order`.

- A name can't be empty (`@""` is an error).
- What prints a name as source writes it as `@"…"` when it isn't letters,
  digits and `_` (or, where the grammar reads it, is a keyword): the change
  feed (`%@"rate.txt" = 2`, and its `_error` relation `%@"rate.txt_error"`),
  a struct's repr (`struct(@"a-b" = 1)`), and the type checker's `.ray_it`
  files. Standard input and `unrepr()` read it back. In a type, a field
  that isn't a plain name is written as a string already (`struct["a-b":
  int]`).
- It is there in every program, as `??` is.
- Not yet: field names in HTML templates (`$for="…"`), names given to
  `load()`, and messages of the type checker that name a variable (they
  write it as it is). A gRPC message's fields can only be plain names.
- Code: `scan_string`'s `as_name` in compiler/lexer.ray (a token `"name"`);
  `_r_tokens` and `_r_name` in compiler/ext/reactive.ray (standard input,
  the change feed); `_ur_field` in lib/prelude.ray (`unrepr`);
  `rt_plain_name` in lib/runtime.ray (a struct's repr); `source_name` in
  typecheck/types.ray.
- Tests: tests/extensions/string_names*.ray.

## The coalescing operator `??`

    x ?? y         # y if x is None, else x

- `x ?? y` evaluates x; if it is None, the result is y, which is
  evaluated only then; else it is x, whatever x is (`0 ?? 1` is 0, `""
  ?? "a"` is `""`: only None is replaced, unlike `x or y`).
- It binds less tightly than every other binary operator, `or` included,
  and more tightly than `if`-`else` and `lambda`; it groups from the
  left. So `a.b ?? c + 1` is `a.b ?? (c + 1)`, `x ?? 0 or 5` is `x ?? (0
  or 5)`, `not x ?? y` is `(not x) ?? y`, `a ?? b ?? c` is the first
  that isn't None (or c), and `a ?? b if c else d` is `(a ?? b) if c
  else d`.
- It is there in every program, with or without contagious None. With
  it, `??` is what ends a contagion: the left operand may be any
  expression that came out None, `(x.price * qty) ?? 0`, `[v for v in
  xs] ?? []`, `if ready ?? False:`. `None ?? y` compiles (it is y), and
  a None that `??` replaces leaves no trace in the result.
- Also in the type checker: for x a `T | None`, `x ?? y` is a `T` if y is
  (as `x or y` is typed, but without narrowing).
- There is no `??=`.
- In a reactive definition of only `??` between lone reactive variables,
  `x : a ?? b`, it is a merge of events: see "Merges" under "Reactive
  variables".
- The type checker requires parentheses where `??` is mixed with any
  other binary operator, or `not` (`x ?? 0 or 5`, `x ?? 1 == 1`,
  `x ?? 0 + 1`; write `(x ?? 0) + 1` or `x ?? (0 + 1)`): see
  [PRECEDENCE.md](PRECEDENCE.md).
- Code: the lexer's token `??`, the parser's lowest precedence level
  (`PREC` in parser.ray: a `binop` node with op `"??"`), and the expr
  hook of compiler/ext/none.ray, which compiles it in every module,
  whether or not contagious None is on: the left operand into a local, a
  type test, and the right operand in the branch. `_r_pcoal` and
  `"coal"` nodes in reactive.ray's input expressions; `_infer_binop` in
  typecheck/infer.ray.
- Tests: tests/extensions/coalesce.ray, none_basic.ray,
  tests/parser_test.ray.

## Case values and match

    def email(address): return .email(address)     # creates a case value
    def both(email, phone): return .both(email, phone)

    def greeting(contact):
        match contact:
            case .email(address):
                return "mail " + address
            case .both(email, _):
                return "mail " + email
            case .draft | .deleted:
                return "no one"

A case value is a name and the values it holds, in order: `.draft`,
`.email(x)`, `.both(x, y)`. Nothing declares it: a program's cases are
those it creates, and a value's type, inferred, is the cases it may be.
Why it is so: [design/enums.md](design/enums.md).

- One place for each case: `.email(...)` is written once in the program,
  all its modules counted, as a reactive variable is defined once. Another
  is a compile error: ".email is already created at a.ray:1:28; create it
  in one def and call that: def email(x): return .email(x)". So that one
  place shows what the case holds, and can check it for everyone.
  - A pattern of a `match`, an operand of `==` or `!=` (`x == .draft`) and
    an element of a list or tuple written after `in` or `not in` (`x in
    [.draft, .sent]`) only test: they create nothing. One of a case that
    nothing creates is an error ("nothing in the program creates .emial
    (did you mean .email?)"), and so is one with another number of values.
  - What is counted is the source as written, before components and
    templates are expanded. Two uses in different branches of one
    expression are two places.
- `match x:` is a statement of a def. Its cases are `case .name:`, `case
  .name(a, b):` with a name for each value the case holds (`_`: not
  wanted), `case .a | .b:` for cases that hold nothing, and `case _:`, the
  last, for the rest. There are no nested patterns, no literals and no
  conditions. x is evaluated once. A name in a pattern means the value in
  its case only: elsewhere in the def it is what it was. `break`,
  `continue` and `return` in a case are the loop's and the def's.
- `match` and `case` are no reserved words: only `match x:` with an
  indented block is one.
- In the block of a relation, of a lone variable or of a component, a
  `match`'s cases hold fields, one per line (a nested block or a `match`
  included), and each case sets the same ones (of a nested block too):

      a payment:
          id payment_in: payment_in.id
          match payment_in.how:
              case .cash:
                  fee: 0
                  text: "cash"
              case .card(number):
                  fee: 2
                  text: "card " + number

  It is a conditional expression per field (`fee: 0 if ... else 2`), so
  partial updates and the order of fields work as for any fields. Id
  fields stay outside the `match`, and a case has no fields with triggers
  and no field templates. `fail("why")` as a field's
  value refuses the update, as anywhere.
- No case fits: the type checker requires a `match` without `case _:` to
  have a case for each one the value may be. A value that is unknown to
  it (Any) fails at run time: "match: no case for .fax (there is .email,
  .both)". A None fails too: test it first, or use `??`.
- Case values are data. `==` compares names and values; they are dict keys
  if what they hold can be; `type(x)` is `"case"`; `repr` writes them as
  the source does, and `unrepr` reads that back; they have no order
  (`<`), no fields and no methods. Reactive variables hold them, and so do
  the journal, snapshots and the change feed.
- Standard input can give one, `method : .card("1234")`, of a case that
  the program creates, with as many values: "the program creates no case
  .chash", ".card holds 1 value, not 0". The def that creates the case
  isn't called, so what it checks isn't checked there.
- Served programs (bin/raisin serve): a form's field whose value in the
  block is a case without values, `method: .cash`, takes the name of one
  (`<option>cheque</option>`; the options are checked with the program's
  types). A template's `$payment.method` and `/api` give `cheque` for
  `.cheque`, and `/api` gives `{"card": "1234"}` for `.card("1234")` (a
  list, if it holds more than one). The admin shows `.card("1234")`.
- In the REPL, what an expression typed (`show(.sent(3))`) or a value given
  to a lone reactive variable creates doesn't count as a place, nor does a
  definition that a later one replaces; and a pattern may come before what
  creates its case. A line that is only `.name` is a command of the REPL's
  (`.help`), so a bare case value is best named: `x = .draft`.
- Not with `--starlarkcompat`, so not in the compiler's own sources.
- Compiled: the parser (compiler/parser.ray, "Case values and match")
  turns a `match` into `if`s and conditional expressions over the
  prelude's `_case_is`, `_case_get` and `_case_fail`, and a case value into
  a call of `_case_new`; compiler/ext/case.ray checks that each case has
  one place, for the compiler and the type checker; a value is a heap
  object of its own kind (lib/prelude.ray). Types: "Cases", under "Static
  types". Tests: tests/extensions/case_*.ray, tests/types/cases.ray,
  err_cases.ray, tests/serve/cases/,
  tests/repl/cases.in.

### Protocol buffers as case values

    // shop.proto                               # shop.ray
    enum Side {                                 shop = proto.file("shop.proto")
      SIDE_UNSPECIFIED = 0;
      BUY = 1;                                  def word(side):
      SELL = 2;                                     match side:
    }                                                   case .BUY: ...
    message OrderRequest {                              case .SELL: ...
      Side side = 2;                                    case _: ...
      oneof contact {
        string email = 5;                       shop.OrderRequest(
        string phone = 6;                           side = shop.Side.BUY,
      }                                             contact = shop.OrderRequest.contact.email("a@b.com"))
    }

With a descriptor set (`--descriptor_set=FILE`), an enum's values and the
members of a `oneof` are case values, in the `proto` module and in what
gRPC gives and takes ("gRPC", below).

- The `.proto` files are the place that creates these cases. The program
  names them through the schema, as often as it likes: `shop.Side.BUY`,
  `shop.OrderRequest.contact.email(x)`. Patterns name them as any case,
  `case .BUY:`, `x == .BUY`. A program may still create a case of its own
  of the same name: the checker tells the sets of cases apart by their
  types.
- An enum's value is `.NAME`, or `.UNRECOGNIZED(number)` for a number that
  the schema has no name for (sent by a newer program, say; it is passed
  on as it came). This holds for closed enums too. Of several names for one
  number (`allow_alias`), what is read has the first. `shop.Side("BUY")`
  and `shop.Side(1)` convert a name or a number.
- A `oneof` is one field of its message, named as in the `.proto` file: the
  case of the member that is set, holding its value, or None if none is.
  Setting it sets that member and clears the others. In the `proto`
  module, each member is a field of the message as well (`m.email`).
  A field that is only `optional` is no `oneof`.
- With `--starlarkcompat` the `proto` module is as starlark-go's: an enum's
  value is a `proto.EnumValueDescriptor` (`.name`, `.number`, `.index`),
  and a message has no field for a `oneof`.
- Code: compiler/descriptors.ray (the schema, for the compiler and the type
  checker), lib/proto.ray (`_pr_enum_out`, `_pr_get_oneof`),
  typecheck/proto.ray (`enum_type`, `_oneof_type`), host/zig/proto.zig.
  Tests: tests/extensions/case_proto.ray, tests/types/cases_proto.ray,
  err_cases_proto.ray, tests/grpc.sh.

## Static types

    bin/raisin check prog.ray          # check; writes prog.ray_it
    bin/raisin check --print prog.ray  # ... or prints the types

A type checker for Starlark programs: it infers the type of every
variable and function of `prog.ray` without any annotation, reports the
places where the types don't fit, and writes what it inferred to
`prog.ray_it`. The programmer may state types in a third file,
`prog.ray_t`: the program is then checked against them. The program
itself is never touched (it stays plain Starlark),
and the compiler doesn't use the types. Checking is a separate step,
optional but for a program with reactive variables, for which it is
mandatory, as contagious None is: the run time relies on what the
checker proves, that a reactive variable's value is data (below: "A
reactive variable's value is data") and that nothing that updates run
mutates a reactive variable's value in place ("Mutation", under
"Reactive variables"), and doesn't check it again. `bin/raisin`
checks such a program before running it, and doesn't run it if it has
type errors (it prints them, then "raisin: not run: it has type
errors", exit status 1); a check that passed is cached next to the
program's compiled Wasm (host/zig/tools.zig). raisin serve checks the program
it serves the same way, with its templates' forms and its descriptor
set ("Serving reactive programs"; `--forms=DIR`), and the REPL
checks every input of a session with reactive variables (whatever
`.check` says). A `.wasm` file is run as it is: tests of what the run
time does with a program that has type errors (its backstops: freezing,
the snapshot's own check) run its compiled Wasm
(tests/extensions/*.ray with a line `# option:unchecked`;
tests/wasm_of.mjs).

    # inventory.ray
    def restock(item, n):
        return item + struct(qty = item.qty + n)

    def value(items):
        total = 0.0
        for it in items:
            total += it.qty * it.price
        return total

    def column(table, field):
        return [getattr(row, field) for row in table]

    stock = [
        struct(name = "bolt", qty = 100, price = 0.25),
        struct(name = "nut", qty = 250, price = 0.1),
    ]
    worth = value(stock)
    names = column(stock, "name")
    more = restock(stock[0], 50)

    # inventory.ray_it, as inferred
    def restock[T: Add[U, V], U, V, **R](item: struct[qty: T, **R], n: U) -> struct[qty: V, **R]
    def value[T: Iterable[struct[qty: U, price: V, **R]], U: Mul[V, float], V, **R](items: T) -> float:
        total: float
        it: struct[qty: U, price: V, **R]
    def column[T: Iterable[struct[L: U, **R]], L: str, U, **R](table: T, field: L) -> list[U]
    stock: list[struct[name: str, qty: int, price: float]]
    worth: float
    names: list[str]
    more: struct[qty: int, name: str, price: float]

    # inventory.ray_t, optional: what the programmer wants them to be
    type Item = struct[name: str, qty: int, price: float]
    def value(items: list[Item]) -> float
    stock: list[Item]

With that `.ray_t` file, `value` is `(items: list[struct[name: str, qty:
int, price: float]]) -> float` in the `.ray_it` file, and its body and
every call are checked against that. A mistake such as `column(stock,
"prise")` is reported as

    inventory.ray:20:24: error: argument 'field' of column(): expected struct[prise: _, ...], got struct[name: str, qty: int, price: float]: no field 'prise' (did you mean 'price'?)
       20 | prices = column(stock, "prise")
          |                        ^
    inventory.ray:11:44: note: required here (comprehension over it)
       11 |     return [getattr(row, field) for row in table]
          |                                            ^
    inventory.ray:11:26: note: field 'prise' comes from here (field name of getattr())
       11 |     return [getattr(row, field) for row in table]
          |                          ^

### The type system

Hindley-Milner inference (unification, let-polymorphism for `def`s and
lambdas assigned to a name), with
the record calculus of Adam Paszke and Ningning Xie, "Infix-Extensible
Record Types for Tabular Data" (TyDe '23), for structs; Max Bernstein's
"Adding row polymorphism to Damas-Hindley-Milner" is a gentler
introduction to rows. Subtyping is not part of it: there are no union
types (but see None below, and "infinity") and no classes; types are structural.

- **Basic types**: `int float str bytes bool None`, `list[T]`, `dict[K,
  V]`, `set[T]`, `range`, tuples `tuple[A, B]` (`tuple[()]`, and `tuple[T,
  ...]` for any length) and functions `(A, name: B = ..., *args: C) -> R`.
  A variable has one type in its scope, a list one element type, and so
  on: `[1, "a"]`, or `x = 1` followed by `x = "s"`, are errors. (Not `_`,
  a value thrown away: `for _ in range(n)` and `a, _, c = s.partition(" ")`
  give it a type each.)
- **Structs are records over rows**: `struct(x = 1, y = "a")` is a
  `struct[x: int, y: str]`, and the order of fields with different names
  doesn't matter. A function that reads `p.x` takes any struct with a field
  `x`: its parameter is `struct[x: T, **R]`, where the *row variable* `R`
  stands for the other fields, whatever they are, and comes back in the
  result if the struct does (`restock` above): row polymorphism.
  - *Concatenation, anywhere*: `a + b` is the struct of the fields of both
    (starlark-go's struct `+`), and its type is the rows of both, `b`'s
    first: `r + struct(tag = "t")` is `struct[tag: str, **R]`, and
    `struct(id = 0) + r` is `struct[**R, id: int]`, a row variable
    *before* a field (the paper's infix extension). Fields move past
    fields of other names, never past a row variable.
  - *Scoped labels*: where two fields have the same name, the first is the
    one the struct has: in `a + b`, `b`'s. So `(point + struct(x =
    "one")).x` is a `str`. And `(struct(id = 0) + r).id` is an error: `r`
    may have an `id` of its own, of another type (the paper rejects it
    likewise; the message says so). Unlike the paper, a shadowed field is
    dropped from the type: the struct has only one field of the name, so
    the other can never be seen again. `struct[x: str, x: int]` is
    `struct[x: str]`.
  - *Field names are values* (first-class labels): a string literal has
    type `Literal["name"]` where a field name is wanted, and `getattr(r,
    field)` with a `field` that is a variable gives `field` the type `L`,
    a field name parameter, and `r` the type `struct[L: T, **R]`
    (`column` above). `getattr(r, "name")` is `r.name`; with a string
    that is not known (or a default: `getattr(r, name, d)`), the result
    is `Any`. `hasattr` tells the checker nothing.
  - *Some of a struct's fields*: a struct made of another's fields, by
    name, has the type of those fields:

        public = [struct(**{k: getattr(c, k) for k in dir(c) if k != "password_hash"}) for c in customers]

    If `customers` holds `struct[name: str, email: str, password_hash:
    str]`s, `public` holds `struct[name: str, email: str]`s. In a def, a
    name can be a parameter:

        def without(r, name):
            return struct(**{k: getattr(r, k) for k in dir(r) if k != name})
        # def without[L: str, T, **R](r: struct[L: T, **R], name: L) -> struct[**R]

    - The checker knows it by its form: `**` of a dict comprehension `{k:
      getattr(x, k) for k in dir(x) if ...}`, written in the call of
      `struct`, where `x` is a variable or a field of one (`r.addr`). Other
      arguments of the call are more fields: `struct(link = url, **{...})`.
    - After the `if`: `k != a`, `k not in [a, b]` (without these fields),
      `k == a`, `k in [a, b]` (only these), or several of them with `and`
      or an `if` each. A name is a string literal or a variable that holds
      a field name (a parameter, as in `getattr`).
    - Each name must be a field that `x` has, so a misspelt one is an
      error, though the program would run: "no field 'pasword_hash' (did
      you mean 'password_hash'?)". So is a field that was left out
      already.
    - Anything else (`if not k.startswith("_")`, a list of names kept in
      a variable, an `x` that may be None) runs as well, but which fields
      it leaves isn't known: `Any | None`, as for any `struct(**d)`.
    - Not caught: a def that adds a field to a struct and takes it out
      again, `without(r + struct(n = 1), "n")`, is taken to give back `r`,
      also for an `r` that had an `n` of its own. Reading that `n` fails
      when the program runs.
  - The paper's first-class rows (records of labels, as values) have no
    counterpart in Starlark.
- **Dicts are records too**: a dict with string keys written out,
  `{"kind": "name", "id": x, "pos": p}`, has an entry type for each key,
  shown `dict[kind: str, id: T, pos: tuple[int, int], **R]`, as a
  struct's fields are, and `d["id"]` (`d.get("id")`, `d["id"] = v`,
  `dict(d, id = v)`, `dict(id = v)`, `d.update({"id": v})`, `f(**d)`,
  `"%(id)s" % d`) is that entry: the compiler's tokens and AST nodes, and
  the state of most Starlark programs, check without annotations. The row
  is open (`**R`): an entry may be added later, by `d["k"] = v` with a key
  written out. The dict's values together, what a key that is not written
  out gives (`d[k]`, `for v in d.values()`), are of one type if the
  entries are (a dict used as a map: `{"a": 1, "b": 2}` is a
  `dict[str, int]`), else `Any`.
  - *Entries are soft*: an entry that is used as two types (`n["value"] =
    None` and later a node; a node of one kind here and of another there)
    is `Any`, not an error; so is a value of a type not known (`Any`)
    stored in one. A soft entry used as a dict, list, tuple, function, or
    None (a placeholder: `"memory": None` until a memory is added) that
    then fails to be used as another is `Any` too. An entry holding an
    int or a str used as another type is still an error. A value stored
    in an entry isn't tied to it: `{"x": p}` doesn't make the parameter
    `p` whatever the entry turns out to be (the entry becomes `Any`
    instead).
  - *Entries narrow*: `if d["k"] != None:` (and the other tests below)
    narrows `d["k"]` as it narrows a variable, until `d["k"]` is
    assigned.
  - `dict(d)` copies a record (a change to the copy doesn't retype `d`);
    a name tested with `type(x) == "..."` is `Any`, since the test is how
    the program tells the types it may be apart.
  - A def whose returns are tuples of as many elements, some with None in
    a place and some not (`return v, None` / `return None, "is wrong"`, or
    both in one `return (v, None) if ok else (None, "is wrong")`), returns a
    tuple whose element there may be None, and is `Any` if the values
    given there are of different types.
- **Cases** ("Case values and match") are a row too, of the cases a value
  may be, each with a tuple of what it holds: `.email(str) | .draft`.
  - A case value is of an open type, "this case, and perhaps others": a
    list of different ones, or a def that returns them, has them all.
    `case .email(s)` says that the value matched may be that case, and
    gives s its type; the end of a `match` without `case _:` closes the
    row: the value is one of its cases. So a case without a pattern is an
    error where the value is given to it, "argument 'c' of show(): no case
    for .fax: expected .email(str) | .phone(_), got .fax | .email(str)",
    with notes at where `.fax` is created and at the `match`. A pattern
    for a case that a declared or closed type doesn't have is one too
    ("the value matched is never .fax").
  - A value whose cases are all known is accepted where more are wanted
    (a def that returns `.draft` or `.sent`, given to one that matches
    three), as is a constant (`draft = .draft`) wherever it is used. Two
    matches without `case _:` of one value list the same cases.
  - In a signature `.nothing | _` is a parameter that may be other cases
    too (its `match` has a `case _:`); in a `.ray_t` file, `type Contact =
    .email(str) | .phone(str) | None` names a set, and `_` is written the
    same.
  - Cases that contain themselves (`.cons(1, .cons(2, .nil))`) are `Any`
    where they do, so there not checked: `.nil | .cons(int, Any)`.
  - A form's field for a case: the options of its `select` or radio buttons
    must be cases that the variable may be, without values.
  - Code: `case_type`, `show_cases` (types.ray), `_unify_cases`
    (unify.ray), `_sp_case`, `_form_cases` (infer.ray), `cases` in
    stubs.ray. Tests: tests/types/cases.ray, err_cases.ray.
- **None**: a value that may be None has type `T | None`, and a `T` is
  accepted where a `T | None` is wanted, but not the other way round: it
  must be tested first. A variable assigned `None` somewhere (`x = None`,
  `x, y = None, 0`, `x = v if c else None`), a parameter with default
  `None`, a function that returns a value on some paths and nothing on
  others, `d.get(k)`, and anything compared with `None` are optional; so
  is a parameter that the def only passes on where a `T | None` is wanted
  (`def page(me): return allowed(me)`, for an `allowed` that takes None:
  `page` does too). Without contagious None, a def one of whose returns
  gives a `T | None` returns a `T | None`, whichever return comes first;
  `d.get(k)` and `d.pop(k, default)` take a `k` that may be None (the
  default, as for any key `d` lacks); a None written out in a tuple
  appended to a list (`ready.append((m, None))`) is a `T | None`, so that
  another tuple of the list may have a value there; and a value not known
  yet (a dict's entry, say) passed where a `T | None` is wanted is fixed
  only when its def is done, so that a later use of it as a `T | None`
  fits. Tests narrow: after `if x != None:`, `if x:`, `x != None and
  ...`, `x if x else ...`, an early `if x == None: return` (or `fail`,
  `break`, `continue`), or an assignment of a non-None value, `x` is a
  `T`; after `if None in xs: return`, the elements of the list, set or
  tuple `xs` are. Only variables and dict entries by a key written out
  are narrowed (not `p.x`), and only by these forms.
  (With contagious None, below, comparing with None is an error instead,
  and so is testing, looping over or calling a method of an `x` that may
  be None, `if x:` or `x or y`: `x is not None` narrows.)
  A test of the type, `type(x) == "string"` (or `!=`, `in ("int",
  "float")`, `not in`; also of a variable assigned `type(x)`: `t =
  type(x)`, `ta, tb = type(a), type(b)`), narrows in both modes: `x`
  isn't None where the type is another (`"NoneType"` alone: where it
  isn't), and an `x` of type `Any` is of the type named there (a
  `str`, ..., a `list[Any]`, a `dict[Any, Any]`); `type(x) == "list" or
  type(x) == "dict"` leaves it not None. With contagious None an
  assignment of a value that isn't None makes an `Any` variable not
  None from there on too (`s = str(s) if type(s) != "string" else s`
  makes `s` a `str`). A test that a default ends does too, where that
  default counts as false: in `if (x > 1) ?? False:` and `if x ?? "":`,
  `x` isn't None (`_defaulted_narrow`). A def that tests the type of a parameter takes
  values of any type there (`Any`), and if it returns that parameter, or
  values of different types (a walk over any value: `return {k:
  copy(v) ...}`, `return [copy(v) ...]`, `return x`), it returns `Any`.
  Tests: tests/types/narrow_type.ray, walk_any.ray.
- **Triggers that didn't fire, and events that didn't come**: in a
  definition with several triggers (`x from(t1) or from(t2):`), a trigger that may
  not have fired in the update is a `T | None`; so is, in a relation's
  `on` and its block, an event that may not have come for the member
  ("Matching events to members"). `t is not None` (or `t is None`)
  narrows it, in a conditional expression or after `and` (`mouse is not
  None and mouse.kind == "move"`), as `new(x, t)`, `matching(x, t)` and
  `from(x, t)` do where they are True. What the `on` says is known in the
  block: where one of two events that it takes didn't come the other did,
  so `card.amount if card is not None else bank.amount` needs nothing
  more, and one it can't be True without is there. In a relation's block,
  reading through an event that may not have come, untested, is an error:
  "replace may be None here (none may have come for this member): test
  `replace is not None` before reading it, or give a default (`replace.f
  ?? ...`)"; but a field that reads one event and no other field (`x0:
  press.x`) is computed only when that comes, if none is made without it,
  and in the left operand of `??` the default is given: `filled:
  order.filled + (fill.qty ?? 0)`. (UNFIRED_READ_IS_ERROR turns the error
  off.) Tests: tests/types/reactive_unfired.ray, err_unfired_read.ray,
  err_reactive_on.ray. Code:
  typecheck/infer.ray (`_infer_on`, `_unfired`, `_unfired_read`,
  `_other_fired`, `_alone_event`; `_cond_narrow`, `_narrowable`).
- **Fallible operations** (with contagious None: on, as the compiler
  has it, unless `--starlarkcompat`, which the REPL passes from its
  dialect; and only in a reactive program, or the REPL, whose updates
  turn every error into a None: in any other program such an operation
  fails, as in Starlark, since only an error about a None is caught, and
  that None was in the types already; tests/types/narrow_type.ray): an
  operation that can fail
  on values of the right types, depending on the data, gives None
  there, so its type is `T | None`: `%` formatting (but of a format
  written out: below); indexing (but not a tuple by
  an int written out, nor a sequence by an index known to be in range
  (see "Facts about numbers"), nor a *record* by a key or index written out that
  it has: a variable bound once, to a dict or list literal, that nothing
  calls `.pop`, `.remove` or `.clear` on and that is only ever indexed or
  has a method called on it (not passed on, returned or aliased), as in
  `state = {"n": 0}` shared by closures, Starlark having no `nonlocal`),
  `int` and `float` of a string (not one written out),
  `ord` (but of a one-character string written out), `chr` (but of an
  int written out), `.split` and `.rsplit` by a separator that may be
  empty (one not written out), `range` with a step that may be 0,
  unpacking a list (or other sequence that isn't a tuple: it may have
  another length; or an `Any`), looping over an `Any` (it may not be
  iterable),
  `.index`, `.rindex`, `.remove`, `.pop` (without a default), `.popitem`,
  `.partition` and `.rpartition` by a separator that may be empty,
  `.format` of a format not written out, a slice by a step that may be 0
  (not written out), `bytes` of anything but a string, `int` by a base not
  written out, `%` formatting with a format written out of values whose
  types aren't known (a `%d`'s value not known yet must be a number,
  `(int, float)`), `/`, `//` and a number's `%` (and `/=`, `//=`, `%=`) by a divisor
  not known to be other than 0 (see "Facts about numbers"),
  `.startswith` and `.endswith` by a prefix whose type
  isn't known, a call with `*xs` or `**d` of a function that doesn't take any
  arguments (it may not take those), a shift by a count not known to be at
  least 0 (and below 512, for `<<`), `math.sqrt`, `math.log`, `math.pow`,
  `math.acos` and others of a number that they may have no value for ("Floats
  are finite"; used as a value, `f = math.sqrt`, of any number: its type is
  then `(x: X) -> float | None`),
  `time.parse_time`, `time.parse_duration`, `.in_location` and `time.time`'s
  `location` with a text that the checker can't read: one not written out,
  or written out but not a duration (`"1h30m"`; not `"1"`), a time in the
  default layout, RFC 3339 (`"2020-02-29T00:00:00Z"`, of a day that exists),
  or a zone that every host has (`"UTC"`, `"Local"`), and `time.parse_time`
  with a layout, or another location (typecheck/times.ray); a duration
  divided, one in a variable too (`d = time.second`, `d / n`), `read_file`, `getattr` without a default, `min` and `max`
  of one sequence that may be empty, and `fail`. So
  `def f(xs, i): return xs[i]` is `-> V | None`, and so is what calls it.
  And `(1 // n) ?? 0` is an int, whatever `n` is.
  What is written out is checked instead, as a type error, since it fails
  whatever the values are: `int("zz")`, `int("12", 2)`, `float("1e")`, `float("inf")`,
  `chr(1114112)`, a `.format` whose fields the arguments can't fill or
  that uses what starlark-go's doesn't (`{:d}`, `{a.b}`), a `%` format
  with another number of values than conversions, a value of the wrong
  type (`"%d" % "x"`), a key its dict written out lacks, a conversion
  that doesn't exist; and so is a prefix of `.startswith` that is neither
  a string nor a tuple of them, and, with contagious None, `hash` of what
  isn't hashable. (Not covered: `float` of an int beyond about 1.8e308,
  and an int that large in arithmetic with floats. Marking every int to
  float conversion would make all of them `| None`, for ints no program
  is likely to have.)
  Operations on a `T | None` are then allowed and give `T | None` too
  (None is contagious): so do comparisons, and only `x ?? y` gives back a
  `T`. (Inside a def or at the top level, most of the positions listed
  next now lift instead: there, a value that may be None makes the
  expression's result `T | None`, and None is checked where the value
  leaves: "What leaves", below.) But some values may not be None (*NotNone*), as a type
  error ("the condition of if may be None (it is bool | None): give a
  value that isn't None (x ?? default)"): what is tested for its truth
  (None is never taken for False): the condition of `if`, `while`, a
  conditional expression, a comprehension's `if` and a relation's `on`,
  the operand of `not` and the left operand of `and` and `or` (`x or y`
  is `y`'s type, None and all, where x isn't: `(d.get(k) ?? 0) or 1`); and
  an argument of a builtin that Starlark would fail on if it were None
  (`len(d.get(k))`, `int(xs[0])`, `abs(x)`, `sorted(xs, reverse = r)`,
  `write_file(path, d.get(k))`), which is every argument but those it only
  stores, prints or returns (`STORES`: `print`, `append`, `d.get(k,
  default)`, ...), what it looks up (`LOOKS_UP`: `l.index(x)`,
  `d.pop(x)`) and those Starlark takes a None for (`NONE_OK`: `str`,
  `repr`, `type`, `dir`, `hasattr`, `getattr` with a default, `.format`'s
  arguments), which take it as Starlark does (`TOLERANT` in
  compiler/ext/none.ray); an option for which a None means "not given" in
  Starlark or Python (`OPTIONS`: a slice's bounds and step, a string
  method's start and end, `.split`'s separator, `.strip`'s characters,
  `key`, `reverse`, `sep`), unless Starlark takes one (`NOT_GIVEN`: the
  first three) and it is meant (`_meant`: `None` written out, `x ??
  None`, a conditional of those); what a `for` statement
  or a comprehension iterates over (`for x in d.get(k):`); and the value
  whose method is called (`d.get(k).upper()`). A comparison of values
  that may be None is `bool | None`, so a test of one needs `??`: `if (x
  > 0) ?? False:`. Where a def does any of this with a value of one of its type
  parameters (a parameter, an element of one), the type parameter gets
  the bound `NotNone` (`def size[X: Sized & NotNone](x: X) -> int` for
  `len(x)`, `def test[T: NotNone](x: T) -> int` for `if x:`, `T: NotNone &
  HasAttr["pop", () -> U]` for `x.pop()`; not where
  another bound excludes None already: `Iterable`), and a
  call that may give it a None is an error, reported at the call, with a
  note where the def needs it. So is one of a def that tests a comparison
  of its parameters: `if a == b:` gives a and b the bound `NoneFree`, no
  None anywhere in them, since a None inside (`[d.get(k) ?? None]`) would make
  the comparison None and the test fail (for a number, which has nothing
  inside, that is `(int, float) & NotNone`; `def same[T: NoneFree, U:
  NoneFree](a: T, b: U) -> str`; a call `same([1, None], [1, None])` is
  an error: "a value compared may have a None in it (it holds int |
  None), which would make the comparison None, and a test of None
  fails"). A membership test (`k in d`, `x in l`) is None only if what is
  looked in is. A
  comparison whose result is only kept, not tested, gives
  `Contagious` instead (below). A
  `.ray_t` annotation must give the bound where the def needs it ("type
  parameter 'T' may stand for a type with None, which the condition of
  if can't be: give it the bound NotNone"). (Code: `_not_none`,
  `NONE_OK` in typecheck/infer.ray; the `notnone` constraint,
  `_not_none`, `_excludes` in typecheck/unify.ray; tests:
  tests/types/contagious_notnone.ray, err_contagious_notnone.ray,
  compare_inside.ray, err_compare_inside.ray; NoneFree: the `nonefree`
  constraint, `_none_free` in typecheck/unify.ray.) Comparing with None written out (`x == None`, `x !=
  None`) is an error, as the compiler has it. A comparison of a value
  whose type is only found out later to be optional is `bool | None` all
  the same, and so is one that meets a None inside its operands, as
  the runtime's look inside (`[x] == [1]`, `(1, x) != (1, 2)`). So is a builtin that looks inside an argument where a None may be
  ("None further in"): `sorted` (and what its `key` returns), `min` and
  `max` (and of one sequence, which may be empty), `bytes`, `.join`,
  `.startswith` and `.endswith` with a tuple, `dict` of pairs, and `%`
  formatting (unless with a string written out whose conversions are all
  `%s` and `%r`, which show a None): its result is `T | None`, and the
  call is checked on the argument without its Nones (`sorted([1, x])` is
  `list[int] | None`). Builtins that only copy, count or show elements
  (`list`, `len`, `str`, `zip`, ...) don't. (Code: `LOOKS_INSIDE`,
  `_inner_nones`, `_formats` in typecheck/infer.ray.) A def that does
  any of this to values of one of its type parameters (compares, sorts
  them...) can't tell where it is defined whether
  they will be None: the type parameter gets the bound `Contagious`
  (`def n_ones[T: Iterable[U], U: Contagious](xs: T) -> int` for a def
  that compares each element with 1), and a call where it stands for a
  type that may have a None in it (`n_ones([d.get(k) ?? None])`) is `int |
  None`. The bound looks inside: a call with a None anywhere in what it
  stands for is lifted. A `.ray_t` annotation must give the bound
  where the def needs it ("give it the bound Contagious"). (Code:
  `mark_contagious`, `contagious_vars` in typecheck/unify.ray.) An
  unpacking of a value that may be None fails at run time, so a def that
  does gives None: its result is `T | None` (and one declared `-> T` in a
  `.ray_t` file is an error); this too holds for a value found out to be
  optional later. (So does a `for` loop over an Any, which may not be
  iterable.) A variable that
  is assigned a value that may be None is optional, even where an earlier
  assignment or use had settled its type otherwise: the module is then
  checked again with the variable optional from the start (narrowed, as
  ever, after an assignment of a value that isn't None; a parameter is
  what the caller passed until then). A struct's field keeps the `T |
  None` of its value, as a builtin that just stores an argument
  (`append`, `insert`, `print`, ...) does, and so does a list or dict
  that `x[i] = v` stores a value that may be None in: where its element
  (value) type was known already, the list or dict literal (or
  comprehension) that made it has optional elements from the start, the
  module being checked again (one made otherwise is an error: the value
  may be None); but in a dict used as a record, `d["k"] = v` makes only
  that entry optional. A list or dict literal used where one with optional
  elements is wanted gets them the same way. A reactive variable's type, and its struct
  block's fields', have no None unless its definition (or the field's)
  ends in `?? None`, is `None`, or is a conditional with a None written out
  (`n if n > 0 else None`): an update in which it would be None
  fails as a whole ("Atomic updates"). A program refuses an update so, on
  purpose, with the None of a fallible operation (`xs[0]`, `10 // n`) or one
  it asks for (`COSTS.get(qty)`, a def whose result is optional, one that
  calls `fail()`), or what an operation makes of those. But a definition
  that reads a None from what the program lets be None, as it is or
  through an operation, is an error: a variable or field that allows None
  (`stock: STOCK.get(item) ?? None`, then `more: stock + 1`, or `same:
  stock`), a global that may be None, a struct's field or a list's element
  that may be, data with a None in it that a builtin looks inside
  (`sum(after)` of a `list[int | None]`): "the value of order.more may be
  None (it is int | None): it reads a value that may be None here and
  doesn't handle its None, ...". Give a default, or end the definition with
  `?? None`; a conditional that tests it counts (`stock + 1 if stock is not
  None else 0`, a block's field too). Not a None that the runtime takes as
  explicit: a trigger's that may not have fired (and its fields), a
  relation's that may have no member, an input's field (one that every
  member must have), `previous(x)`, and in a relation's block a lone
  variable that is None, which is no event. (Code: `_check_reactive_nones`
  in typecheck/infer.ray; tests: tests/types/none_surprises.ray,
  err_none_surprises.ray.) A field that allows None is
  `T | None` where the block reads it too, its own previous value
  included (`price: (new.price ?? price) ?? None`;
  tests/types/reactive_self_none.ray). With contagious None every
  reactive variable `x` has a relation of errors, `x_error`.
  A builtin can't be given an argument that may be None (NotNone, above),
  but where it only stores it, or Starlark takes a None. A def (or lambda, or any other
  function) is called with the None, so the argument goes in with it, and
  the parameter must take it: one that is a type parameter does (`def
  push(acc, x): acc.append(x)` called as `push(xs, d.get(k))` makes `xs`
  a `list[int | None]`, and `double(d.get(k))` is an `int | None`), one
  that can't be None doesn't. So `size(d.get(k))`, with `size` looping
  over its parameter, and `shout(d.get(k))`, with `shout` calling
  `.upper()` on it, are errors: give them a value that isn't None
  (`size(d.get(k) ?? [])`). (Inside a def, then, a parameter is None only
  where its type says so.) A def also fails, and gives None, where a statement fails
  outside an expression: one that may read a variable before it is
  assigned (`for x in xs: pass` then `return x`; or a global that the
  module doesn't always assign), and, in a reactive program (as for
  fallible operations, above), one with an expression statement that may
  give a None from an error (`check(n)`, of a def that may fail or whose
  result is `T | None`: "Failed statements" under "Errors in a reactive
  program"; `f(x)`, of a function that is a value, a parameter, a variable
  or a struct's field, whose result is None or not known, as its type
  doesn't say whether it may fail; `xs.append(x)` and the other methods that
  change a list, dict or set, in a loop over it: `for x in xs:
  xs.append(x)`), a recursive one (a call may go too
  deep) and one that assigns an item (`x[k] = v`, `x[k] += v`) of
  anything but a dict it made itself, not while looping over it, or a
  list it made, by an index each of its literals has, that it doesn't
  shrink or give away: a list index may be out of range, a value
  iterated over can't change, and every global is frozen after startup
  (a closure's dict too, with the global that holds the closure). A
  lambda that may fail is `T | None` itself. A call with `*args` or
  `**kwargs` is `T | None` in a reactive program (how many arguments, and which names, isn't
  checked). A dict key or set element must be hashable (`Hashable`,
  below): a list, dict or set, or a tuple or struct with one in it, fails;
  so must the fields that a struct's row variable stands for, which its
  type parameter says: `def keyed[T: Hashable, **R: Hashable](s: struct[a:
  T, **R]) -> dict[struct[a: T, **R], T]` (declared without the bound, the
  def is an error: "give it the bound (**R: Hashable)").
  What a builtin method stores is checked as an item assignment is:
  `d.setdefault(k)` with no default stores None and gives it back (`V |
  None`), `d.update(...)` stores a dict's entries, pairs and keyword
  arguments, and `s.update(...)` and `s.union(...)` the elements of
  iterables. So a dict made by a literal gets optional values, as with
  `d[k] = v`, and elsewhere a value that may be None is an error.
  And `Any` is anything, None included: an Any that may be None is shown
  as `Any | None` and treated as a `T | None` (operations on it give one,
  it can't be tested for its truth, looped over, given to a builtin nor
  have a method called on it (NotNone), a variable assigned one is
  optional, and it can't be used where a type that isn't optional is
  wanted, as an element or value too, nor as a function's result); `x ?? y` gives an `Any` that isn't
  None, shown as `Any`, which is also what `Any` means in a `.ray_t` file.
  Code: typecheck/infer.ray (`_fallible_op`, `_fallible_call`, `STORES`,
  `_maybe_fails`, `_dropped`, `_records`, `_record_entry`, `assign_target`,
  `_committed`, `maybe_none`, `_calls_builtin`, `_recursive`,
  `_hashable`), typecheck/nones.ray (unassigned reads, item
  assignments), typecheck/unify.ray (the `contagious` cases in
  `dispatch`, `solve_binop`, `attr_type`, `flow`; `watch`;
  `maybe_any`), typecheck/types.ray (`ANY_SOME`), typecheck/main.ray
  (`check`).
- **What leaves** (with contagious None, as "Fallible operations"): None
  is checked where a value leaves, not at each operation inside an
  expression. A value leaves as a def's return value, a lambda's value, a
  global's value (not in the REPL, which shows it at once), an element of a list or dict literal or comprehension,
  a key or value of a dict, the key and the value of an item assignment, a field of
  `struct()`, and what `.append`, `.insert`, `.setdefault` and `.add`
  store. There it must not be an *unhandled* None: one that comes from an
  operation on a value that may be None, or from a fallible operation
  (above). A None the program asks for is fine: `None` itself, `x ?? y`
  where `y` is, an optional field or element, a parameter, and, but in data,
  `d.get(k)` and a call of a def whose own result is optional. In *data* (a
  list, a dict, a set, a struct, also in a tuple in one) those two need
  `??` as well: `[0, d.get(k)]` and `[0, div(x, y)]` are errors, and `[0,
  d.get(k) ?? None]` and `[0, None]` are fine. So a None that is stored
  is one that the program wrote there. (A component's field isn't
  data in this sense: `ok: not_negative(n)` may be a check that fails.) A def (or a lambda) may
  also return the None of a fallible operation as it is: `def div(x, y):
  return x // y` is `-> V | None`, and its callers handle the None; so may
  `return xs[i]`, `return x // y if c else 0` (as the same two returns in an
  `if` may) and `q = x // y`, `return q`. But not what an operation made of
  that None (`return x // y + 3`, also where another `return` gives a None),
  nor in a list, a dict, a struct or a tuple (`return [0, x // y]`). So `return (x +
  d.get(k) + z) ?? 0` and `return d.get(k)` are fine, and `return x +
  d.get(k) + z` and `return a.get(k)[0].b.c` are errors ("the return value
  of f() may be None (it is int | None) from an operation on a value that
  may be None, or one that may fail: give a default (x ?? default), or end
  it with ?? None to let it be None"); `return (a.get(k)[0].b.c) ?? None`
  says the None is wanted. A local variable carries it to where it
  leaves (`n = len(d.get(k))`, then `return n ?? 0`). Inside an
  expression, a value that may be None where one is wanted that isn't
  (a truth test in `and`, `or`, `not` or a conditional expression, a
  comprehension's iterable and condition, a builtin's argument, a
  method's receiver) makes the result `T | None` (lifted) instead of
  being an error. A parameter of a type not known yet, used so in the
  def's return value, gets the bound `PassesNone` (a shallow
  `Contagious`: a call that gives it a None is `T | None`, but a None
  inside it doesn't matter): `def nand[T: PassesNone, U: PassesNone](a:
  T, b: U) -> bool` for `return not (a and b)`, so `nand(x, d.get(k)) ??
  True` is fine. In the left operand of `??` such a parameter gets no
  bound at all. Elsewhere (a parameter passed to another def, or assigned
  to a local) it gets `NotNone`, as before. Statements keep their rule
  (`if`, `while`, `for` and unpacking fail on None), and so do a
  reactive definition's value, the receiver of a method that changes it
  (`MUTATORS`: `xs.append(x)`) and
  `write_file`'s arguments (`ACTS`), what an option of a builtin is given
  (`OPTIONS`), and what is called where the call is the statement (`v()`).
  An `Any` that may be None is checked as any other value is: stored, or
  where an operation on one leaves. (But a value of module `time`, an
  `Any` too, isn't None unless it failed: `_of_time`.) Text made of what
  may be None is `str | None`, though it never is None but the text "None":
  `str(x)`, `repr(x)`, `.format(x)`, `"%s" % x` (`TEXT`, `_text_of`,
  `_text_passes`). There the default goes inside, `str(x ?? "-")`, or
  `str(x ?? None)` where "None" is meant, and `str(x) ?? "-"` is an error,
  as that default is never used (`_check_defaults`). A parameter counts as
  having a value in its def, one whose `type()` is tested too: `str(v) if
  type(v) != "string" else v` is a `str`. Not yet
  covered: narrowing through a field (`if r.x != None:`), and a tuple
  unpacked from a literal (`a, b = xs[0], xs[1]` makes `a` and `b`
  optional, but not unhandled). (Code: "What leaves" in
  typecheck/infer.ray: `_leaves`, `_lift`, `_unhandled`,
  `check_leaving`; `mark_contagious` with shallow, `passes_none` in
  typecheck/unify.ray; tests: tests/types/leaving.ray,
  err_leaving.ray, none_handled.ray, err_none_options.ray, err_none_any.ray.)
- **A None given to a def** (with contagious None): in a def, a parameter
  counts as having a value, and what the def does with a None is found where
  a call may give it one (`_given_none` in typecheck/infer.ray). given.ray
  follows the None through the body, and through the defs that it calls by
  name: each value's state says whether it may be that None, the None of an
  operation on it, or hold one of the two. So `f(x)` with x a `T | None` is
  a `U | None` where f gives back what an operation gave; a `U` where f only
  looks x up, or replaces the None; "a statement of f() needs one that isn't"
  outside the left operand of `??` where a statement needs it; and "f()
  stores what an operation on it gives" where the None would get into data
  or an option, also for `[a == 1 for a in l]` with a None among l's
  elements, and for `[s.n + 1]` of a struct or a dict used as a record whose
  n may be None ("its n may be None"; also `m["n"]` and `m.get("n")`), and
  for those in a list, read in a loop or as `l[0].n` ("the n of an element
  may be None"). A parameter that is tested for None or has its type tested is
  checked in the def itself instead. Into a function that is a value (a
  parameter, an entry of a dict, a struct's field, a lambda in a variable)
  and a nested def the None isn't followed: a def that gives its parameter
  to one, or reads it in one, may not be given a None, nor may a function
  value that is called ("where a None isn't followed"), unless the
  parameter's type says `| None`. This leaves out a function that is an
  `Any`, whose result says nothing of a None, and a list with a None among
  its elements. Where else it can't be told (a `match`, a def that calls
  itself), the parameter's bound decides, as at any other call. So it does
  in a reactive definition outside `??`, whose value may not be None.
  An `Any` that may be None is held to the same: where its None would stop
  the def or get into data, the call says what it is, `f(cast(x, int))`, or
  gives a default.
  Tests: tests/types/given_none.ray, err_given_none.ray.
- **Facts about numbers** (with contagious None): what the checker knows of
  a number's value says when `/`, `//` and `%` can't fail, nor `math.sqrt(x)`, nor an index. A
  *fact* is a lower and upper
  bound and whether it is nonzero, for a variable (its fact holds until
  it is assigned), `len(xs)` (until something may change `xs`'s length:
  a call of a method that does, or passing it on) and a field `p.x`, kept
  with the narrowing of variables (above). So `return x // 2` and
  `return k // n if n != 0 else 0` are an int, and `return k // n` is
  `int | None`, as `return xs[i]` may be ("What leaves"). A value is nonzero if it is:
  - a nonzero number written out, or a module constant (a variable
    assigned once at the top level, from numbers written out and other
    constants: `TILE = 32`, `W = TILE * 4`);
  - a value a test showed isn't 0: in the branch of `if d != 0:`, `if d
    > 0:`, `if d:` (or the other branch of `if d == 0:`, `if not d:`), in
    the rest of a block after `if d == 0: return ...` (or `fail`,
    `break`, `continue`), in `... if d != 0 else ...`, `d != 0 and ...`
    and a comprehension's or a `while`'s condition. A comparison bounds
    a value by the other side's fact (`if n > 1:` makes `n - 1` at least
    1);
  - computed from such values: `-d`, `abs(d)`, `a + b` and `a - b` where
    the bounds show it (`n + 1` of an `n >= 0`), `a * b` of nonzero ints,
    `max(1, n)`, `min` of positive values, a conditional of two nonzero
    values, `math.pi` and `math.e`; the variable of a loop over `range(1, n)`;
  - `len(xs)` after `if xs:` (or `if len(xs) > 0:`).
  A number is known to be at least 0, for `math.sqrt`, if it is so bounded, or
  is `x * x`, `abs(x)`, or a sum, product or quotient of such numbers
  (`math.sqrt(x * x + y * y)`).
  The same facts make an index known to be in range, so not fallible:
  `xs[0]` and `xs[-1]` of a list (or string, tuple, range) after `if
  xs:`, `xs[2]` after `if len(xs) > 2:` (while nothing changes its
  length; not `xs[i]` in `for i in range(len(xs))`: a fact is a pair of
  numbers, not a bound by another value); and `min(xs)` and `max(xs)` of
  a sequence known not to be empty. `int(x)` of an `x` whose type isn't
  known yet is decided once it is, at the end of the module at the
  latest: fallible of a string, not of a number (and fallible where it
  stays unknown, in a generic `def`). Code: typecheck/facts.ray (the facts:
  `meet`, `join`, `add`, `mul`, `compared`, `may_mutate`),
  typecheck/infer.ray (`_fact`, `_test_facts`, `_fallible_op`,
  `_in_range`, `_module_consts`). Tests:
  tests/types/contagious_nonzero.ray, err_contagious_nonzero.ray.
- **A reactive variable's value is data**: it (a relation's member, too)
  may not hold a function (a def, a lambda, a builtin, a bound method such
  as `"x".upper`, a member of the `math`, `time` or `proto` module), nor
  a proto message type, anywhere in it: in an element, a dict key or
  value, a field. It is kept in snapshots as text, which a function
  has none of. The error is where the function would get in (`f : double`:
  "f would hold a function, (x: _) -> _: ... keep a name instead, and
  look the function up where it is called"); keep `op : "double"` and
  call `OPS[op](n)`. An `Any` the checker knows nothing about may be
  anything, a function too, so it can't be there either ("u is Any,
  which may be anything, a function too (nothing is known about it):
  ... give it a type (a .ray_t annotation: Data, for any data), or make
  it from values that are data"; reported only if there is no other
  error, as a type error leaves an Any behind). Where the checker knows
  what an Any is made from, it follows that: `getattr(x, name)` with a
  name it doesn't know is one of x's fields (or the default), or, if x
  is a list, a dict, a set, a string or bytes, may be one of its methods
  ("j may hold a method of list[int] (got with getattr, by a name it
  computes)"),
  `struct(**kw)` holds kw's values, `a or b` and `a ?? b` of different
  types are a or b, and a module's members are functions (but `math.pi`,
  `math.e`). Such an Any, and what comes out of it (its fields,
  elements), holds a function if what it is made from may: "i may hold a
  function, (x: _) -> _ (it is Any, made from a value that holds one:
  field double of it)". An Any made from nothing else is data, and is
  shown (and annotated) as `Data`: what `unrepr` gives, what standard
  input gives (a field of an implicit relation, what nothing in the
  program constrains in a reactive value: `xs : []` is `list[Data]`), a
  module's value that isn't a function; so is one made only from data
  (`getattr` of a struct of data). A call's result is data. The bound is
  `Data` too. A .ray_t annotation `Data` is checked, not taken on trust:
  what is given as one must be data (`table = [double]` with `table:
  Data`: "an element of the value annotated as Data would hold a
  function"), or a module that loads it could put a function in a
  reactive value through it (tests/types/err_data_annotation.ray). An Any may be made from
  itself (`c: (a ?? b ?? o).c` in o's own block), so what it is made from
  is looked through once (`walked`). Tests: tests/types/reactive_data.ray,
  err_reactive_data.ray, err_reactive_any.ray, reactive_self_any.ray,
  err_reactive_self_any.ray. Code:
  typecheck/unify.ray (`data_pred`, `_data`, `_any_with`), types.ray
  (`any_of`, `_any_none`), infer.ray (`_reactive_data`, `_some_any`,
  `_sp_unrepr`, `_pin`), stubs.ray (`Data`), builtins.ray (`MODULES`),
  main.ray (`_check`: `st["later"]`).
- **Numbers**: an `int` is accepted where a `float` is wanted. An int
  literal is an `int` unless it is put where a float is kept: after `total
  = 0`, `total += 1.5` makes `total` a float; `[1, 2.5]` is a
  `list[float]`. A function that takes a float is accepted where one is
  called with ints, and the ints stay ints: `[f(r) for r in t]` with `f`
  `lambda r: r.m * 0.5` leaves `t` a `list[struct[m: int]]`. One that takes
  an int isn't accepted where it is called with floats. Tests:
  tests/types/fn_int_float.ray, err_fn_int_float.ray. Code: `unify_fn`,
  `_unify_calls`, `_argument` (typecheck/unify.ray).
- **Polymorphism**: a `def`'s type is generalized over what its body
  doesn't fix, and each use gets its own copy (`identity`, `first`).
  Defs may be used before they are defined and may be recursive; defs
  that call each other in a cycle are generalized together. A variable
  that a lambda is assigned is polymorphic too, as the def it could be,
  if that assignment is the only way its scope binds it (no other
  assignment, loop or load), is not inside an `if`, `for` or `while`,
  and the lambda's parameters have no default values (a default is
  evaluated once, and shared by all calls): `ident = lambda x: x` is
  `ident: [T](x: T) -> T`, so `(ident(1), ident("s"))` is a `tuple[int,
  str]`. A use before the assignment (in a def inferred first, or a
  recursive lambda) keeps it to one type. Any other variable, and a
  lambda that isn't assigned this way, has one type.
- **Bounds**: operators and builtins work on several types (`+` on
  numbers, strings, lists, tuples, structs; `len`; `for`; `x[i]`; `in`).
  Where a def uses one on a value whose type is otherwise free, that
  becomes a *bound* of the type parameter, checked at each call: `def
  size(x): return len(x)` is `def size[X: Sized](x: X) -> int`. The
  bounds: `Iterable[E]`, `GetItem[K, V]`, `SetItem[K, V]`, `Container[E]`
  (`in`), `Sized`, `Sliceable[S]`, `Ordered` (`<`), `HasAttr["name", T]`
  (a method that several builtin types have, such as `pop`),
  `SetAttr["name", T]` (a proto message whose field `name` may be
  assigned a `T`), `(int,
  float)` (one of these types), and the operators `Add[B, R]` (`x + B`
  is an `R`; likewise `Sub Mul Div FloorDiv Mod Or And Xor LShift
  RShift`, and `RAdd[A, R]` etc. for the right operand), and, with
  contagious None, `Contagious` (a None in it makes the call None: see
  "Fallible operations"), `NotNone` (it isn't None: tested for its
  truth, or given to a builtin: see "Fallible operations"), `NoneFree`
  (no None anywhere in it: compared, and the comparison tested), `Hashable` (a dict key or set element that
  the def makes), `Data` (no function in it: a reactive variable's
  value) and `Updates[K, V]` (what `dict.update` and `dict` take: a dict
  with keys K and values V, or pairs of them). One exception
  keeps common code simple: an operand of unknown type next to a number
  is taken to be a number. Next to an int it is either kind, and so is
  the result, of its kind (`def inc(x): return x + 1` is `def inc[T:
  (int, float)](x: T) -> T`, so `inc(1)` is an int and `inc(1.5)` a
  float); next to a float, or divided, it is a float (`x * 0.5`, `x / 2`
  make `x` a float, which an int may be passed as). Passing such a def
  something else says how to write it for other types too: "expected int
  or float, got str; the def takes it to be a number, as an operand of
  *: ... annotate the def in a .ray_t with a type parameter bounded by
  the operator" (`def double[T: Mul[int, T]](x: T) -> T`).
- **Workarounds, in the messages**: where the checker rejects a program
  that is correct, because of how it infers, the error says what to
  write instead. Besides the operand above: a function that a def is
  given takes arguments of one type, even a generic one, and no
  annotation says otherwise (rank-2 types): "apply_both() passes it to
  its parameter 'f', a function, ...: give values of one type, or pass a
  separate function for each". A field name that a def's caller
  computes: "expected a field name, got str: ... to take a name computed,
  annotate the parameter as str in a .ray_t, and the struct too, with
  its type". The mutation analysis's (under "Reactive variables",
  "Mutation") are in its notes. Tests: tests/types/err_type_hints.ray,
  err_mutation_hints.ray.
- **Calls of an unknown function**: a value of unknown type that is
  called (a parameter `f`, say) gets the type of what it is called with.
  Later calls may give more arguments or fewer: `f(3)` then `f(3, 4)`
  makes it `(int, int = ...) -> R`, a function that must take one or two
  arguments, and `power(base, exponent = 2)` can be passed for it, but
  `lambda x: x` can't. The function passed must take every call as
  Starlark binds its arguments: a positional argument goes to the
  parameter in its place (or `*args`), a named one to the parameter of
  that name, keyword-only or not (or `**kwargs`), and a parameter that
  some call leaves out needs a default. So `f(x = 1)` takes `lambda x:
  ...` and `lambda **kw: ...`, but not `lambda y: ...`.
- **Methods**: `x.append(1)` with an `x` of unknown type makes `x` a list
  (`append` is only a list method); a name that no builtin type has makes
  `x` a struct with that field.
- **`Any`** fits everything, and nothing is learned from it. The checker
  infers it only where it must: for values it can't type (`getattr` with
  an unknown name, `proto` without a descriptor set, the `time` module;
  with contagious None, `struct(**d)` whose fields aren't known), for the arguments
  of an untyped `*args` (which may differ in type, as `print`'s), for `a and b`/`a or b` of
  different types, and where a type would have to contain itself (there
  are no recursive types: a tree whose nodes are structs has `kids:
  list[Any]` at the point where it would recur). So is a function that
  is given itself (`again(x, k, again)`, recursion without
  `--recursion`; or in a struct or list it is given), and so is what its
  calls give (tests/types/self_apply.ray); and a def that returns such
  an Any returns Any (`def wrap(x, k)` returning `x` or `wrap([x], k -
  1)` is `-> Any | None`, not a result of whatever type the caller
  likes: tests/types/recursion.ray). Annotate with `Any` (e.g.
  `dict[str, Any]`) to opt a value out of checking. Where the type wanted
  is known and has an `Any` in it (a declared variable or result, a
  parameter, `x[k] = ...` into a dict or list of `Any`, `d.update({...})`),
  a list, dict or tuple literal, a conditional `a if c else b` and a `+`
  are checked against it, each element on its own: `out: list[Any]` takes
  `out.append([1, "a"])`, `n["kids"] = [a, b] + rest`, and `return x if c
  else None` for a `dict[str, Any]` result, though `[1, "a"]` alone is an
  error. An element of an `Any` (iterated, indexed, sliced, a field) is
  `Any`. (With contagious None,
  an inferred Any may be None, `Any | None`, and one in a `.ray_t` file
  isn't: see "Fallible operations". So is what nothing tells the type
  of, shown as `Any | None` in a `.ray_it` file, but in a reactive
  variable's value and in the fields an implicit relation's members must
  have, which can't be None: shown as `Any`.)
- **Reactive variables** (above) have the type of their definition; a
  struct block is a struct with the key (`id`) it gets, and a relation is a
  table, `list[struct[...]]` (its member type where a definition reads
  it).
- `load()`ed modules are inferred too, each with its own `.ray_t` file if
  it has one; a loaded def is as polymorphic as where it is defined.
- **Defs that never return**: a top-level def bound once, with no
  `return`, whose body always ends in `fail()` (or a call of another such
  def, loaded ones included) counts as `fail()` where it is called as a
  statement: `def error_at(tok, msg): fail(...)` ends a branch as `fail`
  does, for narrowing and for what a def returns
  (tests/types/records_any.ray). Code: `_mark_noreturn` in
  typecheck/infer.ray.
- **Protocol buffers**: given the descriptor set the program runs with
  (`bin/raisin check --descriptor_set=set.binpb prog.ray`, as for
  `bin/raisin`), the values of the `proto` module have types from the
  schema (without one, `proto` is `Any`, as before):

      p3 = proto.file("p3.proto")       # proto.FileDescriptor["p3.proto"]
      n = p3.Node(name = "root", left = {"name": "l"})   # sw.p3.Node
      n.left.name                       # str
      n.kids                            # proto.RepeatedField[sw.p3.Node]
      p3.Maps().s2i                     # proto.MapField[str, int]
      p3.Color("GREEN")                 # .COLOR_UNSPECIFIED | .RED | .GREEN | .BLUE | .UNRECOGNIZED(int)
      n.choice                          # .num(int) | .text(str) | .sub(sw.p3.Node.Inner) | None (a oneof)
      p3.Node                           # type[sw.p3.Node]: what makes one
      p3.Node.name                      # proto.FieldDescriptor[sw.p3.Node, str]
      proto.unmarshal(p3.Node, data)    # sw.p3.Node

  Messages are known by their full names (types are
  nominal, so a Node is no Scalars, and messages may hold themselves);
  enum values and oneofs are cases ("Protocol buffers as case values"),
  and with `--starlarkcompat` an enum's value is of type `sw.p3.Color`.
  Reading a field gives what the field holds (never None, but for a oneof:
  an unset field reads as its default); a repeated field is indexable, iterable and has
  `append`; a map field is indexable by its keys, `in`, iterable over
  them, and `dict()` makes a dict of it. What may be *stored* in a field
  is checked as the proto module converts it: in a call of a message's
  descriptor (each field is a keyword parameter; or one message of that
  type, or a dict), an assignment `m.f = v`, `.append`, `x[i] = v` and
  `proto.set_field`: an int for a float, a string or bytes for bytes, an
  enum's case for an enum (with `--starlarkcompat` its number, name or
  value; so too in a call of the enum, `p3.Color("RED")`, where a name
  written out must be one of its names: `invalid name "REDD" for enum
  sw.p3.Color (did you mean 'RED'?)`), a message of the field's type or a dict for a message,
  any iterable of such elements for a repeated field, a dict for a map
  field, and None to clear a field. Fields, members (`p3.Scalar`), file
  names (`proto.file("p4.proto")`) and a field descriptor of another
  message (`proto.get_field(s, p3.Node.name)`) are reported with
  spelling hints. A message is accepted where a struct with some of its
  fields is wanted, so a def that reads fields (`def label(m): return
  m.name`) takes messages; a def that assigns to a field of a parameter
  (`m.by = v`) gives it the bound `SetAttr["by", U]` (only a message's
  fields can be assigned), checked where the def is called. With
  contagious None, what can fail on values of the right types is `T |
  None`: a descriptor's call with an int (other than one written out),
  a dict, or an enum's with a number it lacks, `proto.unmarshal` and
  `unmarshal_text`, `proto.marshal` and `marshal_text` of a message with
  required fields, `set_field`, `proto.file` of a name not written out;
  an assignment to a field that can fail makes the def fail. (Not
  checked: `.append` and `x[i] = v` out of range; mixing positional and
  named arguments.) Code: compiler/descriptors.ray (the descriptor set
  decoded), typecheck/proto.ray (the members of each type), `setter` and
  the `setattr` bound in typecheck/unify.ray, `_sp_proto`,
  `_pb_callable`, `_pb_assign` in typecheck/infer.ray; tests:
  tests/types/proto*.ray, err_proto.ray.

### The language of `.ray_t` and `.ray_it` files

One language for both, modelled on Python's type hints (PEP 484, and PEP
695 for type parameters), as they are written in a stub file: the
checker's output can be pasted into (or used as) a `.ray_t` file.
Comments, strings and indentation are Starlark's.

    name: type                                  # a variable
    name: [T](x: T) -> T                        # one a lambda is assigned
    def name[params](a: type, b: type = ..., *args: type, **kw: type) -> type
    def name(a, b: type):                       # locals and nested defs,
        local: type                             # in the def's block
        def inner(x: type) -> type
    type Name = type                            # an alias (top level only)
    type Pair[T] = tuple[T, T]

- Types: `int float str bytes bool None Any range`, `list[T]`, `dict[K,
  V]`, `set[T]`, `tuple[A, B]`, `tuple[()]`, `tuple[T, ...]`, `T | None`,
  the protocol buffer types (`pkg.Msg`, `pkg.Enum` (its cases), `type[pkg.Msg]`,
  `proto.RepeatedField[T]`, `proto.MapField[K, V]`,
  `proto.FieldDescriptor[M, T]`, `proto.OneofDescriptor[pkg.Msg.f]`, `proto.FileDescriptor["f.proto"]`,
  `proto.Module`: above; with the descriptor set),
  `struct[name: type, ..., **R]` (`struct[]`: no fields), `dict[name:
  type, ..., **R]` (a dict used as a record: its entries), cases
  (`.draft | .email(str) | None`; `| _` for others too), function types
  `(A, B) -> R` with parameters as in a def or just types
  (parenthesized in a union: `((int) -> int) | None`), `int | Infinity`,
  `float | -Infinity` and the like ("infinity"), `Literal["name"]`
  (a field name), type parameters, and aliases. PEP 484's `List`, `Dict`,
  `Set`, `Tuple`, `Optional[T]` and `Callable[[A, B], R]` are understood
  too.
- A def's type parameters go in brackets after its name, as in PEP 695:
  `T` (any type; with bounds: `T: Iterable[E] & Sized`, `T: (int,
  float)`), `**R` (a row: the rest of a struct's fields, as `**kwargs` is
  the rest of the arguments; `**R: Hashable`, fields that can be hashed,
  the one bound it takes), and `L: str` (a field name; in `struct[L:
  T]`, a name that is such a parameter is the parameter, and `"L": T` is
  the field called L). Nested defs see the enclosing def's parameters.
  A variable that a lambda is assigned (as above: once, and bound in no
  other way) may have type parameters too, in brackets before its type:
  the lambda is checked against them, as a def's body is.
- `= ...` marks a parameter that has a default; `: ...` or `: pass` may
  end a def line, as in a stub.
- In a `.ray_t` file everything is optional: declare only some names,
  leave out some parameters' types or the result (they are inferred, as
  without the file), but the parameters must be the def's own, in order.
  A def whose parameters and result are all declared is checked against
  exactly that type: its type parameters are rigid in the body (`def
  first[T](xs: list[T]) -> T` can't return an `int`), and uses rely on
  the declared type alone.
- What differs from PEP 484, since the files are separate from the code
  and types are structural: no classes, protocols or `TypeVar`
  declarations; unannotated things are inferred, not `Any`; unions only
  with `None` and `Infinity`; struct types (rows) and field name types are new; function
  types are written with `->`.
- A row parameter must end some struct type of the signature, and a field
  name parameter must be the type of a parameter or the last field of a
  struct type (the paper's *tail check*): otherwise how it is instantiated
  wouldn't decide the fields after it, and the annotation is rejected.

### Diagnostics

`file:line:col: error: message`, then the source line with a caret; notes
(`file:line:col: note: ...`) follow with the other places involved: where
the expected type and the offending value come from (the literal, the
assignment, the annotation, the operation in a called def that needs it).
Positions in `.ray_t` files are reported the same way: unknown names
(with spelling hints), wrong parameter lists, unknown types and bounds. At
most 100 are printed per program. The exit status is 1 if there are any;
`prog.ray_it` is then not written. A syntax error (in the program or the
`.ray_t` file) is reported alone, as the compiler does.

Warnings (`file:line:col: warning: message`, with the source line, and
notes) are not errors: the program is still checked, run and served. With
errors they are listed among them; without, they are printed (on standard
output) and kept as comments after the header of `prog.ray_it` (and of the
types `--print` prints). The browser REPL marks them in what is typed as
it marks type errors, in a softer color (amber, a dotted line).
`bin/raisin` prints them on standard error each time it runs the program
(`warningsIn` in host/warnings.mjs), and so does bin/raisin serve, at the start,
naming the program that it derives.

### Fields that keep their value

One check gives a warning: a field of a relation that keeps its value on an
event, where it looks as if it stepped.

    a count on new(start) or (count is not None and tick is not None):
        id id: start.count_id
        n: start.n if new(count, start) else n + 1

A tick updates the count, but n reads nothing that comes with a tick, so it
isn't computed again ("Partial updates"): it stays as `start` gave it. The
warning is at `n + 1`. To count the ticks, name them: `else n + 1 if tick is
not None else n`. If n is to stay, say `else n`.

- It is given for a value that the field has when no event that the field
  names has come (the `else` of an event's test, or what follows `??`), where
  some event that `on` takes updates the member and the field isn't computed
  then, and where that value reads no other variable and is made from the
  field itself (`n + 1`, or a function given n or the count), from
  `previous(count)` or from the list of members.
- Totals get none: `total + (fill.qty ?? 0)` adds nothing when no fill comes.
  Nor does a value that is the field itself, one that reads only other fields,
  or one that reads a variable that isn't an event (`total + rate`).
- Not looked at: fields of nested blocks, lone blocks, and definitions with a
  `for` ("Several from one").
- Code: typecheck/stalls.ray, `_warn_stalled` in typecheck/infer.ray. Tests:
  tests/types/stalled_field.ray, tests/extensions/stalled_warning.ray.

The checker also reports operators mixed without parentheses where their
precedence is not a shared convention (`a & b == c`, `not x == y`,
`x / y * z`, `n ?? 0 == 1`), and spacing that contradicts the precedence
(`a+b * c`): see [PRECEDENCE.md](PRECEDENCE.md).

### In the REPL

The REPL (`bin/raisin repl`, and the one in the browser) has the
checker too. It checks the session as typed, in which `_` may hold values
of different types from one input to the next.

    >>> def area(shape):
    ...     return shape.width * shape.height
    ...
    >>> box = struct(width = 2, height = 3, name = "box")
    >>> .type area
    def area[T: Mul[U, V], U, V, **R](shape: struct[width: T, height: U, **R]) -> V
    >>> .type area(box) / 2
    float
    >>> .type lambda r: r + struct(id = 1)
    [**R](r: struct[**R]) -> struct[id: int, **R]
    >>> .check on
    type checking of inputs is on
    >>> area("box")
    <input 3>:1:6: error: argument 'shape' of area(): expected struct[width: _, height: _, ...], got str
          | area("box")
          |      ^
    <input 1>:2:17: note: struct[width: _, height: _, ...] is expected because of this (.width is used here)
          |     return shape.width * shape.height
          |                 ^

- `.type expr` prints the type of an expression without evaluating it
  (what is still unknown in it is shown as type parameters, as for a
  def); `.type name` prints the declaration of a name of the session.
- `.types` prints the types of everything defined so far, as a `.ray_it`
  file would have them.
- `.check on` checks each input before it runs: one with type errors is
  reported and not run (so not kept). `.check defs` checks only the
  inputs that define a function (a `def`), whose body doesn't run when
  it is entered, so that its type errors would otherwise wait for a
  call; editing an input in the browser (`.edit N`) checks it the same
  way. `.check off` runs everything, but in a session with reactive
  variables, or for an input that defines one: those are always
  checked, as bin/raisin checks a program with reactive variables
  ("Static types"). Checking is on from the start, in the terminal REPL
  (`--checkdefs`: defs, `--nocheck`: off) and in the browser.
  Updates of reactive variables (`x : 5`) are not checked: they are
  literals, which the program checks.
- Modules that the session `load()`s are checked with their `.ray_t`
  files, if they have any; the session itself has none.
- Protocol buffers: `bin/raisin repl --descriptor_set=set.binpb` gives
  the session the descriptor set, for the compiler (proto.file() opens
  its files) and for the checker, which then types the proto module's
  values from the schema ("Protocol buffers" above), in `.type`, `.types`
  and `.check`; Tab completion offers a file's messages and enums, a
  message's fields, an enum's values, `append` on a repeated field, and
  a message's fields as keyword arguments of its descriptor's call
  (`p3.Scalars(`). In the browser REPL, the **Schema…** button loads a
  descriptor set file (its .proto files are listed beside it; ✕ removes
  it): it is saved in the browser apart from the session, so `.reset`
  keeps it, and loading or removing one replays the session with it
  (web/repl.js, web/repl_worker.js). Tests: tests/repl/proto.in,
  proto_complete.mjs.
- Tab completion, in the browser REPL (the Tab key, or the Tab button on
  a touch screen): after a `.`, the fields of a struct or the methods of
  a builtin type, found from the *type* of the expression before the dot
  (`box.`, `boxes[0].name.up`, `d.get("k").`), which is inferred, not
  evaluated; anywhere else, the names of the session, builtins and
  keywords (and the names in the lines of a block being typed), and at
  the start of a line the commands. One candidate is inserted; of
  several, what they have in common, and if that adds nothing they are
  listed, with their types if they are few (`width: int`, `append: (x:
  int) -> None`). Where an argument of a call starts (after its `(` or a
  `,`), the parameters the call can name come first, as `name = `, from
  the type of what is called: `greet("a", pu` becomes `greet("a",
  punctuation = `, and `greet(` lists them all with their types; those
  already given, by name or by position, are left out. For a builtin
  only its keyword-only parameters are offered (`sorted(xs, ` gives `key
  = ` and `reverse = `), since the others are positional in starlark-go;
  a call may go on over several lines. At the start of a line Tab indents. Inside a block that
  is still being typed, the expression is typed where it stands, from
  the block's lines so far: loop variables and locals have their types
  (`for b in boxes:` then `b.`), and a parameter of the def being typed
  has only the fields it was used with above (its callers don't exist
  yet). Variables bound on the line being completed itself (an unfinished
  comprehension's) are not known. Code: `complete`
  (session/complete.ray; in a block, the line is replaced by a call
  `_complete_probe_(expr)`, whose argument's type the checker notes), the
  checker's `--attrs`, `--params` (and `--attrs-probe`, `--params-probe`)
  and `--names`, and web/repl.js;
  test: tests/repl/complete.mjs. (The terminal REPL has no
  Tab completion.)
- Code: `typecheck` in session/program.ray runs the compiled
  checker with `--repl` on the inputs as typed (expressions as `_ =
  (...)`), and maps positions back to `<input N>:line:col`. The checker
  is compiled when first needed (the terminal REPL; cached), or fetched
  as `typecheck.wasm` (the browser; web/build.mjs puts it in the site).
  Test: tests/repl/types.in, with both REPLs.

### Drawing in the web REPL

The REPL in the browser, and **Run** on the pages of the repository's files,
draw the shapes that a program gives, with [ThorVG](https://www.thorvg.org):

    give a circle:
        r: 45
        cx: 50
        cy: 50
        fill: "red"

- The shapes are seven of SVG Tiny's, with SVG's coordinates (pixels from the
  top left, y down) and defaults:

  | Shape | Its fields (those in bold are needed) |
  |---|---|
  | `circle` | `cx`, `cy`, **`r`** |
  | `ellipse` | `cx`, `cy`, **`rx`**, **`ry`** |
  | `rect` | `x`, `y`, **`width`**, **`height`**, `rx`, `ry` |
  | `line` | `x1`, `y1`, `x2`, `y2` (and a `stroke`, to be seen) |
  | `polyline`, `polygon` | **`points`**: `"0,0 50,80 100,0"` |
  | `path` | **`d`**: `"M0 0 L50 80 Z"` |

  Each may have `fill`, `fill_opacity`, `fill_rule`, `stroke`, `stroke_width`,
  `stroke_opacity`, `stroke_linecap`, `stroke_linejoin`, `stroke_miterlimit`,
  `stroke_dasharray`, `stroke_dashoffset`, `opacity` and `transform`: SVG's
  attributes, with `_` for `-`.
- The type checker knows these fields and their types (numbers, or a `str`), as
  what ThorVG reads: "circle.fil isn't drawn: a circle has no such field (did you mean
  'fill'?), and nothing reads it". What a `str` holds (`fill: "rde"`) isn't checked.
- `give a circle` draws a circle for each member, so events add shapes, and
  one with the same id fields moves one (the last three lines are what is typed
  at the prompt):

      take a spot
      give a circle:
          id spot_id: spot.id
          cx: spot.x
          cy: 50
          r: 10

      #>>> spot: struct(id = 1, x = 20)
      #>>> spot: struct(id = 2, x = 60)
      #>>> spot: struct(id = 1, x = 90)

- `for` gives several of one kind ("Several from one", in "Reactive variables"),
  from an event's list or from one that is written out:

      give a circle for x, color in [(20, "red"), (60, "blue"), (100, "green")]:
          cx: x
          cy: 50
          r: 15
          fill: color

- A shape that reads no reactive variable is drawn from the start. With `for`,
  `circle` is then the list of them; without, it is one shape, though as a
  relation it has no members (`circle` is `[]`). (The list may be a global, `dots =
  [20, 60]`; with a reactive variable, `dots: [20, 60]`, the shapes are drawn
  when it changes.) `give circle:`, a lone
  variable, is one circle, drawn from the start and again when what it reads changes.
- The mouse (or a finger) on the drawing gives two events to a program that gives
  a shape and takes them: `click` and `move`, each with the place, `x` and `y`, ints, in
  the shapes' coordinates. Here each click adds a dot, and a ring follows the mouse:

      take a click
      give a circle:
          cx: click.x
          cy: click.y
          r: 10

      take move : struct(x = 0, y = 0)
      give ellipse:
          cx: move.x
          cy: move.y
          rx: 15
          ry: 15
          fill: "none"
          stroke: "blue"

  - Each is an input, `click: struct(x = 20, y = 50)`, as if typed: it is saved with the
    session and replayed. A click is shown like one; a move isn't, nor is what it prints.
  - Moves that come faster than the program answers are left out, but for the last.
  - `click.z` is a type error. (Of a variable with a value until then, as `move` here, the
    fields are those of the value.)
  - The canvas is then at least 400 by 300, also before anything is drawn.
- The shapes are drawn in the order of their definitions, each over those
  before. The canvas is as large as what they cover.
- Only the browser draws: bin/raisin refuses a relation that no page or gRPC method
  reads ("Names that something outside refers to").
- Code: typecheck/shapes.ray (the shapes and their fields), `_check_shape` in
  typecheck/gives.ray and `_pointer_inputs` in infer.ray (the checker's `--shapes`), `point`
  in session/session.ray, session/drawing.ray (the
  shapes as an SVG document), web/drawing.js, and web/vendor/thorvg/
  (@thorvg/webcanvas 1.1.4, MIT, as published on npm). Tests: tests/repl/drawing.mjs,
  web/github/test/browser_test.mjs.

### Charts in the web REPL

There too, a program may give charts, as [Vega-Altair](https://altair-viz.github.io)
has them: data, a mark, and what of the data each channel shows.
[CHARTS.md](CHARTS.md) has some to play with.

    sales = [
        struct(region = "north", price = 3),
        struct(region = "south", price = 5),
        struct(region = "north", price = 4),
    ]
    give a chart:
        data: sales
        mark: "bar"
        x: "region"
        y: "sum(price)"

- `data` is a list of structs. `title`, `width` and `height` are as Altair's
  (`height` is 200 unless it says).
- The marks: `arc`, `area`, `bar`, `boxplot`, `circle`, `errorband`, `errorbar`, `line`, `point`,
  `rect`, `rule`, `square`, `text`, `tick`, `trail`.
- The channels: `x`, `y`, `x2`, `y2`, `color`, `size`, `shape`, `opacity`, `theta`, `radius`,
  `text`, `tooltip`, `detail`, `row`, `column`. Each is Altair's shorthand, a field of the data
  with an aggregate (`mean(price)`, `count()`) and a type (`day:T`; `Q`, `N`, `O`), both
  if wanted; numbers are `Q` otherwise, all else `N`. Or it is a block, for more than that:

      prices = [3, 5, 4, 8, 4]
      give a chart:
          data: [struct(price = p) for p in prices]
          mark: "bar"
          x:
              field: "price"
              bin: True
              title: "Price"
          y: "count()"

  with `field`, `aggregate`, `type`, `bin`, `stack`, `sort`, `timeUnit` and `title`.
- All that is written out is checked: the fields of the chart and its channels, the
  mark, the aggregates, and the fields of the data: "chart.y: the data has no field
  'prise' (did you mean 'price'?)".
- A chart of reactive variables is drawn again when they change, and `for` gives several,
  as for the shapes above. A relation's members as data, here of the rows that events add:

      take a sale
      a row:
          region: sale.region
          price: sale.price
      give chart:
          data: [struct(region = r.region, price = r.price) for r in row]
          mark: "bar"
          x: "region"
          y: "sum(price)"

      #>>> sale: struct(region = "north", price = 3)
      #>>> sale: struct(region = "south", price = 5)

- No Python runs: the session makes Vega-Lite's specification, as Altair does.
  Vega (JavaScript, 0.3 MB to download) draws it.
- Code: typecheck/chart.ray (marks, channels, shorthand), `_check_chart` in
  typecheck/gives.ray, session/chart.ray (the specification), web/charts.js.
  web/build.mjs fetches Vega's three packages from npm (their hashes checked).
  Tests: tests/repl/drawing.mjs, web/github/test/browser_test.mjs.

### How it is made

All of it is Starlark, in `typecheck/`, compiled by
raisin (`bin/raisin check` runs it cached, like any
program; it adds only what Starlark can't do: a missing `.ray_t` file
reads as empty, and the exit status).

- `types.ray`: types, rows and labels as dicts with mutable unification
  variables (levels for generalization); printing.
- `unify.ray`: unification. Rows follow the paper's Fig. 10: a field with
  a literal label at the head of one row is looked up in the other
  (`_lookup`: the lookup judgment, with LUtail extending a row variable at
  the tail), with the side condition that stops `(a: int | R) ~ (b: int |
  R)` from looping. Beyond the figure: equal items at either end of both
  rows are unified directly; lookup also works from the end of the rows
  (the mirror image, for rows like `(R | id: int)`); a row variable also
  provides a field when everything after it is fields of other names; and
  where the paper's unification is stuck (a field whose name is a
  variable: `(L: int | R) ~ (x: int, y: int)` has two unifiers) the
  equation waits on the variable and is solved once it is known, e.g. by
  the next argument of the call. `flow` is unification at a use: `T` into
  `T | None`, `int` into `float`, tuples and structs (immutable) field by
  field. Constraints that wait on a variable (bounds) are solved when it
  is; a def generalizes the ones left on its type parameters.
- `stubs.ray`: the parser of the type language (on the compiler's
  lexer), and its conversion to types; the tail check.
- `builtins.ray`: the types of the builtins and methods, in that
  language.
- `proto.ray`: the descriptor set (`--descriptor_set=FILE`; decoded by
  `compiler/descriptors.ray`), and
  the types of the proto module's values from it.
- `infer.ray`: inference over the compiler's AST: scopes, defs on demand
  (cycles of defs by Tarjan's algorithm), narrowing, calls.
- `nones.ray`: with contagious None, what the AST alone tells: reads of
  variables that may be unassigned, and item assignments that can't
  fail.
- `given.ray`: with contagious None, what a def does with a None that it is
  given ("A None given to a def").
- `main.ray`: the command line, diagnostics, the `.ray_it` writer.

### Not covered

- Union types other than `T | None` and those with `Infinity` or `-Infinity`, and recursive types: a type that
  would contain itself (a tree of dicts, a node whose `body` holds nodes)
  is `Any` where it would. A value that is one of several types (an
  instruction that is a str or a tuple) needs to be one type, or `Any`;
  lib/dsl.ray's code fragments are closures for that reason (a fragment
  is a function that appends its instructions to a list, and an
  instruction is one tuple of six elements, whatever its kind).
- Flow typing other than for None and for `type(x)` tests of an `Any`:
  `x = int(x)` for a string `x` is an error.
- An accumulator that starts as an int literal and is added floats that
  only a caller supplies (`total = 0` in a def summing its argument) is an
  int: start it at `0.0`.
- `struct(**d)` has an unknown row (with contagious None, it is `Any |
  None`), unless d is some of a struct's fields, by name ("The type
  system"); a struct passed as `**kwargs` and the count of `*args` are not
  checked. (The values of `**kw` go to every parameter not given otherwise,
  as `*args`' elements go to every positional one, except that a dict
  used as a record gives each entry to the parameter of its name; `zip(*rows)` is a
  `list[tuple[T, ...]]`, `min(*xs)` and `max(*xs)` are of xs's elements,
  and `dict(**kw)` is a `dict[str, V]`.)
- A field that follows a row variable is taken to be visible: `struct[**R,
  id: int]` doesn't unify with `struct[id: str]`, though `R = (id: str)`
  would shadow the `id: int`.
- Type errors don't stop the compiler: checking and compiling are
  separate commands.

Tests: `tests/types/` (`tests/types.sh`): programs with their expected
types (`.ray_it.expected`: a `.ray_it` is the checker's output, which
.gitignore leaves out), or their expected diagnostics (`err_*.ray`,
`.err`), checked by the interpreted and by the self-compiled checker,
and round trip (each `.ray_it.expected` used as the `.ray_t` must
reproduce itself);
`tests/types_test.ray`: unification, case by case;
`tests/typecheck_all.sh`: every `.ray` and `.star` file in the repository,
checked as it is run (`--starlarkcompat` for the tools and for
starlark-go's programs). raisin's own code is a gate: each of its
checks must be ok (0 errors), and the modules that have reached 0 in
raisin's dialect are checked so too (its list DIALECT). No count of
errors is recorded for raisin's code. A test program must give its
result recorded in `tests/typecheck_all.expected`: ok, or its errors
(`--update` records a change). The note at the top of the script says
which changes need tests.

## Serving reactive programs

How to install, run, upgrade and back up a server is in [OPERATIONS.md](OPERATIONS.md).

    host/zig/build.sh
    bin/raisin serve examples/order/order.ray      # http://localhost:8080/

`bin/raisin serve prog.ray` runs a reactive program and serves pages made
from HTML templates (the language of `template/`, see
template/README.md) next to the program. `bin/raisin build --serve prog.ray -o SERVER` makes one native program of the
two, with its pages and descriptor set in it: `./SERVER --addr=:8080` (design/native.md, "Native servers"). Every page sees every reactive
variable of the program, and a form posted to a reactive variable that
reads no other becomes a line of the program's standard input.

    an order:                 # order_request: what the forms send
        id id: order_request.id   # an order's key is its request's
        id order_request_id: order_request.id   # (and a request with a key changes its order)
        clordid: str(order_request.id)
        symbol: order_request.symbol
        qty: order_request.qty
        price: order_request.price
        lastupdate: order_request.time
        version: (previous(order).version ?? 0) + 1

- While you write it, `bin/raisin watch serve [options] prog.ray` serves it, and goes over to the program each time that it is saved, or what it loads, its
  annotations, its pages or its descriptor set. That is an upgrade as `bin/raisin serve --upgrade` does it: the state stays, each save is a
  release, and if there is something wrong with it, that is said and the server goes on as before. A change that can't go on from the state is
  refused so too; with `--mode=play` the new program is given all events again, on a copy of the journal. With `--journal=none` the
  server starts again, without its state, once the program has no type errors. It takes about half a second for a small program, and a second for one like the
  exchange; in the first 20 seconds, and on other systems than Linux, 1 to 2.
  (`bin/raisin watch prog.ray` runs a program that isn't served, in about 0.1 s after a small one is saved. If it still runs, it is stopped first.)
- Routes; nothing is named by convention but `/user`, `/login`,
  `/logout` (with users), `/admin` and `/api`, below:

  | request | answer |
  | --- | --- |
  | `GET /<page>` | the template `<page>.html` (`/` is `index.html`), with every reactive variable. No other file beside it is served, but for those in the next lines |
  | `GET /<file>.css` (`.js`, images, ...; also `/static/...`) | that file of the templates' directory, as it is ("Static files") |
  | `POST /<name>` | a new value for reactive variable `<name>`, then a redirect back (303) |

  A page that doesn't exist is 404. A POST to a reactive variable
  computed from others, or to a relation of errors (`order_error`), is 405 ("order is computed from other reactive
  variables: it can't be posted to"), to a name that isn't one 404 (the
  answer lists those that can be posted to); another method is 405.
- Variables: a relation is its list of members (`$for="order"`, then
  `$order.symbol`), a lone variable its value (None, shown as nothing,
  until it has one), and `x_error` is there for each relation x. A query
  parameter named like a relation, `edit?order=3`, makes that variable the
  member with that key (its `id`) instead (404 if there is none); so
  does one named like a list a variable computes (by its members' `id`). `?slot.day=Monday&slot.prep=bath`
  selects by fields instead: the last member whose fields, as text, are
  those (404 if none is). And `query` is the query's parameters, as text:
  `$query.contact` (one a template names but the query hasn't is `""`),
  so a GET form can carry what a user chose from page to page without
  the program storing it (examples/spa/: a day, then a time, then
  payment). The template language HTML-escapes the strings it
  substitutes.
- A name that a page reads needs `give` before its definition in the
  program (`give task`), and a component that a page asks, before its def
  (`give def orders_of`); they are checked: "Names that something outside
  refers to". A name that a form posts to is taken (`take an
  order_request`): "Names that something outside gives values".
- Components on a page: the program's components ("Asking a component"
  under "Reactive variables") are asked by `$for` and `$if`, with what the
  page has as arguments:

      <form><input name="who" value="$query.who"></form>
      <tr $for="orders_of(query.who, least = query.least).rows">
        <td>$orders_of.rows.id</td><td>$orders_of.rows.name</td>
      </tr>
      <p $for="orders_of(query.who)">$orders_of.total in all</p>

  Without a path after it, the answer is one struct, and `$for` is a name
  for it. Text is converted to the type of the parameter's default, and an
  empty text for a number is as if it weren't given (a field left blank).
  If a component refuses (`fail`) or can't be asked, or an argument doesn't
  convert, the page is that text, with the status 400; if it breaks, the
  status is 500, and the server's log says why. A page asks each question
  once, however often it has it.
- A POST to `<name>`: if its definition is a struct block, the form
  fields named like the block's fields are converted to the type of the
  block's value when that is a literal (an int, a float, a bool, a case
  without values, else a string; text that doesn't convert is an error) and sent as `name :
  struct(...)`, which the program gives to the block's constructor
  (fields not sent keep the block's values; see "Constructors" above).
  A field `time` the form doesn't have is the time of the request (UTC,
  RFC 3339: there is no clock in the language, and this way the journal
  has the times too). A field `id` names the member to replace: the member's other fields are sent too, so
  a form need only send what it changes; without it the program gives a
  new one. A
  variable that isn't a struct block takes the form field named like it.
  Other form fields are not sent.
- Types from the forms: the templates' forms (`<form method="post"
  action="/name">`) say what they send to `name`, and of what type, by
  their inputs:

      <input name="symbol" required>                              symbol: str
      <input name="qty" type="number" min="1" step="1" required>  qty: int
      <input name="price" type="number" min="0" step="any">       price: float | None
      <input name="urgent" type="checkbox">                       urgent: bool

  A `number` (or `range`) input is an int if its `step` (1 unless
  given) and `min` are whole numbers, else (`step="any"`, `step="0.01"`)
  a float; a `number` that isn't `required` may be left empty: `T |
  None`. A checkbox is a bool (not checked: False); radio buttons,
  `select`, `textarea` and any other input are a str (radio buttons `|
  None` unless required). Buttons, disabled inputs, `id` and
  `<relation>.<field>` aren't fields. When several forms post to the
  same name, a field that a form without an `id` lacks is `| None`
  too (a form with one edits a member, which keeps the fields the form
  hasn't); forms that disagree on a field's type stop raisin serve at the
  start. So the program needn't define what a form sends: in
  examples/order/order.ray, `order_request` is an implicit relation
  (see "Relations" above), and its members have exactly the forms'
  fields, `id`, and `time` (the request's, unless a form has a field
  `time`): `struct[id: int, symbol: str, qty: int, price: float, time:
  str]`. A number left empty isn't sent: the member doesn't have the
  field (standard input can't give a None), which reads as None, so the
  program says what it means instead: `price: order_request.price ??
  0.0`. For a struct block, a field the forms type is converted to the
  type of the block's literal, or, when the block's value isn't a
  literal, to the forms'; one left empty keeps the block's value. A form
  posting to a name the program neither defines nor reads fields of is
  a warning, at the start.
- Checking the types: `bin/raisin check --forms=DIR prog.ray`
  (DIR: the templates; raisin serve's default is the program's directory;
  raisin serve does this before it starts, and doesn't serve a program with
  type errors; there is no way around it)
  types an implicit relation that the forms post to from them (its key,
  the fields, `time`; a field read that no form sends is an error:
  "struct has no field 'note'; it has 'id', 'symbol', 'qty', 'price',
  'time'"; so is a read of a field that a member may lack other than
  before a `??`, which would make the update fail: "order_request.price
  is read other than before a ??, but a member may not have it"), and
  checks what a form sends to a source the program
  defines against it ("what form field qty sends to fill.qty: expected
  int, got float", at the input, with a note at the block's value; an
  int fits a float). (typecheck/main.ray takes the files instead:
  `--form=FILE`, one for each.) Code: template.ray's `form_fields` and
  `form_types` (the HTML), serve.ray's `analyze` and `_post`,
  typecheck/infer.ray's `_form_inputs` and `_form_outputs`.
- Field templates over forms: the fields of an implicit relation that
  forms post to are known (the forms', its key and `time`), so a field
  template can read it without listing them (see "Field templates"):

      paid from(card) or from(bank):                       # card.html posts to /card, bank.html to /bank
          key: "card-%d" % card.id if card is not None else "bank-%d" % bank.id
          *field: card.field if card is not None else bank.field   # amount, time: what both forms send
          account: card.number if card is not None else bank.iban

  raisin serve lists them in its copy of the program (`*field in amount,
  time:`), and the type checker (`--forms`) expands the template the same
  way. The relation that didn't fire reads as None ("Triggers"). Each
  makes a payment (`a payment:` with `id id: paid.key`, `amount:
  paid.amount`...), with a key of its own, as card's and bank's both
  count from 1. Example:
  examples/payment/, whose page shows one form or the other by a
  reactive variable, `<div $if="method" $else="card.html bank.html"/>`.
  Code: ext/field_template.ray (`known`, `listed`), serve.ray
  (`_list_template_fields`), typecheck/infer.ray (`_form_fields`).
  Tests: tests/types/forms_template.ray,
  tests/serve/forms/ (in tests/serve.sh), tests/types/forms.ray,
  err_forms.ray.
- Checks: what an input says of its value (`required`, `min` and `max`
  of a number, `minlength` and `maxlength`, `type="email"` and
  `type="url"`, a `select`'s options and a radio group's values) the
  server checks too, as a browser can be bypassed: "qty must be at least
  1", "side must be one of 'buy', 'sell'". When several forms post to a
  name, what any of them would let through is let through (the smallest
  `min`, `required` only if all require it). A check that involves
  several fields, or the program's data, is the program's: an update
  that fails (`fail("an order's value is at most 1,000,000")` in a
  function a field calls, or any other error that leaves an unhandled
  None) isn't applied (see "Atomic updates"), and the answer is the form
  again with the error's message (`fail`'s text); if several variables
  fail, with each one's. The fields that would have been None (`x_error`'s
  `field`) are marked as wrong, if the form has them.
- Errors in the form: a POST that fails renders its page again with
  `error` (every problem, separated by `;`), and with the form that
  posted showing what was typed (inputs' values, textareas, selects,
  checkboxes and radio buttons; hidden inputs keep the page's), and the
  fields that are wrong marked `aria-invalid="true"` (style.css outlines
  them). Code: template.ray's `refill`.
- Where a POST goes next: `<form method="post"
  action="/order_request?next=/">` redirects to `/` when it works; in
  `next`, `{id}` is the key of the member the update made or changed
  (`?next=/edit?order={id}`: the order just made). Without `next`, back
  to the page it came from. Only paths of this server (`/...`).
- Deleting: a relation's field `del` deletes its member (see
  "Relations"); a form says when, with a field of its own:
  examples/order/edit.html's second form sends `cancel=yes` with the
  order's key (as `id`), and the order is `del: (order_request.cancel ?? "") ==
  "yes"`.
- Forms that edit a member show it: a form with an input `id`
  (hidden, `name="id" value="$order.id"`) that posts to a relation the program doesn't
  compute (a source, as `order_request`) gets that member's values, as
  the form would send them: text inputs their value, checkboxes checked
  if True, a select's option chosen. So an edit page needn't write
  `value="$order.symbol"` (it may: the member's value wins), and can show
  what a template can't say, a checkbox's state. Code: serve.ray
  `_page`, template.ray `refill` (with a function of the form's id).
- Lost updates: a form field `<relation>.<field>` (say a hidden `<input
  name="order.version" value="$order.version">`) is a precondition: the
  relation's member with the posted key must still have that value (as
  text), else 409. So a form filled in before someone else's change fails.
- A POST sent twice: "Repeated events" (`take a fill on unique exec_id`).
- Answers: a POST that works redirects (303) to the page it came from
  (its Referer, if on this server; else `/`). One that fails renders that
  page again with the variable `error` (422, or 409): the field that
  didn't convert, the conflict, or the program's error for the line.
- How it is made. serve/serve.ray is all of it but the HTTP: `bin/raisin serve`
  (host/zig/serve.zig; its HTTP: web.zig, tested by tests/http.mjs) calls its
  `handle(server, request)` for every request, one at a time. serve.ray
  is written in raisin's own dialect (contagious None: `x is None`, `x ??
  default`, and system/host.ray's `same(a, b)` for an == of values that
  may hold None), compiled to Wasm by raisin (serve/main.ray, the
  functions a host calls by name, with `--test --recursion`), and run in the
  server's own process. What
  serve.ray has of its host is system/host.ray's and serve/host.ray's: JSON in raisin, files,
  the program's input and output, and the questions that the host answers (the time, the keys that hash passwords and sign
  cookies). A browser runs the same Wasm (NOTES.md, "Serving in a
  browser"). serve.ray reads the program through compiler/reflect.ray,
  which parses it with the compiler's parser (NOTES.md, "A reflective
  API"; to find the reactive variables, which read others, and the fields'
  types; and the templates, for their forms), and runs it as
  `bin/raisin --changes=live` would (on a copy, `<name>.serve.ray` next to it, with
  the fields of field templates listed, and a definition that reads
  `transaction`, so that the program has it), which prints the change
  feed ("The change feed") among the program's lines:

      %order + struct(id = 3, product = "pear", qty = 2)

  It keeps a relation's members by key, and the text of any other value
  until it is asked for, so that an update costs the server what it
  changes, not what there is. (A page reads the variables that its
  templates show.)

  The program runs in serve.ray's own process and thread, which calls it
  with each request's line (host/zig/serve.zig: journal,
  releases and all, but called when there is a line in place of waiting for
  one). Killing
  that process, a program that never ends an update, or one that uses up
  the memory, stops the pages too.

  Pages beside gRPC: a server that serves gRPC methods and pages follows only
  the variables that gRPC needs (serve/grpc.ray's `plan`, its `feed`) while no
  page is asked for, so that a request's update doesn't have to tell, and
  serve.ray to take in, what no one looks at. The first page (or form, or
  `/api`) has it follow all of them, which costs their values once, and after
  1,000 lines given to the program with no page between it stops again
  (serve/serve.ray's `_follow`, `rest` and `IDLE`). Pages show the same as if
  it always did. With several copies all are followed. Test: tests/pages.mjs.

  In that one thread the feed gives serve.ray the values themselves, in
  place of their text: a line has a NUL and a number (`%order + \0` and 0, say),
  and serve.ray asks for the value of that number (`test_value`, and
  `test_data` for a copy of its own, structs as dicts). This works as the types
  that values are made of are declared first in every program, in the same
  way (lib/runtime.ray's add_value_types), so WebAssembly takes a value of
  one for a value of another. A program compiled by another version, whose
  types are others, writes text (host/wasmhost.mjs's Values).

  After each request's line serve.ray sends `.echo %serve sync <n>`, which
  bin/raisin doesn't pass on to the program (nor journal) but prints
  once the program asks for its next line: the end of that update's
  output, without an update of the program's own (which would be an
  event, and change `transaction`). (Servers before it set a variable,
  `_serve_sync : "<n>"`, which the copy still defines, for their
  journals.)

  (The program's own lines can't pass for the feed's, nor for the end
  of an update: raisin puts another `%` before one that starts with
  `%`, which serve.ray takes off for its log.) The feed's values are
  read back with the compiler's parser (one that
  isn't made of literals and structs is kept as its text), and kept as
  the program has them (a relation's members by id, in the order they
  last changed). The compiler
  and the runtime are untouched, and the program is an ordinary reactive
  one: it runs the same from a terminal.
- Styles: examples/order/style.css is a generic, classless stylesheet
  for pages written in plain semantic HTML (`header`, `nav`, `main`,
  `table` with `thead`/`tbody`, `form` with `label`s, `footer`, `time`,
  and `role="alert"` for the error); light and dark. Copy it next to
  another program's templates and link it.
- Options: `--addr=HOST:PORT` (default `localhost:8080`),
  `--templates=DIR` (default: the program's directory), `--journal=FILE`
  (default: the program's name with `.journal`, beside it, also for `--upgrade`,
  `--rollback`, `--backup` and `--restore`, which take the program for that; `none`:
  nothing is kept; one server at a time can use it, by a lock on FILE.lock:
  host/zig/serve.zig; test: tests/journal_serve.sh)
  (the data is back after a restart; what a rollback
  needs is kept in FILE.releases: "Releases"), `--rollback` ("Rolling
  back"), `--join` ("Backups"), and the compiler's
  `--starlarkcompat`, `--globalreassign`,
  `--recursion`. `--now=TEXT` fixes the time, for tests.
- Users: a form that posts to `/user` (signing up) makes the program
  one with users, as Django's auth does. examples/tasks/ is one:

      a user:              # what signup.html's form sends, and keeps
          name: ""
          password: ""

  - Signing up: a POST to `/user` without `id` needs a `name` that no
    user has and a `password`; the server replaces the password with its
    hash (PBKDF2-SHA256, salted: the program, its journal and its pages
    never see a password), sends the member to the program, and logs the
    new user in. With `id`, it changes that user, only if it is the user
    logged in (else 403); an empty password leaves it as it was. The
    user relation's other fields are the program's (a profile).
  - Logging in and out: `POST /login` with `name` and `password` (a
    form on login.html, say) sets a session cookie (signed with the key of
    `--secret=FILE`, by default the journal's name + `.secret`, made if
    there is none; HttpOnly, SameSite=Lax, two weeks), then redirects as
    `?next=` says (or as the `next` of the login page's own query: a
    request that needs a user is sent to `/login?next=<where it came
    from>`); a wrong one renders the page again with `error`. `POST
    /logout` forgets it (to `/`, unless `?next=`).
  - `me`: every page has the user logged in (their member, without
    `password`), False when there is none:
    `<nav $if="me" $else="account.html anonymous.html"/>` (an `$if` with
    alternatives takes any value by its truth). The `user` relation's
    members are without `password` too.
  - `user`: every POST but to `/user` needs a user logged in (else a
    redirect to `/login`, if there is a login page; else 403), and its
    member gets the field `user`, the user's name (whatever the form
    says): an implicit relation's members have it (the type checker
    knows: `str`), and so does a struct block with a field `user`.
    Except: the names in the reactive variable `anonymous_posts` (a
    list of strings) take posts from anyone, the user `""` when no one is
    logged in (`anonymous_posts : ["appointment_request"]` in
    examples/spa/, whose visitors book without an account). Signing
    up is open only if `"user"` is among them, or for the first user. Who may
    do what is the program's to say, with `fail`: in examples/tasks/,
    only a task's owner may change it (`owner: owner(previous(task).owner ?? "",
    task_request.user)`).
  - Owners: a member with a field `owner`, or `user` (who posted it),
    is its owner's alone: to everyone else, it isn't there. A page's
    variables leave out the others' members of every relation and of
    every list a variable computes (`board : sorted(task, ...)` is each
    user's own tasks), a selection (`?task=3`) of someone else's member is
    404, a form isn't filled from one, a POST with its key is 404 (the
    program never sees it), and `/api` leaves them out as pages do. No
    one logged in owns nothing. A component that is asked sees what a page does: the others'
    members aren't in the relations, the lookups and the lists that it
    reads, so `len(order)` is how many are one's own. (Any other value that
    a definition computes, a total or a dict, is there as it is, for all.)
    The users in `admins` see everything. So
    "my orders" is `owner: order_request.user` in the program, and the
    page lists `order`. (A list inside a member isn't filtered: a page
    shows what such a value holds.)
  - Forged requests: a POST whose `Origin` (which browsers send) isn't
    this server is 403, besides the cookie's SameSite.
  - Not covered: permissions and groups beyond what a program computes;
    resetting a forgotten password (no mail); ending other sessions (a
    cookie is good until it expires, or the key changes); pages only some
    users may see (a page shows what its template does: `$if="me"`);
    sharing a member with some users but not all.
  Code: serve.ray (`_me`, `_users`, `_login`, `_logout`,
  `_same_origin`), host/zig/auth.zig (hashes, signatures),
  template.ray (`server_fields`, also the type checker's). Tests:
  tests/serve.sh, tests/serve/tasks.out.
- Admin: `/admin` is made by the server for every program, as
  Django's admin site is, from what the program and its forms already
  say (there is nothing to register or configure):
  - The index: the relations the forms post to ("Data", each with Add
    and Change), those the program computes ("Computed"), and the lone
    variables ("Values", each with its value), with the number of
    members and of errors (`x_error`, a red badge); beside them, the
    recent changes ("Recent actions"). Every other page has the
    variables in a list beside it (with a filter as you type), breadcrumbs,
    and who is logged in (Log out, View site).
  - A relation's members (`/admin/order`): a table, the key's column
    linking to the member's page; booleans as icons, None as a dash, times
    as a person reads them; columns in the order the definition has its
    fields. Searched (`?q=`: each word in some field), sorted by a column
    (`?sort=qty`, `?sort=-qty`), 50 to a page (`?page=2`, with the pages'
    numbers, or `?all=1`), and filtered (Django's `list_filter`, chosen
    by the values: a field that is a bool, or has at most 12 values that
    members share, `?f.done=yes`; a field of dates or RFC 3339 times,
    `?d.updated=today`, or `7d`, `month`, `year`), each filter with its
    counts. `?format=csv` and `?format=json` are the members shown (all
    pages), as a file. Members chosen with their checkboxes get an action:
    export them (CSV, JSON), or delete them (below). What the program's
    comment just above the definition says is the page's description, and
    the variables it is computed from, and those that read it, are links.
  - A member's form, for a relation the server can post to (a source:
    `order_request`, `user`): `/admin/order_request/new` adds one,
    `/admin/order_request/3` changes it. An input per field, as the
    site's forms ask for it: their checks (`required`, `min`, `max`,
    `minlength`, `maxlength`) and their widgets (a select's options, a
    date, a time, a textarea, an email ...). A field a form posts hidden
    (examples/spa/'s pick_pay.html carries what earlier pages chose) is
    asked for as any page of the site asks for it, a GET form's too
    (`slots.prep`'s radio buttons are prep's select, with their labels;
    a checkbox `value="yes"` sends `yes`, or `""` unchecked); a text
    whose values are all times (`06:10`) or dates, or, with no values
    yet, whose comment is one (`opening: ""  # 18:00`), is a time's or
    a date's input: as Django's, a text with Today and a calendar, or Now
    and a clock, beside it, each opening a little box to choose from (a
    `datetime-local` is a date's and a time's, joined). Else by the
    field's type; the
    label in words ("First come first served"), bold if required; the
    field's comment in the program (`name: item.name  # what the shop calls
    it`) and its type under it; `id`, `user`, `owner` and `time` shown,
    not changed (the server fills them). Save and add another, Save and
    continue editing (`?next=/admin/x/{id}`), Save (the default: Enter). The forms post as a
    template's form does, so the forms' checks and the program's rules
    apply (an admin can't do what the program forbids), and a failure
    shows the form again, with what was typed and what is wrong. A
    member made from another relation's, key for key (`id id:
    order_request.id`), is shown read only (`/admin/order/3`), with a link
    to the member it is made from, which is the one to change; and each
    shows the other ("Related"), and the members of other relations with
    a field `order_id` naming it.
  - Deleting: the program says how, with its `del`; the admin finds a
    `del` a form can say, `(order_request.cancel ?? "") == "yes"` (or a
    checkbox, `item.gone ?? False`), of a relation whose members have the
    key of the source's (`id id: order_request.id`). Then the member's
    page has Delete, which asks first (Django's "Are you sure?", listing
    the members of other relations that name it), and posts `id=3&cancel=yes`
    to the source, as the site's form would. Several at once: the action
    "Delete selected orders", which asks too. A relation without such a
    `del` has no Delete.
  - A lone variable (`/admin/admins`): its value; a list of structs
    (`board : sorted(task, ...)`) as a table, as a relation's. For a
    source, a form: a bool a checkbox, a number or a string an input, a
    list or a dict a textarea of JSON (`["alice", "bob"]`, which must be of
    the type the value has); a lone struct block, its fields' form, as a
    relation's member's. (`POST /admin/<name>` with `value`.)
  - What an admin's post did is said on the next page ("The order “IBM”
    was added successfully.", "Successfully deleted 2 orders."), before
    what the program printed (see "Messages").
  - History: every POST that works (the site's forms, `/api` and the
    admin's) is an entry: when, who, what (added, changed which fields,
    deleted), and through what (site, api, admin). The index shows the
    last ten, a member's page links to its own (`/admin/order/3/history`;
    a member made from a source's has that member's too), a lone
    variable's its own (`/admin/page_size/history`). With `--journal`, the
    entries are kept in `<journal>.history`, a JSON object a line, and are
    back after a restart; without, they last as long as the server.
  - Who may: without users, anyone (as anyone may post); with users, the
    users named in the reactive variable `admins`, a list of names
    (`admins : ["alice"]` in examples/tasks/; it could be computed from
    the users); anyone else is sent to log in, or 403. An admin may change
    any user (not passwords: an empty password keeps it), and sees
    everyone's members (see "Owners").
  - Looks: serve/admin.css (light and dark, as the system says or as the
    header's toggle chose; narrow screens too) and serve/admin.js, which
    only adds conveniences (the theme toggle, the list's filter,
    choosing all rows and shift-click, a warning before leaving a changed
    form): every page works without it.
  - Not covered: inlines (a member's related members edited on its page),
    deleting where the program has no `del` a form can say, permissions
    per variable (an admin may do all), a history of what came before the
    server kept one (the journal has the lines, not who sent them).
  Code: serve.ray (`_admin`, `_admin_post`, `_changelist`, `_filters`,
  `_change_form`, `_detail`, `_delete_page`, `_value_page`, `_log_post`;
  `analyze` finds the comments, `key_of` and the `del` rule), serve/admin.ray
  (the HTML), template.ray (`_checks`' `widget`, `input_widgets`). Tests: tests/serve.sh
  (tests/serve/admin/, tests/serve/admin.out; tests/serve/tasks.out).
- Asking a question: `/admin/ask`, for whoever may use `/admin`, answers an
  expression that is typed there, which the program needn't have
  foreseen. It is one of the program's language, and reads its variables as
  they are now:

      least = 5
      [struct(name = customer[o.customer_id].name, qty = o.qty)
       for o in order if o.qty > least]

  - The answer is a table if it is a list (a column for each field of a struct,
    or each value of a tuple; the first 1,000 rows), or a file, with the
    buttons CSV and JSON. Ctrl-Enter asks.
  - Before the expression there may be definitions, `name = value` (whose
    value may read variables too) and defs (which are given what they read,
    as any def is). They stay for the questions after it, in a second box on the
    page, where they can be changed or removed: a new definition of a name
    replaces the old one. The server doesn't keep them.
  - It can call the program's functions and ask its components,
    `orders_of("3").rows`. In fact it is a component ("Asking a component",
    under "Reactive variables"), and what can't be read there can't be
    here: `transaction`, `previous(x)`, events that are gone once used.
    One worth keeping can be put in the program as it is, as the field
    of a component.
  - It is type checked, with the program, before it is asked: a field misspelled
    is an error, with its place.
  - It changes nothing, and can't hold up the program: `order : ...` and
    writing files are refused, and it reads no file but those that the program
    read when it started. It is answered by a process of its own, on a copy of the
    program's state, made from the journal's saved state and the lines after it. So
    the server needs a journal. With 100,000 orders of 10,000 customers, that
    takes 1.5 s, when the state has them all.
  - It is stopped after 10 seconds, or when it takes over 1 GB of memory,
    and before that if compiling it, or copying the state, takes over a
    minute. One question is answered at a time; another is told to
    wait.
  - Admins see everyone's rows, but not the hashes of passwords, which read
    `"(hidden)"` wherever they were copied to. The server's log says what was asked,
    and by whom.
  - A program with a variable called `ask` has that variable's page there instead,
    and no prompt.
  - Code: serve/prompt.ray (the program that a question is made into, and the
    page), serve.ray (`_prompt`), host/zig/serve.zig.
    Tests: tests/serve.sh ("the admins' prompt"), tests/prompt.mjs.
- JSON: `/api/<name>` is every reactive variable as JSON, for clients
  other than browsers' pages (a script, a page's own JavaScript, an
  app). `GET /api` lists the names (whether each is a relation, and a
  source); `GET /api/order` is the relation's members, `?id=3` the one
  with that id (404 if none), a lone variable its value. `POST
  /api/order_request` with a JSON object (`Content-Type:
  application/json`) is a form posted to `/order_request` with those
  fields (true: a checked checkbox; false and null: not sent), checked
  and converted as one is, and answers `{"value": <the member made or
  changed>}`, or `{"error": "qty must be at least 1", "fields": ["qty"]}`
  with the status a form would get (422, 409, 403). With users, only for
  a user logged in (log in with `POST /login` and keep the cookie; else
  401), the field `user` given as for a form; users without their
  passwords. A component is asked with `GET /api/orders_of?who=3&least=5`,
  which answers its fields, `{"rows": [...], "total": 12}`; `{"error":
  "least must be a whole number"}` and 400 if it is asked wrongly, refuses
  (`fail`) or can't be asked, 500 if it breaks. `GET /api` has the
  components with their parameters, so it shows a client every one that the
  program has for its pages. Code: serve.ray (`_api`).
- Messages: what the program says to a POST that works, the new value of
  its variable `message` (a string, or a list of them) if the POST
  changed it, is shown on the page the POST goes to next, and only
  there: the variable `messages`, a list of lines
  (`<p role="status" $for="messages">$messages</p>`), as Django's
  messages framework (in a signed cookie, for one page). A page has
  `messages` always (empty, but after a POST). examples/tasks/ says
  `Saved “...”`.
- Transactions: a page's `transaction` ("Transactions" under
  "Contagious None") is that of the POST it answers, not the program's
  last one (which may be someone else's): on the page a POST that fails
  renders again (`errors` says which fields of which members would have
  been None: `<p $for="transaction.errors">failed:
  $transaction.errors.variable $transaction.errors.field</p>`), and on
  the page a POST that works redirects to (in a signed cookie, for one
  page, as `messages`; with users, without a password's hash); on any
  other page it is None (shown as nothing: put what reads its fields
  under `$if="transaction"`). An answer of `POST /api/<name>` has the
  field `"transaction"` too. These need the program, or a template, to
  read `transaction` (raisin serve's copy of the program reads it, so it
  is always there, as an implicit variable, unless the program defines
  its own). It can't be posted to (405: "transaction is given its value
  by raisin, after each event"), isn't in `GET /api` nor in the admin,
  and a POST that fails says which fields would have been None (`order.left
  would be None`) when the program gave no other reason.
  tests/serve/txn/, tests/serve/txn.out.
- Static files: `GET /<file>` of the templates' directory, or of its
  directory `static/` (`/static/img/logo.png`), with an extension the
  server knows (`.css`, `.js`, `.txt`, `.json`, images: `.png`, `.jpg`,
  `.gif`, `.webp`, `.svg`, `.ico`; `.pdf`, fonts) is that file as it is.
- In production, behind a web server: raisin serve is meant to sit behind
  a reverse proxy (nginx, Caddy, Apache), which does HTTPS, serves the
  static files itself if you like, and passes the rest on.

      bin/raisin serve --addr=unix:/run/tasks/tasks.sock --proxy \
          --journal=/var/lib/tasks/tasks.journal /srv/tasks/tasks.ray

  - `--addr=unix:PATH` listens on a Unix socket (mode 0660) instead of a
    port; `--addr=127.0.0.1:8080` works as well.
  - `--proxy` trusts the proxy's `X-Forwarded-Host` and
    `X-Forwarded-Proto`: redirects, the check of a POST's `Origin`
    (against forged requests) and the cookies follow the address the
    browser used, and over HTTPS the cookies are `Secure`. Only behind
    a proxy that sets both: otherwise a client could claim its own.
  - `--journal` keeps the data (and, beside it, `<journal>.secret`, the
    key of the session cookies: keep it private, and with the journal);
    a restart replays it, from the last state saved in `<journal>.state`
    ("Saved states"), and a changed program goes on from that state if it
    can ("Checking a release"). The
    journal itself keeps every line, so it grows. `--backup=DIR` copies it
    all elsewhere, while the server runs ("Backup and restore"), and
    `--upgrade` brings in a new version of the program while the old one
    answers ("Upgrading a server"). `--mode=play` tries one out on a copy
    ("Trying things out"). SIGTERM stops the
    program between updates, once the requests there are have been
    answered ("gRPC", "Stopping").
  - The server reads a request's headers within 10 s and its body within
    60 s, and closes idle connections after 2 minutes; a body is at most
    1 MB.
  - nginx:

        server {
            listen 443 ssl;
            server_name tasks.example.com;
            # ssl_certificate ...;
            location /static/ { root /srv/tasks; }    # optional: files as they are
            location / {
                proxy_pass http://unix:/run/tasks/tasks.sock;
                proxy_set_header Host $host;
                proxy_set_header X-Forwarded-Host $host;
                proxy_set_header X-Forwarded-Proto $scheme;
            }
        }

  - Caddy (which gets the certificate, and sets the headers itself):

        tasks.example.com {
            reverse_proxy unix//run/tasks/tasks.sock
        }

  - A systemd unit runs it as a service (`Restart=on-failure`;
    `KillMode=mixed`, or systemd stops the processes that run the program along with the server,
    which then can't answer the requests it has;
    `ExecStart=` the command above, from the checkout, with node in its
    PATH). One process serves one program, an update at a time: for
    more programs, more processes, each with its own socket. The site
    must be at the root of its host (templates' links are `/...`).
  Test: tests/serve.sh (a Unix socket, `--proxy`), tests/serve/proxy.out.
- In a browser: the browser REPL's `.serve spa` serves examples/spa/
  (and order, payment, tasks) with no server, serve.ray and the program
  both compiled to Wasm and run by a service worker, the data kept in the
  browser (NOTES.md, "Serving in a browser"; tests/serve_web.mjs).
- Not covered: choosing a member by anything but its key; nested
  blocks from a form (they keep the block's values); forms with several
  values per field or file uploads; authentication without users (it
  listens on localhost by default: anyone who can reach it can post).
- Tests: tests/serve.sh (the requests, with curl) and
  tests/serve/order.out (the expected responses), on examples/order/;
  tests/serve/forms.out, on tests/serve/forms/; tests/serve/payment.out,
  on examples/payment/; tests/serve/refused.out, on tests/serve/refused/
  (a POST that only a lone variable refuses).

## gRPC

    bin/raisin serve --addr=none --descriptor_set=examples/grpc/shop.binpb \
        --grpc=localhost:50062 --grpc_target=shop.Prices=localhost:50061 \
        examples/grpc/shop.ray

`bin/raisin serve` also serves a reactive program over gRPC and makes gRPC
calls for it, from the services of a descriptor set (`protoc
--include_imports --descriptor_set_out`). Requests, replies and calls are
members of relations named after a method, so a program serves or calls
`M` (any method of the descriptor set's services that takes one request) by defining or
reading these relations:

| relation | what it is | who makes it |
| --- | --- | --- |
| `M_request` | a request the program serves | raisin serve (an implicit relation, or one the program defines; the program takes it: `take an M_request`) |
| `M_response` | the answer to it: the member that names the request (or a message of its stream: "Streams") | the program: defining it serves `M` |
| `M_call` | a request to make: each new member is a call | the program: defining it calls `M` (with `--grpc_target`) |
| `M_reply` | the reply to a call | raisin serve, if the program reads it (and takes it) |
| `M_failure` | a call that failed: `code`, `message` | raisin serve, if the program reads it (and takes it) |

    # prices.ray: a server
    a Quote_response:
        id Quote_request_id: Quote_request.id   # the request it answers
        sku: Quote_request.sku
        price: PRICES.get(Quote_request.sku, 1.0)

    # shop.ray: a server that calls another before it answers
    a Quote_call:
        id id: Place_request.id                 # the call's key is the request's
        sku: Place_request.items[0].sku
        customer: Place_request.customer        # not sent: it comes back in the reply
    a Place_response:
        id id: Quote_reply.Quote_call_id        # and so is the answer's
        status: "%s at %s" % (Quote_reply.customer, Quote_reply.price)

- Messages are structs of their fields: a nested message is a struct, a
  repeated field a list, an enum and a oneof case values (`.BUY`,
  `.email("a@b.com")`; "Protocol buffers as case values"), bytes a string, a map a list of `struct(key = ..., value = ...)`
  (by key; standard input has no dicts), a float that isn't finite None.
  A request has every field but a message or an `optional` field that isn't
  set (a field read may be missing); a oneof none of whose members is set
  is None, which the program must handle (`Place_request.contact is
  None`); its key is
  `id`, the message's field `id` if it has one that is set, else the
  next one (outside, `M_request_id`), which raisin serve gives it (one
  more than any request's and answer's so far), so that a request whose
  update failed, which is no member, leaves its key to no other. Going the other way (`M_response`,
  `M_call`), the struct's fields named like the message's are its fields
  (an enum by its case, `shop.Side.BUY`; a oneof by the field named after
  it, `contact: shop.OrderRequest.contact.email(x)`, not by its member's
  name, which is an error; a map from a list of `struct(key, value)`
  or a dict; None leaves a field or a oneof out); its other fields (its key,
  references, context) are not sent, but for a message with a field
  `id`, which is the member's key: shop.ray's `Place_response`
  (OrderReply has an `id`) sends its key, `id id:
  Quote_reply.Quote_call_id`.
- `give an M_response:` and `give an M_call:` say that the name and the fields are a
  message's, so that a misspelled one is an error: "Names that something
  outside refers to".
- Serving (`--grpc=HOST:PORT`): a request is sent to the program as `M_request
  : struct(...)`. The answer is the member of `M_response` that names
  the request, in that update or a later one: `M_response` must say how,
  with an id field, either `id M_request_id: M_request.id` (prices.ray)
  or its own key, `id id: ...`, equal to the request's (shop.ray, whose
  call takes the request's key and whose answer the call's), else
  raisin serve stops at the start ("Quote_response must name the request it
  answers"). In the request's own update, a member of `M_response` added
  with another key is the answer too. Errors, as gRPC
  statuses (their messages: below): a request the program refuses (its
  update fails) is `INVALID_ARGUMENT`, and
  `INTERNAL` if that is only `M_response` itself (an update that fails is
  undone as a whole, the request with it), as is a member of
  `M_response_error` for the request in a later update. Unless the
  program answers it all the same: a request whose update fails is
  still the event of a `transaction` ("Transactions"), whose `event` has
  the request's key; a member of `M_response` that names it, made in
  the update `transaction` gets, is the answer (tests/grpc/quotes.ray,
  which has no price for every sku):

      a Quote_response on new(Quote_response, Quote_request) or (
              Quote_response is None and transaction is not None and transaction.event_name == "Quote_request" and len(transaction.errors) > 0):
          id Quote_request_id: Quote_request.id if Quote_request is not None else transaction.event.id
          sku: Quote_request.sku if Quote_request is not None else "no price for %s" % transaction.event.sku
          price: PRICES[Quote_request.sku] if Quote_request is not None else None

  The message of a refusal is what the program gave `fail()`, whatever
  failed (`an order needs a side`: a field, or a lone variable that
  nothing reads, in the request's update or a later one that was to
  answer it; of a text of several lines, the first); if several checks
  failed, each one's, separated by `;`. For anything else that made the
  update fail it names the field (`order.left would be None`): the error's
  own message (`key "kiwi" not in dict`) is on raisin serve's output only.
  (With both kinds in an update, the fields named include those that
  `fail()` failed.) tests/grpc/refused.ray has one of each.

  No answer before the
  request's deadline (or `--grpc_timeout`, 30s by default) is
  `DEADLINE_EXCEEDED`; a method the program doesn't define `M_response` for
  is `UNIMPLEMENTED`. raisin serve stops at the start if the program serves
  nothing, or defines `M_response` for a method that takes a stream of
  requests or for a name two services have.
- Calling (`--grpc_target=[SERVICE=]HOST:PORT`, repeatable; without
  `SERVICE`, for any service): each new member of `M_call` (a new value,
  for a lone variable) is a call, made while the program goes on. New
  means a key (its `id`; outside, `M_call_id`) not called yet: a member recomputed with the same key
  (say, because state it reads changed) is not called again, so the
  call made has its fields as they were then, whatever the member shows
  later (tests/grpc_refire.sh). So a corrected order ("Rows and
  events") changes the `M_call` made from it, but the call stays as it was
  made. A program that must tell the other side makes another call for it,
  a member with another key. Its
  reply becomes a member of `M_reply`: the call's fields first (its
  *context*: what goes on from the reply can read everything there and
  nothing else, so that it is computed once, when the reply comes), then
  the reply's fields, `M_call_id` (the call's key) and `id` (the
  same, unless the reply has that field). A call that fails becomes a
  member of `M_failure`: the call's fields, `M_call_id`, `id`,
  `code` (`UNAVAILABLE`,
  `DEADLINE_EXCEEDED`, ... as gRPC names them) and `message`. Each is only
  sent if the program reads it. Calls that startup (or a journal's
  replay) makes aren't made again. One whose reply hadn't come when the
  server ended (it was killed, or its machine failed) is a member of
  `M_failure` at the next start, with `code` `UNAVAILABLE`: nobody can tell
  whether it was made, so the program decides whether to call again (another
  member of `M_call`, with a key of its own). So is a stream that was open.
  This takes a journal; the calls are kept beside it, in `FILE.calls`
  (delete it, and those that were cut off are taken as over). Code:
  host/zig/calls.zig. Test: tests/grpc_cut.sh.
- Streams: a method that answers with a stream (`rpc Reports(Logon) returns
  (stream ExecutionReport)`) keeps its request open, and what the program
  has to tell is sent as it happens:

      a client:                               # who asked, and on which stream
          id sender_comp_id: Reports_request.sender_comp_id
          stream: Reports_request.id

      a Reports_response:                     # each new member is a message
          Reports_request_id: report.stream   # ... of the stream of this request
          ...

  - Each new member of `M_response` is a message on the stream of the request that
    its field `M_request_id` names. That isn't an id field, as many
    members have the same (raisin serve stops at the start if it is, or
    isn't there). New is as for a call: a key (`id`) not
    sent yet, so a member that is recomputed isn't sent again. One that names no
    open stream is sent to nobody, then or later.
  - One update can send only one message, as it makes one member. Several come from a
    `for` ("Several from one"), `a Reports_response for r in ...:`.
  - A stream is open until the client leaves, without a deadline but the
    client's own (`--grpc_timeout` doesn't count). The program
    can't end it, and isn't told when the client leaves. A client that
    is more than 10,000 messages behind has its stream ended,
    `RESOURCE_EXHAUSTED`. After a restart the clients ask again. A
    request that is refused is an error, as any.
  - Calling one: each message is a new member of `M_reply`, with a key of its own
    (`M_call_id` says which call it is of), and the call's fields. A
    stream that fails is a member of `M_failure`; one that the server ends without an
    error says nothing.
  - An example, both ways: examples/exchange/ (a stock exchange that tells
    its clients of their trades) and tests/exchange/caller.ray (its clients).
- Health: with `--grpc`, raisin serve also serves the standard
  `grpc.health.v1.Health` (`Check` and `Watch`), which Kubernetes' gRPC
  probes, Envoy, Istio and gRPC's clients ask. The server (`""`) and each
  service that the program answers are `SERVING` once the journal is
  replayed (before that nothing answers), and `NOT_SERVING` once the
  server is told to stop, or if its program ended by itself: the server
  doesn't, so let the health check restart it. Another service is
  `NOT_FOUND`.

      livenessProbe:  { grpc: { port: 50051 }, initialDelaySeconds: 30 }
      readinessProbe: { grpc: { port: 50051 } }

  (Give the first more time if the journal takes longer to replay.)
- Stopping: on SIGTERM the server takes no new request, answers those it
  has, and waits for the replies to its program's calls, which would
  fail at the next start. Then it ends the streams, with `UNAVAILABLE`, once
  what they were to be sent is sent, and stops, with status 0. Its pages go
  on meanwhile, as what a form sends may answer a request. It waits for
  `--grpc_timeout` at most (30 s): give it a little longer before it is
  killed (Kubernetes' `terminationGracePeriodSeconds`, 30 s as well). A
  second SIGTERM, or Ctrl-C, stops it at once, though never in the middle
  of an update. A client that has not heard that the server stops is refused
  (`UNAVAILABLE`), and can try another; where that matters, let a `preStop`
  hook sleep a few seconds, until the load balancer knows.
- Speed: a request to prices.ray is answered in about 1.8 ms (2.7 ms with
  `--journal`), of which the program's own work is 0.2 to 0.4 ms, and an
  order to examples/exchange/ in 5.5 ms with 500 in the book (one client
  after another's answer, on 4 cores). It doesn't grow with the requests
  there have been, unless the program's own work does. With
  `--addr=none` the server follows only the variables that gRPC needs, and with
  pages too while none is asked for ("Pages beside gRPC", above).
- One update at a time, as for HTTP (a form posted, a request, a reply
  are each an update); a program may serve HTTP and gRPC at once
  (`--addr=none`: gRPC only), and serve and call.
- Requests that come while the program is busy wait, and the program is then given all of them (up to 64, and about 5 ms of its
  work) in one call, in the order in which they came. They share one sync of the journal, and with several copies what
  these have to say to each other. Each is still an event of its own, with its own id, line of
  the journal and answer, and one that is refused has no effect on the others. Given one at a time are streams, requests
  whose message has an `id`, those that are `take a M_request on unique id`, and all in a program with a source `time`. With 16 clients asking at once, a simple journaled
  request is taken 1,410 times a second (840 one at a time); with three copies on the same 4 cores, 880 (280).
  Code: host/zig/grpc.zig (`give`), serve/grpc.ray (`many`). Test: tests/many.mjs.
- The type checker (`bin/raisin check --descriptor_set=FILE`) types
  these relations from the messages: `M_request` is `struct[id:
  int, <the request's fields>]`, `M_reply` `struct[id: int, M_call_id: int,
  <the reply's fields>, <M_call's fields>]` and `M_failure` likewise with
  `code` and `message`; and it checks what `M_response` and `M_call` give
  the messages' fields (`Place_response (as a shop.OrderReply, for
  shop.Shop/Place): expected int for total_qty, got str`), and that a
  field read of a reply is the reply's or the call's.
- Side effects and retries: the type checker also finds, of each method that
  the program serves, whether its requests have side effects and whether it is
  idempotent, and says so in the types it writes (`# gRPC Quote: no side
  effects`). A request has no side effects when its answer is the only thing
  that depends on it: no reactive variable but `M_response` reads `M_request`,
  directly or through others (a helper on the way to the answer counts too, as
  it keeps a value of its own); no component (`give def`) and no page reads
  either; and `M_response` reads only the request it answers (`M_request.f`),
  not `M_request` as a whole (`len(M_request)`), nor its own earlier answers.
  A method is idempotent when it has no side effects, or when the program says
  `take a M_request on unique f` ("Repeated events"): a retry with the same `f` (the
  message's `id`, say) changes nothing, and is answered as the first was.
  (Without `unique`, a retry is a new request; that it still comes to the same
  state could be told from the shape of what depends on it, which isn't done
  yet: such a method is taken to be not idempotent.)

      take a Quote_request
      take a Place_request on unique id

      give a Quote_response:                      # no side effects
          id Quote_request_id: Quote_request.id
          price: PRICES.get(Quote_request.sku, 1.0)

      a placed:
          id customer: Place_request.customer

  The `.proto` can say the same with `option idempotency_level = ...;` in the
  `rpc`'s block. If it says more than the program shows (`NO_SIDE_EFFECTS` for
  a method that has side effects, `IDEMPOTENT` for one without `unique`), that is
  an error, at the variable that depends on the request; if it says less, a
  warning. bin/raisin serve goes by what the checker finds, the same code in
  serve/grpc.ray's `plan`, not by the `.proto`.
  The checker also says whether a method's answer is made in the update that
  takes its request (`answered in the request's own update`), or later: a
  stream, or an answer keyed by what comes after (`id id:
  Quote_reply.Quote_call_id`, an `on` that doesn't name the request). That is
  apart from side effects, as a stream that only reads is still free of them,
  and it is what answering a request without an event (#226) needs too.
  Code: compiler/ext/effects.ray,
  typecheck/infer.ray (`_grpc_effects`), compiler/descriptors.ray (the
  level). Tests: tests/types/grpc_effects.ray, err_grpc_effects.ray (with
  tests/proto/effects.proto).
- Not covered: methods that take a stream of requests; TLS and authentication (calls and the
  server are plaintext); metadata and deadlines set by the program; a
  program choosing a status code for its answer; several services with a
  method of the same name.
- A request is answered from what the program printed for its line, if that
  says the answer plainly (serve/grpc.ray's `now`): raisin serve sends its
  fields as the text they have in the line, not as JSON, and serve.ray takes in
  what the update did once the answer is on its way, before the next call
  (state["later"] in system/host.ray). What else the update asks for, a call or
  a message of another client's stream, is sent right after the answer. So a
  request's time is the program's own. A
  method whose answer can come later or in a stream, a request with an `id`, one that is
  refused and a program with `time` go the longer way: serve.ray takes in the
  update, then finds the answer in its own state.
- Code: serve/grpc.ray (which methods, the requests, the answers, the
  calls), host/zig/grpc.zig (HTTP/2: h2.zig, messages: proto.zig, the record of calls: calls.zig), typecheck/infer.ray
  (`_grpc_inputs`, `_grpc_outputs`) and proto.ray (`grpc_struct`).
  Examples: examples/grpc/ (shop.proto; regenerate shop.binpb with `protoc --include_imports
  -I examples/grpc --descriptor_set_out=examples/grpc/shop.binpb shop.proto`, or `python3 -m
  grpc_tools.protoc` of the package grpcio-tools), and examples/exchange/, a stock exchange whose messages are
  FIX's (fix.proto): what happens to an order is sent to its client
  on a stream. Tests: tests/exchange.sh,
  tests/grpc.sh (three servers: prices, shop and
  tests/grpc/caller.ray, driven by forms; then tests/grpc/quotes.ray and
  tests/grpc/refused.ray as the servers), tests/grpc_stop.sh (health, and
  stopping), tests/h2.mjs (what is malformed), tests/types/grpc.ray,
  err_grpc.ray.

### Several cores

A server does one thing at a time, and so uses little more than one core. Two
options of `bin/raisin serve` change that: `--readers=N` for what only reads, and
`--independent-by=FIELD` for events ("Groups", below). A program is the same with them and without.

**Pages.** With `--readers=N`, N more threads answer pages, so that a page
holds up no event and no other page:

    raisin serve --readers=3 examples/order/order.ray

- They answer `GET` (pages, `/api` and static files, but not `/admin`), each
  one page at a time.
- What a visitor sees doesn't change: a page shows every event that was
  answered before it was asked for. Each of the threads has the server's
  state, and is given what the program printed before it makes a page.
  serve.ray writes that text (serve.ray, `_untold`) once an event's answer is out,
  so the answer doesn't wait for it.
- A component that a page asks ("Asking a component") is answered by the
  program, between two events. So such pages gain less.
- gRPC gains nothing by itself, as each request is an event, also one that only
  asks. But events no longer wait for pages.
- Each takes the memory that the server's state takes, and some time for each
  event, to take it in. One less than the machine's cores is a good number if
  most of what is asked for is pages.
- Should one of them fail, the server says so, and goes on with the others, or
  makes the pages itself.
- With several copies, each copy can have its own.
- Speed, on 4 cores that 12 clients share, a page of 200 rows: 267 a second without,
  507 with 2, 727 with 3. A page that asks a component: 1799, 2470 and 2944.
- Code: host/zig/readers.zig and pages.zig, serve/main.ray (`_hear`). Test:
  `node tests/many.mjs --readers=2`.

### Groups

A program can often be run once for each
group of keys. An exchange is one: its book reads all orders, but no order trades
with one for another symbol. With `--independent-by=FIELD`, `bin/raisin serve`
runs the whole program several times, each on a core of its own, and gives each
event to the group of its FIELD:

    raisin serve --independent-by=symbol \
      --descriptor_set=examples/exchange/fix.binpb --grpc=:50071 \
      examples/exchange/exchange.ray

- `--groups=N` says how many times. Without it, or with `--groups=auto`, it is one for each
  core that the server may use, and no more than fit in the free memory at 700 MB
  each (what one of the exchange takes under load). One group's work keeps about one
  core busy. The exchange took the most orders so, or close to it, with the clients
  on another core (orders a second, one run of 6 s each, with the server written in Go that had groups before):

  | Cores | 1 group | 2 | 3 | 4 | 5 |
  | --- | --- | --- | --- | --- | --- |
  | 1 | 269 | 293 | | | |
  | 2 | 352 | 517 | 442 | | |
  | 3 | | 596 | 660 | 622 | 526 |

  A journal keeps the number that it began with, also on a machine with more cores.
- **You have to know that the program can handle each symbol on its own,** without looking
  at any other. The server doesn't check it. Each
  group has only its own events, so what the program counts, adds up, or keeps
  unique over everything (`report.id + 1`, a `sum` over all orders,
  `id cl_ord_id`) it does for its group.
- To see what a split would have changed, run the journal of a server without
  `--independent-by` both ways. It is only read, and nothing is served:

      raisin serve --independent-by=check:symbol --groups=3 \
        --descriptor_set=examples/exchange/fix.binpb examples/exchange/exchange.ray

  It compares what each event changed, and lists each field that differs, with
  the first event at which it did. Ids, and what is made of them (`"ACME-12"`),
  are listed apart, as are the variables that no page could show. The exit status
  is 1 if anything else differs. It finds only what those events show, and two
  keys in one group aren't told apart, so more groups find more.
- A gRPC request goes to the group that its field's value hashes to. Where the
  field has another name in a method's request, say so:
  `--independent-by=symbol,Cancel.instrument`. So for a form or a component:
  `NAME.FIELD`.
- A request for a stream without the field goes to every group, and the client
  gets what they all send, as one stream. The messages for one key come in
  order, those for keys of different groups in any order.
- Any other request without the field is refused, with `UNIMPLEMENTED`, but
  for one with the field of `--related-by` (below).
- FIELD is the *independent key*: events with other values of it are handled
  independently. A *related key*, `--related-by=FIELD2`, says what data they share:
  an event that has no FIELD, but FIELD2, goes to every group. Only the events of one order of an order management system
  (examples/oms) have to be taken one after another; a price only names its
  symbol, and every group can have it:

      raisin serve --independent-by=order_id --related-by=symbol --groups=4 \
        --descriptor_set=examples/oms/oms.binpb --grpc=:50081 examples/oms/oms.ray

  So a busy symbol's orders are taken on several cores, which `--independent-by=symbol`
  can't do, and each group keeps every symbol's prices, which is the work that
  is done again. The independent key says where an event has to be, as Kafka's
  partition key does; the related key says only what is worth keeping
  together, as Apache Ignite's affinity key.
  - A gRPC request with FIELD2 and without FIELD (of a method whose message has
    no FIELD) is taken by each group,
    which journals it for itself, and all groups get them in the same order. It is answered once all have, with the first
    group's answer, or with the first error that one of them gave. Those that
    took it have it then: one sent again is taken twice by them, unless the
    program says `unique` ("Repeated events").
  - A call that the program makes because of such an event is made by each
    group: right for one about an order, not for one about the symbol.
  - What looks at several orders of a symbol at once (an exchange's book)
    can't be split so: each group sees only its own orders.
  - A form or a `POST` that names FIELD2 and not FIELD (in its address, its
    form or its JSON) goes to every group too, and is answered with the first
    group's answer, or the first that failed: the OMS's form that halts a
    symbol.
  - A page shows a relation that every group has a copy of once, the first
    group's: one made only of such events (read through the program's
    variables), as the OMS's `price` and `halted`. A relation made of no
    event, or also of others, has the rows of all groups.
  - A component is asked of the group of FIELD, and refused without it, as
    before: one asked by FIELD2 alone would see only one group's orders.
  - `--spread=S` gives each symbol's data to S groups only, from the one that
    the symbol hashes to: an order goes to one of its symbol's S groups,
    chosen by its order_id, and a price to those S. `--spread=1,ACME=4` gives
    the busy ACME 4 groups and each other symbol 1, so that a quiet symbol's
    data isn't kept again for nothing. Then every request with FIELD needs
    FIELD2 too (a fill names its order's symbol, as FIX's do), or it is
    refused; so does a form, and a component asked of a group. A page shows
    a copied relation from all groups, each member once, by its key: one
    whose keys each group makes itself (no `id` field, or an event's own id,
    as `Price_response`'s) can't be shown once, and is refused. The number
    of groups of a symbol is fixed at the start, as `--groups` is.
  - `--independent-by=check:FIELD --related-by=FIELD2` gives such an event to every group
    too (with `--spread`, to its symbol's). Test: tests/groups_related.mjs.
- Several independent keys: `--independent-by=order_id,account`. An event goes by the first
  of them that it has, so the orders are taken by their groups, and what names
  only an account by the account's. That is for data about several orders, such as the
  positions of an account: the order's group passes on each fill, by calling a method of
  its own server.

      give a Book_call on Book_call is None and Fill_request is not None:
          id id: Fill_request.id
          account: order.account
          ref: "fill-%d" % Fill_request.id    # (ids are no other group's)
          qty: Fill_request.qty

      raisin serve --independent-by=order_id,account --grpc=:50081 \
        --grpc_target=localhost:50081 ... positions.ray

  - **A call that is cut off isn't made again.** If the server is killed between
    the fill and the call, the position misses that fill. The program is told, as of any call
    (`Book_failure`), but nothing sends it again by itself. So don't rely on it yet for what has to be exact.
  - A position is behind the fills by the time of a call.
  - Another name for a key comes after that key, and before the next:
    `--independent-by=order_id,Cancel.clordid,account,Book.acct`. It also sends a
    method that has both fields by the second key: `order_id,account,Move.account`.
  - A form, and a component that a page asks, go the same way:
    `position_of(query.account)` is asked of the account's group.
  - With `--spread`, what goes by the first key needs FIELD2 too. What goes by another key doesn't:
    all of an account's events are in one group, which has the prices of some symbols only.
  - Test: tests/groups_keys.mjs.
- **Keys can be added** to a server that has events, after those that it has, and a related key
  where there was none: start it with the longer list. What was taken stays where it is, so it is refused if it would have
  a method or a page's form go elsewhere than before (one that was refused has no events), and so are any other change of the
  keys and of `--spread`.
- A page shows what it would without `--independent-by`, or is refused (400, with the
  reason). `/api` is the same:
  - A relation has the rows of all groups, in the order of their ids (without
    `--independent-by`, a row that changes moves to the end).
  - A component is asked of the group of the parameter named as the field:
    `book(query.symbol)`. Without that parameter, or if it is empty, the page is
    refused.
  - A lone variable (`$count`) has another value in each group, so a page that
    reads one is refused.
- A page has everything that was answered before it was asked for, and shows each
  group at one moment. Two groups may be shown at moments a little apart: of two
  events in different groups that come while the page is made, it may show the
  second and not the first.
- A form, or a `POST` to `/api`, names the key with a field, or in its address,
  and goes to its group. Without it the answer is 400. If the form is
  refused, the page that says why has the rows of that group only. `/admin`
  is one group's too: `/admin?symbol=ACME`. A server with users can't be split
  yet.
- `--readers=N` starts N threads for the pages, and N more for each group.
- Ids that raisin gives are no other group's: of three groups, the first gives
  1, 4, 7..., the second 2, 5, 8... A higher one is later only within a group.
- Each group is a server as any: its journal is FILE.group1, FILE.group2, and so on, and its lines in the log begin with `group 1: `. FILE.groups says how
  the events were split, which can't be changed afterwards but for keys that are added, nor can the journal
  of a server without `--independent-by` be used.
- If one group ends, all do, so that whatever watches the server starts it again.
- `--upgrade` and `--rollback` are for all groups at once ("Upgrading a server", "Rolling back"). A backup is made
  of each group by itself: `raisin serve --journal=FILE.group1 --backup=DIR/group1`, and so on ([how](OPERATIONS_DETAILS.md#backing-up-and-restoring-a-cluster)).
- Speed, on 4 cores that the 12 clients share: the exchange takes 900 orders a second whole, 1390 in 2 groups and 1400 in 3.
  Pages gain nothing from groups: 160 a second with 200 rows of 3 groups, and 267 whole; 877 that ask a component, and 1799 whole. With `--readers=2`: 288 and 1766.
  Each group takes the memory of a server: for the exchange about 450 MB at the start.
- Each group is a process, which the one in front starts, and which ends with it, however that ended.
- Code: host/zig/groups.zig, and the keys, host/zig/keys.zig; the check, release/split.ray; the ids, host/zig/apart.zig (`%keys=`) and
  serve/grpc.ray (`_next_id`); pages, host/zig/pages.zig and serve/serve.ray (`_from_groups`). Test: tests/groups.mjs,
  in which the exchange gives each symbol the same reports whole and split, and is
  then stopped and killed under load, and a shop shows the same
  pages. Where it is going: [design/load.md](design/load.md).

### Groups on several servers

Servers share the groups when they know of each other, as in "Backups" (`--join`, and the file `raisin-cluster`). Start the first:

    raisin serve --independent-by=symbol --join=a.example:7000 --grpc=:50071 \
      --descriptor_set=fix.binpb exchange.ray

Copy its file `raisin-cluster` to each other server, and leave out `--independent-by` and `--join` there, and
from then on on the first too:

    raisin serve --grpc=:50071 --descriptor_set=fix.binpb exchange.ray

A server that joins takes over its share of the groups, two at a time, while
they go on taking events. Any server takes any request, and passes
it on to the group's. A client may use one, or all.

- `--groups=N` is only for the first server (default: one for each of its cores, and at least 8). It can't be
  changed, but busy groups are divided ("Dividing a group"). No more servers can lead than there are groups. `--independent-by` too is known to those that join.
- **Each group has backups of its own** (`--backups=N`, 2 by default), on different servers, and works as
  in "Backups": one server leads it, one more runs the program too, the third only keeps the journal, and an event is answered once two of
  three have it on disk. So any one server can fail: others lead its groups within a second or so, and when it is back,
  and has what it missed, it leads its share again.
- **Two servers** share the work, and each backs up the other's groups. If one
  fails, its groups wait until it is back, or until you have the other lead them ("Failing over by hand": `--failover` is
  for the list of the servers and for every group that nobody leads).
- `--failover=HOST:PORT`, for a server that is there, has it hand over all that it leads. It leads nothing until it is started again.
- **When servers come or go,** each gets as many groups to lead as the others, give or take one, runs as many programs, and has as many
  backups, or, if they have more or fewer cores, as many for each core. As few as possible move for it. After that
  they move by how busy they are, and those that are too busy for one core are divided ("Moving work by itself").
- **Which servers there are,** and which groups each has:

      $ raisin serve --servers exchange.ray
      3 servers, --independent-by=symbol, 8 groups, --backups=2
      a.example:7000  leads 1,4,5  backs up 2,3,7  keeps the journal of 6,8
      10.0.0.6:7000  leads 2,3,6  backs up 1,8  keeps the journal of 4,5,7
      10.0.0.7:7000  leads 7,8  backs up 4,5,6  keeps the journal of 1,2,3

  It also says which are `away`, which groups are `on the way to other servers`, and which ones nobody leads.
- **Removing a server** (`--remove=HOST:PORT`) has the others take over what it has, and then it ends, with status 0. One that is away can be removed too, unless
  nobody leads one of its groups. One that is only stopped (SIGTERM) hands over the groups that it leads, and keeps its place.
  The files of a group that has gone to other servers are put aside, in FILE.groupK.left. Nothing reads them.
  A removed server that is started again joins as a new one, also if `raisin-cluster` names only itself: it noted where the others were.
- **A server that stays away** is replaced after five minutes (`--replace-after`), if there are more servers than each group needs: four or
  more with two backups, three or more with one. Then others get the copies that it had, two groups at a time, and any one server can fail again.
  - `--servers` says it: `10.0.0.7:7000  away since ..., others get what it has 5m after`.
  - When the server is back, it gets its share again. What it had is put aside, as when a group moves.
  - With too few servers its groups go on without it, and stop if another of their servers fails. A server that joins gets the missing copies.
  - With one backup, only a lost backup is replaced. A group whose *leader* is lost waits for it, or for `--failover`, as the
    backup might lack an event. Then it gets another backup.
  - With `--backups=0` nobody else has the events, so its groups wait.
- A group with two backups goes on while two of its three servers are there. When two servers
  fail, the groups that are on both take no events, and their
  requests are refused (`UNAVAILABLE`, 503). So are pages that show all groups.
- Servers join, are removed, and get groups while most of all servers are there (`--servers` says which are away). What is
  answered doesn't need them.
- A stream that comes from a group ends with `UNAVAILABLE` when another
  server leads that group, also when that is because a server has joined. The
  client asks again.
- An event that several groups take (`--related-by`) goes by the server that leads the list, which gives all of them one order.
- **Keys are added** by starting one of the servers with the longer list, while the others go on: they take it over.
- A server that ran alone with `--independent-by` can be the first of several: start it with
  `--join`, and the same `--journal`, and it goes on from there. One that lost its disk is started with the same command, and
  gets its files from the others. If it is the first one of `--join` and all others are away, it
  begins anew, without events. So start the others first.
- A server runs the program of each group that it leads or backs up, and needs the memory for it. Of the others, it only keeps the journal. So three servers with two
  backups each run two thirds of the groups, four run half. Pages of a group whose journal alone is here are asked of a server that runs it.
- Code: host/zig/fronts.zig (the list of the servers, which is one more log), cluster/list.ray and cluster/placing.ray (who gets what), host/zig/cluster.zig (the connections, each of which says
  its group first). Tests: tests/groups_servers.mjs, in which one server becomes four and then three
  under load, on one machine, while others are stopped, killed and removed; tests/groups_file.mjs, with
  raisin-cluster; tests/groups_related_servers.mjs; tests/groups_failover.mjs; tests/groups_lost.mjs, with servers that stay away; tests/groups_keys.mjs; tests/placing.ray. It hasn't
  been run on several machines.

### A disk that is nearly full

A server looks at the free space on its journal's disk every ten seconds (design/balance.md,
"When disk or memory runs low"). When less is free than 200 MB, or than what the journal and the
files beside it grew by in the fastest 20 minutes that it has seen this week:

- It refuses events before the program gets them:
  503 for a form, `RESOURCE_EXHAUSTED` for gRPC, both with "the disk is nearly full". Pages go on, and
  alarms wait.
- It takes events again by itself once there is room, with no restart. It says so
  on standard error each time:

      raisin: the disk is nearly full (150 MB free): events are refused until there is room again
      raisin: there is room on the disk again (2.0 GB free): events are taken

So no event fails halfway, and nothing that was answered is lost.

One of several servers doesn't wait for room: if the others can go on without it, it hands what it leads to them, and ends (exit status 1). It
doesn't start again before there is room. If they can't, it stays, and refuses events as above. Before it comes to that, work moves away from it
("Moving work by itself").

Code: host/zig/room.zig. Test:
tests/room.mjs, which tells the server what is free (`RAISIN_ROOM=FILE`).

### How busy a server is

Every server with a journal notes how it does, minute by minute, for seven days. `raisin serve --load oms.ray`
says it, for a server alone (running or not) and for a cluster:

    $ raisin serve --load oms.ray
    last 7 days, busiest hour Tuesday 09:00   3 servers, --independent-by=order_id --related-by=symbol, 2 groups, --backups=2
      group  events/s  busy  in bursts  for the related key  half within  99% within  longest busiest keys
          2       182   52%        81%                  40%       4.0 ms       40 ms    2.1 s O17 4%, O9 1%; ACME 44%, BOLT 9%  led by a.example:7000
          1        96   31%        43%                  61%       2.8 ms       11 ms   203 ms O4 2%; ACME 44%, BOLT 9%          led by b.example:7000
        all       278                                              4.0 ms       40 ms    2.1 s room for 1.2 times the events in bursts

             server  cores in bursts  of others  memory left  disk left
     a.example:7000         3.1 of 4        0.2       2.2 GB  41 GB, 90 days
     b.example:7000         2.4 of 4        0.0       6.1 GB  6.0 GB, 2 days LOW: disk

- `events/s`, `busy` and `for pages` are of the week's hour with the most events. **Busy** is the part of the time in which the group's
  leader works on events, one after another: at 100% clients queue. **In bursts** is that in the busiest 1% of all minutes.
- `for the related key`: the part of the busy time that went to events that name only the related key, which each group
  takes. If it is high, `--spread` may help.
- `half within`, `99% within` and `longest`: how long clients waited for an answer that isn't a page or a stream, in the whole week, the way between servers
  included. An event that every group takes counts in each.
- `busiest keys`: the independent key's, then the related key's, with their part of the requests that named one, counted by
  the server that the request came to. With several independent keys the field is said too: `account=ann 9%`.
- `room for` is how much more the busiest group, or server, could take in bursts.
- `of others`: the cores that programs other than this server took. `memory left` is the least in the week, and `disk
  left` what there is now, and how long it lasts if the server's files grow as on the day on which they grew fastest.
  `LOW` is said under 15% of the memory, or 10% of the disk or 3 days.

It costs an event a few counters. The numbers are in `JOURNAL.load`, a line of JSON for each group and hour, and the last hour's in
`JOURNAL.load.now`, written each minute (host/zig/load.zig; `Line` says what the fields are; load/report.ray adds them up). They are no part of the state: both can be deleted at any time, and
each server has only its own. What a server noted is missing while it is away. Except on Linux, cores and memory
aren't known. With `--mode=play`, or without a journal, nothing is noted.
A server that `raisin build --serve` made notes it too, and `bin/raisin serve --load` says it. Test: tests/load.mjs.

### Moving work by itself

The servers of a cluster divide a group that is too busy for one core, and move the lead and the backups of their groups to where there is room, those of a program without groups too. There is nothing to
configure. `raisin serve --load oms.ray` also says what they did, and what they would do next:

    changes of the last week:
      Tue 2 Mar 03:04  group 1: b.example:7000 is its full backup, and c.example:7000 keeps only the journal, so that c.example:7000 is 48% busy in bursts, not 81%
        99% of the clients waited 11 ms at most in the day after it, and 40 ms before

    next change: group 4: b.example:7000 leads, and a.example:7000 is its full backup, so that a.example:7000 is 61% busy in bursts, not 70% (at about 03:00)

**Once a night,** in the hour with the fewest events of the week, they make one change. If a group is over 60% busy in bursts, the busiest one
is divided ("Dividing a group"), also on a server alone that was started with `--join`, if all of this holds:

- a server has a core free enough in bursts for half of its work,
- there is disk and memory for one group more, with its backups,
- and no single key has nearly all of the group's requests. One key can't be divided, and `--load` says which it is.

Otherwise they change who does what for one group, if that makes the busiest server at least a tenth less busy
in bursts, compared with the cores that it has. It is the cheapest of these that does:

1. The leader and the full backup swap.
2. A server that runs the program and one that keeps only the journal swap.
3. What a server has of the group goes to a server that has nothing of it.

- They need two days of measurements before the first change. What came on one day alone doesn't count, and nothing moves while no server is over
  20% busy in bursts.
- What other programs take of a machine's cores counts as gone. Cores are taken to be equally fast.
- A server gets nothing that would make its disk or memory low.
- A day later they compare how long 99% of the clients waited with the same day a week before, or, if nothing is known of that, the day before the change.
  If it is over a fifth longer, with no more than a tenth more events, they take the change back, and don't try it again for four weeks. A division stays, as two groups can't be joined.
- A group that was divided isn't divided again before there are two days of measurements of what it does since.

**When a server's disk or memory is low** for a minute, or critical, something moves away from there at once, one after the other until it isn't low:

| | Low | Critical | What moves |
| --- | --- | --- | --- |
| Memory | Under 15% is free, or twice the most that it fell by in ten minutes this week | Under 5% | The program of a group: swapped with a journal backup elsewhere, or moved |
| Disk | Under 10% is free, or what the server's files grew by in three days as fast as this week's fastest | Under 200 MB, or 20 minutes' growth: the server hands over and ends ("A disk that is nearly full") | The group with the biggest files, to a server that has nothing of it |

- The files that a group leaves behind (`.left`) are deleted on a server whose disk is low, once every server that has the group is there and has all of it.
- If no other server can take enough, the log says so, once an hour. With three servers and two backups every server has every journal, so
  only a server more, or a bigger disk, helps.
- What a program takes in the ten minutes after it is started here doesn't count as a fall or growth.

**By hand:** `raisin serve --balance=now oms.ray` makes the night's change now, or says why there is none. `--balance=off` ends all this, moves for room
included, and `--balance=on` begins it again: like `--backups`, it is given to any one server when it starts, and holds for all.

Nothing moves for the load while a server is away or groups are on their way. A move costs what a server that joins costs: the group goes on taking events, a little slower,
until the copy has caught up. What is to change is worked out by a process of its own (load/balance.ray, host/zig/balance.zig), which takes a second for a few
groups, and about 15 for 64 groups on 8 servers. The server that leads the list of servers makes the change (cluster/list.ray), or, without groups, the one that leads
(cluster/servers.ray). Tests: tests/balance.ray and tests/moves.ray, with made-up
clusters; tests/balance.mjs, with four servers on one machine and made-up measurements. It hasn't been run on several machines, or for a real week.

### Dividing a group

A cluster can make two groups of one while events come. It does so by itself for a group that is too busy ("Moving work by itself"), and you can do it at any time:

    $ raisin serve --divide=3 exchange.ray
    group 3 is to be divided: about 412 of its rows go to group 9, and 398 stay
    group 9 gets what group 3 has
    group 9 follows group 3, and its backups come
    group 3 is divided: group 9 has the other half

The new group's copies begin as copies of the other, the first on the server that leads the fewest groups for its cores, the second, which runs the program too, on the one that runs the fewest. They follow the
other group until they have caught up: each has what was agreed a second before. (A copy on a busy server may be given what comes a batch at a time, and never lack
only the last few events while events come.) Then its journal gets one more line, the division. At that line each half drops the rows that belong to the other's keys, and
works out again what is computed from them. From then on requests go to the group that has their key. So:

- **No event is refused or lost,** and none is held up for long: requests that come at that moment wait until the servers know of the new group, about as long as when another server takes the lead.
- **What is under way in the group ends** as it does when another server leads it: a stream such as `Reports` ends with `UNAVAILABLE`, and the client asks again. A
  request whose answer hasn't come yet, and whose key goes to the new group, fails with `UNAVAILABLE`. A call to another system that has no reply yet is told to the program as failed, and isn't made again.
- **It can't be undone.** `--servers` says which groups came of which. Until the new group has caught up, the division is called off by itself if something is in the way,
  such as the server that was to lead it going away, and nothing has changed.
- One group is divided at a time. `--upgrade` and `--rollback` are refused meanwhile.

**Which rows go.** Half of the keys do, by their hash. The busiest are placed one by one when a cluster does it by itself, so that both halves get about the same. A row goes with its key:

1. A row with the independent key's field belongs to that value.
2. Otherwise it belongs to the key of the event that made it, or, if time moving made it, to that of the row that it came of.
3. A row made only of events with the related key is in both halves.
4. If none of these says it, the group isn't divided, and the message says which relation it is. A field with the independent key helps, for rows that are made from then on. The same goes
   for rows from before raisin noted whose they are.

A lone variable that adds up events, and not rows, goes on from the same number in both halves. Each group has its own of those anyway.

**With `--spread`,** `--divide=3,ACME` moves only what group 3 has of ACME: the new group gets half of ACME's keys, and ACME's prices alone. A cluster does that by itself when ACME is most of the
busiest group's work and every group that has ACME is over 60% busy in bursts. Then ACME has one group more than `--spread` said, and `--servers` shows it.

It is only for servers that were started with `--join`, one alone included.

Code: host/zig/divide.zig says how it goes; what the program does at the line, compiler/ext/reactive.ray ("whose row it is"); the list of divisions, cluster/list.ray. Tests: tests/groups_divide.mjs, with three
servers on one machine that are killed at each point of a division under load, orders with related keys, and a program with a source `time`; tests/divide_state.mjs, in which
each half has the rows that it would have had alone; tests/divisions.ray. It hasn't been run on several machines.

## Names that something outside refers to

A page reads a reactive variable by its name, and a gRPC method finds its
answer by `M_response`. A name or a field that is misspelled on either side is
otherwise mostly not noticed until the program runs. `give` before a definition
says that something outside the program refers to it, and makes it an error if
they don't correspond:

    give a Place_response:              # shop.proto: rpc Place(...) returns (OrderReply)
        id Place_request_id: Place_request.id
        status: "ok"
        totl_qty: 4

    give open_count : len([t for t in task if not t.done])      # index.html: $open_count

    shop.ray:4:5: error: Place_response.totl_qty isn't sent: shop.OrderReply has no such
    field (did you mean 'total_qty'?), and nothing reads it

- It goes before any reactive definition (`give x : ...`, `give x from(y):`, `give a
  x:`, `give x for v in list:`), or before the def of a component that a page asks
  (`give def orders_of(who, least = 0):`), and changes nothing when the program
  runs, nor whether it can be released. `give` stays an ordinary name elsewhere.
- The converse: a definition that something outside refers to must have `give`.
  That is one that a page reads (`$open_count`, `$for="order"`), or that is
  a gRPC method's `M_response` or `M_call`; and a component
  that a page asks (`$for="orders_of(query.who).rows"`). Otherwise it is an
  error, at the definition: "open_count needs `give` before its definition (`give
  open_count`), since a page reads $open_count". What the server gives every
  page (`me`, `query`, `error`, `messages`, `transaction`) needs none, and a
  REPL session is not checked so, as it has no pages.
- What can refer to it: the HTML templates (`--forms=DIR`; raisin serve's
  `--templates`), by reading `$name`; and the
  services of `--descriptor_set=FILE`, whose method M has `M_response`,
  `M_call` (and `M_request`, `M_reply`, `M_failure`, whose types are always
  the message's: "gRPC"). If none does, or neither option is given, a lone
  variable is a file that the program writes ("Files"); for a relation, or a
  name that ends with `_response` or `_call` without the services, that is an
  error. If several do, it has to fit them all.
- A message (`M_response`, `M_call`), beside its fields' types, which are
  checked without `give` too:
  - A field that the message doesn't have isn't sent, which is an error unless it
    is the key or another id field, `M_request_id`, `del`, one that a field
    template copies (`*f: report.f`), or one that something in the program
    or on a page reads (what a call keeps for its reply:
    `Quote_reply.customer`).
  - A field that the definition leaves out is an error if whoever reads the
    message can't tell that from its default: a plain field of proto3, a list or a
    map, or a required one. An `optional` field, a oneof and a message can be left out.
    To send the default, say it: `total_qty: 0`.
  - A struct for a message inside is checked in the same way, but
    there any field that the message doesn't have is an error.
- A page: each read of the name, also in files that `$include` or `$else`
  brings in, inside the `$for`s around that. `$x.f` needs a field `f`, `$for` a list,
  and `$x` alone text, a number or a bool; `$order.symbol` outside a `$for`
  is of the member that the query names (`?order=3`). Fields that no page
  shows are fine. The error is at the place in the template.
- A component (`give def`): some page asks it, and it can be asked (see "Asking
  a component"; with `give` it is checked as asked even if the program also
  instantiates it); each call gives arguments that it takes (no more than its
  parameters, none by a name it hasn't, none twice, and every one that has no
  default);
  and what the page reads of its answer is there, as for a variable
  (`$book.selling.price`, in `$for="book(query.symbol).selling"`). A component
  that has a variable's name is never asked, so `give def` is an error there.
- Not checked: the fields that a query selects by (`?slots.day=Monday`), names
  that only the server reads (`message`, `admins`), what `/api` asks, and
  names in a page that the program doesn't define.
- In the REPL, a name that ends in `_response` or `_call` is checked if
  the session has a descriptor set; others are taken as they are, as there are
  no pages. Tab after `give ` or `give a ` completes the names that the services have,
  and in the block the message's fields.
- Code: typecheck/gives.ray, template.ray's `page_reads`,
  compiler/parser.ray's `_parse_give`. Tests: tests/types/give.ray, err_give.ray,
  err_ungiven.ray, tests/extensions/give*.ray, tests/repl/proto_complete.mjs.

## Names that something outside gives values

A form posts to a source by its name, a gRPC method gives the program its
requests as `M_request`, and a line of standard input gives `qty` a value.
`take` says which names something outside the program gives values, and
nothing else can be given one:

    take an order_request           # new.html and edit.html post to /order_request
    take a Quote_request            # shop.proto: rpc Quote(PriceRequest) returns (PriceReply)

    take qty : 1                         # (its value until then)

    shop.ray:2:8: error: take a Quote_requst: it is no gRPC method's M_request,
    M_reply or M_failure (did you mean 'Quote_request'?)

- It is a statement of its own: `take NAME` for a lone variable, `take a
  NAME` or `take an NAME` for a relation's members (either article: the
  checker's messages, and raisin's own programs, say "an" where English
  would, `take an order`, `take a user`). A lone variable that is taken
  has its value until something gives it one on the same line, `take qty
  : 1`, or in a block under `take request:`, and that value reads no
  reactive variable. A relation's line may say how its events are told
  apart, `take a fill on held id, unique exec_id` ("Which events are
  kept", "Repeated events"), and a held one may have a block of defaults,
  `take a price on held symbol:`. A taken name isn't defined anywhere
  else: `take qty` with `qty : 1` is an error that says to write `take qty
  : 1`. `give take qty : 1` says that something outside refers to it too.
  `take` stays an ordinary name elsewhere (`take : 3`).
- A name that the program takes is also given values by its file, if there
  is one ("Files").
- It must be used for whatever something outside gives values: a form
  that posts to a name, a gRPC method's `M_request`, `M_reply` and
  `M_failure`, and a line of standard input (and the REPL's `x : value`
  for a source, which is one). An implicit relation must be taken, at
  compile time ("order_request needs `take an order_request`: the
  program doesn't define it, so its members come from outside"); a line
  that gives a value to anything else is refused when it comes ("qty
  isn't taken: ..."), and so is a post or a gRPC request, which
  bin/raisin serve gives the program as such a line. With the forms
  (`--forms=DIR`), a source that the program defines and that a form
  posts to without `take` is an error at its definition too. What raisin
  gives values itself, `time` and `write_failed`, is never taken, and
  `transaction` can't be given one.
- The converse: with the forms or the services (`--descriptor_set=FILE`),
  a taken name that the program doesn't define and that looks like a
  misspelling of what a form posts to or of a gRPC method's `M_request`,
  `M_reply` or `M_failure` is an error, with the hint, and so is one for a
  method that can't give it (one that takes a stream, or one of several
  services' methods of that name). `take a Quote_response` is an error,
  as the program gives that (`give a Quote_response:`). Any other name may
  be given values by standard input, `/api` or the admin's pages, so
  nothing more is said of it.
- The fields: what the program reads of an implicit relation that forms
  post to has the forms' fields, and of one that a gRPC method gives, the
  message's ("Serving reactive programs", "gRPC"), so a field that they
  don't send is a type error: "struct has no field 'skuu' (did you mean
  'sku'?); it has 'id', 'sku'". A form field that a source the program
  defines doesn't have is an error, as it would be dropped, and a lone
  variable needs a field of its own name.
- Not checked: what `/api` and the admin's pages post, and what standard
  input gives (a value that doesn't fit is refused when it comes).
  In the REPL, nothing is checked against forms or services, and a name
  may be taken before the input that defines it.
- Code: compiler/ext/take.ray (`take_errors`, shared by the compiler and
  the type checker), typecheck/takes.ray, compiler/parser.ray's
  `_parse_take`, compiler/ext/reactive.ray's `_r_taken`; in the REPL,
  Tab after `take` offers what the services and forms give, after its
  `on` `held` and `unique`, and after those the fields of what it is given
  (session/complete.ray, typecheck/main.ray's `--takes`). Tests:
  tests/types/take.ray, err_take.ray, tests/extensions/take*.ray,
  tests/repl/proto_complete.mjs.

## Files

A definition with `give` that nothing outside reads, no page and no gRPC
method, is a file that the program writes. Its name is the file's, written
`@"…"` when it has a dot in it ("Names written as strings"), and the file
holds its value:

    take an order_in
    an order from(order_in):
        id order_in_id: order_in.id
        fee: order_in.qty * 2

    # The whole file. It is made again when the value changes.
    give @"report.txt": "".join(["%d %d\n" % (o.order_in_id, o.fee) for o in order])

    # A line at the end for each order that comes.
    give @"orders.log" from(order_in): "%d %d" % (order_in.id, order_in.qty)

- **Which are files:** a `give` that no page of the templates reads
  (`--forms=DIR`, which bin/raisin serve gives) and that is no gRPC method's
  `M_response` or `M_call` (`--descriptor_set=FILE`). Without the templates
  and the services, every `give` is one, but for a name that ends with
  `_response` or `_call`, which needs the services. The compiler is given
  the same templates as the type checker (compiler/main.ray's `--form=FILE`,
  `--forms=DIR`), so the program knows its files itself. The type
  checker says in the `.ray_it` file's header which names it writes as files
  (`# writes the file @"report.txt": nothing outside reads it`), so that a
  page that was meant to read one, and doesn't, is seen.
- **The value** is a `str` or `bytes` (a type error otherwise: "give
  open_count: nothing outside reads it, so it is a file, which holds text or
  bytes, a str or bytes, not int"). A None writes nothing.
- **A line at a time:** a definition with a trigger (`from(...)`) adds its
  value and a line end to the file each time that it is computed. Two equal
  values in a row are two lines, as a definition that a trigger computes
  counts as changed even if its value is the same; None adds nothing.
- **When:** at startup, and after each update that changes it, with the
  update's other files (`write_file`'s, "Files that can't be written"): all
  of them, or none, before the update's answer is given. A file that can't be
  written fails startup; after an update, the update stands, standard error
  says so, and `write_failed` is given it, as for `write_file`.
- **Restarts:** a journal's replay writes them again as its events come,
  and a restore from a snapshot or a saved state makes each again from the
  state, so a file that was changed or removed while the program was stopped
  is as the state says. (The state keeps the value itself, as of any
  variable: #287 has it keep only a hash and the size.) The state keeps how
  long a file written a line at a time is: a restore cuts it back to that,
  as what came after is added again by the events after the state, and a
  replay from the journal's start begins it anew, before its first line.
  One that is shorter than the state says was cut or replaced: the program
  ends (exit status 1), "restore failed: files not written: ... it has 4
  bytes, fewer than the 16 that it had". So a program without a journal
  begins such a file anew too, once a line comes.
- **Names** are relative to the directory that the program runs in. A name
  that begins with `/`, or has `..`, `.` or an empty part between its `/`s,
  is an error, and so are two that differ only in case (they are one file on
  macOS and Windows). Nothing outside has to exist for a name: a file that
  isn't there is made, in a directory that has to be there.
- **No definition reads a file** that the program writes: what it holds is
  the program's to write, so the definition reads what it is made from.
- **Reading:** any name that the program takes (`take`, "Names that
  something outside gives values") is also given values by the file of that
  name, if there is one, beside what standard input, a form or a gRPC method
  gives it:

      take @"rate.txt" : "2"                # its value while there is no file
      rate : int(@"rate.txt".strip())

      take a @"requests.in"            # a line at a time
      handled from(@"requests.in"): handled + 1

  A lone variable is given what its file holds, whole, a `str` (or `bytes`,
  if its value is bytes). A relation is given a member for each line,
  `struct(line = ...)`, without its line end; a last line without one waits
  for it. A file that isn't there (or a directory) gives nothing, and the
  starting value stands.
- **When it is read:** once the journal is replayed (or at the start, without
  one), and what it gives comes as lines of input, `@"rate.txt~file" :
  "5\n"`, which the journal keeps as it does standard input's; a replay
  gives them again. The state keeps the size and hash of what each file held
  when it was read last (of a relation's, how far it was read), apart from
  the variable's value. So at a restart a lone variable is given its file
  again only if the file has changed since then: a value that standard input
  gave it since stands. (32 bits of hash, as for `unique`: of 4 billion
  changes that keep a file's size, one is taken for no change.) A relation is given the lines that were added since. One whose file
  is shorter than what was read was cut or replaced: that is said on standard
  error, and it isn't read.
- Not yet (#287): files are read when the program starts, not followed while
  it runs; a relation of files, a file for each member; and in a REPL session
  nothing is a file. Only bin/raisin reads them (bin/raisin serve runs a
  program with it), and not one of several copies (`--copy`), whose
  journals have to have the same lines.
- Code: compiler/ext/files.ray (`files_written`, `file_errors`, shared by
  the compiler and the type checker), `_r_write_files`, `_r_lines_of`,
  `_r_cut_files` and `_r_remake_files` in compiler/ext/reactive.ray (the
  sizes: `values[name + "~size"]`), `fileEdit` in host/wasmhost.mjs (what is
  added or cut, in `writeFiles`'s all or none), `_check_file` in
  typecheck/gives.ray; reading: `_r_read_files` and `_r_line`'s `~file` in
  compiler/ext/reactive.ray, `_read` (rt_r_read), and host/zig/plain.zig's
  `"\0files"`. Tests:
  tests/file_vars.mjs, tests/file_vars/, tests/types/file*.ray.

## Backups

A server that must go on when its machine fails can run on three machines,
each of which has a copy of it. Nothing here concerns a server that isn't
given `--join`, and a program is the same for both. Start the first:

    raisin serve --grpc=:50051 --join=a.example:7000 shop.ray

That one makes the file `raisin-cluster` beside the program. Copy the file to each other
server, also beside the program, and start those without `--join`, and
from then on the first too:

    raisin serve --grpc=:50051 shop.ray

- `--join=HOST:PORT,...` is where the servers are: the first one, or several, in
  case that one is away. The first server is the one that finds itself first in that list.
- The file `raisin-cluster` has both that and the secret that lets a server in:

      # Where the servers of this cluster are: one, or several (HOST:PORT,HOST:PORT)
      join = a.example:7000

      # What lets a server in. Each has the same. Show it to nobody, and leave it as it is.
      secret = 5e0c...

  - It is used whenever it is beside the program. You can also write it
    yourself, with the line `join` alone: the first server adds the secret.
  - All that the servers say to each other is encrypted (TLS 1.3) with a key made from the
    secret, and whoever has it can write events. So keep the file out of the program's
    repository.
  - `--join=HOST:PORT,...` is used instead of the file's line, and doesn't change it.
    `--join=none` runs the program without the others, as does `--mode=play`.
    `--cluster=FILE` is another file, as for several servers on one machine.
- Each server uses one port for the others, that of `--join`, and finds out its
  own address. `--address=HOST:PORT` says it instead, if the others can't reach it
  there, or if several servers are on one machine. A server's address can't change:
  remove it and let it join again.
- `raisin serve --servers shop.ray` says which servers there are, which one leads, and which are `away`:

      3 servers, --backups=2
      a.example:7000  leads
      10.0.0.6:7000  backs up
      10.0.0.7:7000  keeps the journal

- `raisin serve --remove=10.0.0.7:7000 shop.ray` removes one, which then ends, with status 0. It can be away.
  A server that is only stopped keeps its place.
- **How many backups:** `--backups=N`, 0 to 4, given to any one of the servers when it starts. It then holds for all, and is
  remembered. The default is 2. Fewer servers than N and one have as many backups as they can.
  - `0`: there is no backup at all. If the server fails, everything waits for it, and if its disk
    is lost, so are the events since the last `--backup`. The other servers only pass requests on.
  - `1`: failover is manual ("Failing over by hand"). So it is with two servers.
  - `2` and more: failover is automatic. With 2 or 3, one server can fail, with 4, two.
- **One backup runs the program too,** and leads at once when the leader fails. The others only keep the journal, which costs about a tenth of the work,
  and no memory for the program (but for a process of about 200 MB). When the one that runs the program is lost, another starts it.
  If the leader fails in the seconds that this takes, clients wait for it, those of gRPC up to 2 s until `UNAVAILABLE`.
  If both are lost for good, `--failover` has one lead that kept the journal: it starts the program from the last state that it was sent, and the journal since.
  The leader sends the others that state after every 20,000 events (twice `--backups_log`), only what is new of it.
  With one backup, that one runs the program.
- A server more than these has no copy until one of the others is removed, or
  is away for five minutes: then it gets that one's, which becomes such a spare when it is back.
  `--replace-after=1h` waits longer, and `off` for ever. Like `--backups`, it is given to any one server when it starts, and holds for all.
- The copy that leads answers requests, takes the forms and makes
  the calls to other servers. Its program works on each line of the journal (a request,
  a form, a reply) while the copies are sent it, and nothing that comes of it leaves
  the server (an answer, a page, a file, a call) until two of the three (with two backups) have it on
  disk. So what was answered is still there when any one machine is lost.
  The backup that runs the program gives it the same lines, and so has the same
  state: definitions are deterministic.
- When the leader fails, and there are two backups or more, the others notice after 300 ms without a word from
  it (`--backups_timeout=DURATION`), and the backup that runs the program leads, usually within a
  second. (If the longest journal is that of the third, it leads for a moment, and gives the other what that lacks.) When the old one is back, it is a backup. (`--failover=HOST:PORT` has it lead no more, or another.) What the old one hadn't answered fails with `UNAVAILABLE`,
  whether or not it was taken: a client that sends it again, to another
  server, is safe if the program says `unique` ("Repeated events"). Streams end
  with `UNAVAILABLE` too, and calls to other servers that had no reply fail
  (`M_failure`), as after a restart ("gRPC").
- A leader that is cut off from the others in the middle of an event may have a
  program that worked on an event that never counted. It starts its program again, from
  the last saved state and the journal, which takes some seconds at most if the
  program doesn't take long to start. Until then that copy answers no page, and doesn't lead.
- When another copy fails, nothing happens. It catches up when it is back,
  also when it was away for so long that the others no longer have what it
  missed (`--backups_log=N`, default 10000 events; the log grows to ten times that while a copy that is there is slow): then it is sent the
  journal, only what it lacks of each file, and its program starts again from that.
  When two of three have failed, no request is taken until one is back, or you have the third lead.
- Clients may use any server. The backup that runs the program too
  answers `GET` itself (pages, `/api`, the components that they ask, static
  files), after it has asked the one that leads how far it is, and has got as far. So no page lacks what was
  answered, by any server, before it was asked for. If that takes over 250 ms, or
  the copy runs another version of the program or its templates, as during an
  upgrade, it passes the request on.
- Each server passes on the rest (what changes something, gRPC, and `/admin`) to the
  copy that leads, and keeps it for up to 2 s while
  there is none. Then it refuses it (`UNAVAILABLE`; a page: 503), as it
  does one that may have been taken when the leader failed: that it never
  sends twice. A client that wants to save the way through another server
  asks for the health of the service `raisin.leader`, which only the one that
  leads says is `SERVING`. The others (the server, `""`, and the program's)
  are `SERVING` at each server, but when none has led for 2 s.
- Stopping the leader (SIGTERM) hands the lead over once its requests are
  answered and its calls replied to. For that it holds new requests back, for
  a second at a time, which the next one then answers: clients of the other
  servers see a pause (0.1 s in tests/copies.mjs), and no error. So a new version
  of raisin, or of the machine's system, is brought in by restarting one server
  after another. One of the program is brought in by `--upgrade`, while they run
  ("Upgrading a server").
- **From one server to several, and back:** a server that ran alone goes on from its journal
  as the first: stop it, and start it with `--join`. Those that join get the journal from it. If one of
  them has events of its own, they are put aside, in FILE.left. To run one alone from then on, stop them
  all, and remove `FILE.copies` and `raisin-cluster` there. Take one whose journal is the longest.
- Who is logged in stays so when another copy leads: the key for cookies is made from the servers'
  secret. So people log in again once, when a server that was alone becomes the first of several.
- Each copy's log is in `FILE.copies`; its journal, FILE, has the same lines
  as a server's that runs alone. Only the log is synced to disk for each line. After a
  machine went down, a copy that starts compares the journal's end with the log,
  and gets from there what the journal lacks.
- A server whose disk is lost is started again with the same command, and gets the others' journal. One whose
  machine is lost for good is removed (`--remove`), and another joins.
- After every 1000 events (`--backups_check=N`, the same for each) a copy that runs the program
  compares a checksum of what its program's variables became with the one that
  leads. If they differ, it says so and stops with status 1, rather than lead
  one day with another state. Remove its `FILE.copies`, and it gets the others' journal: its own is put aside, in FILE.aside-TIME. What was wrong before a copy started is noticed only once it
  shows in a change. (It is of the text of the changes, which is written
  once an event's answer is out: serve.ray, `_untold`.)
- Each copy that runs the program writes the files of `write_file`, each on its own machine, and
  one that can't be written isn't told to the program (`write_failed`), which
  would then differ from the others'. The admin's history (FILE.history) is of
  the changes made at that copy. A program that reads the clock when it
  starts is refused: give it a source `time` ("Time").
- **Upgrades and rollbacks:** give `--upgrade` or `--rollback` ("Upgrading a server", "Rolling back") beside any copy. The one that leads makes the new journal beside
  the program, which goes on meanwhile, then sends it to the others. They all switch at the same event, once most of them have it (with one
  backup: both). If too few get it, nothing is changed, and it says so. One that is away then gets the whole journal when it is back.
  With no server running, neither works for one of several: start them first. Files that a rollback changes are written on each machine,
  at the same paths.
- **A server that is started with another program** than the copies run says "the copies run release N, not the program given", and
  runs theirs. A server that is alone in its cluster is upgraded by it, as one without `--join`.
- `raisin serve --backup=DIR shop.ray` ("Backup and restore") can be run
  beside any server that has a copy. Restore it for one, and start that one first, with `--join` and without a
  `raisin-cluster` of the servers that were there before; the others join it without files.
- `.snapshot` ("Snapshots") is a command on the standard input of
  bin/raisin: raisin serve gives none, with one copy or several. So the
  journal is kept whole, and a copy that starts replays it.
- Servers on one machine may share the program's directory: each replaces
  `<name>.serve.ray`, the program as it is run, as a whole.
- When restarting one server after another, wait until `--servers` shows none `away` or `on the way`: with one still starting and another stopped, only one is
  left, and nothing is taken.
- Native servers (`bin/raisin build --serve`) have copies too, with the same options. A release is a program for one kind of processor, so the servers need the same kind; and in an
  upgrade or a rollback, a request that waits just then may be cut off (UNAVAILABLE), to be sent again.
- A second server shares the pages, but applies all the events too. To share those, split them ("Groups on several servers").
- Speed: on one 4-core machine with one disk, a simple request takes about 2.6 ms
  with two backups, and 1.5 ms with none; between machines, add
  the network's round trip. A page asked for right after a change, on a quiet server, takes about 9
  ms longer at a copy that doesn't lead, which first has to hear of the change.
- Code: host/zig/cluster.zig (one server of several: joining, reads, handing over, releases), host/zig/copies.zig (the thread that runs
  cluster/main.ray, which decides, with cluster/raft.ray), host/zig/log.zig (the log's file), host/zig/link.zig (the encrypted link),
  host/zig/checks.zig, serve/serve.ray (`follow`, `lead`, and `_agree`, with which it has a line
  agreed on as the program is called for it). Why it is so: [design/clusters.md](design/clusters.md) and
  [design/failover.md](design/failover.md). Tests: tests/raft.ray (worlds of made-up servers), tests/join.mjs, in which a server alone becomes the first of several, and one of those is alone again, and tests/copies.mjs, which
  kills, stops and holds copies while clients place orders and ask for pages, cuts
  the leader off from the others, has one lose its files, and rolls the program back. It has parts for two servers (`two`), a server without a copy (`spare`), and one alone (`alone`).

### Failing over by hand

With one backup (`--backups=1`, or two servers), it can't lead by itself: when it hears nothing from the leader, it can't
tell a dead one from a cut cable, and two leaders would each answer events that the other doesn't know. So somebody says it:

    raisin serve --failover shop.ray

[OPERATIONS_DETAILS.md](OPERATIONS_DETAILS.md#failing-over-by-hand) says step by step what to do when a server has failed.

- `--failover` can be given beside any server that is left.
- **What an answer waits for, with one backup:** the leader and the backup having the event on disk. If the backup is silent for 1.5 s, or stops in order, the leader goes on alone, and has
  the backup back in step once it has caught up.
- So the backup can't know whether the leader went on without it: if the leader isn't there to hand over, `--failover` does nothing, says why, and wants `--accept-loss` too. Then the server left that has the most events leads.
- `--failover=HOST:PORT` has another server lead instead of that one. If it is there, it hands over first, and nothing is lost or refused.
- The one that is left can't lead by itself, but the old leader can go on. So make sure that the other is off before you use `--accept-loss`.
- A server that others lead for is a backup when it is back. Events that only it had are put in
  FILE.unconfirmed, as journal lines, and it says how many. Nothing reads them.
- One that is stopped in order (SIGTERM) has a backup lead first.

### Trying copies on three machines

tools/copies/trial.mjs starts a server on each of three Linux machines of yours, which join each other, and says what clients notice while one fails. Run it from a
checkout, on a Linux machine with the same kind of processor, Zig, Node and ssh:

    node tools/copies/trial.mjs setup me@a.example me@b.example me@c.example
    node tools/copies/trial.mjs start      # (the first time, about a minute)
    node tools/copies/trial.mjs run        # about a minute and a half
    node tools/copies/trial.mjs remove     # stops them, and deletes what setup made

- `ssh` must work without asking for a password or about an unknown host. If
  the machines reach each other at other addresses than ssh does, as in most
  clouds, give those too: `me@203.0.113.5=10.0.0.5`.
- They must reach each other at ports 7001 and 7002 (`--port=N`: N and N + 1).
  Let nobody else in: 7002, for clients, is open to all who reach it. The program (tests/copies/ledger.ray) only numbers the
  orders that the trial places.
- They need nothing installed: Node is brought along where there is none of
  version 22 or later. All is in `~/raisin-trial` (`--dir=NAME`), and in
  `out/trial` here.
- `run` places orders from one machine, at all the copies, while the leader is
  stopped, killed, frozen, and cut off from the others, and while another copy
  loses its files. After each it says how long the longest order took, and checks
  that the copies' journals are the same and have every order that was answered.
  `run kill cut` does only those.
- `cut` is left out unless you are root there, or have `sudo` without a
  password: it has iptables drop what comes from and goes to the other two, and
  undoes it after 8 s, on the machine itself, so also if you lose the connection.
- `load SECONDS` places orders while you do something yourself, such as
  restart a machine. Then it starts the copies that don't run, and checks the same.
- With three simulated machines on one with 4 cores, and 1.5 ms there and back
  between them, an order took about 9 ms with one client, and the longest wait was 0.7 s when
  the leader was killed, and 2 s when it was frozen or cut off (of which 1 s is
  how long the trial's clients wait before they ask another copy).
