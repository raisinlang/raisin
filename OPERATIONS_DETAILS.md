# Running a Raisin program: the details

For each step of [OPERATIONS.md](OPERATIONS.md): what it does when you run it, and
what else you can tell it. Why things work as they do, and the finer points, are in
[EXTENSIONS.md](EXTENSIONS.md), which each part links to.

- [Installing](#installing)
- [Starting one server](#starting-one-server)
- [Starting a cluster](#starting-a-cluster)
  - [Choosing the field to split by](#choosing-the-field-to-split-by)
  - [Adding a key](#adding-a-key)
  - [Without a field to split by](#without-a-field-to-split-by)
- [Modes](#modes)
- [Addresses, HTTPS and gRPC](#addresses-https-and-grpc)
- [Using more cores](#using-more-cores)
- [Is it keeping up?](#is-it-keeping-up)
- [Starting, stopping and restarting](#starting-stopping-and-restarting)
- [Failing over by hand](#failing-over-by-hand)
- [Removing or replacing a server](#removing-or-replacing-a-server)
- [Upgrading the program](#upgrading-the-program)
- [Upgrading Raisin](#upgrading-raisin)
- [Rolling back](#rolling-back)
- [Backing up and restoring one server](#backing-up-and-restoring-one-server)
- [Backing up and restoring a cluster](#backing-up-and-restoring-a-cluster)
- [The files beside a program](#the-files-beside-a-program)

Options come before the program: `raisinserve --addr=:8080 order.ray`.

**The journal** is the file with a server's events. For `order.ray` it is `order.journal`, beside the program,
for a start as for `--upgrade`, `--rollback`, `--backup` and `--restore`, and in a cluster too. If a server is started with
`--journal=FILE`, give the same to those.

## Installing

**What is needed**

| | Version | What for |
| --- | --- | --- |
| Go | 1.25 or later | building the two programs in `bin/`. Not needed to run them |
| Node | 22.19 or later of 22, 24.15 or later of 24, or 25 and later | running: `node` has to be in the `PATH` of the server |
| git | any | getting Raisin, and new versions of it |

Ubuntu before 26.04 has a Node that is too old in its own packages. For other versions than those
in the commands, see [go.dev/dl](https://go.dev/dl/) and
[nodejs.org](https://nodejs.org/en/download). If there is a `/usr/local/go`
already, remove it before unpacking another there.

**What the build does**

1. `go build` gets the Go packages that Raisin uses, which are listed in
   [host/go.mod](host/go.mod), from proxy.golang.org.
2. It makes `bin/raisinhost`, which compiles Raisin's compiler, and
   `bin/raisinserve`, the server.

`raisinserve` finds the rest of Raisin in the directory above its own, so
leave it in `bin/`. `--root=DIR` names another checkout.

**Other ways**

- *Servers without Go:* build on one machine, with `CGO_ENABLED=0` before each
  `go build`, and copy all of `~/raisin` to the others. They need the same
  system and kind of processor, and Node.
- *To only run a program in the terminal,* `raisinhost` is enough:
  `node host/run.mjs examples/hello.ray` ([README](README.md)).

## Starting one server

    raisinserve order.ray

**What happens**

1. The program is type checked, together with the forms in the pages beside it. If there is
   an error, the server doesn't start.
2. It is compiled, and kept in `__wasmcache__/` beside it. The very first time,
   Raisin's own compiler is compiled too, which takes most of the half minute.
   Later starts compile only what has changed.
3. If the program isn't the one that the journal was last used with, this start is
   an upgrade. It is checked and carried out as in [Upgrading the program](#upgrading-the-program), but
   with the server down meanwhile. If it is refused, the server doesn't start.
4. The state is loaded from the last saved one, and the events since then are run
   again. That takes about ten seconds at most, usually far less.
5. The server says where it is, and takes requests: `raisinserve: http://127.0.0.1:8080/`.

From then on, every event is written to the journal, and is on the disk before it is
answered. The state is saved in the background after each ten seconds of the program's work.

**Options**

| Option | Default | What it does |
| --- | --- | --- |
| `--journal=FILE` | `order.journal` for `order.ray` | where the events are kept. Files that begin with that name are the server's too: [the files](#the-files-beside-a-program). `--journal=none` keeps nothing |
| `--addr=HOST:PORT` | `localhost:8080` | where pages are served: [addresses](#addresses-https-and-grpc) |
| `--templates=DIR` | the program's directory | where its pages (`.html`) are |
| `--secret=FILE` | `order.journal.secret`, made if it isn't there | the key that signs logins |
| `--mode=play`, `--mode=safe` | `releasable` | how much a changed program has to respect the data: [modes](#modes) |
| `--replay` | | has a changed program work out all events again |
| `--release` | | runs a program that was rolled back: [rolling back](#rolling-back) |
| `--now=TEXT` | the clock | a fixed time, for tests |
| `--globalreassign`, `--recursion`, `--starlarkcompat` | | the compiler's. A program with `--recursion` isn't released: only `--mode=play` (or no journal) runs it |

**One server at a time** can use a journal. A second one waits for ten seconds, in case the first is just
ending, and then stops: `another server runs with this journal`. The lock is on `order.journal.lock`, and goes
when the server ends, however it does. (Windows has no such lock.) `--upgrade`, `--rollback`, `--backup` and
`--mode=play` are made to be run beside a server.

More: [Serving reactive programs](EXTENSIONS.md#serving-reactive-programs).

## Starting a cluster

    raisinserve --independent-by=symbol --join=10.0.0.1:7000 order.ray      # the first server
    raisinserve order.ray                                          # any other, with raisin-cluster

**How the work is divided.** Each value of the field belongs to one group of several. For each group the whole program is run once, with that group's events only. The servers
share the groups evenly.

**Backups.** One server leads a group, and others back it up: `--backups=N` of them. The first
backup runs the program along, and is ready to lead. The others only keep the journal.

| `--backups=` | Servers with each group | If the one that leads fails |
| --- | --- | --- |
| `0` | 1 | **There is no backup at all.** Its groups stop until it is back. If its disk is lost, so is everything since the last [`--backup`](#backing-up-and-restoring-a-cluster) |
| `1` | 2 | **Failover is manual.** Its groups stop until it is back, or until you [have the backup lead](#failing-over-by-hand) |
| `2` (default) | 3 | **Failover is automatic.** Another leads within about a second |
| `3` | 4 | The same as with 2: two failures at once stop the group |
| `4` | 5 | The same, and two may fail at once |

- From `2` on, an event is answered once more than half of those servers have it on disk. With `1`, once both do, or
  the leader alone if the backup is away.
- With fewer servers than that, there are as many backups as there can be. So two servers have one each, and failover is manual.
  `--servers` says so: `--backups=2 (1 until there are more servers)`.
- To change it, start any one of the servers again with another `--backups=N`. The cluster adds or ends backups while it goes on.
- **One server more than each group needs** (four, by default) lets the cluster heal by itself: when a server has been away for
  five minutes, the others get the backups that it had. `--replace-after=1h` changes how long, for all servers, and `off` ends it. Choose more if
  your servers are often away for longer, as copying large journals takes time and disk space.
- **The cluster moves work by itself:** a server with more cores gets more of it, and each night it divides a group that is too busy for one core, or moves one thing if that relieves the busiest server.
  `--load` says what moved and what is next, `--balance=now` does it at once, and starting any one server with `--balance=off` ends it for all.
  ([Details](EXTENSIONS.md#moving-work-by-itself)) `raisinserve --divide=3 order.ray` divides group 3 now, while events come. ([Details](EXTENSIONS.md#dividing-a-group))

**What happens on the first server**

1. It finds its own address in `--join`, and sees that nobody else there is in a
   cluster yet.
2. It makes `raisin-cluster` beside the program, with the addresses of `--join` and a new secret.
3. It sets the number of groups to begin with: one for each of its cores, but at least 8.
4. It starts each group as [one server](#starting-one-server), with the journal
   `order.journal.group1` and so on.

**What happens on each other server**

1. It reads `raisin-cluster`, and asks the servers there to let it in. All that they
   say to each other is encrypted with the secret (TLS 1.3).
2. It finds its own address: the one from which it reaches the first server, with the same port.
3. It is given its share of the groups, two at a time. For each, it gets the
   journal and the saved state from the server that leads the group, catches up, and only then
   takes over. Nothing is refused meanwhile.

Start the others only once the first has said where its pages are (`http://...`). One that joins before
may stop, with `it can't be reached`. Start it again then, or let the
[service](#starting-stopping-and-restarting) do so.

**The file raisin-cluster**

    # Where the servers of this cluster are: one, or several (HOST:PORT,HOST:PORT)
    join = 10.0.0.1:7000

    # What lets a server in. Each has the same. Show it to nobody, and leave it as it is.
    secret = 5e0c...

- A starting server only needs to reach one server of `join`. List several, so
  that it can start while the first is away.
- Whoever has the secret can write events.

**Options**

| Option | Default | What it does |
| --- | --- | --- |
| `--independent-by=FIELD` | what the cluster has | only on the first server, the first time, or to [add a key](#adding-a-key). Without it, [nothing is split](#without-a-field-to-split-by). `--independent-by=symbol,Cancel.instrument` if a gRPC method calls the field something else |
| `--join=HOST:PORT,...` | the file's line `join` | where the servers are. The first server is the one that finds itself first in the list. `--join=none` runs without the others |
| `--groups=N` | the first server's cores, at least 8 | only on the first server, the first time. It can't change later, and no more servers than that can lead. Choose two or three for each server that there may one day be |
| `--address=HOST:PORT` | found out | where the others reach this server, if it finds the wrong one, or for several on one machine |
| `--cluster=FILE` | `raisin-cluster` beside the program | another file |
| `--journal=FILE` | `order.journal` for `order.ray` | the start of the names of its files. It can't be `none` |
| `--backups=N` | `2` | how many servers back up each group, `0` to `4`. For all servers, from any one of them |
| `--backups_timeout=DURATION` | `300ms` | how long the others wait for a silent server before one takes over |
| `--backups_log=N` | `10000` | how many events a server may miss and still catch up without getting the whole journal |
| `--backups_check=N` | `1000` | after how many events the copies compare their state. The same for each server |

Those of [one server](#starting-one-server) work too, but for `--secret`, as
does `--readers`. A program with users (a form that posts to `/user`) can't be split yet.

**Memory:** each group that a server leads or runs along takes about as much as the program
alone: about 500 MB for a busy one like
[the exchange](examples/exchange). A server with backups runs about two
for each that it leads.

**`--independent-by` without `--join`** runs the groups on one machine only, to use more of its cores. Such a server, too, can
become the first of a cluster later: start it again with `--join` added. The events of a server without `--independent-by` can't be split later.

More: [Groups](EXTENSIONS.md#groups), [Groups on several servers](EXTENSIONS.md#groups-on-several-servers).

### Choosing the field to split by

It has to be a field that requests have, such as `symbol` for an exchange or `customer_id` for a shop, and
the program must be able to handle each of its values without looking at any other.

- Totals over everything, and values that must be unique over everything, are then
  worked out for each group on its own.
- A page can list a relation of all groups. One that shows a single variable, such as
  `$count`, is refused, as each group has its own.
- A form or a gRPC request without the field is refused.
- If only some events have to be taken one after another, such as each order's,
  and others are data that every group can have, such as a symbol's prices,
  split by the first and give the second to every group:
  `--independent-by=order_id --related-by=symbol`. Then one busy symbol's orders are taken on
  several cores, and each group keeps all of the prices. A form or request that
  names only the symbol goes to every group, and a page shows the prices once.
  `--spread=1,ACME=4` keeps a symbol's data in fewer groups: 4 for the busy
  ACME, 1 for each other symbol. Each request then has to name the symbol too.

If you have a journal of the program from a single server, this says what splitting would have changed. It
changes nothing, and serves nothing:

    raisinserve --independent-by=check:symbol order.ray

### Adding a key

Data about several orders, such as an account's positions, needs a key of its own beside the order's:
`--independent-by=order_id,account`. [Groups](EXTENSIONS.md#groups) says how the program
passes it on, and what a crash can lose.

A server that has data can get such a key later. Stop it, and start it with the longer list. In a
cluster, do so with one server, and the others take it in while they run:

    raisinserve --independent-by=order_id,account order.ray

- The keys that there are stay first, in the same order.
- It is refused, with the reason, if events that may be there already would now belong to another group.
- If a new version of the program needs the key, add the key first, and then upgrade.

### Without a field to split by

    raisinserve --join=10.0.0.1:7000 order.ray      # the first server
    raisinserve order.ray                           # any other, with raisin-cluster

Any program can run so. It is the same as above, but with one group, which has all events, so more
servers take no more events than one.

| Servers | What each does | If one fails |
| --- | --- | --- |
| 2 | one does everything, and the other passes requests on to it | if it is the first, the cluster stops until it is back |
| 3 | one leads, one runs along and answers pages too, one only keeps the journal | another leads within about a second |
| more | the others have no copy, and pass requests on | the same. One takes a place only when a server is removed |

- The first server goes on from the journal that it has, `order.journal`. So **a single server becomes a cluster** by
  adding `--join`. People who were logged in log in again.
- What the other servers had in their own `order.journal` is put aside, in `order.journal.left`.
- **To go back to a single server,** stop them all. On the one whose journal is the longest, remove
  `raisin-cluster`, `order.journal.copies` and `order.journal.cluster`, and start it.
- `--upgrade` has to be given on a server that runs the program, not the one that only keeps the journal. The
  command says so there.

`raisinserve --servers order.ray` shows who does what:

    3 servers
    10.0.0.1:7000  leads
    10.0.0.2:7000  backs up
    10.0.0.3:7000  keeps the journal

More: [Backups](EXTENSIONS.md#backups).

## Modes

    raisinserve --mode=play order.ray
    raisinserve order.ray                 # --mode=releasable
    raisinserve --mode=safe order.ray

A mode matters when the program isn't the one that the journal was last used with: at a start after you
changed it, and for `--upgrade`.

| | `play` | `releasable` (the default) | `safe` |
| --- | --- | --- | --- |
| Which changes run | any without type errors | those that can go on from the data that is there | of those, the ones that treat all that could come before as before |
| Old data | worked out again from all events | goes on: what was recorded stays | the same |
| Where new events go | the copy | the journal | the journal |
| Makes a release, for `--rollback` | no | yes | yes |

**`play`**

- It runs on `order.journal.play`, a copy of all events that ever came. The real journal isn't touched, and
  its server can go on running, at another address.
- The next time, it goes on with the same copy, and what you entered there. `--fresh` makes a new one
  from the real journal.
- If there is no real journal yet, `order.journal.play` begins without data, and `order.journal` stays free
  for the first real start.
- On a copy, calls to other systems aren't made: they fail as if the other couldn't be reached.
  `--calls` makes them.
- No release can ever be made from a journal that was run this way.
- It is for one server, not a cluster.

**`releasable`** refuses, for example, a new field without a value for old rows, or a field that has
another type now. "Checking a release" in [EXTENSIONS.md](EXTENSIONS.md) lists what is refused, and what to write
instead. `--replay` works out all events again, as `play` does, but on the real journal.

**`safe`** accepts a change only if everything new is set off by something new: a field, a kind of value or an
input that the last release didn't know. It says no wherever it can't be sure, so some harmless changes are
refused too.

**Without starting anything,** the type checker says what a mode would refuse, on your machine or in CI:

    node ~/raisin/host/typecheck.mjs --forms=. --mode=releasable order.ray

It compares with `order.release`, the description of the last release, which a start leaves beside the
program. Commit that file, so that it is there. A definition that is gone, with what it held, is a warning: it may be meant. The
journal's own last release counts for more, so an upgrade can still refuse what this passes.

**To begin again without data,** stop the server, and delete `order.journal*` and `order.release`. If the second
stays, a changed program is still compared with it.

## Addresses, HTTPS and gRPC

| Option | What it does |
| --- | --- |
| `--addr=:8080` | takes requests for pages from anywhere, not only from this machine |
| `--addr=unix:PATH` | listens on a Unix socket, for a proxy on the same machine |
| `--addr=none` | no pages, only gRPC |
| `--proxy` | behind a proxy that does HTTPS: believes its `X-Forwarded-Host` and `X-Forwarded-Proto`. Only if the proxy sets both |
| `--grpc=HOST:PORT` | takes gRPC requests, with `--descriptor_set` |
| `--descriptor_set=FILE` | the program's services and messages, as made by `protoc --descriptor_set_out` |
| `--grpc_target=[SERVICE=]HOST:PORT` | where to call other servers. Can be given several times |
| `--grpc_timeout=DURATION` | how long a call or an answer may take (`30s`) |

Give them at every start: they aren't remembered. For example, the stock exchange:

    raisinserve --descriptor_set=fix.binpb --grpc=:50071 exchange.ray

**Ports**

| Port | Who needs to reach it |
| --- | --- |
| 8080, or that of `--addr` | visitors, or only the proxy |
| that of `--grpc` | clients. There is no TLS and no authentication |
| that of `--join` (7000 here) | the other servers, and nobody else |

- If the program has no users, whoever reaches the pages can use `/admin` too, and change
  all data there.
- In a cluster, clients can use any server, or all of them: each passes on what
  is another's. A load balancer can ask each for its health, by gRPC's standard
  health check.

More: [Serving reactive programs](EXTENSIONS.md#serving-reactive-programs), with examples for
nginx and Caddy, and [gRPC](EXTENSIONS.md#grpc).

## Using more cores

One server uses little more than one core, unless told otherwise.

| Option | For |
| --- | --- |
| `--readers=N` | pages: N more processes answer them. One less than the machine's cores is a good number if most requests are for pages |
| `--independent-by=FIELD` | a program that can be [split by a field](#choosing-the-field-to-split-by) |

More: [Several cores](EXTENSIONS.md#several-cores).

## Is it keeping up?

    raisinserve --load order.ray

It shows the last seven days, for one server or, asked on any of its machines, a cluster. It works at any time and disturbs nothing.
([What each column means](EXTENSIONS.md#how-busy-a-server-is).)

| What you see | What helps |
| --- | --- |
| One group is near 100% `in bursts`, and the server has no `--independent-by` | [Split it by a field](#choosing-the-field-to-split-by): each group has a core of its own |
| All groups are near 100% `in bursts`, and the servers' cores aren't all in use | More groups. A cluster divides the busiest one each night, and `--divide=K` does it now ([details](EXTENSIONS.md#dividing-a-group)). A server without `--join` can be started again with it |
| `cores in bursts` is near all the cores | Another server, or one with more cores. If `of others` is high, move the other programs away |
| One of the `busiest keys` has most of its group's events | Nothing divides one value of a key. A finer field would |
| `for the related key` is most of the busy time | `--spread`: [the related key](EXTENSIONS.md#groups) |
| `for pages` is high | `--readers=N` |
| `LOW: disk` | A cluster moves groups to servers that have none of their files. If there is no such server: add one, make room, or get a bigger disk before it is full, as events are refused then |
| `LOW: memory` | A cluster moves programs to servers with more. If none has enough: more memory, or fewer readers on that machine |
| `next change` | Nothing: a cluster does it in the coming night. `raisinserve --balance=now order.ray` does it at once |

Its first numbers are there a minute after the start.

## Starting, stopping and restarting

**Starting** is [as the first time](#starting-one-server), but faster. If the server
was killed, or the machine lost power, the next start is the same. An
event that was only half written, and so never answered, is dropped.

A cluster's server takes its place again with `raisinserve order.ray`: it gets what it missed from
the others, and leads its groups again after a few seconds. If all servers were stopped, start them
in any order. A group with two backups works again once two of its three servers are there.

**Stopping**

| How | What happens |
| --- | --- |
| `systemctl stop`, `kill PID` (SIGTERM) | it takes no new requests, answers those it has, waits up to `--grpc_timeout` (30 s) for calls to other servers, hands the lead over to the others if there are any, and ends with status 0 |
| Ctrl-C, or a second SIGTERM | it stops at once. Clients that wait for an answer get an error, and can't tell whether their request was taken |
| `kill -9`, a crash | the same, and with two backups the others need about a second to notice. With one, its groups wait: [Failing over by hand](#failing-over-by-hand) |

Send the signal to the server itself, the process that you started. A server with groups has a
`raisinserve` for each of them, so don't use `pkill raisinserve`.

**The service file** in OPERATIONS.md

- `WorkingDirectory` is where the program and its journal are.
- `PATH` is that of the shell in which you made it, so that the server finds `node`.
- `Restart=on-failure` starts it again after a crash. It doesn't after `--remove`, which ends the server
  with status 0.
- `KillMode=mixed` sends SIGTERM to the server only, which then ends its other processes in order. Without it, systemd
  stops them all at once, and requests in progress fail.
- To change it, run the command again, then `sudo systemctl daemon-reload` and
  `sudo systemctl restart order`.
- If you raise `--grpc_timeout`, set `TimeoutStopSec` to a little more. systemd's own is 90 s.

**Restarting several servers** one after another, wait until each is fully back: of
the three servers of a group, two have to be there. `raisinserve --servers order.ray` shows
who is `away`, which groups are `on the way to other servers`, and whose `backup is away or behind`:

    3 servers, --independent-by=symbol, 8 groups, --backups=2
    10.0.0.1:7000  leads 4,6,8  backs up 3,5,7  keeps the journal of 1,2
    10.0.0.2:7000  leads 1,3,5  backs up 2,7  keeps the journal of 4,6,8
    10.0.0.3:7000  leads 2  backs up 1,4,6,8  keeps the journal of 3,5,7

With one backup, a server that is stopped in order (SIGTERM) hands its groups over first too, so this works with two
servers as well.

## Failing over by hand

With two or more backups, another server leads by itself when one fails. By hand it is with `--backups=1`, with
two servers, and when so many servers are lost that the rest are no majority. Then the groups that the lost server led wait:

    $ raisinserve --servers order.ray
    3 servers, --independent-by=symbol, 3 groups, --backups=1
    10.0.0.1:7000  leads -  backs up 3  keeps the journal of -  away since 14:05:31
    10.0.0.2:7000  leads 2  backs up -  keeps the journal of -
    10.0.0.3:7000  leads 3  backs up 1,2  keeps the journal of -
    no server leads groups 1: if the one that did doesn't come back, --failover has their backups lead
    the backup is away or behind: groups 3

1. If you can start the server again within the time that you can wait, do that, and nothing else. Nothing is lost.
2. Otherwise **make sure that it is off, and stays off.** With only two servers it might still be running, and take events that nobody else sees.
   With three or more it can't: a server that reaches neither its backup nor most of the others refuses events.
3. On any server that is left:

       $ raisinserve --failover order.ray
       group 1: 10.0.0.3:7000 leads now. It has every answered event

**What it says**

| Message | What it means |
| --- | --- |
| `leads now. It has every answered event` | done, and nothing is lost |
| `has the events up to 14:05:31, when it last heard from ...` | nobody knows whether the lost server answered more after that. This is always so with two servers, and when most are lost. Nothing was done yet |
| `was behind when ... was last heard` | the leader had gone on without its backup, so events that it answered would be lost. Nothing was done yet |
| `no server that is there has its events` | there is no backup to lead. Start one of the servers named, or [restore](#backing-up-and-restoring-a-cluster) |
| `can't be reached from ..., but ... reaches it: it isn't off` | the network between servers is broken, not the server. Mend it, or turn that server off |
| `are choosing which one leads` | enough servers are there. Ask again in a moment |

If events would be lost, decide whether you can wait for the server after all. If not:

    raisinserve --failover --accept-loss order.ray

**When the lost server is back,** start it with the same command. It becomes a backup by itself. If it had events that nobody else has, they are put in
`order.journal.group1.unconfirmed` there, one on each line as in the journal, and its log says how many. Nothing reads that
file. Look at them, and enter again by hand what is missing. (If other servers have [taken its place](#starting-a-cluster) meanwhile, all that it had
of the group is in `order.journal.group1.given-up` instead, until it gets the group again.) If the server never comes back,
[remove it](#removing-or-replacing-a-server).

**Before you turn a server off on purpose,** stopping it with SIGTERM is enough: it hands over first. `raisinserve --failover=10.0.0.1:7000 order.ray`
does so while it goes on running. It then leads nothing until it is started again.

**To try it out,** start three servers on one machine as in [Starting a cluster](#starting-a-cluster), each in a directory of its own, with `--backups=1` for the first,
and `--address=localhost:7001` (7002, 7003), `--addr=:8081` (...) for each. Kill one with the processes of its groups, look at `--servers`, give `--failover`, and start it again:

    P=$(pgrep -o -f address=localhost:7001); kill -9 $P $(pgrep -P $P)

## Removing or replacing a server

    raisinserve --remove=10.0.0.3:7000 order.ray

**What happens**

1. The other servers take over its groups, two at a time, while all go on.
2. The command says how many are left, and ends when there are none.
3. The removed server ends by itself. It keeps its old files under names with `.left`, which nothing reads.

- A server that is away can be removed too, unless it has the only copy of a group (with
  `--backups=0`, or if its backup is behind).
- Going from three servers to two leaves one backup of each group, so failover is manual then.
- Started again, a removed server joins as a new one.

**A server lost its disk.** Install Raisin, put the program and `raisin-cluster` there, and start it with
the same address. It gets its data from the others. If it is the only one that the line
`join` names, make sure that the others run first, or it would begin an empty cluster.
In a cluster of two, [have the other lead](#failing-over-by-hand) before you start it. With `--backups=0`, its groups have to come from a [backup](#backing-up-and-restoring-a-cluster).

**A server's address changed.** `--remove` the old address, move away all files that begin with `order.journal` on that server, and
start it again: it joins as a new one, and gets its data from the others. If `raisin-cluster` names the old address, change its line `join` on every server.

**`this server was at ...`** also appears if you copied the whole directory of another server. Copy only the
program, its pages and `raisin-cluster`.

## Upgrading the program

    raisinserve --upgrade order.ray

**What happens**

1. The command asks the running server to go over to the program at that path.
   Its pages are read from beside it.
2. The new version is type checked and compiled.
3. It is compared with the running one, definition by definition, to see whether it can go
   on from the data that is there.
4. Another process works out the new version's data, while the old one goes on answering. That takes as
   much memory again.
5. Requests wait for a moment, while the last events are taken in, and the new version takes over. With
   100,000 orders, that was 1.1 s. None is refused.
6. The old version is kept, for `--rollback`. The file `order.release` beside the program describes the new one: commit
   it with the program, and type checking says early what the next upgrade would refuse.

If anything fails before the switch, the old version goes on, and the command ends with status 1.

**What becomes of the data**

- What was recorded from events keeps its values. What only follows from recorded values is
  worked out again, by the new version's rules. The command lists every field whose definition changed and
  that keeps its old values.
- New fields that read an event need a value for old rows, such as `order_in.channel ?? "web"`. Without
  one, the upgrade is refused.
- What was sent to other systems stays as it was sent, and nothing is sent again.

"Upgrading a server" and "Checking a release" in [EXTENSIONS.md](EXTENSIONS.md)
have the full rules, and what is refused.

**Options**

| Option | What it does |
| --- | --- |
| `--upgrade=check` | works all of it out, says what it would do, and changes nothing |
| `--mode=safe` | also refuses a version that would treat any old event differently: [modes](#modes) |
| `--replay` | works out all events again from the start, by the new rules. This can change what happened in the past, such as who traded with whom |
| `--release` | takes a version that was rolled back before |
| `--templates=DIR`, `--descriptor_set=FILE` | if the new version has others |

All other options need a restart.

**In a cluster**

1. Every server needs the new files first, pages included. If a leading server has others, nothing is
   changed, and the command says which.
2. All groups are checked. If one can't go over, none does.
3. Then each goes over, those of one server one after another, so for a while some run the old version and some the new. In a small
   test, 8 groups on three servers took about 20 s, and none was paused for longer than 0.7 s.
4. If a group fails in this last step, the command says which. Give it again to finish, or
   `--rollback` to go back.

**By a restart.** On one server, you can also stop it, replace the program and start it. That is the same
upgrade, with the server down meanwhile. In a cluster it isn't: a server that finds other files runs what the others do,
and says so, until `--upgrade`.

**Trying a version first,** on a copy of the real data, beside the server that runs:

    raisinserve --addr=localhost:8081 --journal=order.journal --mode=play new/order.ray

Here `--journal` is needed, as the new version is in another directory. More: [modes](#modes).

## Upgrading Raisin

    cd ~/raisin && git pull && cd host
    go build -o ../bin/raisinhost . && go build -o ../bin/raisinserve ./serve
    sudo systemctl restart order

**What happens**

1. The new Raisin is built in place of the old one. Restart soon afterwards: a running server
   reads some of Raisin's files only when it needs them.
2. The next start compiles Raisin's compiler and your program again, about half a minute.
3. If your program compiles to something else than before, this counts as a new version of it. One
   server goes over at the restart. A cluster goes on with the old one, until you give `--upgrade` once all servers
   have the new Raisin.

Note that `--rollback` goes back to the program as the old Raisin compiled it, not to the old Raisin. For that, check out the
version you had, build it, and restart. Make a [backup](#backing-up-and-restoring-one-server) first.

To choose the version, in place of `git pull`: `git fetch && git checkout COMMIT`. Use the same one on all servers.

## Rolling back

    raisinserve --rollback order.ray

**What happens**

1. The old version starts from its own data, as it was when the upgrade happened.
2. It is given the events that the new version has accepted since. This is done apart from the running
   server, and nothing is written or sent.
3. If the old version refuses one of them, or would have told another system something else than was told, nothing is
   changed. The command lists the problems, and ends with status 1.
4. Otherwise requests wait for a moment, and the old version takes over, pages included. What was sent to other
   systems stays, and nothing is sent again.

- The old version runs from what was kept beside the journal when it was replaced, in
  `order.journal.releases/`: its compiled program, its source and its pages. The files beside the
  program aren't read, so there is nothing to put back first.
- Only one version back is kept.
- Another `--rollback` undoes it.
- If you leave the new version's files in place, a restart still runs the old one, and says so. Any
  change to them counts as an upgrade.
- To bring back the very version that was rolled back: `--upgrade --release`.

**Options**

| Option | What it does |
| --- | --- |
| `--rollback=check` | says what would happen, and changes nothing |
| `--rollback=accept:LIST` | goes back despite the problems. LIST is the id that the check printed. Events that the old version can't take are put aside, in `order.journal.releases/<n>/aside` |

**If the server is stopped,** the same command works for one server. Start it afterwards. A
cluster has to run.

**In a cluster,** give it once, on any server. All groups are checked first, and if one has a
problem, none goes back.

More: "Rolling back" in [EXTENSIONS.md](EXTENSIONS.md).

## Backing up and restoring one server

    raisinserve --backup=/backups/order order.ray

**What happens**

1. The events up to this moment are copied, compressed. The server doesn't wait. The next time,
   only new ones are added.
2. The saved state, the current and the previous version of the program, and the admin's history are
   copied too.

**What isn't in it**

- `order.journal.secret`: after a restore, people log in again. Copy it yourself to avoid that.
- Files that the program wrote with `write_file`.
- Your program's directory. Keep that in git.

A backup has all the data, so keep it as safe as the journal. DIR can be copied elsewhere by any means, but not while a
backup is being made. The command ends with status 0 if it worked, so have cron tell you if it doesn't.

**Check a backup** now and then. This runs all its events again, and compares the result:

    raisinserve --backup=check:/backups/order

**Restore**

    raisinserve --restore=/backups/order order.ray

- It never overwrites anything: if there is a journal, move it away, with all files that begin with its name.
- Then start the server as usual.

| Option | What it does |
| --- | --- |
| `--until="2026-12-24 14:05"` | only the events before that time, by this machine's clock. `Z` or `+02:00` after it names a time zone |
| `--until=N` | only the first N events of the journal |

Both show the last event that was taken, and the first that was left out. To find the right
moment, restore to other names (`--journal=try1.journal`). After going back this way, make the next
backups in another directory.

In place of the program, `--backup`, `--restore` and `--rollback` also take `--journal=FILE`. `--backup=check:DIR` needs neither.

More: "Backup and restore" in [EXTENSIONS.md](EXTENSIONS.md).

## Backing up and restoring a cluster

**Without `--independent-by`,** a server that has a copy (`--servers` says which) is backed up as [one server](#backing-up-and-restoring-one-server).
To restore, stop all servers, and move away `raisin-cluster` and all files that begin with `order.journal` on each. Restore the
backup on the first, start it with `--join`, and have the others join it as [the first time](#starting-a-cluster).

**With `--independent-by`,** `--backup` takes one journal, and a cluster has one for each group: `order.journal.group1` and so on.
`--backup=DIR order.ray` finds none. So each group is backed up on its own, as in
[one server's](#backing-up-and-restoring-one-server).

**Back up**

    for r in order.journal.group*.releases; do
      j=${r%.releases}
      raisinserve --journal=$j --backup=/backups/order/${j##*.}
    done
    cp order.journal.groups /backups/order/

- With no more servers than `--backups` and one, each has every group, so any one will do. With
  more, each has only some: run it on each, to a directory of its own.
- `order.journal.groups` says how the events were split. It is needed to restore.
- The groups are copied one after another, so not all at the same moment.
- A server that is away has old copies, and one that groups are `on the way to` lacks some. Check
  `--servers` first, and that there is a backup for each group.

**Restore,** to a new cluster

1. Stop all servers. On each, move away `raisin-cluster` and all files that begin with
   `order.journal`.
2. On the first server, beside the program:

       cp /backups/order/order.journal.groups .
       for b in /backups/order/group*; do
         raisinserve --journal=order.journal.${b##*/} --restore=$b
       done

   If the servers were backed up to several directories, restore each group once, from the newest
   backup of it. `--until="2026-12-24 14:05"` works here too: give the same time for all.
3. Start it as [the first server](#starting-a-cluster), with the same `--independent-by` as before:

       raisinserve --independent-by=symbol --join=10.0.0.1:7000 order.ray

4. Copy the new `raisin-cluster` to the other servers, and start them. They get their data from
   the first.

Every group has to be there: one that is missing would begin empty.

## The files beside a program

For `order.ray` with the journal `order.journal`. With `--independent-by`, each group has its own, beginning with
`order.journal.group1` and so on.

| File | What it is |
| --- | --- |
| `order.journal` | the events since the current version began, or since the start |
| `order.journal.snapshot` | the data that the current version began with. As needed as the journal |
| `order.journal.releases/` | the current and the previous version, and all earlier events. Needed to roll back |
| `order.journal.state` | the saved state, for fast starts. It can be deleted |
| `order.journal.times` | when the events came, for `--until` |
| `order.journal.history` | the admin's history |
| `order.journal.calls` | calls to other servers |
| `order.journal.secret` | the key that signs logins |
| `order.journal.play...` | the copy that `--mode=play` uses. It can be deleted |
| `order.journal.load`, `order.journal.load.now` | how busy the server was, for `--load`. They can be deleted |
| `order.journal.lock` | keeps a second server away. It is empty |
| `order.journal.copies/` | what several copies agreed on |
| `order.journal.groups`, `order.journal.cluster/` | how a cluster's events are split, and which servers it has |
| `raisin-cluster` | where the servers are, and their secret |
| `order.release` | what the last version was like. Commit it |
| `order.serve.ray`, `order.ray_it`, `__wasmcache__/` | made again when needed. They can be deleted while the server is stopped |

Don't edit or delete the others. Keep the directory private: the journal has all the data, and other users of the
machine may be able to read it. Of these, only `order.release` belongs in git.
