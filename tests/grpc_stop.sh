#!/bin/sh
# Test of gRPC health checks, and of stopping bin/raisinserve (EXTENSIONS.md,
# "gRPC"): tests/grpc_once/once.ray serves shop.Shop/Place, whose answers
# wait for a form, and tests/grpc/caller.ray calls it. The server is told to
# stop (SIGTERM) while a request waits: it says NOT_SERVING, takes no other,
# answers that one, and ends. Then the caller is, while its call waits: it
# gets the reply, which is there after a restart. And a server whose program
# is killed says NOT_SERVING.
cd "$(dirname "$0")/.."
serve=${RAISINSERVE:-bin/raisinserve} # or "bin/raisin serve"
if ! command -v curl > /dev/null; then
  echo "grpc stop: skipped (no curl)"; exit 0
fi
mkdir -p out
(cd host && go build -o ../out/healthclient ./serve/healthclient) || exit 1
base=${GRPC_STOP_PORT:-18610}
grpc=localhost:$((base + 1)); u=http://localhost:$((base + 2)); s=http://localhost:$((base + 3))
ds=--descriptor_set=examples/grpc/shop.binpb
rm -rf out/grpc_stop.journal*
fail=0
bad() { echo "grpc stop: $*"; fail=1; }
is() { # is <what> <got> <expected>
  [ "$2" = "$3" ] || bad "$1: got '$2', not '$3'"
}
up() { # up <url> <log>
  for _ in $(seq 150); do
    curl -s -o /dev/null $1/ && return
    sleep 0.2
  done
  bad "a server did not start"; sed 's/^/    /' $2; exit 1
}
serve() {
  $serve --journal=none --addr=${s#http://} $ds --grpc=$grpc --grpc_timeout=20s tests/grpc_once/once.ray > out/grpc_stop_server.log 2>&1 &
  server=$!
  up $s out/grpc_stop_server.log
}
call() {
  $serve --addr=${u#http://} $ds --journal=out/grpc_stop.journal --grpc_target=$grpc --grpc_timeout=20s \
    tests/grpc/caller.ray > out/grpc_stop_caller.log 2>&1 &
  caller=$!
  up $u out/grpc_stop_caller.log
}
lines() { # lines <url> <n>: wait until the page has n lines
  for _ in $(seq 100); do
    [ "$(curl -s $1/ | grep -c '^<p>')" -ge "$2" ] && return
    sleep 0.1
  done
}
ended() { # ended <pid>: wait for it, 10 s at most
  for _ in $(seq 100); do
    kill -0 $1 2> /dev/null || { wait $1; return; }
    sleep 0.1
  done
  return 99
}
order() { curl -s -o /dev/null -d "customer=$1&sku=pear" $u/order; }
release() { curl -s -o /dev/null -d "Place_request_id=1" $s/release; }
health() { out/healthclient $grpc "$@"; }
serve; call
trap 'kill -9 $server $caller 2> /dev/null; wait $server $caller 2> /dev/null' EXIT

is "the server" "$(health)" SERVING
is "a service" "$(health shop.Shop)" SERVING
is "a service that isn't served" "$(health shop.Prices)" NotFound

# the server stops, with a request waiting
out/healthclient --watch $grpc shop.Shop > out/grpc_stop.watch & watch=$!
sleep 0.5
order bob; lines $s 1
kill $server
for _ in $(seq 50); do grep -q NOT_SERVING out/grpc_stop.watch && break; sleep 0.1; done
order cy; lines $u 1   # not taken
kill -0 $server 2> /dev/null || bad "the server ended before it had answered"
release; lines $u 2
ended $server; is "the server's exit status" $? 0
wait $watch
is "the watch" "$(tr '\n' ' ' < out/grpc_stop.watch)" "SERVING NOT_SERVING ended: Canceled "
is "the answers" "$(curl -s $u/ | grep '^<p>' | sed 's/.*Place \([0-9]*\)[^:]*: \([^:,]*\).*/\1 \2/' | sort | tr '\n' ' ')" "1 bob 2 UNAVAILABLE "

# the caller stops, with a call waiting
serve
order di; lines $s 1
kill $caller; sleep 0.5
kill -0 $caller 2> /dev/null || bad "the caller ended before its call had"
release
ended $caller; is "the caller's exit status" $? 0
call
is "the reply after a restart" "$(curl -s $u/ | grep -c 'Place 3 .*di, placed')" 1

# a second SIGTERM doesn't wait
order ed; lines $s 2
kill $server; sleep 0.5; kill $server
ended $server; is "the exit status after two" $? 0

if [ "$serve" = bin/raisinserve ]; then # (else that is the server)
  # the program ends by itself (with the process that it runs in)
  serve
  kill -9 $(pgrep -P $server -f serve_node.mjs)
  for _ in $(seq 50); do [ "$(health)" = NOT_SERVING ] && break; sleep 0.1; done
  is "without its program" "$(health)" NOT_SERVING
fi
[ $fail = 0 ] && echo "grpc stop: ok"
exit $fail
