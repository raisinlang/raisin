#!/bin/bash
# The commands that ask the servers of a cluster, given in the server's directory: its files are found there
# without --journal, --join or --cluster. tests/cluster_commands.sh native: a native server's.
cd "$(dirname "$0")/.."
root=$PWD
d=$root/out/cluster_commands
rm -rf "$d"; mkdir -p "$d"
port=${CLUSTER_COMMANDS_PORT:-19810}
cat > "$d/shop.ray" <<'P'
take an order

give a charge:
    id order_id: order.id
    symbol: order.symbol
P
echo '<form method="post" action="/order"><input name="symbol" required></form><p $for="charge">$charge.symbol</p>' > "$d/index.html"
cd "$d"
if [ "${1:-}" = native ]; then
  OPT=Debug PARTS=1 "$root/bin/raisin" build --serve shop.ray > build.txt 2>&1 || { cat build.txt; exit 1; }
  serve=./shop program=
else
  serve="$root/bin/raisin serve" program=shop.ray
fi
fail=0
$serve --addr=localhost:$port --join=localhost:$((port + 1)) --address=localhost:$((port + 1)) --independent-by=symbol --groups=2 $program < /dev/null > log 2>&1 &
pid=$!
trap 'kill $pid 2> /dev/null; wait $pid 2> /dev/null' EXIT
for _ in $(seq 300); do
  grep -q "raisin: http" log && break
  kill -0 $pid 2> /dev/null || break
  sleep 0.1
done
asks() { # what it says, and the option
  out=$(timeout 60 $serve $2 $program 2>&1)
  case "$out" in *"$1"*) ;; *) echo "cluster commands: $2: no \"$1\" in: $out"; fail=1 ;; esac
}
asks "leads 1,2" --servers
asks "1 server" --load
asks "nothing is moved" --balance=now
asks "group 1 is divided" --divide=1
asks "leads 1,2,3" --servers
[ $fail = 0 ] && echo "cluster commands: ok" || { tail -5 log; exit 1; }
