#!/bin/sh
# Test of examples/exchange/, and of gRPC methods that answer with a
# stream, served and called: serves it over gRPC, and drives it with
# tests/exchange/caller.ray (its clients, by posting forms to it with curl).
# Compares the clients' page, which shows the reports and answers, and the
# exchange's, which shows the book, with tests/exchange/exchange.out.
cd "$(dirname "$0")/.."
serve=${RAISINSERVE:-bin/raisinserve} # or "bin/raisin serve"
if ! command -v curl > /dev/null; then
  echo "exchange: skipped (no curl)"; exit 0
fi
mkdir -p out
base=${EXCHANGE_PORT:-18600}
grpc=$((base + 1)); book=http://localhost:$((base + 2)); u=http://localhost:$((base + 3))
ds=--descriptor_set=examples/exchange/fix.binpb
$serve --journal=none --addr=${book#http://} $ds --grpc=localhost:$grpc examples/exchange/exchange.ray > out/exchange_server.log 2>&1 &
server=$!
$serve --journal=none --addr=${u#http://} $ds --grpc_target=localhost:$grpc tests/exchange/caller.ray > out/exchange_caller.log 2>&1 &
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
# post <lines> <path> <form>: post, then wait for that many lines more
n=0
post() {
  n=$((n + $1))
  curl -s -o /dev/null -d "$3" $u/$2
  for _ in $(seq 100); do
    [ "$(curl -s $u/ | grep -c '^<p>')" -ge $n ] && return
    sleep 0.1
  done
}
post 0 logon 'client=ANN'
post 0 logon 'client=BOB'
sleep 1   # (nothing says that they are there)
post 2 enter 'client=ANN&cl_ord_id=S1&side=SIDE_SELL&qty=5&price=10.5'
post 2 enter 'client=ANN&cl_ord_id=S2&side=SIDE_SELL&qty=5&price=10'
post 1 enter 'client=CY&cl_ord_id=S3&side=SIDE_SELL&qty=5&price=10'      # CY doesn't ask for reports
post 2 enter 'client=ANN&cl_ord_id=S4&side=SIDE_SELL&qty=9007199254740993&price=9&symbol=OTHER'   # (more than a double holds)
post 2 enter 'client=BOB&cl_ord_id=B1&side=SIDE_BUY&qty=4&price=9.5'     # crosses nothing
post 5 enter 'client=BOB&cl_ord_id=B2&side=SIDE_BUY&qty=8&price=10'      # all of S2 (the older), then some of S3
post 5 enter 'client=BOB&cl_ord_id=B3&side=SIDE_BUY&qty=20&price=10.5'   # what is left of S3, then S1; the rest stays
post 1 cancel 'client=ANN&cl_ord_id=C1&orig_cl_ord_id=B3'                # not Ann's
post 2 cancel 'client=BOB&cl_ord_id=C2&orig_cl_ord_id=B3'
post 4 enter 'client=ANN&cl_ord_id=S5&side=SIDE_SELL&qty=1&price=9'      # at B1's price, not its own (B3 is gone)
post 1 cancel 'client=ANN&cl_ord_id=C3&orig_cl_ord_id=S1'                # filled already
post 1 cancel 'client=ANN&cl_ord_id=C4&orig_cl_ord_id=nope'
post 1 enter 'client=ANN&cl_ord_id=B1&side=SIDE_BUY&qty=1&price=1'       # a name used before
post 1 enter 'client=ANN&cl_ord_id=X1&side=SIDE_BUY&qty=0&price=1'
post 1 enter 'client=ANN&cl_ord_id=X2&side=SIDE_UNSPECIFIED&qty=1&price=1'
post 1 enter 'client=ANN&cl_ord_id=X3&side=SIDE_BUY&qty=1&price=1&ord_type=ORD_TYPE_UNSPECIFIED'
curl -s $book/ | grep '<td>' > out/exchange.book
kill $server; wait $server 2> /dev/null
post 3 logon 'client=DI'     # Ann's and Bob's streams fail, as does Di's
$serve --journal=none --addr=none $ds --grpc=localhost:$grpc tests/exchange/bad.ray 2>&1 | sed -n 's/^raisin: /raisinserve: /; /^raisinserve/p' > out/exchange.bad
{ curl -s $u/ | grep '^<p>'; cat out/exchange.book; cat out/exchange.bad; } | sed -e 's/&quot;/"/g' -e 's/ at examples[^ <]*//' > out/exchange.got
if cmp -s tests/exchange/exchange.out out/exchange.got; then
  echo "exchange: ok ($n reports and answers)"
else
  echo "exchange: MISMATCH (expected vs got)"
  diff tests/exchange/exchange.out out/exchange.got | sed 's/^/    /'
  exit 1
fi
