#!/bin/bash
# Rolling back a program that runs partitioned (--shards: host/shards.mjs,
# host/apart.mjs), as tests/rollback.sh does one that doesn't: each copy
# goes on from its own state, and what was sent goes to the shard whose
# it is; to and from a run with other shards, or as one.
cd "$(dirname "$0")/.."
run=$PWD/host/run.mjs
d=out/rollback_shards
rm -rf $d; mkdir -p $d
cd $d || exit 1
fail=0
bad() { echo "rollback_shards: $*"; fail=1; }
# (order and Pay_call are in the shards; time, the alarm, what reads
# transaction and the file are copy 0's)
cat > old.ray <<'P'
FEE = int((read_file("fee") ?? "0").strip())

time : 0
ticks on from(time): (ticks ?? 0) + 1 if time >= ((ticks ?? 0) + 1) * 1000 else None
alarm : ((ticks ?? 0) + 1) * 1000

def report(text):
    write_file("report.txt", text)
    return text

an order:
    id id: ask.id
    qty: ask.qty
    fee: ask.qty * FEE

a Pay_call:
    id id: order.id
    amount: order.fee

a fill_count:
    id order_id: fill.order_id
    n: (fill_count.n ?? 0) + 1
    qty: fill.qty

limit : 5
events on from(transaction): (events ?? 0) + 1
bad on from(transaction): (bad ?? 0) + (1 if transaction.errors else 0)
said : report("%d events, %d bad, %d ticks, limit %d\n" % (events ?? 0, bad ?? 0, ticks ?? 0, limit))
P
sed -e 's/^    fee: .*/    fee: ask.qty * FEE + (1 if ask.qty >= 100 else 0)/' \
    -e 's/^    qty: ask.qty$/    qty: ask.qty ?? 1/' \
    -e 's/ask.qty \* /(ask.qty ?? 1) * /; s/ask.qty >= 100/(ask.qty ?? 1) >= 100/' \
    -e 's/^    return text/    write_file("new.txt", text)\n    return text/' old.ray > new.ray
