# Raisin specification

Raisin is a dialect of Python with a couple of large design differences, intended
to make it even better for general high level programming.
It builds on top of the <a href=https://starlark-lang.org/>Starlark</a> dialect,
and this document only describes differences from
<a href=https://starlark-lang.org/spec.html>the Starlark specification</a>.
A program compiled with `--starlarkcompat`
(see [Dialects and options](#dialects-and-options)) means exactly what
it means in starlark-go. Any other difference from starlark-go in such a
program is a bug, unless it is listed in
[Appendix B](#appendix-b-implementation-limits).

This page is the specification, maintained by human beings.
[EXTENSIONS.md](EXTENSIONS.md) has the full account of how the language was built by AI,
and a lot more detail. Where the two disagree, this page is authoritative.

## Contents

- [Overview](#overview)
- [Dialects and options](#dialects-and-options)
- [Lexical elements](#lexical-elements)
- [Data types: None](#data-types-none)
- [Data types: infinity](#data-types-infinity)
- [Data types: case values](#data-types-case-values)
- [Expressions](#expressions)
  - [Operator precedence](#operator-precedence)
  - [The coalescing operator `??`](#the-coalescing-operator-)
  - [`is None` and `is not None`](#is-none-and-is-not-none)
  - [Operations on None](#operations-on-none)
  - [Functions called as methods](#functions-called-as-methods)
- [Statements](#statements)
  - [Expression statements](#expression-statements)
  - [`match`](#match)
  - [Reactive definitions](#reactive-definitions)
  - [Struct blocks](#struct-blocks)
  - [Relations](#relations)
  - [`on`, merges and `for`](#on-merges-and-for)
  - [Components](#components)
- [Execution of a reactive program](#execution-of-a-reactive-program)
  - [Startup](#startup)
  - [Updates](#updates)
  - [Transactions and errors](#transactions-and-errors)
  - [The `transaction` variable](#the-transaction-variable)
  - [Standard input](#standard-input)
  - [Time](#time)
- [Static types](#static-types)
- [Built-ins](#built-ins)
- [Appendix A: grammar additions](#appendix-a-grammar-additions)
- [Appendix B: implementation limits](#appendix-b-implementation-limits)

## Overview

Raisin adds three big things to the Starlark language:

1. **Reactive variables.** A variable defined at top level with `:`
   (instead of `=`) holds state over time. A raisin program that has state is a
   *reactive program*. It runs its top level once on startup, then waits for events.
   Each event sets some reactive variables, and everything that depends on them
   is recomputed.

       width: 3
       height: 4
       area: width * height      # recomputed whenever width or height changes
       print("area is", area)    # re-run whenever area changes

2. **Static checks.** A type checker infers a type for every variable
   and function, with row polymorphism for structs. It uses this to enforce Starlark's
   "freezing" and its own reactivity. Functions may change their own local variables
   imperatively, but the only way to change global state is via reactivity, and this
   is enforced by the type checker.

3. **Contagious None.** An operation on None gives None instead of
   failing immediately. None is not "falsy" as it is in python.
   Every None records where it came from, kind of like a stack trace.
   In a reactive program, every error becomes such a None, and an event that would
   leave an unexpected None in a reactive variable is rolled back.
   The type checker also helps ensure the programmer handles Nones appropriately.
   The new operator `??` replaces a None with a default, and `x is None` tests for one.

There are smaller changes from Starlark too, e.g.: `unrepr()` deserializes a string generated
   from running `repr()`, pure expressions are not allowed as lines by themselves,
   `dir()` can be run without argumnents like in python.

The language also enables additional features like transparent persistence:
since a reactive program's updates are deterministic, program state can be reconstructed from a persistent
journal of events.

## Dialects and options

starlark-go has dialect options, and so does raisin.

| option | effect |
| --- | --- |
| `--globalreassign` | starlark-go's `AllowGlobalReassign`: rebinding globals (a top-level `def` too), `while`, top-level control flow. A reactive variable may then be redefined (see [Redefinition](#redefinition)). |
| `--recursion` | starlark-go's `Recursion`. Without it, a cycle of statically known calls is a **compile-time** error ("function f called recursively"), not a run-time one. |
| `--starlarkcompat` | Turns off [contagious None](#operations-on-none) and [functions called as methods](#functions-called-as-methods), and allows [expression statements with no effect, and any at the top level](#expression-statements). A program compiled with it is starlark-go's language, plus the additions that a starlark-go program can't use by accident (`??`, `is None`, `dir()`, `unrepr`). A reactive program can't use it: "reactive variables need contagious None". |

An option applies to the whole program: the main file and every module it loads.

Raisin's own tools, the compiler and the type checker
(henceforth together referred to as just "the compiler")
are Starlark that starlark-go also runs. They are compiled with `--starlarkcompat`.

Source files use the extension `.ray`. The type checker writes what it
inferred to `.ray_it` files and reads type declarations from `.ray_t` files
(see [Static types](#static-types)).

## Lexical elements

The tokens are Starlark's, with one more: ?? for coalescing Nones.

A name may also be written as `@` and a string literal, as in Zig:
`@"report.txt"` is the name `report.txt`, and `@"order"` is the same name
as `order`. Such a name can have any character in it, or be a keyword, but
can't be empty. What writes a name as source (the [change
feed](#the-change-feed), a struct's repr, the type checker's files) writes
it as `@"…"` if it isn't letters, digits and `_`.

The keywords and reserved words are Starlark's. Three reserved words gain a use:

- `is` is an operator, but only in `x is None` and `x is not None`.
- `del` is the name of a field in a relation's struct block (see
  [Relations](#relations)). Everywhere else it stays reserved.
- `from` is an operator written as a call, `from(x, y)`, in a relation's
  `on` and block (see [Matching](#matching)).

Some words have special meaning:

| word | special where |
| --- | --- |
| `a`, `an` | first on a top-level line, followed by a name and then `:`, `on` or `from(`: [a relation](#relations) |
| `on` | after the defined name in a reactive definition (`x on expr:`, `an x on expr:`); optional where `expr` begins with `from(` |
| `match` | first in a statement or a line of a struct block, `match x:` with an indented block: [a match](#match) |
| `case` | first on a line of a `match` |
| `id` | first in a line of a struct block and followed by another name (`id f: ...`): [an id field](#id-fields) |

The token `:` also appears in a new statement form, `name: expr` (see
[Reactive definitions](#reactive-definitions)). Indentation, comments and
line joining are as in Starlark.

## Data types: None

The types are Starlark's. Unless the program is compiled with
`--starlarkcompat`, `None` behaves differently:

- An operation on None gives None. See
  [Operations on None](#operations-on-none).
- **Provenance.** A None carries a trace of where it came from:
  the literal, function, builtin, error, operation, relation or reactive
  variable it passed through. `provenance(x)` returns the trace. Two
  Nones with different traces are the same value in every other respect:
  `type` gives `"NoneType"`, and they are equal as dict keys and set
  elements.

## Data types: infinity

`infinity` is a value greater than every int and float, and `-infinity` one
less than every int and float. Neither is an int or a float. They are compared
with numbers and each other by `<`, `>`, `<=`, `>=`, `==` and `!=`, and unary `-`
gives one from the other. Any other operation of arithmetic on one is an
error. `type` gives `"infinity"`, and `str` and `repr` give `infinity` and
`-infinity`. They are hashable. `infinity` is a predeclared name, not a keyword.
There is none with `--starlarkcompat`.

Where T is `int` or `float`, the static type `T | Infinity` is that of a T or
`infinity`, `T | -Infinity` that of a T or `-infinity`, and `T | Infinity |
-Infinity` that of a T or either. A value is accepted where a type that allows
at least the same is wanted, but not the reverse. Where a comparison of a
variable with an infinity, a number or another variable is known to hold, or not
to hold, its type is without the infinities for which that is impossible: after
`x < y`, x isn't `infinity`, and after `x > y` not `-infinity`; after `x <= y`
and `x == y`, x isn't `infinity` if y can't be, and correspondingly for
`-infinity`; and `x != infinity` excludes `infinity`. After a value is assigned to
a variable, its type is that value's. `min` of several arguments is `infinity`
only if every one may be, and `max` is `-infinity` only if every one may be.

## Data types: case values

    CaseValue = '.' identifier ['(' Test {',' Test} [','] ')'] .

A case value is a name and the values it holds, in order: `.draft`,
`.email("a@b.com")`. It is an expression wherever an operand is. A case
that holds nothing is written without parentheses.

Nothing declares a case. Instead, **each case is created in exactly one
place in the program**, all its modules counted: a second `.email(...)` is
a compile error, which suggests a `def` to call instead. These only test
for a case, and create nothing: a pattern of a [`match`](#match), an
operand of `==` or `!=`, and an element of a list or tuple written after
`in` or `not in`. A test for a case that nothing creates, or with another
number of values, is a compile error.

Two case values are equal if their names and the values they hold are.
They are immutable, hashable if what they hold is, and have no order, no
fields and no methods. `type` gives `"case"`, and `repr` what the source
would write. There are none with `--starlarkcompat`.

## Expressions

### Operator precedence

Raisin parses expressions with Starlark's grammar and precedence,
and raises a compile-time error when it isn't obvious which terms should
be evaluated first.

Evaluation order is obvious when either:
* an operator binds more tightly than a neighboring other operator, or
* a "chaining" operator repeats, in which case its terms evaluate left to right.

The only operators that chain in raisin are:
* each of these chains only with itself: `or` `and` `*` `&` `|`, `^`, `??`
* `+` and `-` chain with themselves and each other,

There are only a handful of rules for operators that bind more tightly than others,
and those rules are **not necessarily transitive**. That is, if X binds more tightly than Y,
and Y more tightly than Z, that does **not** mean that X binds more tightly Z.

These are the relative precedence rules, transitive only within each line:
<table>
<tr><th></th><th>tighest binding</th><th></th><th></th><th></th><th>loosest binding</th></tr>
<tr><td>1.</td><td colspan=2><code>not</code></td><td rowspan=2><code>and</code></td><td rowspan=2 colspan=2><code>or</code></td></tr>
<tr><td>2.</td><td colspan=2>comparison operators</td></tr>
<tr><td>3.</td><td colspan=2>prefix <code>-</code></td><td><code>*</code> <code>/</code> <code>//</code> <code>%</code></td><td><code>+</code> <code>-</code></td><td>comparison operators</td></tr>
<tr><td>4.</td><td><code>~</code></td><td><code>&gt;&gt;</code> <code>&lt;&lt;</code></td><td><code>&</code></td><td colspan=2><code>|</code> <code>^</code></td></tr>
</table>

* the comparison operators: `==` `!=` `<` `>` `<=` `>=` `in` `not in` `is` `is not`

Examples:

    a + b * c          # ok: mul binds more tightly than add
    a - b + c          # ok: + and - chain
    x + 1 < y          # ok
    a == b and c       # ok
    not a and b or c   # ok
    a | b << 4         # ok

    a & b == c         # error: no relative precedence
    a and x + y        # error
    x / y * z          # error
    a < b == c         # error
    not a == b         # error
    1 << n - 1         # error
    x ?? 0 + 1         # error: ?? is related to nothing
    a ?? b or c        # error
    a / b / c          # error: div doesn't chain

**Spacing.** Where operators are mixed, the spacing must not contradict
the grouping. An operator's *width* is the number of spaces or tabs on
its wider side. For a prefix operator, it is the number after the
operator. An operator whose expression is the unparenthesized operand of
another may be no wider than that other operator:

    a+b * c            # error: parsed as a+(b * c), spaced as (a+b) * c
    - x+y              # error: parsed as (- x)+y
    a + b*c            # ok
    a+b*c              # ok: equal widths are always fine

An operator with a line break, comment or backslash continuation on
either side has no width and is not checked. Neither is a prefix operator
that directly follows another operator (`a * -b`).

TODO improve from here down

### The coalescing operator `??`

    CoalesceExpr = Test '??' Test .

`x ?? y` evaluates `x`. If the result is None, it evaluates `y` and that
is the value. Otherwise the value is `x`, and `y` is not evaluated. Only
None is replaced: `0 ?? 1` is `0`, and `"" ?? "a"` is `""`.

`??` more tightly than the conditional expression and `lambda`, but needs
parenthese to disambiguate its precedence relative to most other operators.
It groups from the left, so `a ?? b ?? c` gives the first operand that isn't
None (or `c`). With contagious None, `??` is how a program ends a contagion:
`(x.price * qty) ?? 0`, `[v for v in xs] ?? []`, `if ready ?? False:`.

`??` exists in every program, with contagious None or without. There is
no `??=`. A reactive definition made only of `??` between reactive
variables is a *merge* (see [Merges](#merges)).

### `is None` and `is not None`

    IsTest = Test 'is' ['not'] 'None' .

`x is None` is True if `x` is None and False otherwise. `x is not None`
is the opposite. These are tests, not operations: the result is a bool
even when `x` is None. They exist in every
program.

The right operand must be the literal `None`, with no parentheses.
`x is 1`, `x is y` and `x is (None)` are compile errors ("is must be
followed by None or not None"). `is` never compares identities. `is` and
`is not` belong to the compare group, so they don't chain.

Three things count as None to `is` and to `??`, besides a None value: a
trigger that didn't fire (or an event that didn't come for a member), a relation with no member for the update, and
the [identity](#self-reference) in a self-referencing definition.

### Operations on None

This section applies to every program not compiled with `--starlarkcompat`.

**Contagion.** If an operand of one of these operations is None, the
result is that None (the first None, from left to right). Every operand
is still evaluated, but the operation itself is not performed:

- binary operators: arithmetic, bitwise, `==`, `!=`, `<`, `<=`, `>`,
  `>=`; `%`, but for the values that `%s` and `%r` show; and `in` and
  `not in`, if the operand to the right is None;
- unary `-`, `+`, `~` and `not`;
- `x.name`, `x[i]` and `x[i:j:k]` when `x` is None, and `x[i]` when `i`
  is, unless `x` is a dict;
- a call of None (`x(...)`, `x.m(...)`, unless `m` is a
  [function called as a method](#functions-called-as-methods)), and `f(*x)` or `f(**x)` with
  `x` None;
- a call of a builtin function or method with a None argument, except
  for arguments the builtin only stores, prints or returns, and those
  Starlark takes a None for (see below). The builtin is not called.
  `len(x)`, `abs(x)` and `",".join(x)` are all None when `x` is.

`==` and `!=` follow the same rule, so `x == x` is None when `x` is None.

**Storing is not an operation.** These don't trigger contagion:
assigning a None (`y = x`), putting it in a list, dict or struct
(`[x]`, `{k: x}`, `struct(a = x)`), passing it to a `def` or `lambda`
(the function runs), and the builtin arguments that only store, print or
return a value: `print(x)`, `l.append(x)`, `l.insert(i, x)`, `s.add(x)`,
`d.get(k, x)`, `d.setdefault(k, x)`, `d.pop(k, x)`, `getattr(o, n, x)`,
`dict(a = x)`, `d.update(a = x)`, `fail(x)` and `provenance(x)`.

**Nor is looking a None up.** As a key or an element it is found as any
other value is, and there it equals every other None, also inside a
tuple: `d[x]`, `d.get(x)`, `x in d`, `d.setdefault(x, v)`, `d.pop(x)`,
`x in l`, `l.index(x)`, `l.remove(x)`, `s.remove(x)` and `s.discard(x)`.
So `x in [None]` is True though `x == x` is None, and `1 in [x, 1]` is
True. If it isn't there, it is missing as any other value would be. In
`l[x]`, for a list, `x` is a position, so that is None.

**Nor are the builtin arguments Starlark takes a None for.** The builtin
is called with the None, and does what Starlark does with it: `str(x)`
and `repr(x)` are `"None"`, as `.format`, `%s` and `%r` show it;
`type(x)` is `"NoneType"`, `dir(x)` is `[]`, `hasattr(x, n)` is False,
`getattr(x, n, d)` is `d`. For an option, a None means "not given": the
bounds and step of a slice, a string method's start and end (`s.find(t,
x, y)`, and `rfind`, `index`, `rindex`, `count`, `startswith`,
`endswith`; a list's `index`), and the separator of `s.split(x)` and
`s.rsplit(x)`. The type checker asks that such a None be meant (`x ??
None`: see [Static types](#static-types)).

**No coercion.** None is never taken for False or for an empty sequence.

- In an expression, a None where a truth value or an iterable is needed
  makes the whole expression None. `x or y` and `x and y` are `x` when
  `x` is None, and `y` is not evaluated. `a if x else b` is `x` when `x`
  is None, and neither branch is evaluated. `any` is a chain of `or`, and
  `all` one of `and`: `any([True, None])` is True, and `any([None,
  True])` and `any([False, None])` are None. A comprehension whose
  iterable is None, or which meets a None in an inner `for` or an `if`
  clause, is that None. The loops still run to the end, treating a None
  iterable as empty and a None condition as false, and the None replaces
  the result.
- In a statement there is no value that could become None, so it is an
  error. `if x:` and `while x:` fail with "if: the condition is None"
  (or "while: ..."), and `for v in x:` fails with "for: cannot iterate
  over None".
- A function that such a statement ends takes the one that called it with
  it, up to a call in the left operand of `??`, which is then None:
  `size(x) ?? 0` is 0 for a `size` that loops over `x`. What the functions
  changed before stays changed. With no such call, the program ends (in a
  reactive program, the call of the function is None, as for any error).
- The type checker rejects a statement that needs a value and gets one
  that may be None (see [Static types](#static-types)): what happens at
  run time is for a program that isn't checked.

**Other statements.** `a, b = x` gives each target the None, and `y += x`
makes `y` None. A statement that changes a value needs one, as `if` does:
`x[i] = v`, `x.f = v`, `x.append(v)` and `l.extend(x)` fail when `x` is
None, and so does `l[x] = v`, but `d[x] = v` stores under the key None.

**Comparisons look inside.** A comparison written in the program (`==`,
`!=`, `<`, `<=`, `>`, `>=`) that meets a None anywhere inside its
operands is that None, as if the None were an operand: `[x] == [1]` and
`(1, x) != (1, 2)` are None when `x` is. A comparison that is decided before it reaches the None is
unaffected: `[1, x] == [2, x]` is False.

**None further in.** When a builtin or an operator fails because of a
None inside a container, the result is a None that carries that error.
Examples are `sorted([1, None])`, `max(l)`, `",".join(["a", None])` and
`"%d" % (None,)`. The builtin runs up to the failure, so a `key`
function may already have been called.

**None written as an operand is a compile error.** Such an operation
would give None however the program ran, so it is always a mistake:
usually a test for None that can't work. All of these are rejected:

    x == None          # == None: an operation on None is always None
    None + 1    -None    not None    None.foo    None[0]    1 in None
    for v in None: ...       if None: ...       None or 1
    len(None)    abs(None)    ",".join(None)

The check applies only to the literal `None`, and only as a direct
operand. A variable that holds None (`x == y`), or a None inside a value
(`[None][0] + 1`), is computed to None at run time as usual. None written
anywhere else is fine: `x = None`, `return None`, `[None]`, `f(None)`,
`x ?? None`, `a if c else None`, `x is None`, `l.append(None)`, and
what is looked up or is an option: `d[None]`, `None in l`, `x[i:None]`,
`s.split(None, 1)`.

**Provenance.** `provenance(v)` returns a list of tuples
`(kind, id, file, line, col)`, oldest first. It returns `[]` for any
value that isn't None. Columns count from 1, and are 0 where the column
isn't known. The kinds are:

| kind | id | the None... |
| --- | --- | --- |
| `"literal"` | `"None"` | was written here (or on standard input) |
| `"function"` | the function's name, or `"lambda"` | was returned by this function (the `return`, or the `def` line if the function ran off its end) |
| `"builtin"` | the builtin's name | was returned by this call (`d.get(k)`) |
| `"error"` | the error message | replaced this error, raised here. This is always the first entry. |
| `"op"` | the operation (`"+"`, `".qty"`, `"[]"`, `"len()"`, `"if-else"`, `"comprehension"`, `"call"`, `"+="`, ...) | made this operation None |
| `"relation"` | the relation's name, or `"customer[7]"` for a [lookup](#lookup-by-key) | was read from a relation that had no member for the update, or with that key |
| `"reactive"` | the variable's name, or `"order.cost"` for a field | was computed for this reactive variable or field |
| `"absent"`, `"unfired"` | the trigger or variable | is a trigger that didn't fire in this update, or a variable with triggers that hasn't been computed yet |

Each place appears once in a trace: a None going round a loop doesn't
make the trace grow.

### Functions called as methods

A function that the current module defines at top level with exactly two
parameters may be called as if it were a method of its first argument:
`x.f(y)` means `f(x, y)`.

    def f(x, y):
        return x, y

    print("foo".f("bar"))     # ("foo", "bar")

- The name decides, whatever `x` is: the function wins over a method or a
  field of `x` with the same name, in the function's own body too. Its
  arguments are then checked as in any call of it, so `x.f(1, 2)` is an
  error.
- Exactly two parameters: a parameter may have a default (`x.f()`), but
  a function with `*args`, `**kwargs` or keyword-only parameters doesn't
  qualify, nor does a [component](#components).
- A function that was loaded from another module, or defined in another
  function, isn't called this way.
- A local variable named `f` makes no difference: `area = shape.area(2)`
  in a function calls the module's `area`.
- Only a call: `x.f` on its own is `x`'s own field or method. And
  `math.f(y)`, `time.f(y)` and `proto.f(y)` are the library modules' own.
- It is a call of a function, so `x` may be None: `f` is called with it.

`--starlarkcompat` turns this off.

## Statements

### Expression statements

In Starlark, an expression statement may be any expression. In raisin it
must have an effect, and only a call can have one. An expression
statement with no call anywhere in it (inside a lambda counts) is a
compile error: "this expression has no effect: use its value, or print
it". A docstring is still allowed: a string literal as the first
statement of a module or a `def`.

At the top level of a module, a statement is a definition (`def`, `load`,
an assignment, a reactive definition) or a call of `print`, `write_file`
or `fail`; such a call may be a branch of a conditional expression whose
other branch is `None` or another such call, or come after `or`/`and`.
Any other expression statement there is a compile error: "at the top
level, a statement is a definition or a call of print, write_file or
fail: print this value, or compute it in a definition". (A call of
another function, `abs(-1)` or `log.append(x)`, belongs in a definition.)

In a reactive program, an expression statement whose value is a None that
came from an error fails with that error (see [Transactions and
errors](#transactions-and-errors)); any other value is dropped.

`--starlarkcompat` lifts both rules.

    x == 1                                # error: an assertion that asserts nothing
    x == 1 or fail("x is not 1")          # ok
    abs(-1)                               # error at the top level; ok in a def
    print(x) if x > 0 else None           # ok

In a reactive program the top level runs once, at startup, and no
top-level statement may read a reactive variable: what follows a
variable's changes is a reactive definition (`y : f(x)`). Reading one
elsewhere at the top level is a compile error: "reactive variable x can
only be read in a reactive definition (name : expr), recomputed when it
changes". What each update changes is reported to the host, by the
[change feed](#the-change-feed); `print` writes standard output, for
diagnostics, in reactive programs as in others. (In the REPL, an
expression typed, `x` or `print(x)`, is evaluated once, where the
session is.)

### `match`

    MatchStmt = 'match' Test ':' NEWLINE INDENT {'case' Pattern ':' Suite} OUTDENT .
    Pattern   = '.' identifier ['(' identifier {',' identifier} ')']
              | '.' identifier '|' '.' identifier {'|' '.' identifier}
              | '_' .

    def greeting(contact):
        match contact:
            case .email(address): return "mail " + address
            case .draft | .deleted: return "no one"
            case _: return "?"

A statement of a `def`. It runs the suite of the case that the value is,
with the pattern's names standing for the values the case holds (`_`: a
value not wanted). The names mean that in the case only. Cases joined by
`|` hold nothing. `case _:` comes last, and is for any other case. A case
has one pattern in a `match`.

Without `case _:`, the type checker requires a case for each one that the
value may be. The value must not be None. A value that no pattern fits, of
a type the checker doesn't know, is an error at run time.

In a [struct block](#struct-blocks), the cases of a `match` hold field
lines instead, and every case sets the same fields. Each such field is then
a field of the block, whose value is that of the case that applies.
[Id fields](#id-fields) stay outside.

    a payment:
        id payment_in: payment_in.id
        match payment_in.how:
            case .cash:
                fee: 0
            case .card(number):
                fee: 2

### Reactive definitions

    ReactiveStmt = identifier [On] ':' '*' Test
                 | identifier [On] ':' Test
                 | identifier [On] ':' StructBlock
                 | ('a' | 'an') identifier [On] ':' StructBlock
                 | ('a' | 'an') identifier [On] ':' Call
                 .
    On           = 'on' Test | Test .    (without 'on': a Test that begins with 'from' '(')

A top-level statement `name: expr` defines the *reactive variable*
`name`, whose value is `expr`. Any program with a reactive definition is
a reactive program. The compiler enforces these rules:

- Reactive variables are defined only at the top level of the main file
  (or inside a [component](#components)). Each is defined once, unless it
  is [redefined](#redefinition), and nothing else binds the name: no
  assignment, `for`, `def` or `load`.
- No function (`def` or `lambda`, at any depth) refers to a reactive
  variable. Functions receive reactive values as arguments, so everything
  a computation depends on is visible at top level. A parameter or local
  with the same name is allowed.
- At top level, a reactive variable is read only in a reactive
  definition or in an expression statement. It can't be read in
  `w = x + 1`, a default value, an `if` or a loop: those run once and
  would silently go stale.
- A reactive variable is read only after its definition. Its own
  definition may also read it (see [Self-reference](#self-reference)), and
  a definition with triggers, or a relation, may read the value that any
  variable had before the update, a later one's too (see
  [`previous(x)`](#previousx)). So there are no cycles,
  and source order is a valid order of computation.

#### Self-reference

A definition may read the variable it defines: `total: total + n`. The
read gives the value from the last time the variable was computed. It is
not a dependency, so it doesn't cause recomputation. The first time
there is no previous value, and the read gives the *identity*: a value
that acts as the identity element of whatever it is combined with.

- It is `0` for `+ - | ^ << >>` and in comparisons with numbers, and
  `1` for `* / // %`.
- With strings, bytes, lists, tuples, dicts and sets, it is the empty
  value of that type. It is `-1` for `&` with an int, and the set itself
  for `&` with a set.
- Its attributes, elements, slices and method results are the identity
  too.
- It is false (in `not`, `if` and conditional expressions), and iterating
  over it gives nothing.
- `str`, `repr`, `int`, `float`, `bool`, `len`, `list`, `tuple` and
  `dict` of it give that type's empty value.
- `x ?? y` gives `y`, and `x is None` is True.
- Two identities combine to the identity.

So `count: count + 1` counts from 1, and `log: log + [entry]` starts
from an empty list.

#### Redefinition

With `--globalreassign`, a reactive variable may be defined again. The
last definition replaces the earlier ones everywhere:

    a: 1
    x: a + 1
    y: x * 10
    x: a + 2          # y is now 30, and follows a + 2 from here on

On startup each definition runs where it stands. A redefinition counts as
a change of the variable, so everything that reads it is recomputed.
Later updates evaluate only the definitions in force, ordered by their
dependencies. Those definitions must not form a cycle. A relation stays a
relation and a lone variable stays lone.

### Struct blocks

    StructBlock = NEWLINE INDENT {FieldLine} OUTDENT .
    FieldLine   = ['id'] identifier [Triggers] ':' Test NEWLINE
                | identifier ':' StructBlock
                | '*' identifier ['in' identifier {',' identifier}] ':' Test NEWLINE
                .

A definition whose `:` ends its line, followed by an indented block of
`field: value` lines, is sugar for a struct:

    order:
        item: "apple"
        qty: 1

means `order: struct(item = "apple", qty = 1, id = ...)`. The block has
one field per line. A value may still span lines inside brackets. A
field whose `:` ends its line opens a nested block, which is a nested
struct. `struct` is looked up by name, like any other name.

**The implicit key.** A struct block with no field `id` gets one: the
previous value's `id` plus 1, which is 1 the first time. Outside the
variable `x`, the key is called `x_id`. An explicit key is written
`id: expr`. It is always an [id field](#id-fields), so `id id: expr` means
the same. Nested blocks don't get a key, and neither does a plain
`x: struct(...)`.

**Fields by name.** Inside a block, a field of the block can be read
without the variable's name. A nested block's own fields come first, then
the enclosing block's. A name is a field only if it means nothing else:
not a name bound in the expression itself, not a top-level name (a
global, def, load or reactive variable), not a builtin, and not `del`.

**The block so far.** A block's fields are computed in dependency order:
each field comes after the fields it reads, and source order breaks ties.
In the block, the variable stands for the block so far. Fields already
computed in this update have their new values. The others, the field
being computed among them, have their values from before. Fields that
read each other (`a: b + 1`, `b: a + 1`) are an error.

**Partial updates.** When an update recomputes a struct block, a field
is recomputed only if a reactive variable that it reads changed, or if
another field of the block that it reads was itself recomputed, whether
or not that field's value came out different. Otherwise it keeps its
previous value. A field that reads neither, or that reads the whole
variable, is recomputed every time. A constant field, which reads no
reactive variable (itself included) or only other constants, doesn't
cause the fields that read it to be recomputed. A field that passes the
variable to a top-level function reads the fields that the function reads
of it, or the whole variable if the function does anything else with it
than read its fields or pass it on in the same way. Startup, a redefinition and an assignment from
standard input compute every field.

**Field templates.** The line `*f: value` stands for one field per name,
with `f` standing for the name. In `value`, `x.f` is `x`'s field of that
name, and a bare `f` is the block's own field. The names are the fields
shared by every variable the line reads as `x.f`, excluding keys and the
fields the block defines itself. A line can list the names instead:
`*f in a, b: value`. The template is expanded at compile time into
ordinary fields.

    an order on new(order, new) or matching(order, replace):
        *f: replace.f if replace is not None and replace.acked else new.f if new is not None else f
        side: new.side

#### Id fields

`id f: value` makes `f` an *id field* of a relation. It is an ordinary
field with two more rules. Its value must differ between members: an
update that leaves two members with equal values of `f` fails. And an
event or member that has a field named `f` is matched by it (see
[Matching](#matching)). Only a relation's block may have id fields, with one
exception: any top-level struct block may write its key, `id: expr`. The
key is an id field without the annotation, and `id id: expr` means the
same. Any other field is an id field only if annotated.

### Relations

A struct block preceded by `a` or `an` defines a *relation*: a reactive
list of structs, its *members*. All other reactive variables are *lone*.
Only a struct block can define a relation ("a relation (an x) must be
defined by a struct block").

    an order:
        id request_id: request.id
        product: request.name
        size: request.qty

A relation starts empty. Its definition isn't evaluated on startup, only
by updates. A relation whose members come from outside is taken, not
defined ([`take`](#what-outside-gives-take)); a held one's block, on its
take line, is never evaluated: it declares the fields and their defaults.

**Reading a relation.** In a definition, a relation is its *current
member* (the member added last), or its [keyed member](#keyed-reads).
Iterated over (`for m in x`, `len(x)`, `sorted(x)`), it is the list of
its members. In the relation's own block, that is the list as it was
before the update. With a key, `x[key]`, it is [one member](#lookup-by-key).
In an expression typed in the REPL, a relation is
its list of members. A relation that has no member for the update reads as None in a
definition (provenance `"relation"`).

**Updates.** When something that a relation's `on` reads changes, the
members that it is True for are updated, and one is made if it is True
for None (see [Matching](#matching)). A member that is made or updated
moves to the end of the list. The block's other reads are taken when a
member is computed: a change to one of them alone doesn't recompute
members.

#### Keys

A relation `x`'s members are keyed by their field `id`, which outside
`x` is called `x_id`. A new member's key is what the block computes for
`id`, else the one that an event names it by, else the largest int key
plus 1. A key can be any value, but not that of another member.

#### Matching

    an order on new(order, newordersingle) or matching(order, executionreport):
        id clordid: (newordersingle ?? order).clordid
        status: executionreport.status ?? "new"

`an x on expr:` asks `expr`, one ordinary expression that must be True or
False, of each member `x` that there is, and of None, which stands for a
member that doesn't exist yet. Where it is True, the member is updated,
or made. Everything that came in the update is visible at once, so a
member is updated once.

- `from(x, y)` is True if `x` is the member that `y` belongs to: the one
  whose id fields equal `y`'s fields of the same names, both seen from
  outside (`x_id` for `x`'s `id`, `y_id` for `y`'s). Fields that `y`
  lacks, or that are None, don't count. If there is no such member,
  `from(x, y)` is True for `x` None. It is False if `y` is None. It fails
  the update if several members match. It is an error if `x` and `y` have
  no id field name in common.
- Where `expr` begins with `from(`, the `on` may be left out: `an x from(y):`
  is `an x on from(y):`.
- Every program has `def matching(x, y): return x is not None and from(x,
  y)` and `def new(x, y): return x is None and from(x, y)`. A def whose
  body is one `return` of an expression with `from` may be used the same
  way.
- In `expr`, a variable that shares an id field name with `x` is an
  *event*: it reads as None unless it came in this update. Any other
  reads as its current value. Operations on a None give None, so a test
  outside `from`, `matching` and `new` needs a guard or a `??`.
- In the block, an event reads as what came for the member, else as the
  member of it that matches this one, even if `expr` doesn't read it. (An
  implicit relation that isn't kept has none but what came: "Kept
  events".)
- Without `on`, `expr` is `from(x, y1) or from(x, y2) or ...`, over the
  variables that the block reads that share an id field name with `x`. If
  none does, each change of anything the block reads makes a member.
- An event, or a new [stored row](#rows-and-events), that `expr` is True for no `x` with fails the update. A
  change of a variable that shares no id field name with `x` may be for
  nobody.
- An input line gives a relation at most one member. ([`for`](#one-for-each-element-for)
  makes several from one.)

An event finds its members by an index of each id field, not by asking
them all.

#### Rows and events

What comes for a relation `x` is a *stored row* if it is a member of a
relation that the program defines, or of an input that is held
([`held`](#kept-events)).
Else it is an event.

- A stored row that comes again with the same key is a correction: the
  members of `x` that it belonged to and those that it belongs to now are
  worked out again, as if it had always been as it is now. If its content is the
  same, nothing happens.
- A member's rows are the stored rows that `expr` is True for with it,
  asked in the order they first came, of the member as it is then.
- When a row is deleted, its members are worked out again without it. A
  member with no rows left is deleted, unless an event made or updated it.
- What an event did isn't undone or done again.
- A field that reads its own earlier value takes a step for each row. Any
  other is computed from the last row of each relation (None if there is
  none). One that reads
  `previous(...)` is computed once in an update, and not worked out again.
- A variable that the block reads and `expr` doesn't is read when a row
  comes. After a correction, a field reads it as it was then, unless a
  field of the row that is used with it was corrected.
- If `from(x, y)`, or a `new` or `matching`, is True for a stored row but
  `expr` is False, the row is left out, without an error.
- A correction that leaves another row for no `x` fails the update. A
  deletion leaves such rows out.
- A correction that needs events that are forgotten fails the update.
- It is a compile error for a field to read its own earlier value if a
  member can have only one row (it is matched by that row's own key).

#### Keyed reads

In the definition of relation `x`, when the member being computed has a
key, another relation `y` that the definition reads is not `y`'s current
member. It is `y`'s member *for* this member: the last member of `y`
whose fields named like `x`'s id fields (seen from outside) are equal to
this member's. If `x` has an id field `y_id`, it finds the `y` member
with that key. If no member of `y` has any of these fields, `y` reads as
its current member. If some do but none matches, `y` reads as no member
(None).

#### Lookup by key

    a line from(order):
        id order_id: order.id
        name: customer[order.customer_id].name

`x[key]`, where `x` is a relation read by its name, is the member of `x`
whose `id` is `key`, or None if there is none (provenance `"relation"`, with
`customer[7]` as its id). If `key` is None, it is that None. This holds
wherever a relation can be read, also in an expression typed in the REPL
(where `x[1:]` is still a slice of the list of members).

- It has no part in [matching](#matching): `x` isn't an event by it, and an
  update of `x` alone neither updates nor makes a member of the relation
  whose block looks it up. A lone variable depends on `x`. In `on`, it is
  read as it is.
- In `x`'s own block or `on`, it is the member as it was before the update.
  `previous(x)[key]` is that anywhere [`previous(x)`](#previousx) can be
  written.
- What a stored row's member looks up is kept with the row
  ([Rows and events](#rows-and-events)), for each key.
- An implicit relation needs [`held`](#kept-events): looking up a forgotten
  event is an error. A held one is looked up by the field it is held by
  (`take a price on held symbol`: `price["IBM"]`), and one with a block
  gives its default for a key that no member has
  ([Defaults](#defaults)).
- The type of `key` must be that of `x`'s `id`. The type of `x[key]` is the
  member's or None. A test (`customer[order.customer_id] is not None`)
  tells that it isn't, for the same `x` and a key that is a name, a field
  of one or a literal.

#### `del` (deleting members)

A field named `del` says whether to delete the member. It is computed
like the other fields, must be a bool, and is not a field of the member.
True deletes the member. Deleting a member of `t` takes it out of the
members of other relations that it was a row of, which deletes those that
nothing else made (a cascade: [Rows and events](#rows-and-events)). A deletion never makes a member. Only a relation's
block may have `del`.

#### Implicit relations

If a relation's block or `on`, or a definition that it reads, reads a field of a name (or of `name[key]`) that nothing defines (no
reactive definition, no top-level binding, no builtin, and not a name
bound in the expression), that name is an *implicit relation*. It has no
definition, and standard input gives it members:

    take a request
    an order:
        id request_id: request.id
        product: request.name

is a whole program: `request` is filled from standard input. A bare
undefined name, or one that is called, is still "undefined".

#### What outside gives: `take`

    take qty : 1
    take a fill
    take a price on held symbol:
        px: 0.0
    take an order on held id, unique clordid

`take x`, or `take an x` for a relation (`take a fill`, `take an order`),
a statement of its own at top level, says that something outside the
program gives `x` values: standard input,
and through it bin/raisin serve's forms and gRPC requests. An implicit
relation must be taken (a compile error otherwise), and a
line of input for a name that isn't taken fails. A taken lone variable has
its value until a line gives one on its take line, `take qty : 1` (or a
struct block under `take request:`); it is an error to take one without
it, to define a taken name besides (`take qty` and `qty : 1`), to take a
name twice, or to take `time` or `write_failed`, which raisin gives values
itself. The article is either, and says that `x` is a relation; without
it, `x` is a lone variable.

A relation's take line may say, after `on`, how its events are told
apart: `held f`, which keeps them ([Kept events](#kept-events)), and
`unique f`, which ignores a repeat ([Repeated events](#repeated-events)),
each at most once, in either order, separated by a comma. Each may end in
`for s`, a number of seconds. Only a held relation may have a block
([Defaults](#defaults)).

#### Files

A lone variable with `give` that nothing outside reads (no page, no gRPC
method: [EXTENSIONS.md](EXTENSIONS.md), "Files") is a file that the program
writes, by the variable's name, relative to the directory that the program
runs in: `give @"report.txt": text`. It holds the value, a `str` or `bytes`,
and is written at startup and by each update that changes it, with the
update's other files, all or none. With a trigger (`give @"orders.log"
from(order): text`), each time that it is computed adds its value and a line
end to the file instead. No definition reads it.

A name that the program [takes](#what-outside-gives-take) is also given
values by the file of that name, if there is one: a lone variable what the
file holds, when it has changed since it was read last, and a relation a
member `struct(line = ...)` for each new line. They come as lines of input,
which a journal keeps.

#### Kept events

An input that isn't held has its newest member only once an update is over:
the events before it are forgotten. That deletes nothing made from them,
and recomputes nothing. In the block of a relation it shares an id field
with, it reads as None unless one has just come. Iterating over it in a
definition is an error, and so is looking up a member by key.

    take a request on held id
    take a quote on held symbol for 30 * 86400

`held id` keeps every member of the input. `held f for s` keeps those that
came at most `s` seconds ago by the program's variable `time`, and the
newest. A key given to an event is greater than any int key that the
input has had, forgotten ones too.

The field named is what tells the events apart. With another than the
key, `held f`, an event whose `f` equals that of a kept member is given
that member's `id`, and so replaces it; `x[key]` finds the member by `f`.
An event without `f` fails, and so does one that brings an `id` that is
another member's, or that isn't that of the member with its `f`.

#### Defaults

    take a price on held symbol:
        px: 0.0
        venue: "none"

A held relation's block gives each field a value: an event that leaves
a field out has the block's, and a key that no member has reads as the
block's values with that key: `price["IBM"]` before a price for IBM has
come is `struct(id = None, px = 0.0, symbol = "IBM", venue = "none")`
(its `id` is a None that says that no such member is there, unless it is
held by `id`). So does a keyed read ([Keyed reads](#keyed-reads)) for a
member whose symbol has none. The default is no member: it isn't listed,
`len(price)` doesn't count it, and it is never an event. The block reads
no reactive variable, and doesn't give the field that the relation is
held by.

#### Repeated events

`take a fill on unique id` says that the field `id` names the events of
the input `fill`. An event that repeats one that has come, with
that field and all the others equal, is then ignored: it is no update,
and no error. One with an equal `id` and another content, or without an
`id`, fails: `fill_error` gets a member. The field may be another than the
key (`unique exec_id`); then the key that an event is given isn't
compared. If `fill` isn't held, its events' ids still are kept, and
neither a key that isn't the field named nor a field `time` is compared.
`unique id for s` forgets the ids of events that came more than `s`
seconds ago, by `time`; it is for an input that isn't held for ever.

#### Relations of errors

Every reactive variable `x` implicitly defines a
relation `x_error`. When an update fails because of an unhandled None in
`x`, `x_error` gets a member in an update of its own:

    struct(id = 3, x_id = 7, trigger = "request", field = "price", value = None)

`x_id` is the key of the member that wasn't applied. `trigger` names the
variable whose change caused the update. `field` is the field that would
have been None (`""` if the whole definition failed, `"on"` for an event
that is for no member). `value` is the None
itself, with its provenance. Defining `x_error` yourself is an error.
[`transaction.errors`](#the-transaction-variable) says the same of the last
event, whichever variable it failed in.

### `on`, merges and `for`

#### When a definition is computed: `on`

    count from(click): count + 1

    big from(reading) and reading.v > 100: reading.v
    value on n >= 0: n
    last on n > 0:
        v: n

`x on E: expr` says when `x` is computed. `E` is a single expression whose
value is True or False. In an update in which something that `E` reads
changed, `x` is computed if `E` is True. Otherwise `x` is left as it is and
doesn't count as changed. What only `expr` reads doesn't cause anything:
those reads are snapshots of the current values, not dependencies. What `E`
reads must be defined before `x`, and it must read a reactive variable.

In `E`, `from(y)` is True if reactive variable `y` came in this update (it
changed; `y` is another variable than `x`). It is short for `from(x, y)`.
Where `E` begins with `from(`, the `on` may be left out: `x from(y): expr` is
`x on from(y): expr`.
Every `y` of a `from(y)` is a *trigger* of `x`, and a definition with
triggers is an *event*.

- In `expr`, and in the rest of `E`, a trigger that didn't come in this
  update reads as None. If `expr` is None only because of that, `x` keeps
  its value and doesn't count as changed.
- `from(y) and c`, in either order, filters events: `c` is evaluated only
  where `y` came. `expr` is evaluated only where `E` is True.
- A literal `None` as the whole value means "no event": `x` keeps its value.
- When `x` is computed by a trigger, it counts as changed even if its value
  is the same.
- A definition with triggers isn't computed on startup. One without is, if
  `E` is True then. Until it is first computed, `x` reads as None (in its
  own definition and `E`, as the identity).
- An `x` with triggers can't be assigned from standard input.
- A definition with an `on` can't be [redefined](#redefinition).

A conditional expression needs its `else` everywhere, the whole value of
a definition and a struct block's field included.

#### `previous(x)`

    send from(key): key.text if previous(idle) ?? True else None
    idle from(send) or from(done): done is not None

`previous(x)` is the value that reactive variable `x` had before the
update. (If the update doesn't change `x`, that is its value now.) `x`
may be defined anywhere, also further down: this closes feedback loops
without creating cycles, as `previous(x)` is not a dependency. A plain read
of a variable that is defined further down is an error.

- It takes the name of a reactive variable: `previous(x).f`, not
  `previous(x.f)`. Its type is `x`'s.
- It may be read in a definition with triggers (its condition included)
  and in a relation's `on` and block. These are never computed on
  startup, so there always is a value from before. Any definition may
  read `previous` of its own variable, which is a
  [self-reference](#self-reference).
- Of a trigger, it is the trigger's value before, whether or not it fired.
- Of a relation, it is the current member as it was, or None if there was
  none. Iterated over (`for m in previous(x)`, `len(previous(x))`), it is
  the list of members as it was.
- In a struct block, the block's own variable `x` is the block so far, and
  `previous(x)` the whole block as it was. So fields may read each other's
  values from before.
- In relation `x`'s block, `previous(y)` is the member of `y` that
  [matches](#matching) this one, as it was, and None if there was none.
  `previous(x)` is this member as it was: `previous(x) is None` for a new
  one.
- In `x`'s `on`, `previous(y)` is `y`'s value before the update. It is not
  an event.

A def whose body is one `return` of an expression with `previous` may be
called with the names of reactive variables, where `previous` may be
read: `def rose(x): return x > previous(x)`. A program that binds the name
`previous` itself has its own instead.

#### Merges

A definition that is only `??` between bare names of lone reactive
variables, with at least two operands and none of them `x` itself, is a
*merge*:

    foo: bar ?? baz

In an update, `foo` is the first operand, in the order written, that
changed and isn't None. If every operand that changed is None, `foo`
keeps its value and doesn't count as changed. On startup, a merge is
plain `??`. Any other use of `??` is the plain operator. To get a
fallback between two reactive variables, write one operand as something
other than a bare name: `nickname ?? (real_name + "")`.

#### One for each element: `for`

    ReactiveLoop = ['a' | 'an'] identifier 'for' LoopVariables 'in' Test {CompClause} ':' value .

    take an order_request on held id
    an order_line for line in order_request.lines if line.qty != 0:
        id place: (order_request.id, line.sku)
        qty: line.qty

    total for n in packet: total + n

`x for v in list: value` makes one `x` for each element of `list`, with the
clauses of a comprehension. It has no `on`. The list must read a reactive variable
other than `x`, and is None (an empty list) or a list or tuple.

- If `x` is a relation and the list is in a member of a relation that the program
  defines, or of a held input, the elements are *rows*: `x` has them for as
  long as the member's list does. They are made, corrected and deleted in the update that
  changes the member. `x` must have an `id` field, by which an element
  is known again; two elements of a list may have the same only if a field of `x`
  reads its own value (each is then a step of it). The list can read one such
  relation, and no `previous(...)`.
- Else the elements are *events* of `x`, each in an update of its own. These run
  after the one that produced the list, in order, before the next line of
  input. If one fails, all the updates of that input line are undone.
- `value` reads the event that has the list as it was when the list was
  computed.
- If an `id` field of `x` reads the `id` of an input, the program must have
  `held` or `unique` for that input.
- A `for` over all members of a relation (`for o in order`) is an error.

### Components

    def dragging(press, mouse):
        return:
            x0: press.x
            y0: press.y
            moves: moves + 1 if mouse.kind == "move" else (moves ?? 0)
            by: (mouse.x - x0, mouse.y - y0) if mouse.kind == "move" else (by ?? (0, 0))
            del: mouse.kind == "up"

    a drag on new(drag, press) or (drag is not None and mouse.kind != "none"): dragging(press, mouse)

A *component* is a struct block with parameters: a `def` whose body is
`return:` followed by a struct block, after an optional docstring. Its
parameters are named: no `*args` or `**kwargs`.

    ComponentReturn = 'return' StructBlock .

A component is not a function. It can only be *instantiated*, by a
reactive definition whose value is a call of it: lone (`x: f(args)`,
`x on c: f(args)`) or a relation (`an x: f(args)`,
`an x on c: f(args)`), or by a field of another component's block, which
becomes a nested block. The instance is expanded at compile time into
that definition with the component's struct block as its value, the
arguments in place of the parameters. From then on it is an ordinary
struct block or relation block, with every rule of one: every definition
of the component is a field of the value (or of each member), so an
instance has no hidden state; its fields have no triggers of their own
(the instance's header has them); `del` and id fields mean what
they mean in a relation's block, and only a relation's instance may have
them. An argument that is a reactive variable is read by reference,
where the parameter is read (a dependency, or, named in the header, a
trigger). Any other argument is an expression, put where the parameter
is read. A name that is neither a parameter nor a field is the
program's. An argument may not read a name that is a field of the
component's block. A component may instantiate other components, but
not itself. For now, components are defined only in the main file.

#### Asking a component

Between updates, a host can *ask* a component, whether or not the program
instantiates it. It gives the arguments, and gets the struct of the fields'
values, computed from the values that the reactive variables have then.
Nothing changes, and nothing is kept.

- An argument is of the type of the parameter's default. For a parameter
  without one, or with None, it is a string.
- A component can't be asked if a field depends on its own value; if it
  reads `transaction`, `previous(x)`, `new`, `matching`, `from` or an implicit
  relation that isn't [held](#kept-events); if it reads a field of a
  parameter; if a default isn't a number, a string, True, False or None;
  or if it has id fields, `del` or field templates, or calls `write_file`.
- An error, or an unhandled None in a field, means that there is no answer.
  A `fail` tells its text to whoever asked.

## Execution of a reactive program

### Startup

The program runs from top to bottom as written. `x: e` sets `x` at that
point, and errors and tracebacks are what the same program with `=`
would give, except that each error becomes a None (see
[Transactions and errors](#transactions-and-errors)). Startup is a
transaction.

**Freezing.** When startup reaches the end of the top level, the main
module is frozen, as a loaded module is once it has run. Every
non-reactive global and function is deep-frozen. Updates can therefore
never mutate non-reactive state. Reactive values aren't frozen, and the
new values an update makes are mutable.

### Updates

After startup, a reactive program reads standard input line by line.
Each line is an *update*. The variables the line assigns count as
changed. Then every reactive definition is visited in source order
(dependency order, after a redefinition). One that reads a changed
variable is recomputed. A recomputed variable counts as changed only if
its new value is `!=` to its old value, except for variables with
triggers, which always count. The program ends at the end of standard
input.

### Transactions and errors

Startup is a transaction, and so is each update. Within a transaction:

1. Every Starlark error becomes a None that carries the error. The
   smallest enclosing thing that can have a value becomes that None: an
   operator, index, slice, field or builtin call. An error in some other
   statement of a function makes that call None. An expression statement
   whose value is a None that came from an error, such as `check(n)`,
   fails with that error, so a check that fails stops the function that
   calls it; `check(n) ?? None` goes on. Any other error in a
   definition makes the definition's value None. An error in a top-level
   statement has no value to become, and fails the transaction.
2. A None is *explicit* if it is any of these:
   - the literal `None` written in the definition itself;
   - the value of a definition, or field, that ends in `?? None`;
   - in a lone variable, from a relation with no member;
   - from a trigger that hasn't fired.

   Any other None is *unhandled*.
3. The transaction fails if, when it ends, an unhandled None would remain
   in a reactive variable, in a field of a relation's member, in a global
   (on startup), or in a value given to `write_file`.
4. A failed update is undone completely. Every reactive variable gets
   back the value it had before the line, files written during it are
   dropped, and `x_error` gets a member (see
   [Relations of errors](#relations-of-errors)). If the None came from
   an error, the error's traceback is printed on stderr, followed by the
   path the None took. If it didn't, and nothing in the program reads
   `x_error`, a line on stderr says why the update was not applied. A
   failed startup is always reported, and ends the program with exit
   status 1.

   A variable that gets an unhandled None doesn't stop the update from
   being computed: the others are, for their errors, but for those that
   read a variable that failed, directly or through others. Each
   variable that failed gets its members of `x_error`, all in one update.
5. The files written during a transaction are written once it has
   succeeded, all of them or, if one can't be, none. An update stands
   even so: the failure is reported on stderr, and a source named
   `write_failed`, if the program has one, gets
   `struct(paths = [...], message = "...")` in an event of its own. On
   startup, it fails the startup.
6. An error whose None is replaced (`??`), given to `print`, assigned
   and not used, or allowed (`?? None`) is not reported at all.

A lone reactive variable may therefore hold an explicit None, and so may
a field of a relation's member. A member is never None: a relation has
no member rather than a None one. `print` is for diagnostics. It never
fails or undoes a transaction.

### The change feed

A host can ask a reactive program for its *change feed*: what each
update changes, on a channel of its own, apart from standard output.
`bin/raisin --changes` prints it on standard output, among the
program's own lines:

    %x = 3                          x's new value (its repr)
    %order + struct(id = 2, ...)    a member of relation order, added or changed
    %order - 2                      order's member with id 2, removed
    %fill ~ 7                       an event ignored: it repeated fill's member with id 7

It starts with every variable and its value (a relation's is its list
of members, `%order = [...]`). Then, after each update that stands, it
has each variable that the update changed, in the order they are
defined in: a lone variable whose repr differs from before, and each
member of a relation that was added, changed or removed. Relations of
errors are relations like any other, so a failed update shows as its
`x_error` member. After a restore from a snapshot, every variable is
listed again. A line the program prints that starts with `%` is printed
with another `%` before it. bin/raisin serve and the REPL
read the feed (EXTENSIONS.md, "The change feed").

### The `transaction` variable

A program that reads the name `transaction` without defining it gets an
implicit lone reactive variable of that name. After each *event* (an input
line with the elements of its [lists](#one-for-each-element-for), or an alarm) has
been processed, whether its updates stood or failed, the runtime assigns it, in an update of its own:

    struct(event = 3, event_name = "count", errors = [])

- `event` is the value the event gave, with the key it was given if it
  is a relation's member. If a line assigns several variables, the last
  assignment is the event.
- `event_name` is the variable that was given that value.
- `errors` lists the unhandled Nones that made the event's update fail, in
  order: one for each field, of each member, of every variable that
  failed, and those given to `write_file`. It is `[]` if the event
  succeeded. What reads a variable that failed isn't computed, and has
  none. Each is a struct:

      struct(variable = "order", variable_id = 7, trigger = "request", field = "price", value = None)

  It says what the member of the variable's
  [relation of errors](#relations-of-errors) says (`order_error`'s
  `order_id`, `trigger`, `field` and `value`), with the variable's name in
  `variable`. So `variable_id` is None for a lone variable, and
  `provenance(e.value)` says where the None came from. A None given to
  `write_file` is listed too, though no relation of errors gets a member
  for it: `variable` is the one whose definition called it, `field` is
  `"write_file"`, and `variable_id` is None.

`transaction` is None until the first event, as a trigger that hasn't
fired is. Its type is `struct[event: Data, event_name: str, errors:
list[struct[variable: str, variable_id: Data | None, trigger: str, field:
str, value: None]]] | None`. Standard input can't assign it. It is never an
implicit relation, even where a relation's block reads its fields. A
trigger `on transaction` fires after every event, so a program can react
to an event that failed and was undone. If the update that assigns
`transaction` fails, `transaction_error` gets a member and `transaction`
keeps its old value. A program that defines `transaction` itself has an
ordinary variable of that name.

bin/raisin serve gives each page the `transaction` of the POST it answers,
and can answer a gRPC request whose update failed with a response made
from `transaction` ([EXTENSIONS.md](EXTENSIONS.md), "Serving reactive
programs" and "gRPC").

### Standard input

    InputLine  = [Assignment {';' Assignment}] .
    Assignment = identifier ':' Value .
    Value      = int | float | ['-'] 'infinity' | string | 'True' | 'False' | 'None'
               | '[' [Value {',' Value} [',']] ']'
               | 'struct' '(' [identifier '=' Value {',' identifier '=' Value} [',']] ')'
               | '.' identifier ['(' Value {',' Value} [','] ')'] .

An `identifier` may be written `@"…"` here too. An input line assigns values to reactive variables. Values are literals
only: no expressions, names, tuples, dicts or bytes. A
[case value](#data-types-case-values) must be of a case that the program
(or its `.proto` files) creates, with as many values. Blank lines and `#`
comments are ignored. A line may give a lone variable at most one value,
and a relation at most one member. A line that isn't valid is
reported as `<stdin>:line:col: message` and ignored.

Only a variable that the program takes ([`take`](#what-outside-gives-take))
can be assigned. A taken name with a struct block (`take request:`, or a
held relation's) takes the value as constructor arguments. A struct gives
fields by name, and a list gives them in the block's order. Fields that
aren't given take the values written in the block. A struct assigned
without its key gets one, as the block would give it.

A value must not contain a None, unless its definition allows one there.
It must also be of the type of the value it replaces, as far as that
value shows (a number may replace infinity, and infinity a number if the
variable's definition is `infinity` or `x ?? infinity`, and likewise for
`-infinity`). Otherwise the update fails, as for an unhandled None.

### Time

A program that declares a source named `time` and defines a variable
named `alarm` gets its alarms at exactly their time. Before applying an
input that moves `time` forward to `t`, the runtime applies `time: a`
as an update of its own for each alarm `a` with `time < a <= t`, in
order, recomputing `alarm` after each one. Time moves only when the host
moves it.

## Static types

The type checker is part of the language for reactive programs: a
reactive program with type errors is not run. For other programs it is
optional. The checker never changes what a program means, and the
compiler doesn't use the types.

**The type system.** Types are inferred without annotations by
Hindley-Milner inference, with let-polymorphism for `def`s, and for a
lambda assigned to a variable that nothing else binds. Structs are
extensible records over rows, after Paszke and Xie, "Infix-Extensible
Record Types for Tabular Data". Types are structural. The types are:

    int  float  str  bytes  bool  None  range  Any
    list[T]  dict[K, V]  set[T]  tuple[A, B]  tuple[()]  tuple[T, ...]
    struct[name: T, ..., **R]           # R: a row variable, the other fields
    dict[name: T, ..., **R]             # a dict used as a record
    (A, name: B = ..., *args: C) -> R   # functions
    .name(A, B) | .other | None         # one of these cases (or None)
    T | None                            # the only other union
    Literal["name"]                     # a field name, as a value

- A variable has one type in its scope, and a list has one element type:
  `[1, "a"]`, or `x = 1` followed by `x = "s"`, is an error. The one
  exception: an `int` is accepted where a `float` is wanted, and so a
  function that takes a `float` where one that takes an `int` is.
- `a + b` of two structs has the fields of both, with `b`'s first. Where
  two fields share a name, the first wins and the other is dropped.
- A dict with string keys written out (`{"kind": "name", "pos": p}`,
  `dict(kind = k)`, `d["id"] = v`) is a record too: each key written out
  has its own entry type. Entries are soft: an entry used as two types
  is `Any`, not an error (unless it holds an `int`, `str` or other simple
  type used as another). A key that is not written out gives the values'
  common type, `Any` if they differ.
- The type of a value that a program tests for cases is the set of cases
  it may be, each with the types of what it holds. It is inferred as a
  struct's fields are: a created case is "this one, and perhaps others",
  and a `match` without `case _:` is "these, and no other". A value that
  may be fewer cases is accepted where more are wanted. In a signature,
  `.name | _` is "`.name`, and any others". A type of cases that contains
  itself is `Any` there.
- `getattr(r, field)` with a variable `field` gives `field` a field-name
  type `L`, and `r` the type `struct[L: T, **R]`.
- A struct made of some of another's fields has a known type where the
  fields are named: `struct(**{k: getattr(r, k) for k in dir(r) if k !=
  "a"})` is `r`'s type without `a`, and `if k in ["a", "b"]` gives those
  two fields alone. `k == "a"`, `k not in [...]` and `and` work too, and a
  name may be a field-name parameter. A name that isn't a field of `r` is
  an error.
- An operator or builtin applied to a value of unknown type puts a
  *bound* on that type parameter: `Iterable[E]`, `GetItem[K, V]`,
  `Sized`, `Ordered`, `Add[B, R]`, `HasAttr["name", T]`, `(int, float)`,
  `NotNone`, `NoneFree`, and so on. Bounds are checked at each call.
- With a descriptor set, values of the `proto` module get types from the
  schema. Message types are nominal. An enum's values and a `oneof` are
  [case values](#data-types-case-values), which the `.proto` files create.

**None in the types.** A value that may be None has type `T | None`. A
`T` is accepted where a `T | None` is wanted, but not the reverse.
Unless the program is checked with `--starlarkcompat`:

- An operation that can fail on values of the right types, depending on
  the data, is *fallible*, and its result is `T | None`. Examples:
  indexing (except a tuple by a literal int, or a sequence by an index
  known to be in range, below), `/`, `//` and `%` by what may be 0, a shift by a
  count that may be negative or too large, a call with `*xs` or `**d`,
  `time.parse_time` of a text not written out, `math.sqrt` of a number that
  may be negative (and other functions of `math` with numbers they have no
  value for), `int` and
  `float` of a string, `min` and
  `max` of a sequence that may be empty, `.index`, `.pop` without a
  default, `getattr` without a default, `%` formatting with a format not
  written out, unpacking a list, and `fail`. A `def` that contains one,
  or that unpacks a possibly-None value, returns `T | None`.
- Every float is a finite number: none is infinite or NaN ([`infinity`](#data-types-infinity) is no float). What would be
  one fails. A result too large for a float (`1e308 * 10`) fails too, without
  a None in the type.
- `/`, `//` and `%` (a number's `%`, not formatting), and `/=`, `//=` and `%=`, are
  fallible unless the divisor is known not to be 0. It is if it is:
  - a nonzero number written out, or a module constant: a variable
    assigned once at the top level, from numbers written out and other
    constants (`TILE = 32`, `W = TILE * 4`);
  - a value a test showed isn't 0: in the branch of `if d != 0:`,
    `if d > 0:`, `if d:` (or the other branch of `d == 0`, `not d`), in
    the rest of a block after `if d == 0: return ...`, in `... if d != 0
    else ...` and `d != 0 and ...`; a test bounds `d` by the other side
    (`n > 1` makes `n - 1` at least 1);
  - computed from such values: `-d`, `abs(d)`, `a + b` of positive values,
    `a * b` of nonzero ints, `max(1, n)`; a variable assigned one, and the
    variable of a loop over `range(1, n)`;
  - `len(xs)` where a test showed `xs` isn't empty (`if xs:`), unless
    something since may have changed its length.
  The same facts make an index of a sequence in range (`xs[0]` and
  `xs[-1]` after `if xs:`), and `min(xs)` and `max(xs)` not fallible.
- An operation on a `T | None` gives `T | None`. Only `x ?? y` gives back
  a `T`. `x is None` and `x is not None` narrow a variable, and so does
  `type(x) == "NoneType"`. In `if (x > 0) ?? False:`, or with another
  default that counts as false, `x` isn't None.
- These values must not be None: their type may not be `T | None`, nor
  an `Any` that may be None. It is a type error ("give a value that isn't
  None (x ?? default)").
  - An argument of a builtin that Starlark would fail on if it were None:
    every argument except those the builtin only stores, prints or
    returns (`print(x)`, `d.get(k, x)`, ...), what it looks up
    (`l.index(x)`, `d.pop(x)`, `s.discard(x)`), and those Starlark takes a
    None for: the argument of `str`, `repr`, `type`, `dir` and `hasattr`,
    and of `getattr` with a default, and the arguments of `.format`.
  - An option of a builtin for which a None means "not given" in Starlark
    or Python: the bounds and step of a slice, a string method's start
    and end, the separator of `.split` and `.rsplit`, the characters of
    `.strip`, `key`, `reverse`, and `print`'s `sep`. Those that Starlark
    takes a None for (the first three) take one that is meant: a `None`
    written out, or `x ?? None`, as in `l[:limit ?? None]`.
  - A value evaluated for its truth: the condition of `if`, `while`, a
    conditional expression, a comprehension's `if` and a reactive
    definition's `if`, the operand of `not`, and the left operand of `and` and `or`.
    A comparison that may meet a None may be None, so testing one needs
    `??`: `if (x > 0) ?? False:`.
  - What a `for` statement or a comprehension iterates over.
  - The value whose method is called: `x` in `x.upper()`.

  Where a `def` does any of these with a value of a type parameter, the
  parameter gets the bound `NotNone`, checked at each call. Where it
  tests a comparison of such values, they get the bound `NoneFree`: no
  None anywhere in them, since a None inside would make the comparison
  None (see "Comparisons look inside"). A `.ray_t`
  annotation must declare it where the `def` needs it.
- Inside an expression, most of these positions lift instead: a value
  there that may be None makes the result `T | None`. Not lifted: a
  statement's condition or iterable, a call that is a statement
  (`f()` where `f` may be None), a reactive definition's value, the
  receiver of a method that changes it, an option, and `write_file`'s
  arguments.
  None is then checked where a value leaves: a `def`'s return value, a
  lambda's value, a global's value, an element of a list or dict, the
  key and the value of an item assignment, a field of `struct()`, and
  what a method stores. There, a None that comes from an operation on a value that may
  be None, or from a fallible operation, is a type error ("give a
  default (x ?? default), or end it with ?? None to let it be None"):
  `return x + d.get(k)` is one, `return (x + d.get(k)) ?? 0` and
  `return d.get(k)` aren't. A parameter that the return value uses so
  gets the bound `PassesNone`: a call that gives it a None is `T | None`.
- A call of a `def` by its name may give a possible None to a parameter
  that can't be None, as the parameter's use in the body says:
  - only looked up, or used in the left operand of `??`: the call is as
    ever;
  - operated on in an expression whose value the `def` gives back
    (`[a for a in x]`, `x.upper()`): the call is `T | None`;
  - needed by a statement (`for a in x:`, `x.append(1)`), also in a `def`
    called there: an error, unless the call is in the left operand of `??`;
  - an operation on it is stored in data (`return [x * 2]`) or given as an
    option (`l[:x]`): an error.
- Text made of what may be None is `str | None`, though it is the text
  "None" when it runs: `str(x)`, `repr(x)`, `.format(x)` and `"%s" % x`.
  The default goes inside, `str(x ?? "-")`, or `str(x ?? None)` if "None"
  is meant; `str(x) ?? "-"` is an error, since that default is never used.
- An `Any` may be None, so it is held to the same rules: stored, or where
  what an operation on one gives leaves, it needs a `??`. A value of the
  module `time` is an `Any` that isn't None unless it failed.
- A reactive variable, and each field of its struct block, has no None
  in its type, unless its definition ends in `?? None`, is `None`, or is a
  conditional with a None written out (`n if n > 0 else None`).
  Updates that would put a None there fail, so readers can rely on this.

**A reactive variable's value is data.** It may not hold a function (a
`def`, `lambda`, builtin, bound method, or module member) or a proto
message type, anywhere inside it. Keep a name instead and look the
function up where it is called. An `Any` that might be a function is
rejected too. `Data` is the type of "any value with no function in it".

**Mutation.** A reactive definition may not mutate a
collection that existed before it ran: a global, a loaded module's
value, another reactive variable's value, a parameter's default, or a
variable captured by a closure. This holds directly, through the
functions it calls, transitively, and through collections it passes to
a function that mutates them. A definition may build and fill new
collections of its own.

**Reading the clock or a file.** A reactive definition may not call
`time.now()` or `read_file()`, directly or through the functions it calls:
its value depends only on the program's inputs and on what startup
computed. The time is an input, the source [`time`](#time), and so are the
contents of a file that an event brings. Startup may read both.

**Precedence.** The checker enforces the
[operator precedence rules](#operator-precedence).

**Declarations.** A `.ray_t` file next to `prog.ray` may declare types.
The program is then checked against them. The checker's output, written
to `prog.ray_it`, is in the same language, and can be used as a `.ray_t`
file. The syntax follows Python stub files (PEP 484, with PEP 695 type
parameters):

    name: type
    name: [T](x: T) -> T                # a variable a lambda is assigned
    def name[T: Bound, **R, L: str](a: type, b: type = ..., *args: type, **kw: type) -> type
    def name(a, b: type):
        local: type
        def inner(x: type) -> type
    type Name = type
    type Pair[T] = tuple[T, T]

Everything is optional. What isn't declared is inferred. A `def` whose
parameters and result are all declared is checked against exactly that
signature. Its type parameters are rigid in its body.

## Built-ins

These are added to Starlark's built-ins:

| name | description |
| --- | --- |
| `dir()` | With no argument: the sorted names bound at that point in the current scope, as in Python. These are parameters, assigned locals and bound captured variables in a function, and globals, defs and loaded names at top level, with the main file's reactive variables and relations defined so far (`x` and `x_error`). Builtins, and names the compiler or the REPL makes up, are never listed. With one argument it is Starlark's `dir`. |
| `unrepr(s)` | The value whose `repr` is `s`, so `unrepr(repr(v)) == v` for every value that `repr` writes as a literal: None, bools, ints, floats (with `--starlarkcompat` also `+inf`, `-inf` and `nan`), `infinity`, strings, bytes, lists, tuples, dicts, `set([...])`, `struct(...)`, `range(...)` and case values of cases that the program (or a `.proto` file of its descriptor set) creates. The result is new and not frozen. Anything else is an error. |
| `sum(x, start = 0)` | The numbers of iterable `x`, ints or floats, added to `start`; floats exactly, rounded once (as Python's `math.fsum`), None if too large for a float. A None among them is the result. `sum([])` is the int 0. |
| `provenance(x)` | Not with `--starlarkcompat`: the trace of a None (see [Provenance](#operations-on-none)), or `[]` for any other value. |
| `read_file(path)`, `write_file(path, data)` | Read or write a file of the host. In a reactive program, a file written during a transaction is written only if the transaction succeeds (see [Transactions and errors](#transactions-and-errors)). A reactive definition can't read one (see [Static types](#static-types)). |
| `argv` | The program's command-line arguments. |
| `math`, `time`, `proto` | Predeclared modules, as starlark-go's `lib/math`, `lib/time` and `lib/proto`. |

## Appendix A: grammar additions

These productions extend the
[Starlark grammar](https://starlark-lang.org/spec.html#grammar-reference).
`Test`, `Call`, `identifier`, `NEWLINE`, `INDENT` and `OUTDENT` are
Starlark's.

    Statement       = ... | ReactiveStmt | MatchStmt .   (MatchStmt: in a def)
    MatchStmt       = 'match' Test ':' NEWLINE INDENT {'case' Pattern ':' Suite} OUTDENT .
    Pattern         = '.' identifier ['(' identifier {',' identifier} ')']
                    | '.' identifier '|' '.' identifier {'|' '.' identifier}
                    | '_' .
    SimpleStmt      = ... | identifier ':' ['*'] Test .

    ReactiveStmt    = 'take' identifier [':' Test] NEWLINE
                    | 'take' identifier StructBlock
                    | 'take' ('a' | 'an') identifier [TakeOn] NEWLINE
                    | 'take' ('a' | 'an') identifier TakeOn StructBlock   (TakeOn with 'held')
                    | identifier On ':' (['*'] Test NEWLINE | StructBlock)
                    | identifier ':' StructBlock
                    | ('a' | 'an') identifier [On] ':' StructBlock
                    | ('a' | 'an') identifier [On] ':' Call NEWLINE
                    .
    On              = 'on' Test | Test .    (without 'on': a Test that begins with 'from' '(')
    TakeOn          = 'on' TakeClause [',' TakeClause] .
    TakeClause      = ('held' | 'unique') identifier ['for' Test] .   (each at most once)

    StructBlock     = ':' NEWLINE INDENT FieldLine {FieldLine} OUTDENT .
    FieldLine       = ['id'] identifier [On] ':' Test NEWLINE
                    | identifier StructBlock
                    | '*' identifier ['in' identifier {',' identifier}] ':' Test NEWLINE
                    | 'del' ':' Test NEWLINE
                    | 'match' Test ':' NEWLINE INDENT {'case' Pattern StructBlock} OUTDENT
                    .

    ReturnStmt      = ... | 'return' StructBlock .   (in a component)

    identifier      = ... | '@' string .     (the string's value: `@"report.txt"`)

    Test            = ... | Test '??' Test .     (lowest binary precedence, left-associative)
    Comparison      = ... | Test 'is' ['not'] 'None' .
    Operand         = ... | '.' identifier ['(' Test {',' Test} [','] ')'] .

`a`, `an`, `on`, `take`, `held`, `unique`, `id`, `match` and `case` are recognized only where these
productions use them. A field with triggers is an error. The [precedence](#operator-precedence) and
[None](#operations-on-none) rules are checked after parsing.

## Appendix B: implementation limits

The compatible core is meant to behave exactly like starlark-go. These
differences remain:

- A list, tuple or materialized range holds at most 2²⁷ − 4 elements
  (V8's largest GC array). Loops over ranges are not limited.
- Unicode character classes come from Unicode 15.0.
- `proto.marshal` writes fields in field-number order and map entries in
  key order. starlark-go writes them in random order.
- `time.now()` has the host clock's resolution: microseconds, not nanoseconds.
- A few error messages on rare paths differ slightly from starlark-go's wording.
- Recursion is rejected at compile time (without `--recursion`), not at run time,
  and a recursive cycle is an error even if it is never taken.
  Recursion through function values is not detected.
