#!/bin/sh
# Test of `take a M_request on unique f` (EXTENSIONS.md, "Repeated events") in
# bin/raisinserve's gRPC: tests/grpc_once/once.ray serves shop.Shop/Place,
# and tests/grpc/caller.ray calls it, driven by forms posted with curl. A
# request repeated before the first is answered waits for that answer;
# repeated after, it has it at once; one with the same name and other
# content is ALREADY_EXISTS.
cd "$(dirname "$0")/.."
serve=${RAISINSERVE:-bin/raisinserve} # or "bin/raisin serve"
if ! command -v curl > /dev/null; then
  echo "grpc once: skipped (no curl)"; exit 0
fi
mkdir -p out
base=${GRPC_ONCE_PORT:-18580}
p1=$((base + 1)); http=$((base + 2)); shttp=$((base + 3))
u=http://localhost:$http
s=http://localhost:$shttp
ds=--descriptor_set=examples/grpc/shop.binpb
$serve --journal=none --addr=localhost:$shttp $ds --grpc=localhost:$p1 --grpc_timeout=20s tests/grpc_once/once.ray > out/grpc_once_server.log 2>&1 &
server=$!
$serve --journal=none --addr=localhost:$http $ds --grpc_target=shop.Shop=localhost:$p1 --grpc_target=shop.Prices=localhost:$p1 \
  --grpc_timeout=20s tests/grpc/caller.ray > out/grpc_once_caller.log 2>&1 &
caller=$!
trap 'kill $server $caller 2> /dev/null; wait $server $caller 2> /dev/null' EXIT
up=0
for _ in $(seq 150); do
  curl -s -o /dev/null $u/ && curl -s -o /dev/null $s/ && { up=1; break; }
  sleep 0.2
done
if [ $up = 0 ]; then
  echo "grpc once: the servers did not start"; sed 's/^/    /' out/grpc_once_*.log; exit 1
fi
# lines <url> <n>: wait until the page has n lines
lines() {
  for _ in $(seq 100); do
    [ "$(curl -s $1/ | grep -c '^<p>')" -ge "$2" ] && return
    sleep 0.1
  done
}
order() { curl -s -o /dev/null -d "$1" $u/order; }
order 'customer=bob&sku=pear&qty=3'
lines $s 1
order 'customer=bob&sku=pear&qty=3'       # repeated: waits too
sleep 1
early=$(curl -s $u/ | grep -c '^<p>')     # (nothing is answered yet)
curl -s -o /dev/null -d 'Place_request_id=1' $s/release
lines $u 2
order 'customer=bob&sku=pear&qty=3'       # repeated: answered at once
lines $u 3
order 'customer=bob&sku=pear&qty=4'       # not the same request
lines $u 4
{ echo "early: $early"; curl -s $u/ | grep '^<p>' | sed 's/&quot;/"/g' | sort; } > out/grpc_once.got
if cmp -s tests/grpc_once/once.out out/grpc_once.got; then
  echo "grpc once: ok"
else
  echo "grpc once: MISMATCH (expected vs got)"
  diff tests/grpc_once/once.out out/grpc_once.got | sed 's/^/    /'
  exit 1
fi
