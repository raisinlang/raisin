#!/bin/sh
# Test of gRPC in bin/raisin serve (EXTENSIONS.md, "gRPC"): runs
# examples/grpc/prices.ray (a server), examples/grpc/shop.ray (a server
# that calls prices) and tests/grpc/caller.ray (a client, driven by
# posting forms to it with curl), and compares the caller's page, which
# shows the replies and failures, with tests/grpc/caller.out. Then stops
# the price server, and the shop, and checks the failures; and last,
# serves prices with tests/grpc/quotes.ray, which answers a request whose
# update fails with a response made from `transaction`, and the shop with
# tests/grpc/refused.ray, whose refusals carry the text of its fail().
cd "$(dirname "$0")/.."
serve=${RAISIN_SERVE:-bin/raisin serve}
if ! command -v curl > /dev/null; then
  echo "grpc: skipped (no curl)"; exit 0
fi
mkdir -p out
base=${GRPC_PORT:-18560}
p1=$((base + 1)); p2=$((base + 2)); http=$((base + 3))
u=http://localhost:$http
ds=--descriptor_set=examples/grpc/shop.binpb
$serve --journal=none --addr=none $ds --grpc=localhost:$p1 examples/grpc/prices.ray > out/grpc_prices.log 2>&1 &
prices=$!
$serve --journal=none --addr=none $ds --grpc=localhost:$p2 --grpc_target=shop.Prices=localhost:$p1 --grpc_timeout=3s \
  examples/grpc/shop.ray > out/grpc_shop.log 2>&1 &
shop=$!
$serve --journal=none --addr=localhost:$http $ds --grpc_target=shop.Shop=localhost:$p2 --grpc_target=shop.Prices=localhost:$p1 \
  --grpc_timeout=3s tests/grpc/caller.ray > out/grpc_caller.log 2>&1 &
caller=$!
# (and wait for them to end: the next run listens on the same ports)
trap 'kill $prices $shop $caller 2> /dev/null; wait $prices $shop $caller 2> /dev/null' EXIT
# (all three: a native server may be built after the others, tests/native_quick.sh)
up=0
for _ in $(seq 150); do
  curl -s -o /dev/null $u/ && grep -q '^raisin[a-z]*: grpc://' out/grpc_prices.log && grep -q '^raisin[a-z]*: grpc://' out/grpc_shop.log && { up=1; break; }
  sleep 0.2
done
if [ $up = 0 ]; then
  echo "grpc: the servers did not start"; sed 's/^/    /' out/grpc_*.log; exit 1
fi
# post <path> <form> <lines>: post, then wait until the page has that many lines
post() {
  curl -s -o /dev/null -d "$2" $u/$1
  for _ in $(seq 100); do
    [ "$(curl -s $u/ | grep -c '^<p>')" -ge "$3" ] && return
    sleep 0.1
  done
}
post order 'customer=bob&sku=pear&qty=3' 1
post order 'customer=cy&sku=kiwi&qty=2&n=2' 2
post ask 'sku=plum' 3
post order 'customer=di&n=0' 4          # no items: the shop refuses it
post order 'customer=gil&sku=pear' 5   # neither buys nor sells: refused
post order 'customer=hal&sku=pear' 6   # no contact
kill $prices; wait $prices 2> /dev/null
post order 'customer=ed&sku=pear' 7    # the shop gets no price: no answer in time
kill $shop; wait $shop 2> /dev/null
post order 'customer=fay' 8            # no shop
# a price server whose answer to a request that fails is made from
# `transaction` (tests/grpc/quotes.ray), where prices.ray was
$serve --journal=none --addr=none $ds --grpc=localhost:$p1 tests/grpc/quotes.ray > out/grpc_quotes.log 2>&1 &
quotes=$!
trap 'kill $prices $shop $caller $quotes 2> /dev/null; wait $prices $shop $caller $quotes 2> /dev/null' EXIT
for _ in $(seq 150); do
  grep -q '^raisin[a-z]*: grpc://' out/grpc_quotes.log && break
  sleep 0.2
done
post ask 'sku=kiwi' 9                  # no price: the update fails, and transaction answers it
post ask 'sku=pear' 10
# the shop is tests/grpc/refused.ray, which refuses requests with fail(),
# with a caller of its own (the first one's connection waits before it is
# tried again)
curl -s $u/ > out/grpc_caller.raw
$serve --journal=none --addr=none $ds --grpc=localhost:$p2 --grpc_target=shop.Prices=localhost:$p2 --grpc_timeout=3s \
  tests/grpc/refused.ray > out/grpc_refused.log 2>&1 &
refused=$!
trap 'kill $prices $shop $caller $quotes $refused 2> /dev/null; wait $prices $shop $caller $quotes $refused 2> /dev/null' EXIT
for _ in $(seq 150); do
  grep -q '^raisin[a-z]*: grpc://' out/grpc_refused.log && break
  sleep 0.2
done
kill $caller; wait $caller 2> /dev/null
$serve --journal=none --addr=localhost:$http $ds --grpc_target=shop.Shop=localhost:$p2 --grpc_target=shop.Prices=localhost:$p2 \
  --grpc_timeout=3s tests/grpc/caller.ray > out/grpc_caller2.log 2>&1 &
caller=$!
for _ in $(seq 150); do
  curl -s -o /dev/null $u/ && break
  sleep 0.2
done
post order 'customer=ida&sku=pear' 1          # accepted
post order 'customer=jo&sku=nut' 2            # a lone variable fails, and order.left
post order 'customer=kim&sku=pear&qty=500' 3  # a field that nothing reads
post order 'customer=lou&sku=fig' 4           # the answer fails, in the reply's update
post order 'customer=max&sku=kiwi' 5          # not by fail(): the field's name only
{ cat out/grpc_caller.raw; echo '== refused.ray'; curl -s $u/; } | sed -e 's/&quot;/"/g' -e 's/127\.0\.0\.1:[0-9]*/ADDR/g' -e 's/\[::1\]:[0-9]*/ADDR/g' -e 's/DEADLINE_EXCEEDED: [^(]*(/DEADLINE_EXCEEDED: ... (/' > out/grpc_caller.got
if cmp -s tests/grpc/caller.out out/grpc_caller.got; then
  echo "grpc: ok ($(wc -l < out/grpc_caller.got | tr -d ' ') answers)"
else
  echo "grpc: MISMATCH (expected vs got)"
  diff tests/grpc/caller.out out/grpc_caller.got | sed 's/^/    /'
  exit 1
fi
