# Keeping the load even

**Status: proposed; step 1 is built** ([steps](#steps); EXTENSIONS.md, "A disk that is nearly full"). It is for a program that is split into groups ([load.md](load.md)), on one
server or several. What a group's copies are is in [failover.md](failover.md#which-copies-there-are).

Each server notes how its groups do, minute by minute, for the last seven days. Once a night,
in the quietest hour of the week, one server looks at the busiest minutes and changes one thing if it
helps. If a server's disk or memory runs low, or a server is lost, it doesn't wait for the night. There is
nothing to configure and nothing else to run.

    $ raisinserve --load exchange.ray
    last 7 days, busiest hour Tuesday 9:00   3 servers, 8 groups
    group  orders/s  busy  in bursts  half within  99% within  longest  busiest keys       led by
    3           182   52%        81%       4.1 ms       38 ms    2.1 s  ACME 44%, BOLT 9%  a.example:7000
    1            96   31%        43%       3.2 ms       11 ms    0.2 s  CORE 12%           b.example:7000
    ...
    all         610                        3.4 ms       21 ms     room for 1.2 times the orders in bursts

    server          cores in bursts  memory left in bursts  disk left
    a.example:7000       3.1 of 4                   2.2 GB  41 GB, 90 days
    b.example:7000       2.4 of 4                   0.4 GB  6 GB, 5 days    LOW: disk
    ...
    next change: divide group 3 (tonight, 3:00): room for 1.9 times

(Invented numbers, to show the form.)

## What limits a split program

A group takes one event after another, so it can use one core. That sets both numbers:

- **Throughput:** all groups together can take more until the busiest one, or the
  busiest server, has no time left.
- **Latency:** an event waits for those before it. At 50% busy the wait is short, and near
  100% it grows without limit.

So the job has one goal: make the busiest group, and then the busiest server, less busy
in their bursts. Before that comes safety: no server may run out of disk or memory.

**Between servers of one kind, moving groups does little.** I simulated 500 symbols of very different
size on 1 to 9 servers of four cores, which all begin with as many copies as the others. In the
table, "steep" is when the second symbol has half the first one's orders, the third a
third, and so on; "flat" is less uneven (power 0.7).

| Servers, groups | Symbols | Best moves only | Busy groups divided, half as many groups more | Both |
| --- | --- | --- | --- | --- |
| 1, 4 | flat | 1.00 | 1.18 | 1.18 |
| 1, 4 | steep | 1.00 | 1.38 | 1.38 |
| 3, 8 | flat | 1.00 | 1.09 | 1.09 |
| 3, 8 | steep | 1.00 | 1.39 | 1.42 |
| 5, 16 | flat | 1.00 | 1.09 | 1.13 |
| 5, 16 | steep | 1.00 | 1.25 | 1.25 |
| 9, 40 | flat | 1.00 | 1.14 | 1.27 |
| 9, 40 | steep | 1.00 | 1.12 | 1.12 |

(Orders that fit, against equal numbers: the median of 30 random cases each.) The limit is
nearly always one group and not a server. With two cores for each server, moves gain
7 to 12% (3 servers, 8 groups). So the job has to be able to divide a group. A single
key that is too busy it can't help: it says so, and names the key.

**Between unlike servers, who has which copies matters most.** Servers get equal numbers when they
join, whatever their size, so the smallest is the limit. Simulated like
the table above, the orders that fit, against equal numbers (20 cases each):

| Cores of each server, groups | Symbols | Only the lead and the backup swapped | Only the backup and the keeper swapped | All copies placed by load | ... and busy groups divided |
| --- | --- | --- | --- | --- | --- |
| 4, 4, 4; 8 groups | flat | 1.00 | 1.01 | 1.02 | 1.09 |
| 4, 4, 4; 8 groups | steep | 1.00 | 1.00 | 1.00 | 1.33 |
| 8, 4, 2; 16 groups | flat | 1.00 | 1.60 | 1.78 | 1.66 |
| 8, 4, 2; 16 groups | steep | 1.00 | 1.56 | 1.70 | 1.90 |
| 8, 8, 4, 2, 2; 16 groups | flat | 1.00 | 1.34 | 1.88 | 2.21 |
| 8, 8, 4, 2, 2; 16 groups | steep | 1.00 | 1.13 | 1.21 | 1.73 |

Swapping only who leads gives nothing, as a full backup works nearly as
much as the leader. Which server only keeps the journal, the *keeper* here, is what counts ([failover.md](failover.md#the-third-copy-only-keeps-the-journal)
says what that copy does and costs). (Each figure is what a simple
search found, so 1.66 beside 1.78 only means that it stopped early.) It took 4 to 8 changes on the
unlike servers, so a server's cores should count when it joins, and not only at night.

## Bursts

An average hides them. Take a group that gets work for 30% of its time in nine minutes, and for 230% in the
tenth: the average is 50%, but at the end of that minute clients wait 78 seconds. So:

- **All is noted by the minute,** and the job goes by the **busiest 1% of the minutes,** about 100 a week. "In bursts" below
  means those.
- **The longest wait in each minute** is noted too. It shows bursts of a second or
  less, which a minute's average hides as an hour's does.
- **Minutes are compared across groups.** A server's burst is the sum of what its groups did in the same
  minute. Two groups that are busy at different times go well together, and two that both
  rush when the market opens don't.
- **A burst counts if it came on two days or more.** One that came once is in `--load`, but nothing is moved for it.
- **Memory and disk** go by the fastest rise of the week, not the average one.

In a simulation (8 groups on 3 servers, a burst of 3 to 8 minutes for each every day, 2 to 5 times the usual
load, 12 cases of each kind), the ten busiest hours made the busiest server look 20 to 30%
less busy than it was in bursts. Where the copies went was nearly the same either way, 0 to 2%
better by minutes and 15% in the best case. So what the minutes improve is above all when to divide
a group and when to say that there is no room.

## Measuring

| What, for each group | How often | Where it is noted | Why |
| --- | --- | --- | --- |
| Events | Minute | The process of the group | Throughput |
| Busy: the part of the time in which it works on an event | Minute | The process of the group | How near its limit it is |
| Reading: the part of the time in which it answers what pages and `/api` ask of the program | Minute | The process of the group, in each copy | [How many copies only read](#copies-that-only-read) |
| The longest that a client waited | Minute | The server that the request came to | Short bursts |
| How long clients waited, as counts in about 40 steps from 0.1 ms to 100 s | Hour | The server that the request came to | Latency as a client has it, the way between servers included |
| The 32 busiest keys, and about how many events each had, also in the hour's busiest minute | Hour | The process of the group | What to divide |
| Memory of its process, the most in the hour | Hour | The server that runs it | What a move frees, and needs |
| Size of its journal and saved states | Hour | The server that has them | The same for the disk |

- And for each server and minute: how much of its cores its own programs and pages took, how much everything else on the
  machine took, and the least memory and disk that was free. Free memory is what the system could give without
  swapping, or what is left of the container's limit if that is less.
- **It is light.** An event adds one to a few counters in memory. Once an hour each server writes
  one line for each group to `JOURNAL.load`, about 1.5 KB, with the 60 minutes in it. Lines older than seven days
  are dropped, so the file stays near 2 MB with 8 groups. It isn't part of the state, and no
  event waits for it. If the disk is short, it is the first thing that isn't written.
- **`--load`** asks each server for its lines, as `--servers` does, and adds them up.
  Counts can be added, and percentiles can't, which is why the counts are kept.
- If a server is lost, so are its measurements. The rest is enough to go on.

## When disk or memory runs low

What happens today, tried with a small disk and by killing a group's process as a system without memory does:

| | A server alone | One of three servers |
| --- | --- | --- |
| Disk full | Orders fail with an error from inside the program. Pages still answer, so it looks well. It takes no order again until it is restarted, even when there is room | The server ends, and the others lead its groups: 1 of 604 orders was refused. It can't start again before there is room |
| Memory gone | The system ends one group's process, and the server ends with it | The same, and the others take over |

No answered order was lost with a full disk. But in a cluster the copies grow alike, so if the
servers have equal disks, the others are soon full too, and when two of three are, their groups stop.

So each server looks at its free disk and memory every ten seconds, and tells the server that keeps the list when one is
low. There are two levels:

| | Low: something moves, at once and not at night | Critical: the server protects itself |
| --- | --- | --- |
| Memory | Less is free than twice the week's biggest rise within ten minutes, or under 15% of all | Under 5% |
| Disk | It would be full within three days, at the rate of the week's fastest day, or under 10% is free | Less is free than 20 minutes of the week's fastest growth, or under 200 MB |

**Low memory.** The first of these that is enough:

1. Fewer processes for pages on that server. Nothing moves.
2. A copy there that [only reads](#copies-that-only-read) ends. No order needs it.
3. A backup there and a keeper elsewhere swap. That frees a whole program (about 450 MB for the exchange), and
   the keeper has the journal already.
4. A copy moves to another server.

**Low disk.** A copy that only reads ends first, and its files are deleted. For the others, swapping doesn't help, as
the keeper's copy of the journal is as big as the backup's. So the copy
with the biggest files moves to a server that has none of the group. What it leaves is put aside today and
never deleted, so the move would free nothing. The job deletes it once the three copies elsewhere are complete and
agree with it. With three servers every one has a copy of all, so nothing can move. Then a server more, or a
bigger disk, is the only help, and it says so.

**Critical.**

- **The disk of one of several servers:** it hands the groups that it leads to others and ends, as today, but
  before the disk is full. If the others couldn't go on without it, it stays and refuses
  events, as a server alone does.
- **The disk of a server alone:** it refuses events with "the disk is nearly full" (503, or `RESOURCE_EXHAUSTED` with gRPC)
  before it gives them to the program. Pages go on. It takes events again by itself when there is room.
- **Memory:** a backup there becomes a keeper at once, even if no other server has room for a full backup. That group then has
  none until a server has room again, and if its leader fails, it stops for seconds or more. That is better than all
  groups of the server ending. A server that has no backups hands over a lead first.

For all of these:

- **A change must not push the trouble on.** A server gets a copy only if it stays above "low" with it, its own bursts
  and the copy's included. That holds for the changes at night too, for a server that joins, and for
  dividing a group. A server that was low gets nothing until it has twice the room that "low" means.
- **One at a time,** and the next when the last is done and it is still low. These don't count as the night's one
  change, and need no two days of measurements: before there are any, only the percentages count.
- **Copying is work too.** At "low" it waits until the leader's minute isn't one of its busiest, for an hour at most.
- **It says so,** in the log and in `--load`, with what was done, and when only you can help: "b.example's disk is full
  in 5 days, and no server has room". The journal is kept whole, so disks fill for good. Only shortening the
  journal would end that, and it is not part of this design.

## When a server is lost

Today a server that is away keeps its place until someone gives `--remove`. Until then each group that had
a copy there has two, and stops if another of its servers fails. Even a server that joins gets none of
the missing copies. So the copies are replaced without being asked, when there is a fourth server:

1. **After five minutes away** a server's copies count as lost. A restart, or a new version of the machine's system,
   mostly takes less. `--replace-after=1h` or `off`, for the first server, changes that.
2. **If the group lost its leader or its backup, the keeper becomes the backup.** It has the journal, so only a program has to
   start and catch up. Then the group is quick to go on after a failure again, as far as its two copies allow.
3. **A new keeper starts on another server,** which copies the journal. From then on another server may fail.
   If the group lost its keeper, this is the only step.

- **Safety goes before speed.** Replacing waits for no night and isn't the night's one change. It goes to the server that is least
  busy in bursts, even if that makes it busier than the job would like. But it has to have disk and memory for it, as above.
  If no server has memory for a program and one has the disk, the group gets two keepers.
- **Two groups at a time,** as when a server joins, those with the busiest leaders first.
- **It can't go wrong if the server isn't dead but only cut off.** A group changes its copies only when two of its three agree, and one
  that is cut off can't answer anything alone.
- **The lost server stays in the list.** When it is back it is empty at first, as one that joins, and gets its share again, one group after
  another. Its old files are deleted like those that a move leaves. If it comes back while a copy is still being
  made for it, its own is taken again, since it has only the last minutes to catch up on.
- **The list of servers** is itself kept by three or five of them. If one of these is lost, another server takes its place.

**With three servers there is nowhere to put a third copy.** The groups go on with two, and `--load`, `--servers` and
the log say that the next failure stops them. A server that joins then gets the missing copies at once, without
`--remove` first. So a fourth server is what lets a cluster heal by itself. **With one or two servers** each group has one
copy, and there is nothing to replace it from: its server has to come back.

If a group loses two copies within those minutes, it stops until one of the two is back. The one that is
left can't know if it has every answered event, so nothing replaces them by itself.

## Rearranging

The server that keeps the list of servers does it (a server alone does it for itself), once
a day, in the hour with the fewest events of the week. It works from the bursts, since the other
minutes have room anyway.

1. **Divide** the busiest group, if it was over 60% busy in bursts, has more than one busy key,
   and there is memory and disk for one more, on each server that would have a copy.
2. Otherwise **change who does what for one group,** if that makes the busiest server at least 10% less
   busy in its bursts, compared with the cores that it has. It takes the cheapest change that does:
   - A backup and a keeper of the group swap. Both have the journal already, so only a program has
     to start and catch up.
   - A copy moves to a server that has none of the group. That is what servers do already when
     one joins; only the choice becomes one by load instead of by number.
3. Otherwise nothing.

[Copies that only read](#copies-that-only-read) are counted apart from this, also at night.

- **One change a night,** and one copy that only reads. Then the next day shows what that one did. Only low disk or memory and lost copies add more.
- **It checks itself.** After a day it compares the bursts of that day with those of the same day a week before.
  If 99% of clients waited over 20% longer, with no more than 10% more events, it takes a move back
  and doesn't try it again for four weeks. A move that was for disk or memory isn't taken
  back, and a division stays, as two groups can't be joined.
- **It is in the log,** and `--load` lists the changes of the last week with what they did.
- **Off or by hand:** `--balance=off` for the first server; `raisinserve --divide=3 exchange.ray` does
  one at once.
- It needs two days of measurements before its first change, and looks at seven when there are.

## How many cores each machine uses

A program that runs keeps up to one core busy, so a machine uses as many cores as it runs programs, as leader
or backup, and some for pages. The job changes both numbers.

- **Programs:** a server's share follows the cores that are free for it, as measured, and not
  the number of servers. One with 8 cores runs more programs than one with 2, and one on
  which something else is busy every weekday gives some away. The changes above bring that
  about, one a night.
- **Pages:** the number of processes that answer pages (`--readers`) goes up by one when pages waited
  for each other in bursts and a core and memory were free then, and down by one when one had
  nothing to do. That needs no move, so it can be the same night.
- **A limit:** `--cores=N` has a server use no more than N, for a machine that is shared.
- **More or fewer machines, or bigger ones,** are for you to get. `--load` says it: "b.example has had
  2 cores idle all week", or "all servers are over 60% busy in bursts: one more would give room for 1.3 times".

One group can't use more than about one core, so with fewer programs than cores the rest stay idle
until a group is divided. A server alone with more cores than groups therefore divides
its busiest group too, up to one for each core.

## Copies that only read

If a group is looked at a lot, it gets more copies, which only answer pages. **The job decides how many copies of each group only read,
and not how many servers.** Which servers then do nothing else follows from that.

**What limits reading** is the program. A page's rows and text can be made by any number of
processes (`--readers`), but what a component answers has to come from a program that has the group's state. A
group has two of those, the leader's and the backup's, with a core each, and they run the group's orders too.
If many look at one book, these two are full while other cores are idle. Then another copy of that group helps: one that
follows its journal, answers, and never leads or votes. The leader doesn't wait for it
([load.md](load.md#slower-servers-for-reading), not built yet).

**Such a copy isn't free.** It runs every order of its group, as a full backup does. So it only
helps with what its core has left after that, and a server that is kept for reading alone spends that
on every group that it holds, while the others have no pages to fill their idle time. Simulated like the tables above, with
servers of four cores ("slow": cores at 40% of the speed), the orders and pages that fit together, against no such copies:

| Servers, groups | Symbols | Work for components, against the leaders' for orders | Copies that only read, wherever there is room | One server only reads | Two do |
| --- | --- | --- | --- | --- | --- |
| 5, 16 | flat | a quarter | 1.00 | 0.88 | 0.70 |
| 5, 16 | flat | 4 times | 1.05 | 1.03 | 0.99 |
| 5, 16 | steep | the same | 1.31 | 1.15 | 1.25 |
| 5, 16 | steep | 4 times | 1.72 | 1.30 | 1.54 |
| 7, 24 | flat | the same | 1.15 | 1.12 | 1.04 |
| 7, 24 | steep | the same | 1.41 | 1.15 | 1.25 |
| 7, 24 | steep | 4 times | 1.87 | 1.30 | 1.54 |
| 3 and 2 slow, 16 | flat | 4 times | 1.00 | 0.98 | 0.95 |
| 3 and 2 slow, 16 | steep | 4 times | 1.30 | 1.04 | 1.08 |

(The median of 12 random cases each. The busier a symbol, the more it is looked at too. Pages without a component are left out.)
Keeping servers for reading was never better than putting the copies where there is room, and with few pages it was worse than doing
nothing. Where it helps, it is because of the few busy groups that get more copies.

**How many, for each group,** once a night, from its bursts:

- A copy has room for reading up to 60% busy, less what the group's orders take of it. The number of copies is the
  reading that there is, divided by that, and at least the two that there are.
  For example, orders take 20% and reading takes 1.5 cores: each copy has 40% for it, so four are needed, and two of them only read.
- **It adds one** if that gives the group's reading at least 10% more room, and a server has a core and the
  memory for it (about 450 MB for the exchange) in the same minutes. It goes to the one with the most cores idle then.
- **It takes one away** if the rest would stay under 45% without it all week.
- **If orders alone take over half** of a core, another copy has next to nothing left for reading. Then the group is divided instead.
- One copy a night for the whole cluster. It moves no other copy and no order waits for it, so it can be the same night as another change.

**The leader is asked last.** A group with such copies has them answer first, then the backup, and the leader only if none
of them has caught up. So pages delay its orders less, which the table doesn't show.

**A server ends up only reading** when its cores are too slow to run a group's orders and stay under 60% in bursts. It then
gets copies that only read and keepers, as it can keep up with quiet groups at most. Nobody has to say so when it joins.

**How many servers to have** is still yours to choose. `--load` says what one more would give, for orders and for
pages apart: "one more server like a.example: no more orders, 1.4 times the pages".

## Who backs up what

- **Which server** has the full backup and which only the keeper's copy is chosen by load, as above. The rule stays that
  a group's three copies are on three servers, so any one can fail.
- **After a failure** the backup leads (and the lost copy is replaced, as above), so its work stays the same. But its server then also takes
  the clients' requests of that group. That is a burst of its own, so `--load` says
  how busy each server would be if another failed. The job doesn't move anything for it.
- **Fewer full backups would be the biggest gain,** and the job doesn't do it by itself. With one program and two keepers for each
  group, and busy groups divided, 1.6 times the orders fit on the three equal servers of the table instead of 1.1 to 1.3, and
  1.7 to 3.6 times on the unlike ones. The answered orders are as safe, as they are on two disks. But when a server fails,
  a keeper first has to start the program from the last saved state and catch up, so its groups stop for seconds
  or more, and not for less than one. That is yours to choose: `--backups=journal` for the
  first server.

## Dividing a group

```mermaid
flowchart LR
    a["Group 3<br>ACME, BOLT, CORE"] --> b["Group 3<br>ACME"]
    a -- "a full copy" --> c["Group 9<br>BOLT, CORE"]
```

A group's state can't be cut in two by key: raisin doesn't know which key each
row belongs to. But it needn't be cut.

1. Group 9 begins as a new copy of group 3, as when a server joins, and catches up.
2. At one event, the list of servers says that BOLT and CORE go to group 9. From then on each
   of the two gets the events of its own keys only.
3. Each keeps the other's rows as they were. No event changes them any more, and for a program
   that can handle each key on its own they make no difference to it.

What that needs:

- **Which key goes where:** a key's hash says its group as now. A divided group's keys go by one
  more bit of the hash, but for the busy ones, which are named in the list, so that the two
  halves get about the same.
- **Several independent keys** ([load.md](load.md#several-independent-keys)): the list names a busy one with its field,
  `account=ann` and not just `ann`, as an order may be called the same. `--load` does too. All keys are divided by the same bit.
- **New ids:** both halves went on from the same last id. Group 3 of 8 gives 3, 11, 19, ...; after
  it is divided, the halves give every second one each.
- **Pages:** a row from before is in both. The page shows it once, as the half has it that has
  changed it since.
- **Calls that wait for a reply** stay with the old group.

What it can't do:

- **A program with a source `time`** isn't divided. Both halves would act on the
  same old row when its time comes, such as canceling one order twice.
- **Totals** over a group's rows count the old rows in both halves. A split program
  has to live with totals for each group already.
- **Memory:** each group of the exchange takes about 450 MB, and the old rows take their part
  twice.

It also ends the need to choose the number of groups for the future: a cluster could begin with a
group for each core, and get more when it needs them.

## Decisions I guessed

2. Only you can give up the full backups, with `--backups=journal`, as it makes failures last longer.
3. It is on for any cluster, whether or split or not, and changes one thing a night without asking.
4. It goes by the busiest 1% of the minutes and not by the whole week's average, and a burst that came on one day only moves nothing.
5. Latency and throughput have one goal, a less busy busiest group, and not a setting for
   which matters more.
6. When memory is critical, a group may lose its full backup for a while, without asking.
7. Low disk or memory is acted on at once, also by day, though the copying costs some speed then.
8. Files that a group leaves behind are deleted when its three copies elsewhere are complete. Today they stay.
9. The levels for "low" and "critical" are guesses, and are the same for all.
10. The number of copies that only read is decided for each group, and no server is kept for reading alone,
    even if a cluster is mostly read.
11. A lost server's copies are replaced after five minutes, without asking. Sooner would copy whole journals because of a restart,
    and later leaves the groups longer without a spare.

## Steps

1. **Refusing in time:** the critical level for the disk, for a server alone and in a cluster. It needs no measurements but
   the free space, and helps programs that aren't split too.
2. **Measuring,** and `--load`, which also says what the job would do and what is low.
3. **Replacing lost copies,** and giving them to a server that joins. It needs no measurements: until there are any, copies go
   to the server with the fewest.
4. **Shares by cores:** a server that joins gets as many programs as fit its cores, from the start, and `--cores=N`.
   It needs no measurements either. A server gets no copy that it has no disk or memory for.
5. **The job,** first for low disk and memory, then with backups and moves by load, and the processes for pages.
6. **`--divide=K`** by hand, with the tests that a joining server has: under load, and with
   servers killed at each point. Then the job does it too.
7. **Copies that only read,** once a group can have them ([load.md](load.md#slower-servers-for-reading)): first by hand, then by the job.
8. **`--backups=journal`.**

The first three are useful by themselves, and the second shows on a real load whether the others are worth it.
