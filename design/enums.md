# Enums and pattern matching for Raisin

2026-12-23

**Status: proposed.** It is neither approved nor built.

The proposal adds two things: an **`enum` block**, which lists a value’s constructors in one place, and **`match`**, which must handle every one of them. The block has no types in it; the checker infers them, as it does for a def’s parameters. A protobuf enum or `oneof` works the same way, with the `.proto` file as its one place.

Nothing is built yet. Parts of it were tried on today’s checker, as described below.

## The design in one example

```python
enum Contact:
    email(address)
    phone(number)
    both(email, phone)
    system

def greeting(contact):
    match contact:
        case .email(address):
            return "mail " + address
        case .phone(number):
            return "text " + number
        case .both(email, phone):
            return "mail " + email + " or text " + phone
        # type error: no case for .system

greeting(Contact.email("a@b.com"))
greeting(Contact.fax("555"))      # type error: Contact has no fax
```

The block plays the part that a reactive variable’s definition plays: it shows everything a `Contact` can be. Values are still created wherever they are needed, but only through these constructors.

The `.ray_it` file shows the same block with the inferred types, and a `.ray_t` file may state them:

```python
enum Contact:
    email(address: str)
    phone(number: str)
    both(email: str, phone: str)
    system
```

## Inside a relation

`match` also works in the block of a relation or a lone struct. Each case then holds fields instead of statements:

```python
a payment:
    id id: paid.id
    match paid.method:
        case .card(number):
            account: number
            fee: paid.amount * 0.03
        case .bank(iban):
            account: iban
            fee: 0.0
```

- **Every case sets the same fields.** A payment then has the same fields whichever case it is. To leave a field as it was, write `fee: fee`; for a new member, which has no old value, the update is refused.
- **It means one `match` per field.** `account` and `fee` each depend on `paid.method` and on what their own lines read, so partial updates and field order work as they do now.
- **`fail("why")` refuses the update,** as in any field.
- **`id` fields stay outside the `match`,** so a member’s key is always visible at the top of the block.

A plain variable such as `fee : ...` has no block, so it calls a def. So does a filter in `on`, or it uses `==`.

## Rules

1. **An `enum` block is at the top level of a module.** Each line is a constructor: a name, and parameters if it holds anything. Other modules `load` the enum by its name.
2. **Create with the enum’s name, match without it:** `Contact.email(x)`, then `case .email(address)`. The checker knows which enum is being matched.
3. **There are three patterns.** They are `.name` with a name for each parameter, `.a | .b` for constructors that hold nothing, and `_` for the rest. Patterns don’t nest and have no conditions.
4. **A `match` without `_` must list every constructor.** A missing one is a type error. If every branch of a def returns, the def always returns a value.
5. **The matched value can’t be None,** as for `if` today. Test it first or use `??`.
6. **`==` works where only an expression fits,** such as a filter in `on`: `method == Method.cash`.
7. **Enum values are data.** They can be stored in reactive variables, sent on standard input, kept in the journal and read back by `unrepr`. A constructor that doesn’t exist is refused on input.

## Protobuf

The `.proto` file already lists the constructors in one place, so it needs no `enum` block:

| In the `.proto` file | Constructors in Raisin |
| --- | --- |
| `enum Side { SIDE_UNSPECIFIED = 0; BUY = 1; SELL = 2; }` | `SIDE_UNSPECIFIED`, `BUY`, `SELL`, `UNRECOGNIZED(number)` |
| A closed enum | The same, without `UNRECOGNIZED` |
| `oneof contact { string email = 1; string phone = 2; }` | One field, `contact`: `email(value)`, `phone(value)`, or None if it isn’t set |

They are written `p3.Side.BUY`, as in the `proto` module today, and `p3.SignUp.contact.email("a@b.com")`. The types come from the descriptor set.

The program can turn the wire’s cases into its own once, at the edge:

```python
enum Side:
    buy
    sell

an order:
    id Place_request_id: Place_request.id
    match Place_request.side:
        case .BUY:
            side: Side.buy
        case .SELL:
            side: Side.sell
        case _:
            side: fail("an order needs a side")
    label: describe(side)      # two cases to handle, not four
```

The refusal needs no new work. `fail()` in a field already undoes the update, and a gRPC caller gets `INVALID_ARGUMENT`. An unset `oneof` copied into a required field is refused the same way, since it is None.

**This changes existing gRPC programs.** An enum arrives as the string `"BUY"` today, and each member of a `oneof` as its own field. Both are typed too optimistically: an unknown enum number is typed `str`, and a member that isn’t set is typed as if it were there.

## The talk’s ideas in Raisin

Alexis King’s [talk](https://www.youtube.com/watch?v=0BXuYlNrUmE) asks for three ingredients: values combined together, values with variants, and a compiler that reports unhandled variants. Raisin has the first.

| Idea | In Raisin |
| --- | --- |
| Build only the valid values: a user has an email, a phone or both | The constructors of `Contact` above; “neither” can’t be written |
| A list that is never empty | `struct(first = x, rest = xs)`, which works today |
| A time range that never runs backwards | `struct(start = t, length = d)`, which works today, though nothing stops a negative length |
| Adding a variant shows every place to update | Add a line to the `enum`, and each `match` without it is an error |
| Functions with no “should never happen” branch | A `match` that covers its cases needs no `fail()` |
| Move a check to where it can be handled | `order.side` above: checked once, and later code sees two cases |

The talk also likes structural types, with less to declare. This design gives up a little of that: an enum is known by its name.

## Why today’s checker can do this

An enum is a type known by its name, which the checker already has for protobuf messages. What each constructor holds is a type variable that every use in the program shares, so the first use that fixes it fixes it for all.

| Tried on the unmodified checker | Result |
| --- | --- |
| A def over a protobuf message that contains itself | Typed in full, so an enum can contain itself too |
| A message of another type passed to it | Error at the call |
| Cases imitated with functions, one of them unhandled | Error, in a def and in a field of a relation |

Checking that a `match` is complete compares it with the list in the `enum` block, which needs no inference. The parser, the shared type variables and the real error messages are untested.

## Limits

- **One type for each constructor’s parameter.** If `email` holds a string in one place, it can’t hold an int in another. A general-purpose `ok(value)` for any type isn’t possible.
- **A smaller set of cases is a new enum,** like `Side` above.
- **The syntax isn’t Starlark.** It is off with `--starlarkcompat`, so the compiler and the type checker can’t use it in their own source.

## Alternatives considered

- **No `enum` block: cases inferred from wherever they are created.** It has the least to write and allows smaller sets without a new name. But no one place shows the cases, a misspelled case can pass unnoticed, and cases that contain themselves go unchecked.
- **No `enum` block, but every case of a set created in one def.** It also puts them in one place. But unrelated callers then have to go through that def and tell it which case they mean.
- **`match` as an expression,** as in `fee: match method: ...`. It would also serve plain variables, but it is a second form with its own layout. When two fields depend on the same cases, the `match` would be written twice.

## Building it

1. **`enum` and `match`:** parser, run time, standard input, `unrepr`, and checking with `.ray_t` support.
2. **Protobuf:** enums and `oneof` in the `proto` module and in gRPC, with the examples updated.
