#!/bin/bash
# Upgrading a server (bin/raisinserve --upgrade; tests/upgrade.sh: what it
# does in general): a client of examples/grpc's shop.Prices, and the server
# it calls. The calls and answers that the old version sent stay as they were
# sent, and none is made again; a request that waits is answered by the new
# version, which may have another descriptor set.
cd "$(dirname "$0")/.."
serve=${RAISINSERVE:-bin/raisinserve} # or "bin/raisin serve"
command -v curl > /dev/null || { echo "upgrade grpc: skipped (no curl)"; exit 0; }
d=out/upgrade_grpc
rm -rf $d; mkdir -p $d/client $d/server
base=${UPGRADE_GRPC_PORT:-18520}
p1=$((base + 1)); http=$((base + 2)); shttp=$((base + 3))
u=http://localhost:$http
s=http://localhost:$shttp
ds=--descriptor_set=examples/grpc/shop.binpb
fail=0
name="upgrade grpc"
bad() { echo "$name: $*"; fail=1; }
has() { grep -qF -- "$1" $d/out.txt || { bad "$2: no \"$1\""; sed 's/^/    /' $d/out.txt; }; }

cp tests/grpc_refire/refire.ray $d/client/p.ray
echo '<h1>old</h1><p $for="quote">$quote.text</p><form action="/ask"><input name="sku"></form><form action="/note"><input name="note"></form>' > $d/client/index.html
# (the server answers when it is told to)
cat > $d/server/p.ray <<'P'
take a go
take a Quote_request

give an asked:
    id id: Quote_request.id
    sku: Quote_request.sku

give a Quote_response:
    id Quote_request_id: go.request
    sku: "old"
    price: 1.0
P
echo '<form method="post" action="/go"><input name="request" type="number" required></form>
<p $for="asked">$asked.sku</p>' > $d/server/index.html
server=; client=
trap 'kill $server $client 2> /dev/null; wait $server $client 2> /dev/null' EXIT
up() { # until $1 answers
  for _ in $(seq 600); do curl -s -o /dev/null $1/ && return; sleep 0.1; done
  echo "$name: $1 did not start"; sed 's/^/    /' $d/*.log; exit 1
}
# A native server goes on in another program, which doesn't get the requests that wait
# for more than 5 s: they are answered first here. And its descriptor set is built in.
native=; [ "$serve" = tests/native_serve.sh ] && native=1
serve() {
  $serve --addr=localhost:$shttp --templates=$d/server "${1:-$ds}" --grpc=localhost:$p1 \
    --journal=$d/server.j $d/server/p.ray >> $d/server.log 2>&1 &
  server=$!
  up $s
}
call() {
  $serve --addr=localhost:$http $ds --grpc_target=shop.Prices=localhost:$p1 --grpc_timeout=60s \
    --journal=$d/client.j $d/client/p.ray >> $d/client.log 2>&1 &
  client=$!
  up $u
}
upgrade() { j=$1; shift; $serve --journal=$d/$j.j --upgrade "$@" > $d/out.txt 2>&1; }
calls() { curl -s $s/ | grep -c '^<p>'; }
until_calls() { for _ in $(seq 100); do [ "$(calls)" = $1 ] && return; sleep 0.1; done; bad "$2: $(calls) calls, not $1"; }
go() { curl -s -o /dev/null -d "request=$1" $s/go; }
quoted() { for _ in $(seq 100); do curl -s $u/ > $d/out.txt; grep -qF "$1" $d/out.txt && return; sleep 0.1; done; has "$1" "$2"; }

serve; call
curl -s -o /dev/null -d "sku=plum" $u/ask
until_calls 1 "the first"
go 1
quoted "Quote 1: old 1.0 (note: none)" "the first answer"
curl -s -o /dev/null -d "sku=pear" $u/ask
until_calls 2 "the second"

# ---- the server that answers, while a request waits; its descriptor set
# has another file, x.proto, too
sed -i 's/"old"/"new"/; s/1\.0/2.5/' $d/server/p.ray
echo 'MADE = proto.marshal(proto.file("x.proto").M())' >> $d/server/p.ray
{ cat examples/grpc/shop.binpb; printf '\012\031\012\007x.proto\022\001x\042\003\012\001Mb\006proto3'; } > $d/new.binpb
[ ! "$native" ] || { go 2; quoted "Quote 2: old 1.0 (note: none)" "the second answer"; }
upgrade server $d/server/p.ray && bad "a program that needs another descriptor set"
[ "$native" ] || has "the server goes on as before" "without the new descriptor set"
upgrade server --descriptor_set=$d/new.binpb $d/server/p.ray || bad "the server: $(cat $d/out.txt)"
has "Upgraded: release 2" "the server"
[ "$native" ] || { go 2; quoted "Quote 2: new 2.5 (note: none)" "the request that waited"; }
quoted "Quote 1: old 1.0 (note: none)" "the answer sent before"

# ---- the client: what it would call now is another call, but those were made
sed -i 's/^    note: note .*/    note: "new " + note/; s/Quote %d/Price %d/' $d/client/p.ray
sed -i 's/old/new/' $d/client/index.html
curl -s -o /dev/null -d "sku=fig" $u/ask
until_calls 3 "the third"
[ ! "$native" ] || { go 3; quoted "Quote 3: new 2.5 (note: none)" "the third answer"; }
upgrade client ${native:+$ds} $d/client/p.ray || bad "the client: $(cat $d/out.txt)"
has "Upgraded: release 2" "the client"
quoted "<h1>new</h1>" "the client's pages"
has "Quote 1: old 1.0 (note: none)" "a reply that came before keeps its text"
[ "$native" ] || { go 3; quoted "Price 3: new 2.5 (note: none)" "a reply that comes after"; }
curl -s -o /dev/null -d "sku=apple" $u/ask
until_calls 4 "the fourth"
go 4
quoted "Price 4: new 2.5 (note: new none)" "a call of the new version"

# ---- neither calls again after a restart
kill $server $client; wait $server $client 2> /dev/null
serve --descriptor_set=$d/new.binpb; call
[ "$(cat $d/server.j.releases/current) $(cat $d/client.j.releases/current)" = "2 2" ] || bad "a restart makes a release"
sleep 0.5
until_calls 4 "after a restart"
quoted "Price 4: new 2.5 (note: new none)" "after a restart"
[ $fail = 0 ] && echo "$name: ok"
exit $fail