echo 10 > fee
S=--shards=3
start() { p=$1; shift; cp $p.ray p.ray; node "$run" --journal=j --releases --replay $S --publishes=Pay_call "$@" p.ray; }
back() { node "$run" --journal=j "--rollback$1" 2>&1; }
ask() { echo "time : $3; ask : struct(${1:+id = $1}${2:+${1:+, }qty = $2})"; }
sent() { echo ".sent {\"Pay_call\": [\"struct(id = $1, amount = $2)\"]}"; }
has() { grep -qF -- "$1" out.txt || { bad "$2: no \"$1\""; sed 's/^/    /' out.txt; }; }
hasnt() { grep -qF -- "$1" out.txt && { bad "$2: \"$1\""; sed 's/^/    /' out.txt; }; }
sums() { find j* report.txt new.txt -type f ! -name running | sort | xargs sha256sum; }
# (the last value of each variable of a change feed, its members sorted)
state() { sed -n 's/^%\([a-z_A-Z]*\) = /\1 /p' | awk '{v[$1] = $0} END {for (k in v) print v[k]}' | node -e '
  for (const l of require("fs").readFileSync(0, "utf8").trim().split("\n").sort()) {
    const [, name, text] = /^(\S+) (.*)$/.exec(l);
    console.log(name, text.startsWith("[") ? text.slice(1, -1).split(/, (?=struct)/).sort().join(" ") : text);
  }'; }

before() { ask "" 2 100; sent 1 20; ask "" 3 200; sent 2 30; echo 'fill : struct(order_id = 1, qty = 1)'; echo 'fill : struct(order_id = 2, qty = 1)'; }
after() {
  ask 3 4 1100; sent 3 40            # (an alarm, at 1000)
  echo 'ask : struct(id = 4, qty = "x"); time : 1200'  # refused
  echo .snapshot
  echo 'limit : 7'
  ask 5 5 1300; sent 5 50
  echo 'fill : struct(order_id = 2, qty = 3)'
  echo 'fill : struct(order_id = 9, qty = 9)'
  echo 'fill : struct(qty = 9)'       # the router refuses it
}
before | start old > /dev/null 2>&1
grep -q '"shards"' j.releases/1/release.json || bad "the release isn't recorded with its shards"
after | start new > err.txt 2>&1
[ "$(cat report.txt)" = "$(cat new.txt)" ] || bad "the new release's files"
[ -f j.releases/2/start ] && bad "a snapshot at the start"
ls j.1 > /dev/null || bad "the segment with the release's events is gone"
sums > sums
back =check > out.txt || bad "the check fails"
has "7 events since then" check
has "5 apply" check
has "2 refused, and stay so" check
has "0 different, 0 extra, 0 missing" check
# (what counts the refused ones: the old release isn't given them)
has "State that will differ: events 11 -> 10, bad 1 -> 0, said" check
hasnt "of order" check
hasnt "of fill_count" check
sums | cmp -s - sums || bad "a check changed something"
back > out.txt || bad "the rollback fails"
has "Rolled back: release 3" rollback
has "new.txt, which only release 2 wrote, stays" rollback
start new --changes < /dev/null > out.txt 2> err.txt
grep -q "running release 3, not the program given: release 2 was rolled back" err.txt || bad "the release that was rolled back runs"
# (as the old one run on it all)
state < out.txt > rolled
mkdir -p one; cp fee one; { before; after; } | grep -v '^\.' > in
grep -v '"x"\|struct(qty = 9' in > good
(cd one; cp ../old.ray p.ray; { cat ../good; echo .snapshot; } | node "$run" --journal=j $S p.ray > /dev/null 2>&1; node "$run" --journal=j $S --changes p.ray < /dev/null 2> /dev/null | state) > plain
cmp plain rolled || { bad "the state after the rollback"; diff plain rolled; }
[ "$(cat report.txt)" = "10 events, 0 bad, 1 ticks, limit 7" ] || bad "the old release's file"
# it goes on, with a snapshot and restarts, and a key that wasn't given
{ ask "" 6 1400; echo .snapshot; ask "" 7 1500; } | start new --changes > out.txt 2>&1
has "%Pay_call + struct(amount = 60, id = 6)" "a key after the rollback"
start new --changes < /dev/null > out.txt 2>&1
has "struct(amount = 70, id = 7)" "a restart from a snapshot"
[ "$(cat j.releases/current)" = 3 ] || bad "a restart is another release"
back > out.txt || bad "rolling back the rollback"
has "2 events since then" undo
start new --changes < /dev/null > out.txt 2>&1
has "struct(amount = 70, id = 7)" "after undoing it"
[ "$(cat j.releases/current)" = 4 ] || bad "undoing it isn't release 4"

# problems: sent otherwise, an event that the old one can't take, what was
# sent for it, and after an event that ends the old one's program
rm -rf j j.* report.txt new.txt
ask 1 2 1 | start old > /dev/null 2>&1
{ ask 2 100 2; sent 2 1001; echo 'ask : struct(id = 3)'; sent 3 10; ask 4 1 3; sent 4 10; ask 5 1 4; } | start new > /dev/null 2>&1
back > out.txt && bad "a rollback with problems goes ahead"
has "Pay_call 2, sent at event 1" problems
has "would have been struct(amount = 1000, id = 2)" problems
has "can't be applied: ask should have a field qty" problems
hasnt "Pay_call 4" problems
hasnt "Pay_call 5" problems
id=$(sed -n 's/.*--rollback=accept://p' out.txt)
back =accept:$id > out.txt || bad "the list isn't accepted"
[ "$(cat j.releases/3/aside)" = 'ask : struct(id = 3)' ] || bad "the event set aside"
start new --changes < /dev/null > out.txt 2>&1
has "struct(amount = 1001, id = 2)" "what was sent"
has "struct(amount = 10, id = 3)" "what was sent for an event set aside"
# (each is in its shard, which has no other for the key)
ask 3 8 5 | start new --changes > out.txt 2>&1
has "Pay_call.id 3 is already that of another member" "an event for what was sent"

# from other shards, or from a run as one, and back to one
for how in "--shards=3 --shards=2" "--shards=3 " " --shards=3"; do
  rm -rf j j.* report.txt new.txt
  S=${how% *}; before | start old > /dev/null 2>&1
  S=${how#* }; after | grep -v 'struct(qty\|snapshot' | start new > /dev/null 2>&1
  back > out.txt || { bad "the rollback of '$how'"; cat out.txt; }
  hasnt "State that will differ: [^f]" "'$how'"
  start new --changes < /dev/null > out.txt 2>&1
  has "struct(amount = 50, id = 5)" "'$how'"
  has "not the program given" "'$how'"
  grep -v '^run.mjs' out.txt | state > rolled
  grep -v '^events\|^said\|^bad\|^transaction\|^fill\|^ask' plain | cmp -s - <(grep -v '^events\|^said\|^bad\|^transaction\|^fill\|^ask' rolled) || { bad "the state after the rollback of '$how'"; diff plain rolled; }
done

# a field that the old one ignores
rm -rf j j.*; S=--shards=2
printf 'an order:\n    id id: ask.id\n    qty: ask.qty\n' > old.ray
{ cat old.ray; echo '    note: ask.note ?? ""'; } > new.ray
echo 'ask : struct(id = 1, qty = 2)' | start old > /dev/null 2>&1
for i in 2 3 4; do echo "ask : struct(id = $i, qty = 2, note = \"x\", other = 1)"; done | start new > /dev/null 2> out.txt
has "ask.note: release 1 doesn't read it" "what a rollback would lose"
back =check > out.txt || bad "the check with a field that is ignored fails"
has "and ignores: ask.note (3 events)" "a field that is ignored"

[ $fail = 0 ] && echo "rollback_shards: ok"
exit $fail
