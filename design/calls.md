# Calls instead of processes

**Status: the server is built this way; Go as the only host was measured, and isn't built.**
A reactive program is something that its host calls for each line of input, not
only a process that reads them. So `bin/raisinserve` runs it in the same Node
thread as `serve.ray`, and gets an answer with one call. How to use a server is in
[EXTENSIONS.md](../EXTENSIONS.md), and what this replaced, with what each step
gained, in [NOTES.md](../NOTES.md) ("Calls instead of processes").

```mermaid
flowchart LR
    c["Client"] <--> g["Go<br>(raisinserve)"]
    g <-- "a call: text, JSON" --> s["Node<br>(serve.ray)"]
    s <-- "calls, and values" --> p["the program,<br>in the same thread"]
```

## How it works

- **A program offers a function** to call when there is a line (`_keep` in
  compiler/ext/reactive.ray, the `keep` option of host/wasmhost.mjs). A host
  that doesn't take it is asked for lines: host/run.mjs, on the command line.
  In a browser, where a page can't wait for a line, host/serve_web.mjs calls it.
- **The journal, saved states and releases** are host/run.mjs's in both
  cases: its `main()` can start a program and hand back what calls it
  (host/called.mjs).
- **`serve.ray` gets the changed rows themselves,** not their text. WebAssembly
  lets two modules share a value if their types are declared alike, so the
  compiler declares the types of values first, in a group that is the same in
  every program (`add_value_types` in lib/runtime.ray). `serve.ray` copies what
  it is given (a struct becomes a dict), but only when it needs it.
- **A gRPC request is answered before `serve.ray` takes in its update.** The answer is
  found in what the program printed for that request, and the rest is done while
  the answer travels. With a journal, what is sent is recorded first (`.sent`),
  and synced: a rollback has to know of it.
- **An event is synced while the program works on it.** Another thread does that
  (host/syncer.mjs), and only the sync of `.sent` is waited for afterwards. So the event is applied
  before it is on disk for sure, but nothing that comes of it leaves the process until it is:
  no answer, page or file (`settled` in host/serve_node.mjs). If the disk fails, the event is
  cut off the journal and the program ends. With several copies the event is
  agreed on meanwhile, in place of synced ([calls_copies.md](calls_copies.md)). Where the program is a process of its own,
  each event is synced before it is applied.
- **Pages cost nothing while no one asks for one.** Until then the program tells of
  the variables that gRPC needs only.
- **What still is text:** the input lines, as the journal has them, and the JSON
  between Go and Node. So is all that the program says where it is a process of its own, and what the
  readers are sent (`--readers`) or several copies compare, which is written after the answer.

## Where the program is a process of its own

With `--shards`, whose requests overlap; and for a
release compiled before programs could be called, after a rollback to it.
[calls_copies.md](calls_copies.md) says how the program is to be called there too, and how far that is.

## What it costs

- **A program that crashes takes its pages with it,** if it runs out of
  memory or never ends an update.
- **An upgrade** still works out the new version's state in a process apart.
- **Several cores** still need processes or threads.

## Go as the only host (not built)

Wasmtime can be linked into Go and runs our programs, with the same output as
Node. Then nothing is between processes. But a program takes longer in it than
in Node, so this would make servers simpler, not faster:

- An order of the exchange takes 1.3 to 1.5 times as long, and so do most other programs.
- Its garbage collector stops the program, for 10 to 30 ms with the exchange's
  data, longer the more a program keeps. That hits more than one order in
  100. Node does most of this beside the program.
- Go's package for Wasmtime (51) comes with an older collector, with which an order takes
  10 times as long. The faster one needs Wasmtime 52, built by us until
  the package has it.
- Compiling a program to machine code takes 2 s, once: the result can be kept,
  and loads in 5 ms.

The JavaScript that runs programs would still be needed in browsers and
for the command line, and its work would have to exist in Go too. It is worth
another look when Wasmtime's pauses are short. The measurements are in
[NOTES.md](../NOTES.md) ("Wasmtime's speed").
