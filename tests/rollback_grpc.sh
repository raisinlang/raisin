#!/bin/bash
# Rolling back a server (bin/raisinserve --rollback; tests/rollback.sh: what
# it does in general): a client of examples/grpc's shop.Prices, and the
# server it calls. The calls and answers that the new release sent stay as
# they were sent, and none is made again; the old release's pages are
# served, though the new one's program and templates are given.
cd "$(dirname "$0")/.."
serve=${RAISINSERVE:-bin/raisinserve} # or "bin/raisin serve"
if ! command -v curl > /dev/null; then
  echo "rollback grpc: skipped (no curl)"; exit 0
fi
d=out/rollback_grpc
rm -rf $d; mkdir -p $d/client $d/server
base=${ROLLBACK_GRPC_PORT:-18540} # (ports of their own: tests/parts.txt runs the scripts side by side)
p1=$((base + 1)); http=$((base + 2)); shttp=$((base + 3))
u=http://localhost:$http
s=http://localhost:$shttp
ds=--descriptor_set=examples/grpc/shop.binpb
fail=0
name="rollback grpc"
bad() { echo "$name: $*"; fail=1; }
has() { grep -qF -- "$1" $d/out.txt || { bad "$2: no \"$1\""; sed 's/^/    /' $d/out.txt; }; }

cp tests/grpc_refire/server/index.html $d/server/
cp examples/grpc/prices.ray $d/server/p.ray
cp tests/grpc_refire/refire.ray $d/client/p.ray
printf 'take a visit\na seen:\n    id id: visit.id\n    page: visit.page\n' >> $d/client/p.ray
echo '<h1>old</h1><p $for="quote">$quote.text</p><form action="/ask"><input name="sku"></form><form action="/note"><input name="note"></form><form method="post" action="/visit"><input name="page"></form>' > $d/client/index.html
echo data > $d/client/data.txt
server=; client=
trap 'kill $server $client 2> /dev/null; wait $server $client 2> /dev/null' EXIT
up() { # until $1 answers
  for _ in $(seq 600); do curl -s -o /dev/null $1/ && return; sleep 0.1; done
  echo "rollback grpc: $1 did not start"; sed 's/^/    /' $d/*.log; exit 1
}
serve() {
  $serve --addr=localhost:$shttp --templates=$d/server $ds --grpc=localhost:$p1 \
    --journal=$d/server.j "$@" $d/server/p.ray >> $d/server.log 2>&1 &
  server=$!
  up $s
}
call() {
  $serve --addr=localhost:$http $ds --grpc_target=shop.Prices=localhost:$p1 --grpc_timeout=10s \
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
back() { j=$1; shift; $serve --journal=$d/$j.j "$@" > $d/out.txt 2>&1; }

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
node host/run.mjs --journal=$d/client.j --rollback > $d/out.txt 2>&1 && bad "a server that runs is rolled back behind its back"
has "stop it first" "a server that runs"
back client --rollback && bad "another call is no problem to a server that runs"
has "the program goes on" "a server that runs"
curl -s $u/ | grep -qF '<h1>new</h1>' || bad "the server doesn't go on after a failed rollback"
back client --rollback=check && bad "another call is no problem"
has 'Quote_call 2, sent at event' check
has 'would have been struct(id = 2, note = "none", sku = "apple")' check
has "1 different, 0 extra, 0 missing" check
has "the program is still running" check
# (while it runs, and takes events)
id=$(sed -n 's/.*--rollback=accept://p' $d/out.txt)
(for i in $(seq 60); do curl -s -o /dev/null -w '%{http_code}\n' -d "page=$i" $u/visit; sleep 0.03; done > $d/visits.txt) &
visits=$!
sleep 0.3
back client --rollback=accept:$id || bad "the rollback of the client"
has "Rolled back" "the rollback of the client"
has "The server goes on" "the rollback of the client"
wait $visits
[ "$(sort -u $d/visits.txt)" = 303 ] || bad "a request failed during the rollback: $(sort $d/visits.txt | uniq -c)"
[ "$(curl -s $u/api/seen | grep -o '"page"' | wc -l)" = 60 ] || bad "an event was lost in the rollback"
back client --rollback=accept:$id && bad "the accepted list is accepted again"
has "There is no problem to accept" "the list accepted again"
curl -s $u/ > $d/out.txt
has '<h1>old</h1>' "after the rollback, without a restart"
stop $client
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
grep -q 'Quote_response [0-9]*, sent at event 2 ' $d/out.txt || bad "the server's check: which answer"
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
stop $server

# a release that ran with --shards, which there was once, can't be served
serve; stop $server
sed -i 's/3.0/4.0/' $d/server/p.ray
serve; stop $server
n=$(cat $d/server.j.releases/current)
record=$d/server.j.releases/$((n - 1))/release.json
node -e 'const fs = require("fs"), f = process.argv[1]; fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, "utf8")), shards: { n: 2 } }))' $record
back server --rollback && bad "a release with --shards is rolled back to"
has "ran with --shards, which there is no more" "a release with --shards"

# a request that waits for its answer while the server is rolled back gets
# it from the old release (but a native server's doesn't get those that wait for long)
if [ "$serve" = tests/native_serve.sh ]; then
  [ $fail = 0 ] && echo "$name: ok"
  exit $fail
fi
rm -rf $d/server.j $d/server.j.*  # (another program: a journal of its own)
cat > $d/server/p.ray <<'P'
take a go
take a Quote_request

give an asked:
    id id: Quote_request.id
    sku: Quote_request.sku

give a Quote_response:
    id Quote_request_id: go.request
    sku: "waited"
    price: 1.0
P
echo '<form method="post" action="/go"><input name="request" type="number" required></form>
<p $for="asked">$asked.sku</p>' > $d/server/index.html
serve; stop $server
echo '# another release' >> $d/server/p.ray
serve
curl -s -o /dev/null -d "sku=late" $u/ask
for _ in $(seq 40); do [ "$(calls)" = 1 ] && break; sleep 0.1; done
back server --rollback || bad "a rollback while a request waits"
has "The server goes on" "a rollback while a request waits"
curl -s -o /dev/null -d "request=1" $s/go
for _ in $(seq 90); do curl -s $u/ > $d/out.txt; grep -q waited $d/out.txt && break; sleep 0.1; done
has 'waited 1.0' "the request that waited"
[ $fail = 0 ] && echo "$name: ok"
exit $fail
