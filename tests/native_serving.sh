#!/bin/bash
# Native servers (raisin build --serve, design/native.md), but for what the tests of any server
# test, which run with them too (RAISIN_SERVE=tests/native_serve.sh): that one needs nothing but
# its file, that a journal goes over from V8 to native code, and how one switches to another.
cd "$(dirname "$0")/.."
root=$PWD
d=$root/out/native_serving
rm -rf "$d"; mkdir -p "$d/src" "$d/run"
export OPT=${OPT:-Debug} PARTS=${PARTS:-1}
port=${NATIVE_PORT:-18520}
u=http://localhost:$port
fail=0
pid=
trap '[ -z "$pid" ] || kill $pid 2> /dev/null' EXIT
bad() { echo "native serving: $*"; { tail -n 20 "$d/log"; tail -n 20 "$d/out"; } | sed 's/^/    /'; fail=1; }
has() { grep -qF -- "$2" "$3" || bad "$1: no \"$2\""; }
start() {
  "$@" > "$d/log" 2>&1 &
  pid=$!
  for _ in $(seq 300); do
    curl -s -o /dev/null $u/ && return 0
    kill -0 $pid 2> /dev/null || break
    sleep 0.1
  done
  bad "$1 did not start"; exit 1
}
stop() { kill $pid; wait $pid 2> /dev/null; pid=; }
page() { curl -s $u/ > "$d/out"; has "$1" "$2" "$d/out"; }
order() { curl -s -o /dev/null -w '%{http_code}' -d "id=$1&qty=$2" $u/order_in; }

cat > "$d/src/shop.ray" <<'P'
take an order_in on held id

an order from(order_in):
    id order_in_id: order_in.id
    qty: int(order_in.qty)

give total: sum([o.qty for o in order])
P
cat > "$d/src/index.html" <<'P'
<title>Shop</title>
<link rel="stylesheet" href="shop.css">
<p>Total: $total</p>
<form method="post" action="/order_in"><input name="id"><input name="qty"></form>
P
echo 'p { color: green }' > "$d/src/shop.css"
sed 's/o.qty for/o.qty * 10 for/' "$d/src/shop.ray" > "$d/src/two.ray"
for p in shop two; do bin/raisin build --serve "$d/src/$p.ray" -o "$d/run/$p" > "$d/$p.txt" 2>&1 & done; wait
for p in shop two; do [ -x "$d/run/$p" ] || { cat "$d/$p.txt"; exit 1; }; done
sed -i 's/$total/$totl/' "$d/src/index.html"
bin/raisin build --serve "$d/src/shop.ray" -o "$d/run/bad" > "$d/out" 2>&1 && bad "a page that reads what isn't there was built"
has "a page's mistake" "totl" "$d/out"
sed -i 's/$totl/$total/' "$d/src/index.html"

# ---- V8's server first, then the native one
start bin/raisin serve --addr=localhost:$port --journal="$d/run/j" "$d/src/shop.ray"
[ "$(order 1 2)$(order 2 3)" = 303303 ] || bad "orders in V8"
page "in V8" "Total: 5"
stop
( cd "$d/run" && ./shop --addr=localhost:$port --journal=j > "$d/out" 2>&1 ) && bad "a native server went over from V8's by itself"
has "from V8's by itself" "bin/raisin serve" "$d/out"
mv "$d/src" "$d/moved" # (it needs none of its sources)
start bin/raisin serve --addr=localhost:$port --journal="$d/run/j" "$d/run/shop"
page "from V8 to native" "Total: 5"
[ "$(order 3 1)" = 303 ] || bad "an order after it went over"
page "after it went over" "Total: 6"
stop

# ---- alone, in its directory
cd "$d/run"
start ./shop --addr=localhost:$port --journal=j
page "alone" "Total: 6"
curl -s $u/shop.css > "$d/out"; has "a file" "color: green" "$d/out"

# ---- another one while it serves, and back
./two --journal=j --upgrade=check > "$d/out" 2>&1 || bad "an upgrade's check"
page "after the check" "Total: 6"
./two --journal=j --upgrade > "$d/out" 2>&1 || bad "an upgrade"
page "after the upgrade" "Total: 60"
[ "$(order 4 1)" = 303 ] || bad "an order after the upgrade"
page "an order after the upgrade" "Total: 70"
./two --journal=j --rollback > "$d/out" 2>&1 || bad "a rollback"
page "after the rollback" "Total: 7"
./two --journal=j --backup=b > "$d/out" 2>&1 || bad "a backup"
stop
./shop --journal=r --restore=b > "$d/out" 2>&1 || bad "a restore"
start ./shop --addr=localhost:$port --journal=r
page "restored" "Total: 7"
stop
[ $fail = 1 ] || echo "native serving: ok"
exit $fail
