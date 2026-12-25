# Calls instead of processes

**Status: steps 1 to 3 are built, step 4 is proposed.** A server was three
processes that write text to each other. This proposes to make the reactive program something its host calls, so that it
can run where `serve.ray` runs, and later in another host. What a server does
now is in [EXTENSIONS.md](../EXTENSIONS.md).

- **It is worth doing for simplicity more than for speed.** A prototype with
  two processes in place of three took 0.1 to 0.8 ms off an exchange order that
  takes 3.5 to 7.7 ms.
- **The time is mostly in the reactive runtime:** about 2.2 ms of an order's
  4.4, where turning values into text and back is about 1 ms, and the pipes
  themselves very little. For latency, that is the first place to look.
- **Programs don't change,** nor does the command line.

## What there was

```mermaid
flowchart LR
    c["Client"] <--> g["Go<br>(raisinserve)"]
    g <-- "JSON" --> s["Node<br>(serve.ray)"]
    g <-- "lines of text" --> p["Node<br>(the program)"]
```

`serve.ray` talks to the program through Go. So an order over gRPC crosses
between processes 6 times:

1. Go gives `serve.ray` the request.
2. `serve.ray` asks Go to pass on an input line.
3. Go writes it to the program.
4. The program prints what changed.
5. Go hands that to `serve.ray`.
6. `serve.ray` gives Go the answer.

With a journal it is 10. Before the client is answered, `serve.ray` has the
program's host record what is being sent, which a rollback needs (`.sent`). That
goes the same way there and back, and is synced to disk by itself.

The reason for all this is that a program is a loop that waits for its next
line. Whatever waits needs a process or a thread of its own, and can only be
sent text.

## What the prototype showed

The program ran in `serve.ray`'s process and was called for each line. It still got
and gave text. One client, a 4-core machine, medians in ms, the average of two
runs:

| | Three processes | Two |
| --- | --- | --- |
| An order that rests | 4.1 | 3.7 |
| An order that trades | 6.8 | 6.2 |
| One that rests, with a journal | 5.0 | 4.3 |
| One that trades, with a journal | 7.7 | 7.0 |

With an exchange that finds its open orders by an index, which does less work
itself, the gain was 0.1 to 0.4 ms.

It ran only what these need. It kept no releases or saved states, and didn't
answer components, so the journal's rows flatter it a little.

A profile of that one process, on the exchange with the index, says where an
order's 4.4 ms go (the average of orders that rest and that trade, once warm):

| | ms an order |
| --- | --- |
| The reactive runtime: finding what an event changes, and working it out | 2.2 |
| Text: reading the line, printing the changes, reading them, JSON | 1.0 |
| Waiting for the next request: Go, HTTP/2 and the client | 0.7 |
| The rest of `serve.ray`, and of the host | 0.5 |

In that runtime, 0.2 ms was the host taking a stack trace for each update
(`try_call` in host/wasmhost.mjs), which only a failed one needs. Since step 1,
only a failed one takes it.

## Steps

Each is useful without the next.

### 1. A program offers functions (built)

A program with reactive variables offers its host a function to call when there
is a line (`_keep` in compiler/ext/reactive.ray, the `keep` option of
host/wasmhost.mjs). A host that doesn't take it is asked for lines, as before.
`serve.ray` is called this way already (`entry` in serve/host.ray).

- host/run.mjs still has its loop, and is asked for lines: it can wait.
- In a browser, a page can't wait for a line. So host/serve_web.mjs restored the
  program's whole state before each update, and saved it after. Now it keeps
  the program and calls it, and only saves, so that the data outlasts the page.

### 2. `serve.ray` and the program in one process (built)

`converse` is a call. An order goes from 6 or 10 crossings to 2.

| One client, medians in ms | Three processes | Two |
| --- | --- | --- |
| An order that rests | 4.4 | 3.7 |
| An order that trades | 7.5 | 6.7 |
| One that rests, with a journal | 5.6 | 4.5 |
| One that trades, with a journal | 8.8 | 7.4 |

- **The journal, saved states and releases** are host/run.mjs's as before: its
  `main()` can start a program and hand back what calls it (host/called.mjs).
- **`.sent`** is a write to a file, with no round trip. Its sync stays: if
  an answer went out and a crash lost the record, a rollback wouldn't know of it.
- **`.echo` stays.** It costs nothing in a call, and `serve.ray` says the same to
  every host.
- **The program is still a process of its own** with `--copies`, `--readers`,
  `--groups` and `--shards`: there Go or other processes take part in what it is
  given, or read what it prints. So is a release compiled before step 1, after a
  rollback to it.

### 3. Values instead of text (built)

`serve.ray` gets the changed rows themselves. WebAssembly lets two modules
share a value if their types are declared alike, so the compiler declares the
types of values first, in a group that is the same in every program
(`add_value_types` in lib/runtime.ray).

- **`serve.ray` copies what it is given,** as it did from text (a struct becomes a
  dict), but only when it needs it. A long list that no page asks for costs
  nothing.
- **Whether something changed** was found by comparing texts. Now the values are
  compared, and rows that are the same object are not looked into.
- **What still is text:** the input lines, as the journal has them, and the
  JSON that Go needs. So is the feed where the program is a process of its own.

This matters where the server also has pages. With 500 orders in the book, whose
lists were written whole on each change:

| One client, medians in ms | Before step 1 | Step 2 | Step 3 |
| --- | --- | --- | --- |
| An order that rests, 500 in the book | 10.5 | 9.9 | 5.3 |
| An order that trades, 500 in the book | 23.9 | 23.8 | 10.9 |

With an empty book and no pages it gains 0.1 to 0.3 ms at most, no more than the
runs differ.

### 4. Go as the only host

Wasmtime can be linked into Go, and accepts our programs since they use the
standard's exceptions. Then nothing is between processes. The JavaScript that
runs programs would be needed only in browsers and for the command line, and its
work would have to exist in Go too. How fast Wasmtime runs our programs is
unknown, and with most of the time in the program that decides it. So measure
that before anything else here.

## What it costs

- **A program that crashes takes its pages with it,** if it runs out of
  memory. Before, that stopped only the program, and pages still showed what
  they had.
- **An upgrade** still works out the new version's state in a process apart.
- **Several cores** still need processes or threads: `--readers`, `--shards`, and
  the short-lived checks and questions (`/admin/ask`), which stay as they are.
- **The program's errors** come through the same pipe as its output today, in
  order. A call has to keep that order.

## Suggested order

1. For latency: the exchange's index, then the reactive
   runtime. It decides again for each event what a definition reads and which
   members it belongs to, which the compiler mostly knows. How much can be saved there isn't
   measured yet.
2. Step 4 if a trial of Wasmtime is about as fast as Node.
