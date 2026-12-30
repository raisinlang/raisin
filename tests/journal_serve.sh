#!/bin/bash
# Where bin/raisinserve keeps the events if --journal doesn't say, for a start and for
# what is done to a journal; and that one server at a time can use it
# (host/serve/journal.go).
cd "$(dirname "$0")/.."
serve=${RAISINSERVE:-bin/raisinserve} # or "bin/raisin serve"
command -v curl > /dev/null || { echo "journal_serve: skipped (no curl)"; exit 0; }
d=out/journal_serve
rm -rf $d; mkdir -p $d
cp -r examples/order $d/shop
rm -rf $d/shop/*.journal* $d/shop/*.release
p=$d/shop/order.ray
j=$d/shop/order.journal
port=${JOURNAL_PORT:-18590}
A=localhost:$port
fail=0
pid=
trap 'kill -9 $pid 2> /dev/null' EXIT
bad() { echo "journal_serve: $*"; fail=1; }
does() { $serve "$@" > $d/out.txt 2>&1 || bad "$*: $(cat $d/out.txt)"; }
refused() { timeout 60 $serve "$@" > $d/out.txt 2>&1; [ $? = 1 ] || bad "not refused: $*"; }
has() { grep -qF -- "$1" $d/out.txt || bad "no \"$1\": $(cat $d/out.txt)"; }
up() {
  $serve --addr=$A "$@" $p > $d/serve.log 2>&1 & pid=$!
  for _ in $(seq 1200); do curl -s -o /dev/null $A/ && return; kill -0 $pid 2> /dev/null || break; sleep 0.1; done
  bad "no server ($*): $(cat $d/serve.log)"; exit 1
}
down() { kill ${1:--TERM} $pid; wait $pid 2> /dev/null; }
add() { curl -s -o /dev/null -e http://$A/ -d "symbol=$1&qty=2&price=1.5" http://$A/order_request; }
orders() { curl -s $A/api/order | grep -o '"symbol":"[A-Z]*"' | cut -d'"' -f4 | tr '\n' ' '; }
shows() { [ "$(orders)" = "$1" ] || bad "$2: the orders are \"$(orders)\", not \"$1\""; }

# nothing is kept, and nothing is there, if that is asked for
up --journal=none; add TEA; down
[ -z "$(ls $d/shop | grep journal)" ] || bad "--journal=none left $(ls $d/shop | grep journal)"
# playing first doesn't keep the program from being released
up --mode=play; add TOY; down
[ -e $j ] && bad "playing began the program's own journal"
up --mode=play; shows "TOY " "playing again"; down

up
grep -qF "the events are kept in $j (" $d/serve.log || bad "it doesn't say where: $(cat $d/serve.log)"
add TEA
# another server on it
refused --addr=localhost:$((port + 1)) $p
has "another server runs with this journal"
# but what is run beside it can
does --backup=$d/b $p
has "1 in all"
sed -i 's/^    price: .*/&\n    value: order.qty * order.price/' $p
does --upgrade=check $p
does --upgrade $p
curl -s $A/api/order | grep -q '"value":3.0' || bad "not upgraded"
does --rollback=check $p
does --rollback $p
curl -s $A/api/order | grep -q '"value"' && bad "not rolled back"
add MILK
# killed: the next has it at once, and says nothing of where
down -KILL
up
grep -qF "are kept in" $d/serve.log && bad "it says where again"
shows "TEA MILK " "after a restart"
down
# a stopped one is rolled back too (here: that is undone)
does --rollback $p
mkdir $d/old; mv $j* $d/old
does --restore=$d/b $p
up; shows "TEA " "after a restore"
# playing beside it, on a copy
(A=localhost:$((port + 1)); up --mode=play --fresh; shows "TEA " "playing beside it"; add TOY; down)
shows "TEA " "after playing beside it"
down
for what in --rollback --backup=$d/b --restore=$d/b; do
  $serve $what > $d/out.txt 2>&1; [ $? = 2 ] || bad "$what of nothing: $(cat $d/out.txt)"
  has "the program, or --journal=FILE"
done
does --backup=check:$d/b
if [ "$serve" = bin/raisinserve ]; then # (the other one has no groups)
# split, it can't go on from that one, but has another by the same rule
$serve --addr=$A --independent-by=symbol $p > $d/out.txt 2>&1; [ $? = 2 ] || bad "split, on the journal of one that wasn't: $(cat $d/out.txt)"
has "was made by a server without --independent-by"
mkdir $d/old2; mv $j* $d/old2
up --independent-by=symbol --groups=2; add TEA
[ -e $j.group2 ] || bad "split, it has no journal"
refused --addr=localhost:$((port + 1)) --independent-by=symbol $p
has "another server runs with this journal"
down
up --independent-by=symbol; shows "TEA " "split, after a restart"; down
rm -rf $j*
up --independent-by=symbol --groups=2 --journal=none; add TEA; down
[ -z "$(ls $d/shop | grep 'journal[^.]*$\|group')" ] || bad "split, --journal=none left $(ls $d/shop | grep journal)"
fi
[ $fail = 0 ] && echo "journal_serve: ok"
exit $fail
