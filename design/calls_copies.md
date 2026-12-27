# Calls with several cores and copies

**Status: built** ([issue 207](https://github.com/raisinlang/raisin/issues/207)). It extends [calls.md](calls.md) to servers with
`--split`, `--copies`, `--join` and `--readers`. What each step gained, and what this replaced, is in
[NOTES.md](../NOTES.md) ("Calls with several cores and copies").

**Every copy of a program is called, always,** in the thread of `serve.ray`. What the other processes need from it is
three small questions between Node and Go.

```mermaid
flowchart LR
    c["Clients"] <--> g
    o["Other copies"] <-- "agree on lines" --> g
    g["Go<br>(raisinserve)"] <-- "calls" --> s["Node: serve.ray and<br>the program, one thread"]
    s -- "1. may these lines count?<br>2. what changed" --> g
    g -- "3. what do you have<br>of these relations?" --> s
    g -- "what changed" --> r["Readers"]
```

| | Who needs it |
| --- | --- |
| 1. **Agree:** Node gives Go the lines of events, and Go answers once most copies have them on disk | `--copies`, `--join` |
| 2. **Changed:** after the answer, Node sends the text of what the events changed | `--readers`, and the checks between copies |
| 3. **State:** Go asks for relations and components, with the number of the last event | `--split`: the pages of the server in front |

A server without these options is asked, and asks, none of this.

**Go keeps the network and the agreement between copies.** An update that takes long blocks Node's thread. If
Raft ran there, the others would think that the leader had died.

**Go as the only host** isn't needed for this. If it is taken up one day ([calls.md](calls.md) says why not now), the three
questions become three function calls.

## Several requests in one call

While the program works, the requests that come in wait. The next call takes those that came first: up to 64, and no more than
about 5 ms of the program's work, as all of their answers wait for the end of the call. They share one sync, one
agreement between copies, and one trip between Go and Node. A client that asks alone waits as long as without this.

- **Each is still an event of its own,** with its own line in the journal, its own id and its own answer. One that is refused has no
  effect on the others.
- **What isn't plain is looked at in order.** If a request is refused, is answered later, or makes a call, `serve.ray` first takes in what the
  requests before it changed, then that one, and so on (`many` in serve/grpc.ray).
- **Some are given one at a time:** streams, requests that name their own id, and all in a program with a source `time`.
- **In the copies' log each line is an entry of its own.** They are proposed together, and Raft sends and syncs them together.

Relations on several cores are what [groups](load.md#groups) are for.

## Groups

Each group stays a pair of processes, with the server in front passing requests on. That takes about 0.3 ms of an
order. One Go process for all groups would save most of that, but then one group's failure is everyone's.

## Copies

### The program works while the copies agree

A server alone doesn't wait for its disk: its program applies an event meanwhile, and nothing gets out until the event is
safe. The same rule works for copies, with "agreed on" in place of "on disk":

```mermaid
sequenceDiagram
    participant C as Client
    participant G as Go (leader)
    participant N as Node (leader)
    participant B as Other copies
    C->>G: order
    G->>N: call
    N->>G: agree on this line?
    par
        G->>B: the line
        B->>G: on disk
    and
        N->>N: the program applies it
    end
    G->>N: agreed
    N->>G: answer
    G->>C: answer
```

Nothing leaves early: no answer, page, file or call to another server.

### If the leader loses the lead just then

Then its program may have applied an event that the others never agreed on. **It starts its program again,** from its saved
state and the journal, as a copy that was away for long does. That takes a second or a few: it saves a state after every
10 s of the program's work. Until then it answers no page, and can't lead.

- **The next leader may have the event too,** if it had reached another copy. Then it comes back in the agreed order, and
  the program that was started again gets it as any other. (The old leader could notice that its program has it already, and go
  on. That would save the start, for a case that is rare, and what its program printed would have to be held back meanwhile.)
- **A planned change of leader** never leads to this, as it first waits until no request is open.

The client sees `UNAVAILABLE`, and `once` makes it safe to send again.

### One synced file

Only Raft's log is synced for each line. The journal is written once a line is agreed on, so it never holds one that
didn't count, and is synced before Raft drops old lines, and before a state is saved. When a copy starts, it compares the
journal's last lines with the log's, cuts off what differs, and gets what is missing from the log.

What was sent to other systems (`.sent`) is still synced before it leaves, as the log doesn't have it yet.

### The copies that don't lead

They call their programs too. They are given all the events that were agreed on since, in one call instead of one for each
(one at a time if the program calls other servers).
The third copy, which only keeps the journal, has no program.

**The checksums** that the copies compare are of the text of what changed. There is only text if someone needs it. So each
copy writes it, after the answer is out. For an order that takes about 0.1 to 0.2 ms, and the readers get the same text.
It has to be of the same variables in every copy, so copies always follow all of them, not just gRPC's while no page is asked for.

## Readers

They are processes that are given text. Threads can't share WebAssembly's objects yet, and a reader that ran the program itself would
do nearly all of the leader's work. The text comes from Node, after the answer (question 2).

A page still shows all that was answered before it was asked for. An answer says that text is to follow, and a
reader waits for that before it makes a page.

## Releases that can't be called

A release that was compiled before programs could be called (before 25 December 2026), or that ran with `--shards`, an option that raisin
no longer has, can't be served. A rollback to one is refused, with a message, before anything changes. A program whose journal is from
`--shards` starts once with `--replay`.

## Decisions

Josh decided these:

1. There is no `--shards`, which split a program inside, though a few programs could lose by it: those that groups can't split, with one costly relation that shards could. A program that is run without a server uses one core.
2. A leader that lost the lead in the middle of an event may need some seconds to be a backup again. In return every order
   is answered sooner.
3. No rollback to releases from before 25 December 2026.

These are guesses that nobody has confirmed:

4. The journal of a copy isn't synced for each line, as Raft's log is.
5. Each group keeps its own two processes, for now.
6. A call takes at most 64 requests and about 5 ms of work.
