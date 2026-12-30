#!/bin/bash
# A server's backup, made beside it (bin/raisinserve --backup, --restore;
# tests/backup.sh: what is in one, and going back to a time).
cd "$(dirname "$0")/.."
serve=${RAISINSERVE:-bin/raisinserve} # or "bin/raisin serve"
command -v curl > /dev/null || { echo "backup_serve: skipped (no curl)"; exit 0; }
d=out/backup_serve
rm -rf $d; mkdir -p $d/r
cp -r examples/order $d/shop
A=localhost:18497
fail=0
bad() { echo "backup_serve: $*"; fail=1; }
does() { $serve "$@" > $d/out.txt 2>&1 || bad "$*: $(cat $d/out.txt)"; }
has() { grep -qF -- "$1" $d/out.txt || bad "no \"$1\": $(cat $d/out.txt)"; }
up() {
  $serve --addr=$A --journal=$1 $d/shop/order.ray > $d/serve.log 2>&1 & pid=$!
  for _ in $(seq 1200); do curl -s -o /dev/null $A/ && return; kill -0 $pid 2> /dev/null || break; sleep 0.1; done
  bad "no server: $(cat $d/serve.log)"; exit 1
}
down() { kill $pid; wait $pid 2> /dev/null; }
add() { curl -s -o /dev/null -e http://$A/ -d "symbol=$1&qty=2&price=1.5" http://$A/order_request; }
up $d/j
add TEA; add MILK
does --journal=$d/j --backup=$d/b
has "2 in all"
add BREAD
does --journal=$d/j --backup=$d/b
has "3 in all"
curl -s $A/api/order > $d/before.txt
grep -q BREAD $d/before.txt || bad "the server hasn't the last order: $(cat $d/before.txt)"
does --backup=check:$d/b
down
does --journal=$d/r/j --restore=$d/b
has "3 events"
cmp $d/j $d/r/j || bad "another journal"
cmp $d/j.history $d/r/j.history || bad "another history"
up $d/r/j
curl -s $A/api/order > $d/after.txt
cmp $d/before.txt $d/after.txt || bad "the restored server has other orders"
add SALT
down
[ $(wc -l < $d/r/j) = 4 ] || bad "the restored server takes no events"
# Back to an event that came a second before the next: the history up to
# then (its times are text; FILE.times has a mark after the event).
up $d/k
add TEA; sleep 1.1; add MILK
down
does --journal=$d/k --backup=$d/kb
does --journal=$d/kr --restore=$d/kb --until=1
if [ -f $d/kr ]; then
  [ "$(wc -l < $d/kr)" = 1 ] || bad "--until=1 restores $(wc -l < $d/kr) events"
  [ "$(grep -c TEA $d/kr.history) $(grep -c MILK $d/kr.history)" = "1 0" ] || bad "the history after --until=1: $(cat $d/kr.history)"
fi
[ $fail = 0 ] && echo "backup_serve: ok"
exit $fail
