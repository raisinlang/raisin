# Running a Raisin program

The shortest way to install, start, upgrade, roll back and back up a server.
Every **Details** link goes to the same step in
[OPERATIONS_DETAILS.md](OPERATIONS_DETAILS.md), which has the other options, and
what happens when you run the command.

The commands run `order.ray`, the example in [examples/order](examples/order).
For your own program, put its name in place of `order`.

**One server or a cluster?** A cluster goes on when one of its machines fails. It can share the load too, if the events can be split by a field, such as an order's symbol.

## 1. The first time

### Install

On each server, install Zig, which builds Raisin's server (Linux or macOS, on x86-64 or ARM; it needs `git`, `curl` and `python3`):

    python3 -m venv ~/zig && ~/zig/bin/pip install ziglang==0.17.1
    export ZIG="$HOME/zig/bin/python -m ziglang"

Then get Raisin and build it, which takes a minute or two:

    git clone https://github.com/raisinlang/raisin ~/raisin
    ~/raisin/host/zig/build.sh
    export PATH="$PATH:$HOME/raisin/bin"

Add the `export` lines to `~/.profile` to keep them.

[Details: installing](OPERATIONS_DETAILS.md#installing)

### Start it: one server

    cp -r ~/raisin/examples/order ~/order
    cd ~/order
    raisin serve order.ray

Open <http://localhost:8080/>. The first start takes about half a minute, later
ones a few seconds.

Its data is kept in `order.journal`, beside the program, and is there again after a restart.

[Details: starting one server](OPERATIONS_DETAILS.md#starting-one-server)

### Start it: a cluster

**On the first server**, give this server's own address, which the others can reach:

    cp -r ~/raisin/examples/order ~/order
    cd ~/order
    raisin serve --join=10.0.0.1:7000 order.ray

The server makes a file `raisin-cluster` beside the program. Go on once it has printed its address, `http://...`.

**On each other server**, copy that file and the program, then start it:

    cp -r ~/raisin/examples/order ~/order
    cd ~/order
    scp 10.0.0.1:order/raisin-cluster .
    raisin serve order.ray

From now on, the first server is started with `raisin serve order.ray` too.

**See who is there**, from any of them:

    raisin serve --servers order.ray

- With three servers or more, the others go on by themselves when one fails. With two, [you have them do so](#a-server-has-failed).
- The server that leads has two backups. `--backups=1`, `0` or more changes that. [Details](OPERATIONS_DETAILS.md#starting-a-cluster)
- To have the servers share the work, give the field to split by on the first one: `raisin serve --independent-by=symbol --join=10.0.0.1:7000 order.ray`. [Details](OPERATIONS_DETAILS.md#sharing-the-work)
- `raisin-cluster` holds the cluster's secret. Keep it out of git.
- To make a server that you have the first of a cluster, stop it, and start it with `--join=10.0.0.1:7000` added.

[Details: starting a cluster](OPERATIONS_DETAILS.md#starting-a-cluster)

### Let others reach it

By default only the machine itself can open the pages. Add `--addr=:8080` to
the start command to let others in. There is no HTTPS: put a proxy such as Caddy or
nginx in front of a public site.

[Details: addresses, HTTPS and gRPC](OPERATIONS_DETAILS.md#addresses-https-and-grpc)

## 2. Start, stop, restart

### In a terminal

Start it with the same command as the first time, and stop it with Ctrl-C.
Nothing that was answered is lost, even if the machine loses power.

If you change the program in between, the next start is an [upgrade](#3-upgrade): it goes on with the data
that is there, or says why it can't.

### During development

`--mode` says how much a changed program has to respect the data that is there.

| | Use it | What happens to your data |
| --- | --- | --- |
| `raisin serve --mode=play order.ray` | while you try things out, and any change should run | It isn't touched. The program runs on a copy, and works out all events again after each change |
| `raisin serve order.ray` | while you make changes that you mean to release | The changed program goes on from it. A change that can't is refused, with the reason and the line |
| `raisin serve --mode=safe order.ray` | for a release that nobody should notice until they use what is new | As above, but a change that treats an old event in another way is refused too |

- With `--mode=play`, what you enter goes to the copy, `order.journal.play`. For a new copy of the
  real data, add `--fresh`.
- To check a change without starting anything: `~/raisin/bin/raisin check --forms=. --mode=safe order.ray`,
  or `--mode=releasable`.
- To keep nothing at all, use `--journal=none`. To begin again without data, stop the server and delete
  `order.journal*` and `order.release`.

[Details: modes](OPERATIONS_DETAILS.md#modes)

### As a service

On Linux, this has it start with the machine, and again if it fails. Run it once,
in the program's directory:

    sudo tee /etc/systemd/system/order.service <<END
    [Unit]
    After=network-online.target
    Wants=network-online.target

    [Service]
    User=$USER
    WorkingDirectory=$PWD
    Environment="PATH=$PATH"
    ExecStart=$HOME/raisin/bin/raisin serve order.ray
    Restart=on-failure
    KillMode=mixed

    [Install]
    WantedBy=multi-user.target
    END
    sudo systemctl enable --now order

In a cluster, start each server by hand once first, as above. Then:

    sudo systemctl start order
    sudo systemctl stop order
    sudo systemctl restart order
    journalctl -u order -f          # its log

**In a cluster,** restart one server at a time. Before the next, wait
until `raisin serve --servers order.ray` shows no `away` or `on the way`. Clients of the other servers notice
nothing.

[Details: starting, stopping and restarting](OPERATIONS_DETAILS.md#starting-stopping-and-restarting)

### Remove a server from a cluster

A stopped server keeps its place. To take one out for good, run this on any server:

    raisin serve --remove=10.0.0.3:7000 order.ray

[Details: removing or replacing a server](OPERATIONS_DETAILS.md#removing-or-replacing-a-server)

## 3. Upgrade

**Your program.** Put the new version in place of the old one, on every server if there
are several. Then, in that directory on any one of them, while they run:

    raisin serve --upgrade order.ray

The server goes on with the new version and its data, after a pause of about a
second. If the new version can't take over, the command says why, and the old one stays.
To only find out, use `--upgrade=check`.

[Details: upgrading the program](OPERATIONS_DETAILS.md#upgrading-the-program)

**Raisin itself.** On each server, one at a time:

    cd ~/raisin && git pull && host/zig/build.sh
    sudo systemctl restart order

[Details: upgrading Raisin](OPERATIONS_DETAILS.md#upgrading-raisin)

## 4. Roll back

To go back to the version before the last upgrade, while the server runs. You don't put the
old files back first: Raisin kept the old version when you upgraded, and runs that.

1. On any one server, in the program's directory:

       raisin serve --rollback order.ray

   The old version takes over, and is given the events that came since the upgrade. If it
   can't take one of them, the command says so and changes nothing. To only find out, use
   `--rollback=check`.
2. Then put the old version's files back, pages included, on every server, for example with
   `git checkout` of the commit you had. Until you do, a restart still runs the old version,
   and says so. To fix the new version instead, leave its files, change them and give
   `--upgrade`.

[Details: rolling back](OPERATIONS_DETAILS.md#rolling-back)

## 5. Back up and restore

### One server

    raisin serve --backup=/backups/order order.ray

Run it as often as you like, while the server runs: each run adds only what is new. For
every ten minutes, run `crontab -e` and add a line:

    */10 * * * * cd ~/order && PATH=/usr/local/bin:$PATH ~/raisin/bin/raisin serve --backup=/backups/order order.ray

`/backups` should be on another disk or machine.

To restore, in a directory with the program but no journal:

    raisin serve --restore=/backups/order order.ray

Then start the server as usual. To go back to a moment before something went wrong,
add `--until="2026-12-24 14:05"` before the program.

[Details: backing up and restoring one server](OPERATIONS_DETAILS.md#backing-up-and-restoring-one-server)

### A cluster

Several servers already keep each event on several machines, but that doesn't help
against a mistake, or losing them all.

So back it up as [one server](#one-server), on any server that has a copy of the data.

Restoring takes a few more steps:
[Details: backing up and restoring a cluster](OPERATIONS_DETAILS.md#backing-up-and-restoring-a-cluster)

## When something is wrong

### A server has failed

On any other server, `raisin serve --servers order.ray` shows which one is `away`, and which one `leads`, or which groups nobody does.

- **Another leads already:** start or [replace](OPERATIONS_DETAILS.md#removing-or-replacing-a-server) the server when you can. With three servers, a second failure would stop the cluster. With four or more, another takes its place after five minutes. [Details](OPERATIONS_DETAILS.md#a-server-that-stays-away)
- **None leads** (with two servers, with `--backups=1`, or if several servers failed):

  1. If the server can be started again within the time that you can wait, do that, and stop here. Nothing is lost.
  2. Otherwise, **make sure that it is off, and stays off:** pull its plug, or stop the virtual machine. It might
     still be running, and take events that nobody else sees.
  3. `raisin serve --failover order.ray`. If it says that the server may have answered what the others don't have, decide whether you can wait for the server
     after all. If not, add `--accept-loss`.
  4. Check with `raisin serve --servers order.ray` that one leads, and that your clients get through. If they name the
     failed server, point them to another one.
  5. Start the old server again when you can, or a new one as in [Start it: a cluster](#start-it-a-cluster). Until then there may be no backup. It becomes one by itself.

Before you turn off a server on purpose, stop it as usual: it hands over first, and nobody notices.

[Details: failing over by hand](OPERATIONS_DETAILS.md#failing-over-by-hand)

### It is slow

    raisin serve --load order.ray

This says how busy the server was in the last week, or each server of a cluster, how long clients waited, and whether memory or the disk is low.
If a group is near 100% `in bursts`, clients wait for it: [what helps](OPERATIONS_DETAILS.md#is-it-keeping-up).

### Messages

| What you see | What to do |
| --- | --- |
| `address already in use` | Another server runs there. Stop it, or use `--addr=:8081` for another program |
| `another server runs with this journal` | This program is running already, maybe as a service. Stop that one first, or try things out beside it with `--mode=play --addr=localhost:8081` |
| `The program can't take the place of release 2` | Your change can't go on from the data. The lines above say why. Change it, or [use another mode](#during-development) |
| `not serving: the program has type errors` | The program doesn't fit itself, or its pages. The lines above say where. Nothing was changed |
| `Not upgraded: the server goes on as before` | The reason is just above it. [What an upgrade refuses](OPERATIONS_DETAILS.md#upgrading-the-program) |
| `isn't the same on 10.0.0.2:7000` | Copy the new version, pages included, to that server, and upgrade again |
| `this is release 2, which was rolled back` | Change the program, or give `--release` too |
| `running release 3: release 2 was rolled back` | Fine: the old version runs, though the files are the new one's. Put the old files back |
| `the copies run release 3, not the program given` | This server has other files than the cluster runs. Put the right ones there, or give `--upgrade` |
| `waiting for one of 10.0.0.1:7000`, or `waiting for the servers that have group 1` | The other servers aren't ready yet, or can't be reached at port 7000. It goes on by itself; if a group's servers don't come within a minute, it ends: start it again |
| `has no secret, or isn't there` | Copy `raisin-cluster` from the first server |
| `this server was at 10.0.0.1:7000, and is now at ...` | Its address changed, or its files are another server's. [Details](OPERATIONS_DETAILS.md#removing-or-replacing-a-server) |
| `--servers` shows `away` | That server is down, or can't be reached at port 7000. [A server has failed](#a-server-has-failed) |
| `--servers` shows `backs up: on the way` | That server is catching up: wait |
| Pages answer 503, gRPC `UNAVAILABLE` | Too few servers are there. [A server has failed](#a-server-has-failed) |
| `the disk is nearly full`: events are refused, though pages still answer | Make room: the server takes events again by itself. Nothing that was answered is lost |
| A server lost its disk | One server: restore the backup. A cluster: start it again as a new server, and it gets its data from the others. [Details](OPERATIONS_DETAILS.md#removing-or-replacing-a-server) |
