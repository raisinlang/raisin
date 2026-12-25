#!/bin/bash
# Upgrading a server without a stop (bin/raisinserve --upgrade;
# host/upgrade.mjs): the new version takes over with the state of the old one
# (or, with --replay as this test's first argument, with the one that all
# events give it), while orders come in, and the old one stays if it
# can't. Other options (--shards=2) are given to the server.
cd "$(dirname "$0")/.."
command -v curl > /dev/null || { echo "upgrade: skipped (no curl)"; exit 0; }
name="upgrade${1:+ $*}"
replay=
[ "$1" = --replay ] && { replay=--replay; shift; }
opts=("$@")
d=out/upgrade${replay:+_replay}${1:+_shards}
rm -rf $d; mkdir -p $d/shop
port=${UPGRADE_PORT:-$((18510 + ${#opts[@]} + ${#replay}))}
u=http://localhost:$port
fail=0
bad() { echo "$name: $*"; fail=1; }
is() { [ "$2" = "$3" ] || bad "$1: got \"$2\", want \"$3\""; }
has() { grep -qF -- "$2" $d/out.txt || { bad "$1: no \"$2\""; sed 's/^/    /' $d/out.txt; }; }
cat > $d/shop/shop.ray <<'P'
def report(n):
    write_file("REPORT", "old %d\n" % (n ?? 0))
    return n

an order:
    id id: order_in.id
    qty: order_in.qty
    fee: order_in.qty * 1
P
sed -i "s#REPORT#$d/report.txt#" $d/shop/shop.ray
printf 'events on from(transaction): (events ?? 0) + 1\nsaid : report(events ?? 0)\n' >> $d/shop/shop.ray
echo '<h1>old</h1><p $for="order">$order.id: $order.fee</p><form method="post" action="/order_in"><input name="qty" type="number" required></form>' > $d/shop/index.html
serve() {
  bin/raisinserve --addr=localhost:$port --journal=$d/j "${opts[@]}" $d/shop/shop.ray >> $d/server.log 2>&1 &
  pid=$!
  for _ in $(seq 1200); do curl -s -o /dev/null $u/ && return; kill -0 $pid 2> /dev/null || break; sleep 0.1; done
  echo "$name: no server"; cat $d/server.log; exit 1
}
trap 'kill $pid 2> /dev/null; wait $pid 2> /dev/null' EXIT
order() { curl -s -o /dev/null -w '%{http_code}\n' -e $u/ -d "qty=$1" $u/order_in; }
upgrade() { bin/raisinserve --journal=$d/j --upgrade $replay "$@" > $d/out.txt 2>&1; }
# (in the order of the ids: from a state, the members are listed shard by shard)
fees() { curl -s $u/ | sed 's/<p>/\n/g' | sed -n 's/^\([0-9]*\): \([0-9]*\).*/\1:\2/p' | sort -n | tr '\n' ' '; }
title() { curl -s $u/ | grep -o '<h1>[^<]*' | sed 's/<h1>//'; }
release() { cat $d/j.releases/current; }

upgrade $d/shop/shop.ray && bad "upgraded without a server"
has "no server" "no server runs on $d/j"
serve
order 1 > /dev/null; order 2 > /dev/null
is "the old version" "$(title): $(fees)" "old: 1:1 2:2 "
grep "run as one" $d/server.log && bad "it isn't partitioned"

# ---- the old one stays
upgrade $d/shop/shop.ray || bad "the same version: $(cat $d/out.txt)"
has "the same version" "is this program already"
cp -r $d/shop $d/new
sed -i 's/order_in.qty \* 1$/order_in.qty + "x"/' $d/new/shop.ray
upgrade $d/new/shop.ray && bad "a type error is no problem"
has "a type error" "the program has type errors"
has "a type error" "the server goes on as before"
sed -i 's/order_in.qty + "x"$/order_in.qty * 3/; $a fail("broken")' $d/new/shop.ray
upgrade $d/new/shop.ray && bad "a program that fails is no problem"
has "a program that fails" "broken"
has "a program that fails" "not upgraded"
{ sed '$d' $d/new/shop.ray; echo 'NOW = time.now().unix'; } > $d/new/clock.ray
upgrade $d/new/clock.ray && bad "a program that reads the clock is no problem"
has "the clock" "reads the clock when it starts"
if [ ! "$replay" ]; then
  sed 's/fee: .*/fee: order_in.qty\n    twice: order_in.qty * 2/' $d/shop/shop.ray > $d/new/more.ray
  upgrade $d/new/more.ray && bad "a field without a value is no problem"
  has "a new field" "new/more.ray:9:5: order.twice is new, and has no value for the members that are there: it refers to order_in, which isn't derived"
  has "a new field" "The program can't take the place of release 1"
  sed -i 's/twice: .*/twice: (order_in.qty * 2) ?? 0/' $d/new/more.ray
  bin/raisinserve --journal=$d/j --upgrade=check $d/new/more.ray > $d/out.txt 2>&1 || bad "--upgrade=check: $(cat $d/out.txt)"
  has "--upgrade=check" "order.twice: 0 in 2 of 2 rows"
  has "--upgrade=check" "It can take the place of release 1. Nothing was changed."
fi
upgrade --shards=3 $d/new/shop.ray && bad "--shards can change"
has "another option" "can't change while the server runs"
is "the old version stays" "$(release) $(title): $(fees)" "1 old: 1:1 2:2 "
order 3 | grep -q 303 || bad "the old version takes no orders"

# ---- the new one takes over, while orders come
cp $d/shop/shop.ray $d/new/shop.ray
sed -i 's/order_in.qty \* 1$/order_in.qty * 2/; s/"old %d/"new %d/' $d/new/shop.ray
sed -i 's/old/new/' $d/new/index.html
(for i in $(seq 4 60); do order $i; done > $d/codes.txt) &
orders=$!
sleep 0.3
upgrade $d/new/shop.ray || bad "upgrading: $(cat $d/out.txt)"
has "upgrading" "Upgraded: release 2 takes the place of release 1"
has "upgrading" "it was paused for"
wait $orders
is "the orders meanwhile" "$(sort $d/codes.txt | uniq -c | tr -s ' ')" " 57 303"
twice=$(for i in $(seq 60); do printf '%d:%d ' $i $((2 * i)); done)
if [ "$replay" ]; then
  is "the new version" "$(title): $(fees)" "new: $twice"
  is "the file it writes" "$(cat $d/report.txt)" "new 60"
else
  # (what the old version took keeps its fee)
  has "upgrading" "order.fee keeps its old values"
  n=$(fees | tr ' ' '\n' | awk -F: '$1 == $2 { if (more) print "mixed"; n++ } $2 == 2 * $1 { more = 1 } END { print n }')
  [ "$n" -ge 3 ] 2> /dev/null && [ "$n" -le 60 ] || bad "the new version: $(fees)"
  is "the new version" "$(title): $(fees)" "new: $(for i in $(seq 60); do printf '%d:%d ' $i $((i > n ? 2 * i : i)); done)"
  [ -d $d/j.releases/events-1-* ] || bad "the events before the upgrade are gone"
fi
want=$(fees)
[ -s $d/j.releases/1/state ] || bad "the old version's state isn't kept"

# ---- a restart with the new program is the same release, and one with the
# old state goes on
mv $d/shop $d/was; mv $d/new $d/shop
kill $pid; wait $pid 2> /dev/null
serve
is "after a restart" "$(title): $(fees)" "new: $want"
# the same program, with other pages; and again by the name it was given
sed -i 's/new/newer/' $d/shop/index.html
upgrade $d/shop/shop.ray || bad "other pages: $(cat $d/out.txt)"
is "other pages" "$(title): $(fees)" "newer: $want"
n=$(release)
kill $pid; wait $pid 2> /dev/null
serve
is "a restart makes no release" "$(release)" "$n"
is "after another restart" "$(title): $(fees)" "newer: $want"

# ---- and back
cp $d/was/shop.ray $d/shop/shop.ray
upgrade $d/shop/shop.ray || bad "upgrading again: $(cat $d/out.txt)"
once=$(for i in $(seq 60); do printf '%d:%d ' $i $i; done)
is "upgraded again" "$(fees)" "$([ "$replay" ] && echo "$once" || echo "$want")"
bin/raisinserve --journal=$d/j --rollback > $d/out.txt 2>&1 || bad "rolling back: $(cat $d/out.txt)"
is "rolled back" "$(fees)" "$want"
upgrade $d/shop/shop.ray && bad "what was rolled back is taken again"
has "what was rolled back" "which was rolled back"
upgrade --release $d/shop/shop.ray || bad "with --release: $(cat $d/out.txt)"
order 61 > /dev/null
[ "$replay" ] && want=$once
is "with --release" "$(fees)" "${want}61:61 "
is "the file it writes, later" "$(cat $d/report.txt)" "old 61"
[ $fail = 0 ] && echo "$name: ok"
exit $fail
