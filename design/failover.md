# Failover for Raisin servers

**Status: built,** in the steps at the end. The reference is [EXTENSIONS.md](../EXTENSIONS.md).

**Proposal:** run three copies of `raisinserve`, each on its own machine, that
keep the same journal. One of them, the leader, takes every event, and answers
only once the event is on the disks of two copies. If the leader dies, the
other two choose a new one, which already has the program's state in memory.

- No answered request is lost when one machine dies, whichever it is.
- The pause is well under a second. In a test of the election alone, a new
  leader took over 0.5 to 0.7 s after the old one was killed.
- It costs about half a millisecond a request, plus the network's round trip
  between the machines.
- Programs don't change, and a server that isn't given `--join` works as it
  did. Clients should retry on `UNAVAILABLE`, and the program should mark those
  requests with `once`, so that a retry isn't done twice.

With two of the three machines down, the server refuses events: it never
guesses which copy is right. Here the leader does all the work. A second
copy repeats it, and the third only keeps the journal; [load.md](load.md) says how to share it.

## How it works

The leader sends each journal line to the other two copies. It gives the line
to the program only once two copies, itself included, have it on disk.

```mermaid
flowchart LR
    client["Client"] -- "1. request" --> journal
    subgraph a["Copy A, the leader"]
        journal["Journal on disk"] -- "3. once two have it" --> program["Program"]
    end
    journal <-- "2. event / on disk" --> b["Copy B<br>same journal, same state"]
    journal <-- "2. event / on disk" --> c["Copy C<br>same journal"]
    program -- "4. answer" --> client
```

The second copy gives the same lines to its own copy of the program, so
its state follows a moment behind. The third runs no program ([load.md](load.md)). This works because definitions can't read
the clock or files: the same journal always gives the same state. As a check,
the exchange example's 507 journaled events were run in three separate copies:
their states were identical to the byte, and so was that of a fourth that
started from another's state after 200 events.

| What dies | What clients see | What happens |
| --- | --- | --- |
| The leader | A short pause. Open requests end with `UNAVAILABLE`, and streams have to be opened again | The other two elect the one with the longer journal. It applies what it hasn't yet, and starts answering |
| Another copy | Nothing | The leader and the third copy go on. The dead one catches up when it returns |
| Two copies | `UNAVAILABLE` until one is back | Nothing is accepted, so nothing can be lost or contradicted |
| The leader's network only | As when the leader dies | It can't reach a second copy, so it can't accept anything, and steps down |

A planned stop needs no election: the leader hands over first. A client can't
tell whether a request that was in progress when the leader died was
accepted. With `once` on the request's key, sending it again is safe: the new
leader gives the original answer if there was one.

## What changes

The work is in `raisinserve`; the language and programs stay as they are.

