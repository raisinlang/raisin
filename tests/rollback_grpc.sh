#!/bin/bash
# Rolling back a server (bin/raisinserve --rollback; tests/rollback.sh: what
# it does in general): a client of examples/grpc's shop.Prices, and the
# server it calls. The calls and answers that the new release sent stay as
# they were sent, and none is made again; the old release's pages are
# served, though the new one's program and templates are given.
cd "$(dirname "$0")/.."
if ! command -v curl > /dev/null; then
  echo "rollback grpc: skipped (no curl)"; exit 0
fi
d=out/rollback_grpc
rm -rf $d; mkdir -p $d/client $d/server
base=${ROLLBACK_GRPC_PORT:-18590}
p1=$((base + 1)); http=$((base + 2)); shttp=$((base + 3))
u=http://localhost:$http
s=http://localhost:$shttp
ds=--descriptor_set=examples/grpc/shop.binpb
fail=0
bad() { echo "rollback grpc: $*"; fail=1; }
has() { grep -qF -- "$1" $d/out.txt || { bad "$2: no \"$1\""; sed 's/^/    /' $d/out.txt; }; }

cp tests/grpc_refire/server/index.html $d/server/
cp examples/grpc/prices.ray $d/server/p.ray
cp tests/grpc_refire/refire.ray $d/client/p.ray
echo '<h1>old</h1><p $for="quote">$quote.text</p><form action="/ask"><input name="sku"></form><form action="/note"><input name="note"></form>' > $d/client/index.html
echo data > $d/client/data.txt
server=; client=
trap 'kill $server $client 2> /dev/null; wait $server $client 2> /dev/null' EXIT
up() { # until $1 answers
  for _ in $(seq 150); do curl -s -o /dev/null $1/ && return; sleep 0.1; done
  echo "rollback grpc: $1 did not start"; sed 's/^/    /' $d/*.log; exit 1
}
serve() {
  bin/raisinserve --addr=localhost:$shttp --templates=$d/server $ds --grpc=localhost:$p1 \
    --journal=$d/server.j "$@" $d/server/p.ray >> $d/server.log 2>&1 &
  server=$!
  up $s
}
call() {
  bin/raisinserve --addr=localhost:$http $ds --grpc_target=shop.Prices=localhost:$p1 --grpc_timeout=3s \
    --journal=$d/client.j "$@" $d/client/p.ray >> $d/client.log 2>&1 &
  client=$!
  up $u
}
stop() { kill $1; wait $1 2> /dev/null; }
calls() { curl -s $s/ | grep -c '^<p>'; }
ask() { # sku, and how many quotes there are to be then
  curl -s -o /dev/null -d "sku=$1" $u/ask
  for _ in $(seq 40); do curl -s $u/ > $d/out.txt; [ "$(grep -o '<p>' $d/out.txt | wc -l)" -ge "$2" ] && return; sleep 0.1; done
  bad "no quote for $1"
}
back() { j=$1; shift; bin/raisinserve --journal=$d/$j.j "$@" > $d/out.txt 2>&1; }

serve; call
ask plum 1
stop $client
# another release of the client: other calls, other pages
sed -i 's/^    note: note .*/    note: "new " + note/' $d/client/p.ray
sed -i 's/old/new/' $d/client/index.html
call
ask apple 2
has '<h1>new</h1>' "the new release"
has 'Quote 2: apple 0.5 (note: new none)' "the new release"
back client --rollback && bad "a server that runs is rolled back"
has "stop it first" "a server that runs"
back client --rollback=check && bad "another call is no problem"
has 'Quote_call 2, sent at event' check
has 'would have been struct(id = 2, note = "none", sku = "apple")' check
has "1 different, 0 extra, 0 missing" check
has "the program is still running" check
stop $client
back client --rollback=accept:$(sed -n 's/.*--rollback=accept://p' $d/out.txt) || bad "the rollback of the client"
has "Rolled back" "the rollback of the client"
call
[ "$(calls)" = 2 ] || bad "a call is made again after a rollback"
ask pear 3
has '<h1>old</h1>' "after the rollback"
has 'Quote 1: plum 1.25 (note: none)' "after the rollback"
has 'Quote 2: apple 0.5 (note: new none)' "after the rollback"
has 'Quote 3: pear 0.75 (note: none)' "after the rollback"
[ "$(calls)" = 3 ] || bad "not one call for the third ask"
[ "$(curl -s $u/data.txt)" = data ] || bad "a data file beside the program's templates"

# the server that answers: a release that answers otherwise is found, and
# one that doesn't is rolled back without more
stop $server
sed -i 's/"plum": 1.25/"plum": 2.5/' $d/server/p.ray
serve
ask apple 4
ask plum 5
stop $server
back server --rollback && bad "other answers are no problem"
has 'Quote_response 5, sent at event' "the server's check"
has 'price = 1.25' "the server's check"
has "1 different, 0 extra, 0 missing" "the server's check"
sed -i 's/2.5/2.5, "fig": 3.0/' $d/server/p.ray
serve
ask pear 6
stop $server
back server --rollback || bad "the rollback of the server"
has "Check passed" "the rollback of the server"
serve
ask fig 7
has 'fig 1.0' "the server after the rollback"
stop $server
# --release: the program given all the same
serve --release
ask fig 8
has 'fig 3.0' "the server with --release"
[ $fail = 0 ] && echo "rollback grpc: ok"
exit $fail
