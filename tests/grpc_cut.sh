#!/bin/sh
# Test that a call to another server that was cut off when bin/raisinserve
# ended is told to the program as failed at the next start (EXTENSIONS.md,
# "gRPC"): tests/grpc_once/once.ray serves shop.Shop/Place, whose answers wait
# for a form, and tests/grpc/caller.ray, with a journal, calls it and is
# killed.
cd "$(dirname "$0")/.."
serve=${RAISINSERVE:-bin/raisinserve} # or "bin/raisin serve"
if ! command -v curl > /dev/null; then
  echo "grpc cut: skipped (no curl)"; exit 0
fi
mkdir -p out
base=${GRPC_CUT_PORT:-18620}
grpc=localhost:$((base + 1)); u=http://localhost:$((base + 2)); s=http://localhost:$((base + 3))
ds=--descriptor_set=examples/grpc/shop.binpb
j=out/grpc_cut.journal
rm -rf $j*
fail=0
bad() { echo "grpc cut: $*"; fail=1; }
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
call() {
  $serve --addr=${u#http://} $ds --journal=$j --grpc_target=$grpc --grpc_timeout=20s \
    tests/grpc/caller.ray > out/grpc_cut_caller.log 2>&1 &
  caller=$!
  up $u out/grpc_cut_caller.log
}
again() { # again [command]: kill the caller, do that, and start it again
  runs=$(pgrep -P $caller) # (its program: it ends an update that it is in)
  kill -9 $caller; wait $caller 2> /dev/null
  for p in $runs; do while kill -0 $p 2> /dev/null; do sleep 0.1; done; done
  "$@"
  call
}
lines() { # lines <url> <n>: wait until the page has n lines
  for _ in $(seq 100); do
    [ "$(curl -s $1/ | grep -c '^<p>')" -ge "$2" ] && return
    sleep 0.1
  done
}
order() { curl -s -o /dev/null -d "customer=$1&sku=pear" $u/order; }
release() { curl -s -o /dev/null -d "Place_request_id=$1" $s/release; }
# what the caller shows: "1 bob" for a reply, "1 UNAVAILABLE" for a failure
shown() { curl -s $u/ | grep '^<p>' | sed 's/.*Place \([0-9]*\)[^:]*: \([^:,]*\).*/\1 \2/' | sort -n | tr '\n' ' '; }

$serve --journal=none --addr=${s#http://} $ds --grpc=$grpc tests/grpc_once/once.ray > out/grpc_cut_server.log 2>&1 &
server=$!
trap 'kill -9 $server $caller 2> /dev/null; wait $server $caller 2> /dev/null' EXIT
up $s out/grpc_cut_server.log
call

order ann; lines $s 1; release 1; lines $u 1
order bob; lines $s 2
again true
is "a call cut off" "$(shown)" "1 ann 2 UNAVAILABLE "
again true
is "told once" "$(shown)" "1 ann 2 UNAVAILABLE "

# killed before it was sent (nothing says that it was)
order cy; lines $s 3
again sed -i.bak '/"call":"Place"/d' $j.calls
is "a call never made" "$(shown)" "1 ann 2 UNAVAILABLE 3 UNAVAILABLE "

# killed when the reply had come, before it was in the journal
order di; lines $s 4
over() { printf '{"done":"[\\"Place\\",4]","at":%d}\n' $(($(wc -c < $j) + 1)) >> $j.calls; }
again over
is "a reply that was lost" "$(shown)" "1 ann 2 UNAVAILABLE 3 UNAVAILABLE 4 UNAVAILABLE "

# a journal from before calls were kept: those it has are over
again rm $j.calls
is "without FILE.calls" "$(shown)" "1 ann 2 UNAVAILABLE 3 UNAVAILABLE 4 UNAVAILABLE "
order ed; lines $s 5; release 5; lines $u 5
is "the next call" "$(shown)" "1 ann 2 UNAVAILABLE 3 UNAVAILABLE 4 UNAVAILABLE 5 ed "

# a backup restored up to just before a reply, which the server had for long
again true
restored() {
  rm -rf $j.backup
  { $serve --journal=$j --backup=$j.backup
    n=$(grep -n '"ed"' $j | tail -1 | cut -d: -f1)
    rm -rf $j $j.[!b]*
    $serve --journal=$j --restore=$j.backup --until=$((n - 1)); } > out/grpc_cut_backup.log 2>&1 || cat out/grpc_cut_backup.log
}
again restored
is "a reply left out by --until" "$(shown)" "1 ann 2 UNAVAILABLE 3 UNAVAILABLE 4 UNAVAILABLE 5 UNAVAILABLE "
[ $fail = 0 ] && echo "grpc cut: ok"
exit $fail
