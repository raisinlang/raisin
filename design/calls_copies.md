# Calls with several cores and copies

**Status: being built** ([issue 207](https://github.com/raisinlang/raisin/issues/207)): of the [steps](#steps), the first five are.
The [decisions](#decisions) are at the end. It extends [calls.md](calls.md) to the servers that it leaves out: those with
`--split`, `--copies`, `--readers` and `--shards`. The main ideas were tried in throwaway code.

A server that runs alone calls its program in the thread of `serve.ray`. With any of those four
options, the program is a process of its own, which is sent lines of text and prints lines of text.
So there are two ways to run a program, and the slower one is for the servers with the most to do.

The proposal: **every copy of a program is called, always.** What the other processes need from it becomes
three small questions between Node and Go. Programs and commands stay the same, but for `--shards`, which
[leaves the server](#shards-several-requests-in-one-call-instead).

| An order of the exchange | Now | Called |
| --- | --- | --- |
| 3 groups on one server, 12 clients | 608, 667 a second | 783, 796 |
| Three copies, one client, median | 5.2, 5.6, 5.6 ms | 3.7, 4.0, 4.6 ms |
| CPU time of each of the three copies | 5.6 to 6.5 ms | 4.4 to 6.1 ms |
| One server, 12 clients, several orders in a call | 396, 448 a second | 546, 553 |

(Each figure is one run of 5 to 6 seconds, all on one machine of 4 cores that the clients share. How it was measured is
[at the end](#how-it-was-measured).)

## The one way to run a program

```mermaid
flowchart LR
    c["Clients"] <--> g
    o["Other copies"] <-- "agree on lines" --> g
    g["Go<br>(raisinserve)"] <-- "calls" --> s["Node: serve.ray and<br>the program, one thread"]
    s -- "1. may these lines count?<br>2. what changed" --> g
    g -- "3. what do you have<br>of these relations?" --> s
    g -- "what changed" --> r["Readers"]
```

| | Who needs it | What it replaces |
| --- | --- | --- |
| 1. **Agree:** Node gives Go an event's lines, and Go answers once most copies have them on disk | `--copies`, `--join` | Go passing on each line to the program, and holding it until then |
| 2. **Changed:** after the answer, Node sends the text of what the event changed | `--readers` | Go reading all that the program prints |
| 3. **State:** Go asks for relations and components, with the number of the last event | `--split`: the pages of the server in front | Go talking to the program behind `serve.ray`'s back |

A server without these options is asked, and asks, none of this. One program is then two processes (Go and Node), where
it is three now, and three groups are six and not nine, besides those in front of them.

**Go keeps the network and the agreement between copies.** An update that takes long blocks Node's thread. If
Raft ran there, the others would think that the leader had died.

**Go as the only host** isn't needed for this. If it is taken up one day ([calls.md](calls.md) says why not now), the three
questions become three function calls.

## Groups

The easiest. The only thing in the way is that Go asks a group's program for a page's components itself. That becomes question 3.
In the trial, which left pages out, the program was called with a change of one line, and
three groups took about a quarter more orders.

Each group stays a pair of processes, with the server in front passing requests on. That takes about 0.3 ms of an
order (one client: 3.1 ms, and 2.8 with one server that isn't split). One Go process for all groups would save most of
that, but then one group's failure is everyone's. I would leave it.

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

Nothing leaves early: no answer, page, file or call to another server. All copies were on one machine when this was
measured, so with a real network between them there is more to gain.

### If the leader loses the lead just then

Then its program may have applied an event that the others never agreed on. **It starts its program again,** from its saved
state and the journal, as a copy that was away for long does. That takes a second or a few: it saves a state after every
10 s of the program's work. Until then it answers no page, and can't lead.

- **The next leader may have the event too,** if it had reached another copy. Then it comes back in the agreed order, and
  the program that was started again gets it as any other. (The old leader could notice that its program has it already, and go
  on. That would save the start, for a case that is rare, and what its program printed would have to be held back meanwhile.)
- **A planned change of leader** never leads to this, as it first waits until no request is open.

The client sees what it sees today: `UNAVAILABLE`, and `once` makes it safe to send again.

### One synced file instead of two

Only Raft's log is synced for each line. The journal is written once a line is agreed on, so it never holds one that
didn't count, and is synced before Raft drops old lines, and before a state is saved. When a copy starts, it compares the
journal's last lines with the log's, cuts off what differs, and gets what is missing from the log.

What was sent to other systems (`.sent`) is still synced before it leaves, as the log doesn't have it yet.

### The copies that don't lead

They call their programs too. They are given all the events that were agreed on since, in one call instead of one for each.
The third copy, which only keeps the journal, has no program and stays as it is.

**The checksums** that the copies compare are of the text of what changed. Now there is only text if someone needs it. So each
copy writes it, after the answer is out. For an order that takes about 0.1 to 0.2 ms, and the readers get the same text.
It has to be of the same variables in every copy, so copies always follow all of them, not just gRPC's while no page is asked for.

## Readers

They stay processes that are given text. Threads can't share WebAssembly's objects yet, and a reader that ran the program itself would
do nearly all of the leader's work.

What changes is where the text comes from: from Node, after the answer (question 2). With one reader an order now takes 3.4 ms,
or 5.0 if it trades, where a server without readers takes 2.5 and 3.3. Writing the text cost 0.1 to 0.2 ms in the trial,
so most of the difference should go.

A page still shows all that was answered before it was asked for. An answer says that text is to follow, and a
reader waits for that before it makes a page.

## Shards: several requests in one call instead

`--shards=N` does two things: it runs many requests at once, and it runs relations that can be split on several cores.

**Many requests at once** can be done with calls, and for every server without an option. While the program works, the requests that
come in wait. The next call takes all of them, up to 64. They share one sync, one agreement between copies, and one
trip between Go and Node. A client that asks alone waits as long as now.

| 12 clients, requests a second | As now | Several in a call | `--shards=2` | `--shards=3` | 3 groups, called |
| --- | --- | --- | --- | --- | --- |
| A simple request | 658 | 1061 to 1382 | 1357 to 1666 | 1594 | 1393 |
| One with 6 ms of the program's own work | 132 | 144 | 251 | 309, 354 | 327 |

**Relations on several cores** is what groups do too. With little work of the program's own, a call for several requests
gets most of what shards gain, and with much of it groups get about as much.

So `--shards` leaves the server, once this is built. What it costs:

- **A program that groups can't split, with one costly relation that shards could,** goes back to one core.
  I know of no such program of ours.
- **Shards need no promise.** The compiler finds out what can be split, while `--split` trusts whoever writes it. The same analysis could
  confirm a `--split`, where it is able to.

What it saves: the pipeline of overlapping requests (host/serve/pipeline.go, 550 lines), the processes that find the
answers, and shards together with copies, releases and rollbacks, each of which needs code and tests of its own. `node host/run.mjs
--shards` can stay for the command line.

A server with a journal from `--shards` starts once with `--replay`.

## Programs from before

A release that was compiled before programs could be called (before 25 December 2026) can't run this way. Now a rollback to one
starts it as a process. Such a rollback is to be refused, with a message, so that the process and the text
between can go. Upgrading once gives a server a release that can be called.

## Steps

Each is a pull request, and useful without the next.

1. **Groups on one server** are called: built. The smallest step, and a quarter more orders (527 a second before, 661 after).
2. **Readers** get their text from Node: built. With one reader, one client gets 424 to 443 orders a second (325 to 340
   before), and 12 get 473 to 486 (354 to 375). Without a reader it is 482 for one client.
3. **Copies** are called, and still agree first. This moves the checksums, joining, upgrades and rollbacks over
   Groups on several servers come with it. Built: an order with one client takes 5.0 to 5.2 ms (5.5 to 5.9 before, on the same day).
4. **Working while the copies agree,** and one synced file instead of two. The test cuts the leader off from the others at random moments under
   load, besides killing it, and checks that all copies end up the same and every answered order is there once. Built: an order with
   one client takes 3.3 ms (4.6 on main the same day), a simple request 2.6 (3.4); 12 clients get 213 orders a second (163).
5. **Several requests in one call.** In the copies' log each line stays an entry of its own, so copies of this version and the one before
   understand each other. They are proposed together, and Raft sends and syncs them together. Built: with 16 clients a simple request is
   taken 1,410 times a second by one server (840 on main), and 880 times by three copies (280); an order with 12 clients 745 times (587)
   and 262 times (171).
6. **Taking out** `--shards` from the server, and the program as a process.

I expect about 900 lines to go and 400 to come, a guess from the files concerned.

## Decisions

Josh decided these:

1. `--shards` leaves the server, though a few programs could lose by it.
2. A leader that lost the lead in the middle of an event may need some seconds to be a backup again. In return every order
   is answered sooner.
3. No rollback to releases from before 25 December 2026.

These are guesses that nobody has confirmed:

4. The journal of a copy isn't synced for each line, as Raft's log is.
5. Each group keeps its own two processes, for now.

## How it was measured

On one 4-core machine with one disk, with a journal unless it says otherwise. "Now" is main on 25 December 2026. Runs with the same
settings differed by up to a quarter, so small differences mean little. The orders are those of
examples/exchange/. In the runs with 12 clients, and in those with copies, each order to sell is followed by one that takes it. For
readers, 100 orders rested in the book.

The throwaway code left out what the steps have to do: pages of groups, the checksums, the case where the lead is lost,
and requests that aren't answered at once. After the last run with three copies, which worked while they agreed, their three journals were the same.
