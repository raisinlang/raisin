# Calls instead of processes

**Status: built.** A reactive program is something that its host calls for each line of input, not
only a process that reads them. So `raisin serve` runs it in the same thread as `serve.ray`, and
gets an answer with one call. How to use a server is in [EXTENSIONS.md](../EXTENSIONS.md), and what this
replaced, with what each step gained, in [NOTES.md](../NOTES.md) ("Calls instead of processes", "Calls with several cores and copies").

```mermaid
flowchart LR
    c["Clients"] <--> n["a thread for each<br>connection"]
    subgraph one["one thread, one V8"]
        s["serve.ray"] <-- "calls, and values" --> p["the program"]
        s <--> j["what keeps the journal<br>(journal/, release/)"]
    end
    n <--> s
    o["Other copies"] <-- "agree on lines" --> r["a thread for Raft<br>(cluster/)"]
    r <--> one
```

## How it works

- **A program offers a function** to call when there is a line (`_keep` in
  compiler/ext/reactive.ray). A host that doesn't take it is asked for lines: `raisin prog.ray` does that.
  In a browser, where a page can't wait for a line, host/serve_web.mjs calls it.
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
  (host/zig/disk.zig), and only the sync of `.sent` is waited for afterwards. So the event is applied
  before it is on disk for sure, but nothing that comes of it leaves the process until it is:
  no answer, page or file (`settle` in host/zig/journal.zig). If the disk fails, the event is
  cut off the journal and the program ends.
- **Pages cost nothing while no one asks for one.** Until then the program tells of
  the variables that gRPC needs only.
- **What still is text:** the input lines, as the journal has them, and what several copies compare,
  which is written after the answer.

## Several requests in one call

While the program works, the requests that come in wait. The next call takes those that came first: up to 64, and no more than
about 5 ms of the program's work, as all of their answers wait for the end of the call. They share one sync, and one
agreement between copies. A client that asks alone waits as long as without this.

- **Each is still an event of its own,** with its own line in the journal, its own id and its own answer. One that is refused has no
  effect on the others.
- **What isn't plain is looked at in order.** If a request is refused, is answered later, or makes a call, `serve.ray` first takes in what the
  requests before it changed, then that one, and so on (`many` in serve/grpc.ray).
- **Some are given one at a time:** streams, requests that name their own id, and all in a program with a source `time`.
- **In the copies' log each line is an entry of its own.** They are proposed together, and Raft sends and syncs them together.

## Copies

**The program works while the copies agree.** A server alone doesn't wait for its disk; the same rule works for copies,
with "agreed on" in place of "on disk". Raft has a thread of its own, so that an update that takes long doesn't make the others
think that the leader had died.

```mermaid
sequenceDiagram
    participant C as Client
    participant P as Leader: the program
    participant R as Leader: Raft
    participant B as Other copies
    C->>P: order
    P->>R: agree on this line?
    par
        R->>B: the line
        B->>R: on disk
    and
        P->>P: the program applies it
    end
    R->>P: agreed
    P->>C: answer
```

**If the leader loses the lead just then,** its program may have applied an event that the others never agreed on. It starts
its program again, from its saved state and the journal, as a copy that was away for long does. That takes a second or a few:
it saves a state after every 10 s of the program's work. Until then it answers no page, and can't lead. The next leader may have the
event too, if it had reached another copy; then it comes back in the agreed order. A planned change of leader never leads to this, as it
first waits until no request is open. The client sees `UNAVAILABLE`, and `once` makes it safe to send again.

**One file is synced for each line:** Raft's log. The journal is written once a line is agreed on, so it never holds one that
didn't count, and is synced before Raft drops old lines, and before a state is saved. When a copy starts, it compares the
journal's last lines with the log's, cuts off what differs, and gets what is missing from the log. What was sent to other systems
(`.sent`) is still synced before it leaves, as the log doesn't have it yet.

**The copies that don't lead** call their programs too, with all the events that were agreed on since, in one call (one at a time if the
program calls other servers).

**The checksums** that the copies compare are of the text of what changed. Each copy writes it after the answer is out: about 0.1 to
0.2 ms for an order. It has to be of the same variables in every copy, so copies always follow all of them.

## What it costs

- **A program that crashes takes its pages with it,** if it runs out of
  memory or never ends an update.
- **An upgrade** still works out the new version's state in a process apart.
- **Several cores** still need processes or threads: [groups](load.md#groups).
- **A release that was compiled before programs could be called** (before 25 December 2026) can't be served. A rollback to
  one is refused, with a message, before anything changes.

## Decisions

Josh decided these:

1. A program that is run without a server uses one core. (There was `--shards`, which split it inside.)
2. A leader that lost the lead in the middle of an event may need some seconds to be a backup again. In return every order
   is answered sooner.
3. No rollback to releases from before 25 December 2026.

A guess that nobody has confirmed: the journal of a copy isn't synced for each line, as Raft's log is.
