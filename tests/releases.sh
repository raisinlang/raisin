#!/bin/bash
# Releases (host/run.mjs --journal --releases, bin/raisinserve's): another
# program run on a journal is a new release, and FILE.releases then has
# the state the one before it ended with, as a snapshot of that program
# would, and where the new one's events begin, which `.snapshot` keeps
# until the next release. What was sent to other systems (`.sent`) is on
# disk before it is sent (tests/grpc_refire.sh: that raisinserve says so).
cd "$(dirname "$0")/.."
export RAISIN="${RAISIN:-node host/run.mjs}"
d=out/releases
rm -rf $d; mkdir -p $d
fail=0
bad() { echo "releases: $*"; fail=1; }
cat > $d/p1.ray <<'P'
RATE = int((read_file("out/releases/rate") ?? "0").strip()) ?? 0
take a fill
take a request
an order on new(order, request) or matching(order, fill):
    id order_id: (request ?? order).order_id
    filled: (order.filled ?? 0) + (fill.qty ?? 0) * RATE
P
sed 's/fill.qty ?? 0/fill.qty ?? 100/' $d/p1.ray > $d/p2.ray
sed 's/fill.qty ?? 0/fill.qty ?? 200/' $d/p1.ray > $d/p3.ray
sed 's/^RATE.*/RATE = int(time.now().unix ?? 0) ?? 0/' $d/p1.ray > $d/clock.ray
sed '1a fail("broken")' $d/p1.ray > $d/broken.ray
echo 1 > $d/rate
R=$d/j.releases
start() { prog=$1; shift; cp $d/$prog.ray $d/p.ray; $RAISIN --replay --journal=$d/j "$@" $d/p.ray; }
run() { start "$@" --releases; }
now() { cat $R/current 2> /dev/null; }
get() { node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1])); console.log(JSON.stringify(eval("r." + process.argv[2])))' "$R/$1/release.json" "$2"; }
fill() { echo "fill : struct(id = $1, order_id = 1, qty = $2)"; }
snapshot_of() { # the state after input $2 of program $1, by a snapshot of its own
  rm -f $d/k*; cp $d/$1.ray $d/p.ray
  (cat "$2"; echo .snapshot) | $RAISIN --journal=$d/k $d/p.ray > /dev/null 2> $d/k.err; tail -n +2 $d/k.snapshot
}

{ echo 'request : struct(id = 1, order_id = 1)'; fill 1 5; } > $d/in1
start p1 < $d/in1 > /dev/null
[ -e $R ] && bad "recorded without --releases"
rm -f $d/j
run p1 < $d/in1 > /dev/null
[ "$(now)" = 1 ] || bad "no first release"
[ "$(get 1 start.offset)" = 0 ] || bad "the first release doesn't begin at the journal's start"
run p1 < /dev/null > /dev/null
[ "$(now)" = 1 ] || bad "a restart is another release"
run broken < /dev/null > /dev/null 2>&1 && bad "the broken program ran"
[ "$(now)" = 1 ] || bad "a program that fails at its top level is a release"
# a release: the end state of the one before it, with the file it read
snapshot_of p1 $d/in1 > $d/want
mkdir $R/2; echo junk > $R/2/state # (a crash's leftover)
echo 10 > $d/rate
fill 2 7 | run p2 > /dev/null
[ "$(now)" = 2 ] || bad "no second release"
cmp -s $R/1/state $d/want || bad "the first release's end state"
[ -e $R/2/state ] && bad "a leftover of a crash wasn't removed"
[ "$(get 2 start.offset)" = "$(wc -c < $d/in1 | tr -d ' ')" ] || bad "where the second release begins"
cmp -s $R/2/program.wasm $R/1/program.wasm && bad "the programs are the same"
# (the file changed, and the journal is replayed with it: no other release)
echo 20 > $d/rate
run p2 < /dev/null > /dev/null
[ "$(now)" = 2 ] || bad "a file read is another release"
grep -q "$(sha256sum < $d/rate | cut -d' ' -f1)" $R/2/release.json || bad "the file read at the last start isn't noted"
# .snapshot keeps the release's events, and the state is as without that
cp $d/j $d/all
(fill 3 1; echo .snapshot; fill 4 2; echo .snapshot; fill 5 3) | run p2 > /dev/null
{ fill 3 1; fill 4 2; fill 5 3; } >> $d/all
cat $d/j.1 $d/j.2 $d/j 2> /dev/null | cmp -s - $d/all || bad "snapshots didn't keep the release's lines"
run p2 < /dev/null > /dev/null; run p2 < /dev/null > /dev/null
[ -s $d/j.1 ] && [ -s $d/j.2 ] || bad "a restart removed the release's lines"
snapshot_of p2 $d/all > $d/want
# a third release: the first is gone, and the lines before it are put aside, as
# the journal goes on from a state (all events, with p3, give it)
run p3 < /dev/null > /dev/null
[ "$(now)" = 3 ] && [ ! -e $R/1 ] && [ -e $R/2 ] || bad "releases kept: $(ls $R | tr '\n' ' ')"
cmp -s $R/2/state $d/want || bad "the second release's end state, after snapshots"
cmp -s $R/3/start $d/j.snapshot || bad "the snapshot the third release started from"
[ "$(get 3 start.segment) $(get 3 through)" = "3 3" ] || bad "where the third release begins"
ls $d/j.[0-9]* > /dev/null 2>&1 && bad "the second release's lines weren't removed"
# what is sent: where in the journal, and whole lines only
(fill 6 1; echo '.sent {"x_call": ["struct(id = 1)"]}'; echo '.echo sent'; echo .snapshot; fill 7 1
 echo '.sent {"x_call": ["struct(id = 2)"], "y_response": ["3"]}') | run p3 > $d/out
