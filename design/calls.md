# Calls instead of processes

**Status: the server is built this way; Go as the only host is proposed.**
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
  cut off the journal and the program ends. Where the program is a process of its own,
  each event is synced before it is applied.
- **Pages cost nothing while no one asks for one.** Until then the program tells of
  the variables that gRPC needs only.
- **What still is text:** the input lines, as the journal has them, and the JSON
  between Go and Node. So is all that the program says where it is a process of its own.

## Where the program is a process of its own

With `--copies`, `--readers`, `--groups` and `--shards`, Go or other processes take
part in what the program is given, or read what it prints. So it is also for a
release compiled before programs could be called, after a rollback to it.

## What it costs

- **A program that crashes takes its pages with it,** if it runs out of
  memory or never ends an update.
- **An upgrade** still works out the new version's state in a process apart.
- **Several cores** still need processes or threads.

## Go as the only host (proposed)

Wasmtime can be linked into Go, and accepts our programs since they use the
standard's exceptions. Then nothing is between processes. The JavaScript that
runs programs would be needed only in browsers and for the command line, and its
work would have to exist in Go too. How fast Wasmtime runs our programs is
unknown, and with most of the time in the program that decides it. So measure
that before anything else here.
