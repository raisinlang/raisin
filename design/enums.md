# Enums and pattern matching for Raisin

2026-12-23

**Status: built.** What the language does is in [EXTENSIONS.md](../EXTENSIONS.md#case-values-and-match).

The design adds two things: a **case value**, written `.name` or `.name(x)`, and **`match`**, which must handle every case. Nothing is declared. Instead, **each case is created in exactly one place in the program**, as a reactive variable is defined in one place. The checker infers which cases a value can have, as it infers a struct's fields today. A protobuf enum or `oneof` becomes the same kind of value, created by the `.proto` file.

## The design in one example

```python
def email(address): return .email(address)
def phone(number): return .phone(number)
def both(email, phone): return .both(email, phone)

def greeting(contact):
    match contact:
        case .email(address):
            return "mail " + address
        case .phone(number):
            return "text " + number
        case .both(email, phone):
            return "mail " + email + " or text " + phone

greeting(email("a@b.com"))
```

The inferred type of `contact`, as the `.ray_it` file would show it:

```python
.email(str) | .phone(str) | .both(str, str)
```

## One place for each case

`.email(...)` may be written once in the whole program, not counting patterns. A second one is a compile error:

```
b.ray:4:19: error: .email is already created at a.ray:1:17
a.ray:1:17: note: create it in one def and call that: def email(x): return .email(x)
```

- **The one place shows what the case can hold.** It can also clean up or check the value for everyone: `return .email(s.strip().lower())`.
- **A pattern needs a constructor.** `case .emial(a)` is a compile error, because nothing creates `.emial`. So is `x == .drfat`.
- **A test creates nothing.** Patterns, `x == .draft` and `x in [.draft, .sent]` only ask.
- **It needs no types.** The compiler counts names in the source, before anything is expanded.
- **Often there is nothing to extract.** A field's `match` that gives `.buy` in one case and `.sell` in another is already the one place for both.
- **Names are shared by the whole program.** An order and an invoice can't each write `.sent`; they share one `sent()`, or use two names. The rule could later be loosened to one place for each set of cases, without breaking programs.

This localizes each case, but not the whole set: `.email` and `.phone` may be created in different files. A `match` without `_`, the `.ray_it` file and an alias in the `.ray_t` file each show the whole set.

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

- **Every case sets the same fields.** A payment then has the same fields whichever case it is. To leave a field as it was, write `fee: fee`; for a new member, which has no old value, the update is refused. A nested block in every case has the same fields too.
- **It means one `match` per field.** `account` and `fee` each depend on `paid.method` and on what their own lines read, so partial updates and field order work as they do now.
- **`fail("why")` refuses the update,** as in any field.
- **`id` fields stay outside the `match`,** so a member's key is always visible at the top of the block.

A plain variable such as `fee : ...` has no block, so it calls a def. So does a filter in `on`, or it uses `==`.

## Rules

1. **A case holds any number of values:** `.draft`, `.email(x)`, `.both(x, y)`.
2. **Each case is created in one place,** as above.
3. **There are three patterns.** They are `.name` with a name for each value it holds (`_` if it isn't wanted), `.a | .b` for cases that hold nothing, and `_` for the rest. Patterns don't nest and have no conditions.
4. **A `match` without `_` must list every case.** A missing one is a type error, reported where the unhandled value comes from. If every branch of a def returns, the def always returns a value.
5. **The matched value can't be None,** as for `if` today. Test it first or use `??`.
6. **`==` and `in` work where only an expression fits,** such as a filter in `on`: `method == .cash`. They count as patterns.
7. **Case values are data.** They can be stored in reactive variables, kept in the journal and read back by `unrepr`. Standard input can give one directly (`method : .cash`) if the program creates that case somewhere; what the constructor's def checks isn't checked there. A web form can send a case that holds nothing, by its name.

A set of cases can be named in the `.ray_t` file with the aliases that exist now. This is optional:

```python
type Contact = .email(str) | .phone(str) | .both(str, str)
def greeting(contact: Contact) -> str
```

## Protobuf

The `.proto` file is the one place that creates its cases, so the program doesn't create them again:

| In the `.proto` file | In Raisin |
| --- | --- |
| `enum Side { SIDE_UNSPECIFIED = 0; BUY = 1; SELL = 2; }` | `.SIDE_UNSPECIFIED \| .BUY \| .SELL \| .UNRECOGNIZED(int)` |
| A closed enum | The same: the server's protobuf library hands on unknown numbers of these too |
| `oneof contact { string email = 1; string phone = 2; }` | One field, `contact`: `.email(str) \| .phone(str) \| None` (None if it isn't set) |

To send one, the program names it through the schema, as often as it likes: `p3.Side.BUY`, as in the `proto` module today, and `p3.SignUp.contact.email("a@b.com")`. The types come from the descriptor set. Two messages may use the same case name, and so may the program, since the checker tells the sets apart by their types.

The program can turn the wire's cases into its own once, at the edge:

```python
an order:
    id Place_request_id: Place_request.id
    match Place_request.side:
        case .BUY:
            side: .buy
        case .SELL:
            side: .sell
        case _:
            side: fail("an order needs a side")
    label: describe(side)      # two cases to handle, not four
```

The refusal needs no new work. `fail()` in a field already undoes the update, and a gRPC caller gets `INVALID_ARGUMENT`. An unset `oneof` copied into a required field is refused the same way, since it is None.

**This changed existing gRPC programs.** An enum used to arrive as the string `"BUY"`, and each member of a `oneof` as its own field. Both were typed too optimistically: an unknown enum number was typed `str`, and a member that isn't set was typed as if it were there. In the `proto` module an enum's value was an object with `.name` and `.number`; it still is with `--starlarkcompat`.

## The talk's ideas in Raisin

Alexis King's [talk](https://www.youtube.com/watch?v=0BXuYlNrUmE) asks for three ingredients: values combined together, values with variants, and a compiler that reports unhandled variants. Raisin has the first.

| Idea | In Raisin |
| --- | --- |
| Build only the valid values: a user has an email, a phone or both | The three cases of `contact` above; "neither" can't be written |
| A list that is never empty | `struct(first = x, rest = xs)`, which works today |
| A time range that never runs backwards | `struct(start = t, length = d)`, which works today, though nothing stops a negative length |
| Adding a variant shows every place to update | Create `.api(key)`, and each `match` it reaches without that case is an error |
| Functions with no "should never happen" branch | A `match` that covers its cases needs no `fail()` |
| Move a check to where it can be handled | `order.side` above: checked once, and later code sees two cases |

The talk also likes structural types, with less to declare. A set of cases here is whatever the code uses, with no declaration or name.

## Why today's checker can do this

The checker already infers open-ended sets of named fields for structs. A set of cases uses the same machinery: creating `.email(x)` means "`email`, and perhaps others", and a `match` without `_` means "exactly these".

What it does:

| Program | Result |
| --- | --- |
| An unhandled case, in a def, a list or a field of a relation | Error where the value is used, with a note where the case was created |
| `.email(3)` where a string is needed | Error: `int vs str` |
| Different cases in one list or dict | Accepted, and the cases are combined |
| One case removed by a def, the rest passed on | Accepted, with the smaller set |
| One constructor def used for two different sets | Accepted |
| One general case, `.ok(v)`, holding an int here and a string there | Accepted |
| A constant holding a case (`draft = .draft`) used for two different sets | Accepted |
| A def that returns two cases, given to one that handles three | Accepted |
| Two matches on one value that list different cases | Error |
| Cases that contain themselves, such as an expression tree | Accepted, but typed `Any` inside, so not checked there |

## Limits

- **Case names are program-wide,** so similar sets may need longer names, such as `.order_sent` and `.invoice_sent`.
- **All matches on one value must agree.** Without `_`, they list the same cases.
- **Cases that contain themselves are checked only at the top.** Trees need more work. Protobuf messages that contain themselves are already typed by name.
- **The syntax isn't Starlark.** It is off with `--starlarkcompat`, so the compiler and the type checker can't use it in their own source.

## Alternatives considered

- **An `enum` block listing the constructors,** without types. It shows the whole set in one place, lets two enums share a case name, and types cases that contain themselves. But it is a new kind of declaration, a smaller set needs a new enum, there is no general `ok(value)`, and nothing stops a value being created without the checks it needs.
- **Cases created anywhere.** It has the least to write. But no one place shows how a case is made, and a misspelled case can pass unnoticed.
- **`match` as an expression,** as in `fee: match method: ...`. It would also serve plain variables, but it is a second form with its own layout. When two fields depend on the same cases, the `match` would be written twice.

## Building it

1. **Case values and `match`: built.** Parser, the one-place rule, run time, standard input, `unrepr`, web forms, and checking with `.ray_t` support.
2. **Protobuf: built.** Enums and `oneof` in the `proto` module and in gRPC, with the examples updated.
