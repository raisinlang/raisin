#!/bin/bash
# Backups (journal/backup.ray; EXTENSIONS.md, "Backup and restore"): host/run.mjs
# --backup, --restore and --backup=check, beside a program that runs
# (tests/backup_serve.sh: beside a server).
cd "$(dirname "$0")/.."
run=$PWD/host/run.mjs
d=out/backup
rm -rf $d; mkdir -p $d
cd $d || exit 1
fail=0
bad() { echo "backup: $*"; fail=1; }
is() { [ "$2" = "$3" ] || bad "$1: got \"$2\", want \"$3\""; }
has() { grep -qF -- "$2" out.txt || { bad "$1: no \"$2\""; sed 's/^/    /' out.txt; }; }
cat > p1.ray <<'P'
an order:
    id id: ask.id
    qty: ask.qty

a Pay_call:
    id id: order.id
    amount: order.qty

total : (total ?? 0) + order.qty
P
sed 's/^    qty: ask.qty$/    qty: ask.qty + 1/' p1.ray > p2.ray
start() { p=$1; shift; cp $p.ray p.ray; node "$run" --journal=j --releases --replay --savestate=0 --publishes=Pay_call "$@" p.ray; }
# ... until its state is saved
saving() { rm -f j.state; (cat; for _ in $(seq 600); do [ -s j.state ] && break; sleep 0.1; done) | start "$@"; }
ask() { echo "ask : struct(id = $1, qty = $2)"; }
total() { (cp $2.ray p.ray; node "$run" --journal=$1 --releases --replay --changes p.ray < /dev/null 2> /dev/null | sed -n 's/^%total = //p' | tail -1); }
backup() { node "$run" --journal=j --backup=b > out.txt 2>&1; }
restore() { rm -rf r; mkdir r; node "$run" --journal=r/j --restore=b "$@" > out.txt 2>&1; }
check() { node "$run" --backup=check:b > out.txt 2>&1; }
lines() { wc -l < "$1" | tr -d ' '; }
second() { date +'%Y-%m-%d %H:%M:%S'; }

# ---- beside a program that runs
backup && bad "a journal that isn't there is backed up"
has "no journal" "there is no journal j"
cp p1.ray p.ray; node "$run" --compile p.ray # (and the compiler, if need be)
mkfifo in
start p1 < in > log &
exec 3> in
said() { local i; for i in $(seq 1200); do [ "$(lines log)" -ge "$1" ] && return; sleep 0.05; done; bad "the program didn't answer"; }
echo key > j.secret
ask 1 1 >&3; ask 2 2 >&3; echo .echo >&3; said 1
backup || bad "a running program's journal isn't backed up: $(cat out.txt)"
has "the first" "of new events, 2 in all"
has "the first" "leaves out j.secret"
sleep 1.1
T1=$(second)
sleep 1
for i in 3 4 5 6 7 8 9 10; do ask $i $i >&3; echo .echo >&3; said $((i - 1)); backup || bad "backup $i: $(cat out.txt)"; done
has "the last" "10 in all"
[ "$(ls b/data | wc -l)" -le 20 ] || bad "many backups leave many files: $(ls b/data | wc -l)"
backup; has "nothing new" "no new events, 10 in all"
grep -rl key b > /dev/null 2>&1 && ls b/data | grep -q "$(sha256sum < j.secret | cut -c1-64)" && bad "the key is in the backup"
exec 3>&-
wait
saving p1 < /dev/null > /dev/null
printf 'ask : struct(id = 11' >> j # (as when it is being written)
backup; has "a line cut short" "no new events, 10 in all"
restore || bad "restoring: $(cat out.txt)"
has "restoring" "10 events"
has "restoring" "ask : struct(id = 10, qty = 10)"
is "the restored journal's lines" "$(lines r/j)" 10
[ -e r/j.secret ] && bad "the key is restored"
cmp r/j.times j.times
is "restored" "$(total r/j p1)" 55
node "$run" --journal=r/j --restore=b > out.txt 2>&1 && bad "a journal is overwritten"
has "a journal that is there" "restoring overwrites nothing"
rm r/j; node "$run" --journal=r/j --restore=b > out.txt 2>&1 && bad "what is beside a journal is overwritten"

