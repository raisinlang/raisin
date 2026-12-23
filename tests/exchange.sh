#!/bin/sh
# Test of examples/exchange/: serves it over gRPC, and drives it with
# tests/exchange/caller.ray (a client, by posting forms to it with curl).
# Compares the client's page, which shows the answers, and the exchange's,
# which shows the book, with tests/exchange/exchange.out.
cd "$(dirname "$0")/.."
if ! command -v curl > /dev/null; then
  echo "exchange: skipped (no curl)"; exit 0
fi
mkdir -p out
base=${EXCHANGE_PORT:-18600}
grpc=$((base + 1)); book=http://localhost:$((base + 2)); u=http://localhost:$((base + 3))
ds=--descriptor_set=examples/exchange/fix.binpb
bin/raisinserve --addr=${book#http://} $ds --grpc=localhost:$grpc examples/exchange/exchange.ray > out/exchange_server.log 2>&1 &
server=$!
bin/raisinserve --addr=${u#http://} $ds --grpc_target=localhost:$grpc tests/exchange/caller.ray > out/exchange_caller.log 2>&1 &
caller=$!
trap 'kill $server $caller 2> /dev/null; wait $server $caller 2> /dev/null' EXIT
up=0
for _ in $(seq 150); do
  curl -s -o /dev/null $u/ && curl -s -o /dev/null $book/ && { up=1; break; }
  kill -0 $server 2> /dev/null && kill -0 $caller 2> /dev/null || break
  sleep 0.2
done
if [ $up = 0 ]; then
  echo "exchange: the servers did not start"; sed 's/^/    /' out/exchange_*.log; exit 1
fi
n=0
# post <path> <form>: post, then wait for the answer (one line more)
post() {
  n=$((n + 1))
  curl -s -o /dev/null -d "$2" $u/$1
  for _ in $(seq 100); do
    [ "$(curl -s $u/ | grep -c '^<p>')" -ge $n ] && return
    sleep 0.1
  done
}
post enter 'cl_ord_id=S1&side=SIDE_SELL&qty=5&price=10.5'
post enter 'cl_ord_id=S2&side=SIDE_SELL&qty=5&price=10'
post enter 'cl_ord_id=S3&side=SIDE_SELL&qty=5&price=10'
post enter 'cl_ord_id=S4&side=SIDE_SELL&qty=5&price=9&symbol=OTHER'
post enter 'cl_ord_id=B1&side=SIDE_BUY&qty=4&price=9.5'      # crosses nothing
post enter 'cl_ord_id=B2&side=SIDE_BUY&qty=8&price=10'       # all of S2 (the older), then some of S3
post status 'cl_ord_id=S3'
post enter 'cl_ord_id=B3&side=SIDE_BUY&qty=20&price=10.5'    # what is left of S3, then S1; the rest stays
post cancel 'cl_ord_id=C1&orig_cl_ord_id=B3'
post status 'cl_ord_id=B3'
post enter 'cl_ord_id=S5&side=SIDE_SELL&qty=1&price=9'       # at B1's price, not its own (B3 is gone)
post cancel 'cl_ord_id=C2&orig_cl_ord_id=S1'                 # filled already
post cancel 'cl_ord_id=C3&orig_cl_ord_id=nope'
post status 'cl_ord_id=nope'
post enter 'cl_ord_id=B1&side=SIDE_BUY&qty=1&price=1'        # a name used before
post enter 'cl_ord_id=X1&side=SIDE_BUY&qty=0&price=1'
post enter 'cl_ord_id=X2&side=SIDE_UNSPECIFIED&qty=1&price=1'
post enter 'cl_ord_id=X3&side=SIDE_BUY&qty=1&price=1&ord_type=ORD_TYPE_UNSPECIFIED'
{ curl -s $u/ | grep '^<p>'; curl -s $book/ | grep '<td>'; } | sed -e 's/&quot;/"/g' -e 's/ at examples[^ <]*//' > out/exchange.got
if cmp -s tests/exchange/exchange.out out/exchange.got; then
  echo "exchange: ok ($n answers)"
else
  echo "exchange: MISMATCH (expected vs got)"
  diff tests/exchange/exchange.out out/exchange.got | sed 's/^/    /'
  exit 1
fi
