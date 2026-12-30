# Keeping the load even

**Status: proposed; step 1 is built** ([steps](#steps); EXTENSIONS.md, "A disk that is nearly full"). It is for every cluster, and in part for
a server alone.

Each server notes how it does, minute by minute, for the last seven days. Once a night,
in the quietest hour of the week, one server looks at the busiest minutes and changes one thing if it
helps. If a server's disk or memory runs low, or a server is lost, it doesn't wait for the night. There is
nothing to configure and nothing else to run.

    $ raisinserve --load exchange.ray
    last 7 days, busiest hour Tuesday 9:00   3 servers, 8 groups by symbol, 2 backups each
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

## Words

- **Independent key** (`--independent-by=order_id`): events with other values of it are handled independently.
- **Related key** (`--related-by=symbol`): what independent events share data about, such as a symbol's prices.
- **Group:** the events of some of the independent key's values, taken one after another by one leader. **A program without an independent key has one group, with all events.**
  So all that is said of a group here is for every cluster, and what needs several groups says so.
- **Backup:** another server's copy of a group. The leader isn't one: with two backups, a group is on three servers.
  A *full backup* runs the program too. A *journal backup* only keeps the events. For the exchange an order takes the leader 7.7 ms of CPU time, a
  full backup 7.3, and a journal backup 0.8.
- **Reader:** runs a group's program only to answer pages. It isn't a backup.

## What it does for which program

| | A server alone | A cluster with one group | A cluster with several groups |
| --- | --- | --- | --- |
| Measures, and says what is low (`--load`) | Yes | Yes | Yes |
| Refuses events in time when the disk is nearly full | Yes | Hands over the lead | The same |
| Replaces lost backups | | Yes | Yes |
| Moves the lead and the backups to the servers with room | | Yes: away from one that is small, or busy with something else | Yes, for each group |
| Has fewer full backups if that is what limits it | | Yes | Yes |
| More or fewer processes for pages, and readers | Processes | Both | Both |
| Divides a group | If it has an independent key | No | Yes |

**With one group,** its leader takes all events on about one core. So the job can have it on the best server, with nothing in its way, and more servers
give more pages, but not more events. If the leader is still too busy in bursts, `--load` says so, and that only an independent key would give it more
room. If the static check ([#314](https://github.com/raisinlang/raisin/issues/314)) finds one, it names it.

## What limits a program

A group takes one event after another, so it can use one core. That sets both numbers:

- **Throughput:** all groups together can take more until the busiest one, or the
  busiest server, has no time left.
- **Latency:** an event waits for those before it. At 50% busy the wait is short, and near
  100% it grows without limit.

So the job has one goal: make the busiest group, and then the busiest server, less busy
in their bursts. Before that comes safety: no server may run out of disk or memory.

**Between servers of one kind, moving groups does little.** I simulated 500 symbols of very different
size on 1 to 9 servers of four cores, which all begin with as many groups and backups as the others. In the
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
key that is too busy it can't help: it says so, and names the key. A single *symbol* it can, if the program has the symbol as its
[related key](#a-related-keys-data).

**Between unlike servers, who leads and backs up what matters most.** Servers get equal numbers when they
join, whatever their size, so the smallest is the limit. Simulated like
the table above, the orders that fit, against equal numbers (20 cases each):

| Cores of each server, groups | Symbols | Only the leader and the full backup swapped | Only the full and the journal backup swapped | All placed by load | ... and busy groups divided |
| --- | --- | --- | --- | --- | --- |
| 4, 4, 4; 8 groups | flat | 1.00 | 1.01 | 1.02 | 1.09 |
| 4, 4, 4; 8 groups | steep | 1.00 | 1.00 | 1.00 | 1.33 |
| 8, 4, 2; 16 groups | flat | 1.00 | 1.60 | 1.78 | 1.66 |
| 8, 4, 2; 16 groups | steep | 1.00 | 1.56 | 1.70 | 1.90 |
| 8, 8, 4, 2, 2; 16 groups | flat | 1.00 | 1.34 | 1.88 | 2.21 |
| 8, 8, 4, 2, 2; 16 groups | steep | 1.00 | 1.13 | 1.21 | 1.73 |

Swapping only who leads gives nothing, as a full backup works nearly as
much as the leader. Which server has only the journal is what counts. (Each figure is what a simple
search found, so 1.66 beside 1.78 only means that it stopped early.) It took 4 to 8 changes on the
unlike servers, so how big a server is should count when it joins, and not only at night.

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
less busy than it was in bursts. Where the backups went was nearly the same either way, 0 to 2%
better by minutes and 15% in the best case. So what the minutes improve is above all when to divide
a group and when to say that there is no room.

## Measuring

| What, for each group | How often | Where it is noted | Why |
| --- | --- | --- | --- |
| Events | Minute | Where the group runs | Throughput |
| Busy: the part of the time in which it works on an event | Minute | Where the group runs | How near its limit it is |
| ... of which for events that only have the related key | Minute | Where the group runs | [What sharing them would save](#a-related-keys-data) |
| Reading: the part of the time in which it answers what pages and `/api` ask of the program | Minute | Leader, full backups and readers | [How many readers](#readers) |
| The longest that a client waited | Minute | The server that the request came to | Short bursts |
| How long clients waited, as counts in about 40 steps from 0.1 ms to 100 s | Hour | The server that the request came to | Latency as a client has it, the way between servers included |
| The 32 busiest values of the independent keys, and of the related key, and about how many events each had, also in the hour's busiest minute | Hour | Where the group runs | What to divide |
| Memory, the most in the hour | Hour | The server that runs it | What a move frees, and needs |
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
- **With several independent keys** ([load.md](load.md#several-independent-keys)) a busy value is named with its field, `account=ann`, as an
  order may be called the same.
- If a server is lost, so are its measurements. The rest is enough to go on.

## Backups

    raisinserve --backups=1 --independent-by=symbol --join=a.example:7000 exchange.ray

`--backups=N` says how many other servers have each group. Like `--groups`, it is given to the first server, and the others learn it. The default is 2.

| `--backups=` | Servers with each group | If the leader's server fails | If its disk is lost too |
| --- | --- | --- | --- |
| 0 | 1 | **No backup at all.** Its groups stop until it is back | All events since the last `--backup` are lost |
| 1 | 2 | **Failover is manual.** Its groups stop until it is back, or until you give [`--failover`](#manual-failover) | Nothing is lost if the backup was in step |
| 2 (default) | 3 | **Failover is automatic,** within about a second with a full backup | Nothing is lost |
| 3 | 4 | The same. An answered event is on three disks, but two failures at once still stop the group | Nothing is lost |
| 4 | 5 | The same, and two may fail at once | Nothing is lost |

- **Why one backup can't lead by itself:** when it hears nothing from the leader, it can't tell a dead leader from a cut cable. If both led, each would answer orders that
  the other doesn't know. With two backups, two of three decide.
- **More than half** of a group's servers have to have an event before it is answered. So an odd number of backups above 1 costs one more disk and survives no more failures.
- **A cluster with fewer servers than that** has as many backups as it can, and says so in `--servers`. So two servers have one backup each, by default, where today they have none.
- **It can be changed** in a running cluster, by starting one server with another number. The cluster adds or ends backups, two groups at a time. That is what a third
  server that joins does already.
- `--backups=0` is [#252](https://github.com/raisinlang/raisin/issues/252): all cores for the work, for data that can be made again.

### With one backup

The leader answers an event once the backup has it on disk too. If the backup is away for over 2 seconds, there are two possibilities, and neither is good: to refuse events, so that a second server makes
the cluster *less* available than one alone, as [PostgreSQL does with one synchronous standby](https://www.postgresql.org/docs/current/warm-standby.html#SYNCHRONOUS-REPLICATION), or to go on alone. Here
**the leader goes on alone, and notes first that the backup is behind:**

- The note is in the list of servers, which one, three or five of them agree on. So the cluster knows of each group whether its backup is *in step*: has every
  answered event. Kafka's in-sync replicas work so.
- **From three servers on, a leader that can reach neither its backup nor the list refuses events.** It might have been replaced. So there are never two leaders, whatever you do.
- **With two servers** there is no such list to ask when one is away. The one that is left goes on. So before a manual failover you have to make sure that the other is off.
- When the backup is back it catches up, and is noted as in step again.

The backup has no vote in Raft: the leader is the only voter, and waits for the backup by itself. `--failover` makes the backup the only voter.

### Full or journal

**Fewer full backups are the biggest gain that there is.** A full backup does nearly all of the leader's work again. With only journal backups, and busy groups divided,
1.6 times the orders fit on the three equal servers of the table above instead of 1.1 to 1.3, and
1.7 to 3.6 times on the unlike ones. The answered orders are as safe, as they are on as many disks. What it costs is time when a leader fails: a journal backup first has to start the
program from the last saved state and catch up. A state is saved after every 10 seconds of the program's work, so that is a second or a few to start, and up to 10 s to catch up.

So each group has one full backup, the others being journal backups, and the job gives it up **only where it costs the cluster much**. In this order:

1. **It falls behind in bursts.** A full backup has an event on disk before its program works on it, so the leader needn't wait for its program. When
   the server's cores are all in use, the backup's program gives way to leaders and pages, and catches up afterwards. It may be up to 10 s of work behind; then it takes its share again. It costs
   nothing in the bursts then, which is what counts, and if the leader fails just then, the pause is as long as it was behind. This is always on, and no decision of the night's. A backup that is behind passes pages on.
2. **It becomes a journal backup,** if all of these hold:
   - the busiest server is over 60% busy in bursts, or low on memory, with 1. taken into account,
   - neither a move nor a division gets it below that,
   - and without this full backup there is room for at least 1.25 times the orders.

   It takes one a night, first the group whose program would start quickest, and only as many as it needs.
3. **It becomes a full one again** when the busiest server would stay under 45% with it for a week.

`--servers` shows which groups have no full backup, and `--load` how long each would take if its leader failed now: "group 3: 6 s". With `--balance=off` every group keeps its full backup.

The numbers 60%, 45% and 1.25 are guesses. Whether 1. alone is enough can be seen from step 2's measurements before 2. is built.

### Which server

- Chosen by load. The rule stays that a group and its backups are all on different servers, so any one can fail.
- **After a failure** the full backup leads, so its work stays the same. But its server then also takes
  the clients' requests of that group. That is a burst of its own, so `--load` says
  how busy each server would be if another failed. The job doesn't move anything for it.

## Manual failover

One command, given on any server that is left:

    raisinserve --failover order.ray

It has the backups lead for every server that is away, and says what became of each group. `--failover=a.example:7000` takes the lead from that server alone, also
if it is there: then it hands over first, and nothing is lost or refused. That is for maintenance.

**When something may be lost, it does nothing yet:**

    $ raisinserve --failover order.ray
    a.example:7000 has been away since 14:05:31. It led groups 1, 4 and 6.
    groups 1, 4: b.example:7000 leads now. It has every answered event.
    group 6: b.example:7000 has the events up to 14:02:10. a.example:7000 answered more after that,
      which would be lost. Start a.example again if you can. If not: --failover --accept-loss

- **What it goes by** is the note of which backups are in step. If the server that kept the list is the one that is away, as may be with two servers, nobody knows. Then it says from when
  the backup heard nothing, and wants `--accept-loss` too.
- **It asks the others first.** If any server still reaches the one that you call away, that one hands over in order instead.
- **When the old leader is back,** it finds in the list that another leads, and becomes the backup. Events that only it had are put in `order.journal.group6.unconfirmed`, with a line in the log that says how many. They
  can be looked at, and entered again by hand.
- **It also helps with two or more backups,** when so many servers are lost that no majority is left. Today such a group can only wait. The backup that is left can't know whether it
  has the last answered event, so that always needs `--accept-loss`. If several are left, the one with the most events leads.
- **With no backup** there is nothing to fail over to. It says so, and points to restoring.

### What the docs will say

For OPERATIONS.md, under "If something is wrong":

> **A server has failed**
>
> `raisinserve --servers order.ray`, on any other server, shows which one is `away`, and which groups wait for it.
>
> - **No group waits:** another leads already. Replace the server when you can.
> - **Groups wait** (with `--backups=1`, or if several servers failed):
>
>   1. If the server can be started again within the time that you can wait, do that, and stop here. Nothing is lost.
>   2. Otherwise, **make sure that it is off, and stays off:** pull its plug, or stop the virtual machine. With only two servers it might still be running and take
>      orders that nobody else sees. With three or more, it can't.
>   3. `raisinserve --failover order.ray`. If it says that events would be lost, decide whether you can wait for the server after all. If not, add `--accept-loss`.
>   4. Check with `raisinserve --servers order.ray` that no group waits, and that your clients get through. If they name the failed server, point them to another one.
>   5. Until there is a server more, these groups have no backup. Start the old one again, or a new one as in "Several servers". It becomes the backup by itself.
>
> Before you turn off a server on purpose: `raisinserve --failover=10.0.0.1:7000 order.ray`, and nobody notices.

OPERATIONS_DETAILS.md gets the table of `--backups`, a part "Failing over by hand" with the messages above and what each means, what `.unconfirmed` is, and how to try it out: three servers on
one machine, `kill -9`, the command, and the old one started again. EXTENSIONS.md gets the reference. Its "Several copies" and `--copies_timeout`, and the "copies" of failover.md and load.md, become "backups" with it.

## When disk or memory runs low

What happens today, tried with a small disk and by killing a group's process as a system without memory does:

| | A server alone | One of three servers |
| --- | --- | --- |
| Disk full | Orders fail with an error from inside the program. Pages still answer, so it looks well. It takes no order again until it is restarted, even when there is room | The server ends, and the others lead its groups: 1 of 604 orders was refused. It can't start again before there is room |
| Memory gone | The system ends one group's process, and the server ends with it | The same, and the others take over |

No answered order was lost with a full disk. But in a cluster the journals grow alike, so if the
servers have equal disks, the others are soon full too, and when two of three are, their groups stop.

So each server looks at its free disk and memory every ten seconds, and tells the server that keeps the list when one is
low. There are two levels:

| | Low: something moves, at once and not at night | Critical: the server protects itself |
| --- | --- | --- |
| Memory | Less is free than twice the week's biggest rise within ten minutes, or under 15% of all | Under 5% |
| Disk | It would be full within three days, at the rate of the week's fastest day, or under 10% is free | Less is free than 20 minutes of the week's fastest growth, or under 200 MB |

**Low memory.** The first of these that is enough:

1. Fewer processes for pages on that server. Nothing moves.
2. A [reader](#readers) there ends. No order needs it.
3. A full backup there and a journal backup elsewhere swap. That frees a whole program (about 450 MB for the exchange), and
   the other has the journal already.
4. A backup, or the lead, moves to another server.

**Low disk.** A reader ends first, and its files are deleted. For the others, swapping doesn't help, as
a journal is as big with a journal backup as with a full one. So the group
with the biggest files moves from there to a server that has nothing of it. What it leaves is put aside today and
never deleted, so the move would free nothing. The job deletes it once the leader and all backups elsewhere are complete and
agree with it. With three servers and two backups every one has a journal of all, so nothing can move. Then a server more, or a
bigger disk, is the only help, and it says so.

**Critical.**

- **The disk of one of several servers:** it hands the groups that it leads to others and ends, as today, but
  before the disk is full. If the others couldn't go on without it, it stays and refuses
  events, as a server alone does.
- **The disk of a server alone:** it refuses events with "the disk is nearly full" (503, or `RESOURCE_EXHAUSTED` with gRPC)
  before it gives them to the program. Pages go on. It takes events again by itself when there is room.
- **Memory:** a full backup there becomes a journal backup at once, even if no other server has room for a full one. That group then has
  none until a server has room again, and if its leader fails, it stops for some seconds. That is better than all
  groups of the server ending. A server that has no full backups hands over a lead first.

For all of these:

- **A change must not push the trouble on.** A server gets a backup only if it stays above "low" with it, its own bursts
  and the backup's included. That holds for the changes at night too, for a server that joins, and for
  dividing a group. A server that was low gets nothing until it has twice the room that "low" means.
- **One at a time,** and the next when the last is done and it is still low. These don't count as the night's one
  change, and need no two days of measurements: before there are any, only the percentages count.
- **Copying is work too.** At "low" it waits until the leader's minute isn't one of its busiest, for an hour at most.
- **It says so,** in the log and in `--load`, with what was done, and when only you can help: "b.example's disk is full
  in 5 days, and no server has room". The journal is kept whole, so disks fill for good. Only shortening the
  journal would end that, and it is not part of this design.

## When a server is lost

Today a server that is away keeps its place until someone gives `--remove`. Until then each group that had
a backup there has one fewer, and stops if another of its servers fails. Even a server that joins gets none of
the missing ones. So they are replaced without being asked, when there is another server to have them:

1. **After five minutes away** what a server had counts as lost. A restart, or a new version of the machine's system,
   mostly takes less. `--replace-after=1h` or `off`, for the first server, changes that.
2. **If the group lost its leader or its full backup, a journal backup becomes the full one.** It has the journal, so only a program has to
   start and catch up. Then the group is quick to go on after a failure again.
3. **A new journal backup starts on another server,** which copies the journal. From then on another server may fail.
   If the group lost a journal backup, this is the only step.

- **Safety goes before speed.** Replacing waits for no night and isn't the night's one change. It goes to the server that is least
  busy in bursts, even if that makes it busier than the job would like. But it has to have disk and memory for it, as above.
- **Two groups at a time,** as when a server joins, those with the busiest leaders first.
- **It can't go wrong if the server isn't dead but only cut off.** With two backups or more a group changes its servers only when most of them agree, and one
  that is cut off can't answer anything alone. With one, a lost *backup* is replaced, as the leader is there. A lost *leader* waits for you.
- **The lost server stays in the list.** When it is back it is empty at first, as one that joins, and gets its share again, one group after
  another. Its old files are deleted like those that a move leaves. If it comes back while a backup is still being
  made in its place, its own is taken again, since it has only the last minutes to catch up on.
- **The list of servers** is itself kept by three or five of them. If one of these is lost, another server takes its place.

**With no more servers than `--backups` needs, there is nowhere to put another.** The groups go on with one fewer, and `--load`, `--servers` and
the log say what the next failure would do. A server that joins then gets the missing backups at once, without
`--remove` first. So one server more than that (a fourth, by default) is what lets a cluster heal by itself. With `--backups=0` there is nothing to replace it from: the server has to come back.

If a group loses two of its three servers within those minutes, it stops until one of the two is back, or until you give `--failover`.

## Rearranging

The server that keeps the list of servers does it (a server alone does it for itself), once
a day, in the hour with the fewest events of the week. It works from the bursts, since the other
minutes have room anyway.

1. **Divide** the busiest group, if the program has an independent key, the group was over 60% busy in bursts and has more than one busy key,
   and there is memory and disk for one more, on each server that would have it.
2. Otherwise **change who does what for one group,** if that makes the busiest server at least 10% less
   busy in its bursts, compared with the cores that it has. It takes the cheapest change that does:
   - The leader and the full backup swap. That helps where something else on the machine is what is busy, or a server is too slow.
   - A full and a journal backup of the group swap. Both have the journal already, so only a program has
     to start and catch up.
   - What a server has of the group moves to one that has nothing of it. That is what servers do already when
     one joins; only the choice becomes one by load instead of by number.
3. Otherwise **give up a full backup,** under [the conditions above](#full-or-journal).
4. Otherwise nothing.

[Readers](#readers) are counted apart from this, also at night.

- **One change a night,** and one reader. Then the next day shows what that one did. Only low disk or memory and lost backups add more.
- **It checks itself.** After a day it compares the bursts of that day with those of the same day a week before.
  If 99% of clients waited over 20% longer, with no more than 10% more events, it takes a move back
  and doesn't try it again for four weeks. A move that was for disk or memory isn't taken
  back, and a division stays, as two groups can't be joined.
- **It is in the log,** and `--load` lists the changes of the last week with what they did.
- **Off or by hand:** `--balance=off` for the first server; `raisinserve --divide=3 exchange.ray` does
  one at once.
- It needs two days of measurements before its first change, and looks at seven when there are.

**How many cores each machine uses** follows from this. A program that runs keeps up to one core busy, so a machine uses as many as it runs programs, and some for pages.

- **Programs:** a server's share follows the cores that are free for it, as measured, and not
  the number of servers. One with 8 cores runs more programs than one with 2, and one on
  which something else is busy every weekday gives some away.
- **Pages:** the number of processes that answer pages (`--readers`) goes up by one when pages waited
  for each other in bursts and a core and memory were free then, and down by one when one had
  nothing to do. That needs no move, so it can be the same night.
- **More or fewer machines, or bigger ones,** are for you to get. `--load` says it: "b.example has had
  2 cores idle all week", or "all servers are over 60% busy in bursts: one more would give room for 1.3 times".

A server alone with more cores than groups divides its busiest group too, up to one for each core.

## A related key's data

With `--independent-by=order_id --related-by=symbol`, one busy symbol's orders are in many groups, and each of these needs the symbol's prices. Today each group takes every price by
itself: as an event of its own, with its own journal line, sync, backups and answer. That is where the time goes, not in the program:

| Groups, on one server | A price, CPU time | An order, CPU time | Prices a second | Orders a second |
| --- | --- | --- | --- | --- |
| 1 | 1.4 ms | 1.3 ms | 1,090 | 1,030 |
| 2 | 2.5 ms | 1.4 ms | 1,010 | 1,690 |
| 4 | 6.0 ms | 1.9 ms | 560 | 1,690 |
| 8 | 15.3 ms | 2.1 ms | 240 | 1,640 |

(examples/oms, 8 clients on the same 4-core machine, no backups. One run each.) The program itself takes 0.07 ms for a price and 0.09 ms for an order. So a price that every group takes for itself costs 1.3 to 1.9 ms *for each group*,
twenty times what the program needs. Backups do it all again.

### One journal for related events

**An event with only the related key is taken once for the whole cluster.** It goes into a journal of its own, `order.journal.related`, which every server that runs a program has, and is numbered there. Each group on the server is given it from there.

```mermaid
flowchart LR
    p["Price of ACME"] --> r["Related journal<br>event 812"]
    subgraph s["A server"]
        r --> g1["Group 1"]
        r --> g2["Group 2"]
        r --> g3["Group 3"]
    end
    o["Order for ACME"] --> g2
    g2 --> j["Group 2's journal:<br>the order, after 812"]
```

- **The same journal still gives the same state.** What an order sees depends on which price came before it. So each line of a group's journal says the number of the last related event that the group had.
  A replay, and a full backup, takes the related events up to that number first.
- **An order that is sent after a price was answered sees that price,** as now: the price is answered once the leaders of all groups that need it have it. A server that is away leads nothing, so nothing waits for it.
- **It is a group for itself** where backups and leading are concerned: with `--backups=2`, two others have to have it on disk or it isn't answered. The servers beyond these follow it, without a vote.
- **What a price sets off** in a group (a stop order that becomes due) happens in each group, for its own orders, as now. Whether an event is refused is still for each group to say.
- With 8 groups a price would cost about 2.1 ms in place of 15.3 (1.4 once, and 0.07 to 0.1 in each group; worked out, not measured).

This needs no threads, and is most of what sharing gains.

### Groups as threads

Each group is two processes today, one of Go and one of Node, besides those in front. **All that a server has of the groups becomes one process of Go and one of Node, with a thread for each group.**

- **They still run at the same time,** each on a core of its own: each thread has its own WebAssembly instance, heap and garbage collection.
- **What they share:** the compiled program, the related events (handed over in memory), and later [the related rows](#related-rows-in-shared-memory). A request no longer goes from the process in front to the group's, which takes about 0.3 ms of an order now.
- **Memory:** four groups of the OMS, with 5,000 orders each, took 324 MB as threads and 503 MB as processes, and one took about 135 to 155 either way. That was the program alone. A whole group's Node process has about 420 MB today, and what threads would save of that isn't measured.
- **Speed:** the same. A price took 0.07 ms and an order 0.10 in each of four threads, as in four processes.
- **One group's failure** is more often everyone's. An error in the program, or a thread that runs out of its own memory (each has a limit), ends only that thread, and its group starts again or is led elsewhere. A crash of Node or Go ends all groups
  of that server. On a server alone that is so already: if one group ends, all do. In a cluster, others lead them within a second.
- **`--groups-as=processes`** keeps today's way, for a program that has to be kept apart. I would drop it once threads have run well for a while.

### Related rows in shared memory

With the two above, each group still applies each price to its own rows, and keeps them all. Where there is little such data that is nothing. 50,000 prices took about 70 MB in each group.

The threads can't simply use one object. WebAssembly's objects belong to one thread; sharing them is
[a proposal in its first phase](https://github.com/WebAssembly/proposals#phase-1---feature-proposal-cg), and Node has it only as an experiment. Shared memory that holds bytes works everywhere. So:

- **Which rows:** relations that are made only of related events, such as `price` and `halted`. The server finds them already, to show them once on a page.
- **One thread writes them,** the related journal's own. It runs the same program with only those events. The rows are written as bytes, with a table by key.
- **The groups read a row when they look it up** (`[p for p in price if p.symbol == ...]` has an index already), and make an object of it. A loop over all of them makes all, so a relation that a group's definitions go through as a whole stays as it is now.
- **Each group sees the rows as of its own number:** a changed row keeps its older versions until every group has gone past them.
- **A price then costs a group nothing,** unless one of the group's own definitions reacts to prices.

What a lookup costs so isn't measured. It is worth building only where the data is big: `--load` says how much of the groups' time and memory goes to related data, and that decides it.

### `--spread`

`--spread=1,ACME=4` gives each symbol's data to one group only, and that of the busy ACME to four. The numbers are given by hand today, and fixed.

- **The job gives a busy symbol more groups.** If all groups that have ACME are over 60% busy in bursts, and ACME is most of it, the busiest of them is [divided](#dividing-a-group): half of its ACME orders go to a new group, which has the data of ACME alone. The list then says `ACME=5`.
- **It never takes one away,** as two groups can't be joined. That costs little: a group that has nothing to do uses memory only.
- **Without `--spread`** every group has every symbol, so any group takes any symbol's orders, and there is nothing to widen. With one journal for related events that costs 0.07 ms for each price and group. So `--spread` is then
  only for data that is big, or changes much more often than orders come. `--load` says when that is so: "prices are 45% of what each group does: --spread would help".
  It can't be added later, as orders would have to move.
- **Where groups go:** with shared rows, two groups with the same symbols are cheaper on one server than on two. The job counts that when it compares moves.

## Readers

If a group is looked at a lot, it gets readers: they follow its journal, run its program, answer pages, and never lead or vote. The leader doesn't wait for them
([load.md](load.md#slower-servers-for-reading), not built yet). **The job decides how many readers each group has, and puts each on whichever server has the most room.** It never sets a whole server aside for reading.

**What limits reading** is the program. A page's rows and text can be made by any number of
processes (`--readers`), but what a component answers has to come from a program that has the group's state. A
group has one or two of those, the leader's and the full backup's, with a core each, and they run the group's orders too.
If many look at one book, these are full while other cores are idle. Then a reader helps.

**A reader isn't free.** It runs every order of its group, as a full backup does. So it only
helps with what its core has left after that. A server that did nothing but read would spend that
on every group that it holds, while the others have no pages to fill their idle time. Simulated like the tables above, with
servers of four cores ("slow": cores at 40% of the speed), the orders and pages that fit together, against no readers:

| Servers, groups | Symbols | Work for components, against the leaders' for orders | Readers wherever there is room | One server set aside for reading | Two set aside |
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
Setting servers aside was never better than putting readers where there is room, and with few pages it was worse than doing
nothing. Where readers help, it is because of the few busy groups that get them.

**How many, for each group,** once a night, from its bursts:

- A program has room for reading up to 60% busy, less what the group's orders take of it. The number of programs is the
  reading that there is, divided by that, and at least the leader and its full backup.
  For example, orders take 20% and reading takes 1.5 cores: each has 40% for it, so four are needed, and two of them are readers.
- **It adds one** if that gives the group's reading at least 10% more room, and a server has a core and the
  memory for it (about 450 MB for the exchange) in the same minutes. It goes to the one with the most cores idle then.
- **It takes one away** if the rest would stay under 45% without it all week.
- **If orders alone take over half** of a core, a reader has next to nothing left. Then the group is divided instead, if it can be.
- One a night for the whole cluster. It moves nothing else and no order waits for it, so it can be the same night as another change.

**The leader is asked last.** A group with readers has them answer first, then the full backup, and the leader only if none
of them has caught up. So pages delay its orders less, which the table doesn't show.

**A server may still end up with only readers and journal backups,** when its cores are too slow to run a group's orders and stay under 60% in bursts. Nobody has to say so when it joins.

**How many servers to have** is still yours to choose. `--load` says what one more would give, for orders and for
pages apart: "one more server like a.example: no more orders, 1.4 times the pages".

## Dividing a group

```mermaid
flowchart LR
    a["Group 3<br>ACME, BOLT, CORE"] --> b["Group 3<br>ACME"]
    a -- "a full copy, less ACME's rows" --> c["Group 9<br>BOLT, CORE"]
```

1. Group 9 begins as a full backup of group 3, and catches up.
2. At one event, the list of servers says that BOLT and CORE go to group 9. That event is a line in both journals, so that a replay does the same.
3. **At that event each half drops the rows that belong to the other's keys,** and works out again what is computed from all rows, such as totals and the next alarm.
   Nothing is sent because of it: the rows go without the program noticing, as when a new version of the program starts from the saved state.

Then no row is there twice. Memory and totals are right, a page lists each row once, and nothing acts on a row that isn't its own.

### Whose row it is

Raisin notes for each row the key that it belongs to, in every program with an independent key. It is one number for each row.

1. **A row with the key's field** (`order_id`, or its other name) belongs to that value.
2. **Otherwise, one that an event made** belongs to the event's key. That is what an independent key means: what comes of ACME's events is ACME's.
3. **One that was made when time moved** belongs with the row that it came of: the one that it matches, is `from`, or whose [alarm](#an-alarm-for-each-row) it was.
4. **One made only of related events** is in both halves. With `--spread`, only where its symbol is.
5. **If none of these says it,** both halves would act on the row. Then the group isn't divided, and `--load` says which relation it is, and that the key as a field would do.

Rows from before raisin noted this, and that have no such field, are worked out once from the journal, by the backup that becomes the new group.

### Programs that act on time

Without dropping rows, a program with a source `time` couldn't be divided: both halves would have the same open order, and both would cancel it when its time came. With it, it can. I tried that by hand on a small program whose orders expire, by taking rows out of its saved state:

| | What it cancels |
| --- | --- |
| Whole | b at 4, a at 6, c at 32 |
| Two full halves | Both: b at 4, a at 6, c at 32 |
| Rows dropped, the half with a | a at 10 |
| Rows dropped, the half with b and c | b at 4, c at 32 |

Each order is canceled once. That "a at 10" is late shows why what is computed has to be worked out again at that event: `alarm` was still b's, and the next input came at 10. An upgrade that starts from the saved state already works out such values again.

**Everything else about time stays as it is.** Each group has its own alarms, and the time is a line in its journal, so backups and replays act at the same moments. After a failover, alarms that came due meanwhile go off first, in order, each with its own time.

### An alarm for each row

The program above is awkward to write, and slow. It has one `alarm` for everything, the least of all open orders' times, so each order goes through all of them:

| Open orders | An order takes |
| --- | --- |
| 100 | 0.17 ms |
| 1,000 | 0.21 ms |
| 5,000 | 0.70 ms |
| 10,000 | 1.39 ms |

And when time moves, it has to look for the orders that are due, through a function, after which nothing says which order a cancellation came of (rule 3; here rule 1 saves it). So a row could have an alarm of its own:

    an order on new(place) or matching(fill) or due(order):
        id order_id: order.order_id ?? place.order_id
        alarm: place.time + place.ttl if place is not None else order.alarm
        open: not due(order) and ...

- **A field `alarm`** is the time at which this row next wants to wake, or None.
- **`due(order)`** is true for that one row, in an update of its own, at exactly that time. An alarm that has gone off doesn't again until the field changes.
- Raisin keeps the times in order, so an alarm costs the same however many there are, and it is always clear whose it is.
- The one `alarm` for the whole program stays, for what isn't about one row.

This is a change to the language, though a small one, and useful without any cluster. Dividing works without it, by rules 1 to 3.

### What else it needs

- **Which key goes where:** a key's hash says its group as now. A divided group's keys go by one
  more bit of the hash, but for the busy ones, which are named in the list, so that the two
  halves get about the same.
- **Several independent keys** ([load.md](load.md#several-independent-keys)): the list names a busy one with its field,
  `account=ann` and not just `ann`. All keys are divided by the same bit.
- **New ids:** both halves went on from the same last id. Group 3 of 8 gives 3, 11, 19, ...; after
  it is divided, the halves give every second one each.
- **Calls that wait for a reply** go with their row. A reply that comes to the old group is passed on.
- **Rolling back** to a release from before the division: both halves keep that release's saved state from then, and drop the same rows from it.
- **What counts everything** (a lone counter that adds up events, and not rows) can't be divided. Both halves go on from the same number. A program with groups
  has to live with such numbers for each group already.
- **Memory:** a group more takes about 450 MB for the exchange, and less as a thread.

It also ends the need to choose the number of groups for the future: a cluster could begin with a
group for each core, and get more when it needs them.

## Decisions

Josh decided these:

1. It is on for every cluster, whether it has several groups or one, and changes one thing a night without asking.
2. `--backups=N`: none, one with manual failover, or two and more with automatic.
3. The job gives up full backups by itself, if the cluster would be much slower with them.
4. Groups run as threads, to share a related key's data.
5. A program with a source `time` can be divided like any other.
6. There is no option that limits a server's cores.

These are guesses that nobody has confirmed:

7. It goes by the busiest 1% of the minutes and not by the whole week's average, and a burst that came on one day only moves nothing.
8. Latency and throughput have one goal, a less busy busiest group, and not a setting for
   which matters more.
9. "Much slower" is: over 60% busy in bursts, and room for 1.25 times the orders without the full backup. When memory is critical, it goes at once.
10. With one backup, a leader whose backup is away goes on alone, instead of refusing events.
11. `--backups=2` is the default, and two servers then have one backup each, where today they have none.
12. Low disk or memory is acted on at once, also by day, though the copying costs some speed then.
13. Files that a group leaves behind are deleted when it is complete elsewhere. Today they stay.
14. The levels for "low" and "critical" are guesses, and are the same for all.
15. The number of readers is decided for each group, and they go where there is room. No server is set aside for reading.
16. A lost server's backups are replaced after five minutes, without asking. Sooner would copy whole journals because of a restart,
    and later leaves the groups longer without a spare.
17. Related events get one journal for the cluster first, then threads, and shared rows only if measurements ask for them.
18. A row can have an alarm of its own: `alarm` and `due(order)`.

## Steps

Sizes are guesses.

1. **Refusing in time** (built): the critical level for the disk, for a server alone and in a cluster.
2. **Measuring,** and `--load`, which also says what the job would do and what is low. Medium.
3. **`--backups=N` and `--failover`,** with the docs above. Medium. `--backups=0` alone is small. The tests kill, cut off and bring back servers at each point, with one backup and with two.
4. **Replacing lost backups,** and giving them to a server that joins. Medium. It needs no measurements: until there are any, they go
   to the server with the fewest.
5. **One journal for related events.** Medium to large. For a program with a related key this gains the most, and it needs nothing before it.
6. **Groups as threads.** Large: the servers' processes are built around one group each.
7. **The job,** first for low disk and memory, then with moves by load (a server's cores count from when it joins), full backups that fall behind or are given up, and the processes for pages. Medium.
8. **Whose row it is, and `--divide=K`** by hand, with the tests that a joining server has: under load, and with
   servers killed at each point, for a program with `time` too. Large. Then the job does it, and widens `--spread`.
9. **An alarm for each row.** Medium. It can come at any time.
10. **Readers,** once a group can have them ([load.md](load.md#slower-servers-for-reading)): first by hand, then by the job. Large, with [#224](https://github.com/raisinlang/raisin/issues/224).
11. **Related rows in shared memory,** if step 2 shows that it is worth it. Large.

Steps 2 to 5 are useful by themselves, and step 2 shows on a real load whether the later ones are worth it.
