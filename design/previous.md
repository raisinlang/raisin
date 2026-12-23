# Explicit previous() reads in Raisin

2026-12-23

**Status: built** ([PR 119](https://github.com/raisinlang/raisin/pull/119)). The reference is “`previous(x)`” in [SPECIFICATION.md](../SPECIFICATION.md). This is the proposal as it was approved, so “today” means before that change. One thing was added while building it: a def that is a single `return` may use `previous` too. Since then, `shown on n:` is written `shown on from(n):`, and a condition goes in the `on` instead of an `if`.

**Recommendation: do it.** `previous(x)` reads the value `x` had before this update, and a plain read of something defined further down becomes a compile error. Only 11 programs in the repo change, all of them tests, and it lets programs say things they can’t say today.

## The problem

Today, moving a line can silently change what a program means:

```
n: 1
mode: "a"
shown on n: (n, label)     # label is defined below, so this reads its old value
label: mode + "!"
```

When one input line sets `n` to 2 and `mode` to “b”, `shown` is `(2, "a!")`. Move `label` above `shown` and it is `(2, "b!")`. With `previous(label)` it is `(2, "a!")` in either order. A plain `label` gives `(2, "b!")`, or a compile error if `label` is below.

## The rules

1. `previous(x)` is the value of `x` before this update started. It is not the last value that differed: if `x` didn’t change in this update, `previous(x)` equals `x`.
2. It takes the bare name of a reactive variable, so write `previous(pr).active`, not `previous(pr.active)`.
3. It never triggers anything and is never a dependency, so it can’t create a cycle.
4. It works whether `x` is defined above or below, and on a trigger.
5. It is allowed in definitions with triggers (their `if` included) and in a relation’s `on` and block. None of these run at startup, so there is always an earlier state to read. In a plain definition it is an error.
6. Its type is the type of `x`. That includes None if `x` can be None, such as a variable whose trigger hasn’t fired yet.
7. A program that defines its own `previous` keeps it, as with `matching` and `new`.

The new error would read: “label is defined below, so it has no new value yet: write previous(label) for its value before the update, or move its definition up”.

## Definitions that read themselves

`count on click: count + 1` stays as it is. While `count` is being computed, `count` can only mean the old one, so nothing is ambiguous. The repo has 138 such definitions in 93 programs, against 14 reads of something further down.

In a struct block there is a real difference, because a block’s own name means the block so far. There, `previous(fib)` is the whole struct from before, which allows something that is an error today (“fields read each other”):

```
fib on n:
    a: previous(fib).b ?? 1
    b: (previous(fib).a ?? 0) + (previous(fib).b ?? 1)
```

This is also the one place where a plain definition may use `previous`, on its own name. The first time, it acts as a self-reference does today: 0 when added, empty for a list, and so on.

## Relations

A relation can’t read anything further down today: it is already an error, in both `on` and the block. `previous` would make it possible.

- **In a block**, `previous(y)` is the member of `y` that matches this one, as it was before the update. `previous(pos)` in the block of `pos` is this member before the update.
- **In `on`**, `previous(y)` is the value of `y` before the update. It doesn’t count as an event.
- **For the whole list**, write `[s for s in previous(stock)]`.

```
a pos on from(pos, order) or matching(pos, fill):
    id order_id: order.id
    qty: order.qty
    change: order.qty - (previous(order).qty ?? 0)
```

A field that reads only `previous(...)` is computed each time its member is, like any field with no dependency.

## What changes in the repo

There are 14 forward reads, in 11 programs: 9 in tests/frp and 2 in tests/extensions. Nothing in examples/ changes. SPECIFICATION.md, EXTENSIONS.md and tests/frp/ANALYSIS.md need their passages on forward references rewritten.

| Program | Before | After |
| --- | --- | --- |
| c08_defer | `msg if idle ?? True else None` | `msg if previous(idle) ?? True else None` |
| c04_pump | `keypad(keypad, clear_sale, pr.active)` | `keypad(keypad, clear_sale, previous(pr).active)` |
| c10_battle | `shown if mouse.kind == "up" and …` | `previous(shown) if mouse.kind == "up" and …` |
| c02_snapshot_old_new | `seen on click: count` | `seen on click: previous(count)` |

Most of these lines carry a comment today, such as “idle: below, before this update”. The code would now say it.

It also makes reading a trigger’s old value direct. Today that takes a second variable to remember it:

```
rose on quote: quote.price > 12 and previous(quote).price <= 12
```

## The REPL

Typing a definition that reads something not defined yet is “undefined” today, so a loop can’t be typed one line at a time. `previous` doesn’t change that. It does work on anything already defined. At the prompt, outside a definition, `previous(x)` is an error, because no update is in progress.

## If lone variables later get the same `on` as relations

The two ideas fit together, with two things to know:

- **`arrived(y)` is still needed.** Comparing `y` with `previous(y)` misses a second identical click.
- **Startup needs a rule.** That idea checks `on` once at startup, when there is no earlier state. `previous(x)` would have to be None there, so its type would gain a None.

## What was tested

A throwaway prototype, not in the repo, covers lone definitions and relation blocks. All 11 programs, rewritten, print the same output as before and pass the type checker. The 65 programs that use triggers each compile, or fail to, as they did. The `move a line`, `fib`, `rose` and matching-member cases above were run too. Not prototyped: `previous` in a relation’s `on`, the errors for misuse, and the REPL.

## To settle

**Should `previous` be allowed in plain definitions too, as in `delta: n - (previous(n) ?? n)`?** Recommended: no, for now. It would be None at startup, so every use would need a `??`. `delta on n: n - previous(n)` needs none. Allowing it later breaks nothing.