# ---- up to an event, and a time
restore --until=4 || bad "until an event: $(cat out.txt)"
has "until an event" "the first 4 of 10 events"
has "until an event" "The first left out:"
[ -e r/j.state ] && bad "a state from later is restored"
is "until an event" "$(total r/j p1)" 10
restore --until="$T1" || bad "until a time: $(cat out.txt)"
is "until a time" "$(lines r/j)" 2
restore --until=11 && bad "until an event that isn't there"
has "until an event that isn't there" "the backup has only 10 events"
restore --until="2001-01-01 00:00" && bad "until before the first event"
has "until before the first event" "the first event in the backup came at"
[ -e r/j ] && bad "something is restored despite an error"
for t in yesterday "2026-02-31 10:00" "2026-12-24" 0; do restore --until="$t" && bad "--until=$t is taken"; has "--until=$t" "want a time"; done
restore --until="2999-01-01 00:00"; has "until after the backup" "before the time you gave"

# ---- is a backup whole?
check || bad "a good backup: $(cat out.txt)"
has "a good backup" "is whole"
has "a good backup" "came to its saved state again, from "
f=$(ls b/data/* | head -1); cp "$f" kept; printf x | dd of="$f" bs=1 seek=12 conv=notrunc 2> /dev/null
check && bad "a damaged backup is found whole"
has "a damaged backup" "the backup is damaged"
mv kept "$f"
# (a state other than what the events give)
cp -r b b.good; cp -r j.state j.state.good
node - <<'N'
const fs = require("fs"), { createHash } = require("crypto");
const data = fs.readFileSync("j.state"), nl = data.indexOf(10);
const head = JSON.parse(data.subarray("raisin state 2 ".length, nl)), text = data.subarray(nl + 1);
text[text.length - 3]--; // (the total, which comes last: compiler/ext/pack.ray)
head.state = createHash("sha256").update(text).digest("hex");
fs.writeFileSync("j.state", Buffer.concat([Buffer.from("raisin state 2 " + JSON.stringify(head) + "\n"), text]));
N
backup; check && bad "another state than the events give isn't noticed"
has "another state" "came to ANOTHER state"
rm -rf b; mv b.good b; mv j.state.good j.state

# ---- releases, and what was sent
{ echo '.sent {"Pay_call": ["struct(id = 10, amount = 10)"]}'; } | start p1 > /dev/null
{ ask 11 11; echo '.sent {"Pay_call": ["struct(id = 11, amount = 12)"]}'; ask 12 12; } | start p2 > /dev/null
is "the second release" "$(cat j.releases/current)" 2
backup || bad "after a release: $(cat out.txt)"
restore; is "the releases" "$(cat r/j.releases/current)" 2
rm -rf x y; cp -r j.releases x; cp -r r/j.releases y; rm -f x/running y/running; find x y -name site | xargs rm -rf; find x -type d -empty -delete; find y -type d -empty -delete
diff -r x y || bad "the releases aren't as they were"
check || bad "two releases: $(cat out.txt)"
restore --until=11
is "what was sent by then" "$(lines r/j.releases/2/sent)" 1
restore --until=9
has "before the second release" "Release 1 of the program had begun by then"
is "before the second release" "$(cat r/j.releases/current)" 1
[ -e r/j.releases/2 ] || [ -e r/j.releases/1/state ] && bad "before the second release: it is there"
is "before the second release" "$(total r/j p1)" 45
restore --until=9; is "... with the second program" "$(total r/j p2)" 54

# ---- calls to other servers: one whose reply is left out had none
size=$(head -5 j | wc -c)
printf '%s\n' '{"release":"1 x"}' "{\"known\":\"a\",\"at\":$size}" "{\"known\":\"b\",\"at\":$((size + 1))}" '{"call":"P","id":1}' "{\"done\":\"c\",\"at\":$((size + 1))}" > j.calls
backup; restore --until=5
is "calls" "$(tr '\n' ' ' < r/j.calls)" "{\"release\":\"1 x\"} {\"known\":\"a\",\"at\":$size} {\"call\":\"P\",\"id\":1} "
rm j.calls

# ---- a rollback: the events before it can still be gone back to, also those
# since the last backup
sleep 1.1
{ ask 13 13; } | start p2 > /dev/null
sleep 1.1
T2=$(second)
node "$run" --journal=j --rollback=check > out.txt 2>&1 # (it has something else to say of Pay_call 11)
node "$run" --journal=j "--rollback=accept:$(sed -n 's/.*(list \(.*\)).*/\1/p' out.txt)" > out.txt 2>&1 || bad "rolling back: $(cat out.txt)"
sleep 1.1
T3=$(second)
sleep 1.1
ask 14 100 | saving p2 > /dev/null 2>&1
backup || bad "after a rollback: $(cat out.txt)"
grep -q "not all events" out.txt && bad "the events before the rollback weren't found"
restore; is "after a rollback" "$(total r/j p2)" 191
restore --until="$T3"; is "between the rollback and the next event" "$(total r/j p2)" 91
restore --until="$T2"
has "before the rollback" "before its program was rolled back"
is "before the rollback" "$(cat r/j.releases/current) $(lines r/j)" "2 13"
is "before the rollback" "$(total r/j p2)" 104
restore --until="$T1"; is "long before the rollback" "$(lines r/j)" 2
check || bad "after a rollback: $(cat out.txt)"
has "after a rollback" "came to its saved state again"

# ---- another journal, another directory, and two at once
mkdir other; ask 5 5 > other/j
node "$run" --journal=other/j --backup=b > out.txt 2>&1 && bad "a backup of another journal is added to"
has "another journal" "is a backup of another journal"
node "$run" --journal=j --backup=. > out.txt 2>&1 && bad "a directory with files is taken for a backup"
has "another directory" "but isn't a backup"
echo "$(hostname) $$ $(cut -d' ' -f22 /proc/$$/stat 2> /dev/null)" > b/lock
backup && bad "two backups at once"
has "two at once" "another backup to it is being made"
echo "$(hostname) 999999999 1" > b/lock
backup || bad "after one that was killed: $(cat out.txt)"
[ -e b/lock ] && bad "the lock stays"

# ---- a release that goes on from the state of the one before it: the events
# before it are elsewhere, and still in the backup
rm -rf b j j.*
{ ask 1 1; ask 2 2; } | start p1 > /dev/null
backup || bad "before an upgrade: $(cat out.txt)"
sleep 1.1 # (--until leaves out the events of that second)
T1=$(second)
sleep 1.1
ask 3 3 | start p1 > /dev/null # (not in a backup of its own)
sleep 1.1
T2=$(second)
sleep 1.1
sed 's/^    qty: ask.qty$/&\n    twice: order.qty * 2/' p1.ray > p4.ray
upgraded() { cp p4.ray p.ray; node "$run" --journal=j --releases --publishes=Pay_call "$@" p.ray; }
ask 4 4 | upgraded > out.txt 2>&1; has "an upgrade" "release 1"
ls -d j.releases/events-1-* > /dev/null || bad "the events before the upgrade are gone"
is "the journal goes on empty" "$(lines j)" 1
backup || bad "after an upgrade: $(cat out.txt)"
has "after an upgrade" "1 in all"
grep -q "not all events" out.txt && bad "the events before the upgrade weren't found"
restore; is "after an upgrade" "$(total r/j p4) $(cat r/j.releases/current)" "10 2"
check || bad "after an upgrade: $(cat out.txt)"
restore --until=3; has "until an event before the upgrade" "for one before that, give a time"
restore --until="$T2"; is "before the upgrade" "$(total r/j p1) $(cat r/j.releases/current)" "6 1"
restore --until="$T1"; is "long before the upgrade" "$(total r/j p1)" 3
node "$run" --journal=j --rollback=check > out.txt 2>&1
node "$run" --journal=j --rollback > out.txt 2>&1 || bad "rolling back an upgrade: $(cat out.txt)"
backup || bad "after rolling back an upgrade: $(cat out.txt)"
restore; is "after rolling back an upgrade" "$(total r/j p1)" 10

# ---- a journal with snapshots, and one of a program in shards
rm -rf b j j.*
(ask 1 1; ask 2 2; echo .snapshot; ask 3 3) | start p1 > /dev/null 2>&1
backup; (ask 4 4; echo .snapshot; ask 5 5) | start p1 > /dev/null 2>&1
backup || bad "after a snapshot: $(cat out.txt)"
restore; is "after a snapshot" "$(total r/j p1) $(lines r/j)" "15 1"
check || bad "a journal with a snapshot: $(cat out.txt)"
rm -rf b j j.*
sed '/^total/d' p1.ray > p3.ray
for i in $(seq 1 30); do ask $i $i; done | saving p3 --shards=3 > /dev/null 2>&1
backup; check || bad "in shards: $(cat out.txt)"
has "in shards" "came to its saved state again"

[ $fail = 0 ] && echo "backup: ok"
exit $fail