grep -q '^sent$' $d/out || bad "no echo after .sent"
n=$(fill 6 1 | wc -c | tr -d ' ')
printf '%s\n' "{\"segment\":3,\"offset\":$n,\"sent\":{\"x_call\":[\"struct(id = 1)\"]}}" \
  "{\"segment\":4,\"offset\":$n,\"sent\":{\"x_call\":[\"struct(id = 2)\"],\"y_response\":[\"3\"]}}" > $d/sent
cmp -s $d/sent $R/3/sent || bad "what was sent: $(cat $R/3/sent)"
grep -q '^\.sent' $d/j $d/j.4 && bad ".sent is in the journal"
printf '{"segment":4,"off' >> $R/3/sent
echo '.sent {"x_call": ["4"]}' | run p3 > /dev/null
echo "{\"segment\":4,\"offset\":$n,\"sent\":{\"x_call\":[\"4\"]}}" >> $d/sent
cmp -s $d/sent $R/3/sent || bad "after a line cut short: $(cat $R/3/sent)"
# the files a release is made of
echo a > $d/page.html
run p3 --release_with=$d/page.html < /dev/null; run p3 --release_with=$d/page.html < /dev/null
[ "$(now)" = 4 ] || bad "a file of the release: release $(now), want 4"
echo b > $d/page.html
run p3 --release_with=$d/page.html < /dev/null
[ "$(now)" = 5 ] || bad "another file of the release: release $(now), want 5"
cat $R/4/files/* | grep -q '^a$' || bad "the release's file wasn't kept"
# a state that can't be saved: the new release isn't run, and takes no event
rm $R/5/program.wasm; cp $d/j $d/all
fill 8 1 | run p2 > /dev/null 2> $d/err && bad "a release that can't be rolled back ran"
grep -q "couldn't be rolled back to" $d/err || bad "nothing says that the release can't be rolled back: $(cat $d/err)"
[ "$(now)" = 5 ] && [ ! -e $R/6 ] && cmp -s $d/j $d/all || bad "after a state that can't be saved"
mv $R $d/kept; fill 8 1 | run p2 > /dev/null || bad "without the record, the release doesn't run"
[ "$(now)" = 1 ] || bad "the record didn't begin again"
# another journal in this one's place
cp $d/in1 $d/other; rm -f $d/j $d/j.[0-9]* $d/j.snapshot
run p1 < $d/in1 > /dev/null 2> $d/err
[ "$(now)" = 1 ] && grep -q "its releases are forgotten" $d/err || bad "another journal: release $(now)"
# a program that reads the clock: its end state, by the same clock
rm -rf $d/j $R
echo 'print("rate", RATE)' >> $d/clock.ray
run clock < $d/in1 > $d/out
run p1 < /dev/null > /dev/null 2> $d/err
rate=$(sed -n 's/^rate //p' $d/out)
rm -f $d/c $d/c.*; { echo "raisin snapshot 1 1"; cat $R/1/state; } > $d/c.snapshot # (what it says, printed)
$RAISIN --changes --journal=$d/c $d/clock.ray < /dev/null 2>&1 | grep -q "filled = $((5 * rate)), " || bad "the clock's end state: $(cat $d/err $R/1/state)"
[ $fail = 0 ] && echo "releases: ok"
exit $fail
