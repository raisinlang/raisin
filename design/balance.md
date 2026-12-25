# Keeping the load even

**Status: proposed.** It is for a program that is split into groups ([load.md](load.md)), on one
server or several.

Each server notes how its groups do, hour by hour, for the last seven days. Once a night,
in the quietest hour of the week, one server looks at that and changes one thing if it
helps. There is nothing to configure and nothing else to run.

    $ raisinserve --load exchange.ray
    last 7 days, busiest hour Tuesday 9:00   3 servers, 8 groups
    group  orders/s  busy  half within  99% within  busiest keys       led by
    3           182   81%       4.1 ms       38 ms  ACME 44%, BOLT 9%  a.example:7000
    1            96   43%       3.2 ms       11 ms  CORE 12%           b.example:7000
    ...
    all         610         3.4 ms       21 ms     room for 1.2 times the orders
    next change: divide group 3 (tonight, 3:00): room for 1.9 times

(Invented numbers, to show the form.)

## What limits a split program

A group takes one event after another, so it can use one core. That sets both numbers:

- **Throughput:** all groups together can take more until the busiest one, or the
  busiest server, has no time left.
- **Latency:** an event waits for those before it. At 50% busy the wait is short, and near
  100% it grows without limit.

So the job has one goal: make the busiest group, and then the busiest server, less busy.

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

Swapping only who leads gives nothing, as a full backup of the exchange works 96% as
much as the leader. Who only keeps the journal (a tenth of the work) is what counts. (Each figure is what a simple
search found, so 1.66 beside 1.78 only means that it stopped early.) It took 4 to 8 changes on the
unlike servers, so a server's cores should count when it joins, and not only at night.

## Measuring

| What, for each group and hour | Where it is noted | Why |
| --- | --- | --- |
| Events | The process of the group | Throughput |
| Busy: the part of the time in which it works on an event | The process of the group | How near its limit it is |
| The busiest minute's share of both | The process of the group | An hour's average hides a rush |
| How long clients waited, as counts in about 40 steps from 0.1 ms to 100 s | The server that the request came to | Latency as a client has it, the way between servers included |
| The 32 busiest keys, and about how many events each had | The process of the group | What to divide |

- And for each server: how many cores it may use, how much of them its own programs and its pages
  took, how much everything else on the machine took, and its free memory.
- **It is light.** An event adds one to a few counters in memory. Once an hour each server writes
  one line for each group to `JOURNAL.load`, about 1 KB. Lines older than seven days
  are dropped, so the file stays near 1 MB with 8 groups. It isn't part of the state, and no
  event waits for it.
- **`--load`** asks each server for its lines, as `--servers` does, and adds them up.
  Counts can be added, and percentiles can't, which is why the counts are kept.
- If a server is lost, so are its measurements. The rest is enough to go on.

## Rearranging

The server that keeps the list of servers does it (a server alone does it for itself), once
a day, in the hour with the fewest events of the week. It works from the ten busiest
hours, since the others have room anyway.

1. **Divide** the busiest group, if it was over 60% busy in those hours, has more than one busy key,
   and there is memory for one more.
2. Otherwise **change who does what for one group,** if that makes the busiest server at least 10% less
   busy, compared with the cores that it has. It takes the cheapest change that does:
   - A backup and a keeper of the group swap. Both have the journal already, so only a program has
     to start and catch up.
   - A copy moves to a server that has none of the group. That is what servers do already when
     one joins; only the choice becomes one by load instead of by number.
3. Otherwise nothing.

- **One change a night.** Then the next day shows what that one did.
- **It checks itself.** After a day it compares the same hours with those of the week before.
  If 99% of clients waited over 20% longer, with no more than 10% more events, it takes a move back
  and doesn't try it again for four weeks. A division stays, as two groups can't be joined.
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
  for each other in the busiest hours and a core was free then, and down by one when one had
  nothing to do. That needs no move, so it can be the same night.
- **A limit:** `--cores=N` has a server use no more than N, for a machine that is shared.
- **More or fewer machines, or bigger ones,** are for you to get. `--load` says it: "b.example has had
  2 cores idle all week", or "all servers are over 60% busy: one more would give room for 1.3 times".

One group can't use more than about one core, so with fewer programs than cores the rest stay idle
until a group is divided. A server alone with more cores than groups therefore divides
its busiest group too, up to one for each core.

## Who backs up what

- **Which server** has the full backup and which only the keeper's copy is chosen by load, as above. The rule stays that
  a group's three copies are on three servers, so any one can fail.
- **After a failure** the backup leads, so its work stays the same. But its server then also takes
  the clients' requests of that group. The job doesn't plan for that.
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

1. Dividing is part of it, although only rearranging was asked for, as between servers of one kind moves alone gain almost nothing.
2. Only you can give up the full backups, with `--backups=journal`, as it makes failures last longer.
3. It is on by default for split programs, and changes one thing a night without asking.
4. It goes by the busiest hours and not by the whole week's average.
5. Latency and throughput have one goal, a less busy busiest group, and not a setting for
   which matters more.

## Steps

1. **Measuring,** and `--load`, which also says what the job would do.
2. **Shares by cores:** a server that joins gets as many programs as fit its cores, from the start, and `--cores=N`.
   It needs no measurements.
3. **The job,** with backups and moves by load, and the processes for pages.
4. **`--divide=K`** by hand, with the tests that a joining server has: under load, and with
   servers killed at each point. Then the job does it too.
5. **`--backups=journal`.**

The first is useful by itself, and shows on a real load whether the others are worth it.