| Part | With three copies |
| --- | --- |
| Journal | [hashicorp/raft](https://github.com/hashicorp/raft) keeps the agreed order of lines and elects the leader. Each copy's journal file is written from it, so that saved states and replay work as with one server |
| Between copies | Encrypted, with a key made from the secret that all servers have (raisin-cluster): whoever could connect there could write events |
| Clients | Can connect to any copy. One that isn't the leader passes the request on, and holds it for up to 2 s while there is no leader |
| Health checks | A copy is `SERVING` while it can reach a leader. The service name `raisin.leader` is `SERVING` only on the leader, for clients that want to skip the extra hop |
| Web pages | Every copy answers them, once it has asked the leader how far it is and has got as far ([load.md](load.md)). Forms are passed on to the leader. The key for cookies is made from the servers' secret, so people stay signed in |
| Calls to other servers | Only the leader makes them |
| Files (`write_file`) and printed output | Every copy writes its own, on its own machine |
| Streams | End with `UNAVAILABLE`, as at a restart; what was sent meanwhile isn't sent again |
| New version of the program | The leader works out the new state and sends it to the others, with the program; an entry in the log then has all copies switch at the same event. A copy that is started with another program runs the one that the others do, until then |
| Rollback | The leader works it out and sends the result to the others; an entry in the log then has all copies switch at the same event |

Copies on the same version compare a checksum of their state's changes now and
then. One that differs stops, rather than one day taking over with wrong
state. A program that reads the clock at startup is refused, as its copies
would differ.

A copy that lost its disk joins by itself, as a new one: under another name in
the election, after the leader has taken out the old one and sent it the
journal. If it came back empty under its old name, it could help elect a leader
that lacks an accepted event.

## What it costs

A simple journaled request takes 1.5 ms with one server, and 2.6 ms with three copies on
one machine. The leader's program works while the copies agree, so what they take for that
only counts where the program is quicker.

| | Median | Slowest 1% |
| --- | --- | --- |
| Writing a line to one disk | 0.1 ms | 0.3 ms |
| Agreeing on a line between three copies, with the library's storage | 0.6 to 0.7 ms | 1.6 to 2.3 ms |
| The same, with a plain file as storage | 0.45 to 0.5 ms | 1.2 to 1.7 ms |

These are from a throwaway test: three processes on one 4-core machine, sharing
its disk. Real machines add the network's round trip, which etcd's
documentation puts at [several hundred
microseconds](https://etcd.io/docs/v3.6/op-guide/performance/) within a
datacentre. Between regions it would dominate, so the copies belong in one.

| A silent leader is given up on after | New leader after a kill | Trials |
| --- | --- | --- |
| 1 s (the library's default) | 1.9 to 2.7 s | 5 |
| 300 ms (chosen) | 0.5 to 0.7 s | 5 |
| 150 ms | 0.3 to 0.4 s | 7 |

A shorter limit risks needless elections when a machine stalls for a moment.

## Alternatives

If a pause of a minute or more is acceptable, one server whose journal is on a
network disk, restarted elsewhere if its machine dies, needs none of this.

| Option | Why not |
| --- | --- |
| One server and a network disk | The pause includes noticing the failure, moving the disk and replaying the journal, and every write goes over the network. [Kubernetes won't replace](https://kubernetes.io/docs/tasks/run-application/force-delete-stateful-set-pod/) a StatefulSet's pod on an unreachable machine by itself |
| Two copies | When they lose contact, neither can tell whether the other is dead. Something third has to decide, so it is three machines anyway |
| The journal in etcd, NATS or Kafka | Another system to run, and one more hop. Its settings also decide what is safe: [NATS syncs to disk every two minutes by default](https://jepsen.io/analyses/nats-2.12.1) |
| Istio or another mesh alone | It moves requests to a live copy, but not the program's state. It still works in front of this |
| [etcd-io/raft](https://github.com/etcd-io/raft) | It can write to all three disks at once, where hashicorp/raft writes the leader's first. But the storage and networking would be ours to write, where mistakes lose data |

## Decided

- **A call to another server that was in progress when its leader died** is
  told to the program as a failure (`M_failure`, `UNAVAILABLE`), which decides
  whether to call again. Making it again without being asked could charge a
  card twice. The same goes for a restart of a single server.
- **A copy that isn't the leader passes requests on.** Refusing them would be
  less to build, but every client or load balancer would have to follow the
  health checks.
- **A silent leader is given up on after 300 ms**, with an option to change it.

## Steps

1. Built: calls that are cut off are told to the program (useful with one server
   too).
2. Built: three copies: the agreed journal, elections, encryption, copies that follow
   along, and health checks. The test kills the leader at random moments under
   load, and checks that every answered request is still there and none was done
   twice.
3. Built: passing requests on to the leader, for gRPC and web pages, and handing over
   on a planned stop.
4. Built: replacing a copy, and comparing the copies' checksums.
5. Built: rollback with three copies. `.snapshot` isn't
   needed: a server's program can't be given it, with one copy or three.
