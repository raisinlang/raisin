#!/bin/bash
# Saved states (host/run.mjs --journal --savestate, bin/raisinserve's): a
# restart from FILE.state must have the state, and print what comes after,
# as one replaying the whole journal; the journal keeps every line; and
# FILE.state isn't used where a replay would give another state: the
# program changed, a file it reads changed, the journal isn't the one it
# was made from, or a `.snapshot` was taken since. A program that reads
# the clock has none.
cd "$(dirname "$0")/.."
d=out/savestate
rm -rf $d; mkdir -p $d
fail=0
bad() { echo "savestate: $*"; fail=1; }
cat > $d/p.ray <<'P'
RATE = int((read_file("out/savestate/rate") ?? "0").strip())
an order on new(order, request) or matching(order, fill):
    id order_id: (request ?? order).order_id
    filled: (order.filled ?? 0) + (fill.qty ?? 0) * RATE
P
echo 1 > $d/rate
awk 'BEGIN { for (i = 1; i <= 5; i++) printf "request : struct(id = %d, order_id = %d)\n", i, i
  for (i = 1; i <= 60; i++) printf "fill : struct(id = %d, order_id = %d, qty = %d)\n", i, i % 6 + 1, i }' > $d/in
run() { node host/run.mjs --changes --journal=$d/j "$@"; }
# feed lines (with --savestate=0 a state is due after each), and keep the
# input open until a state is saved
saving() { rm -f $d/j.state; (cat "$1"; for _ in $(seq 600); do [ -s $d/j.state ] && break; sleep 0.1; done; [ -z "$2" ] || echo "$2") | run --savestate=${3:-0} ${4:-$d/p.ray} > $d/out 2> $d/err; }
state() { echo 'fill : struct(id = 99, order_id = 1, qty = 1)' > $d/more; cp $d/j $d/j0; run "$@" $d/p.ray < $d/more > $d/got 2> $d/goterr; cp $d/j0 $d/j; }
used() { [ "$(grep -c '^%request = ' $d/got)" = 2 ]; } # (the values are printed again after a restore)
exact() { # a saved state is the state of a snapshot of the lines it holds
  rm -f $d/k $d/k.*
  head -c $(head -1 $d/j.state | sed 's/.*"offset":\([0-9]*\).*/\1/') $d/j > $d/k
  echo .snapshot | node host/run.mjs --journal=$d/k $d/p.ray > /dev/null 2>&1
  cmp -s <(tail -n +2 $d/j.state) <(tail -n +2 $d/k.snapshot) || bad "$1: not the state of the lines it holds"
}
same() { # same <what> <used|replayed>: as a replay of everything
  state --savestate=1000000; cp $d/got $d/got1
  if used; then u=used; else u=replayed; fi
  [ $u = $2 ] || bad "$1: the state was $u, want $2"
  state; tail -1 $d/got1 | cmp -s - <(tail -1 $d/got) || bad "$1: a different state"
  if [ $u = replayed ]; then cmp -s $d/got $d/got1 || bad "$1: a different replay"; fi
}

node host/run.mjs $d/p.ray < /dev/null > /dev/null 2>&1 # (compiled, and the compiler too, if need be)
saving $d/in; [ -s $d/j.state ] || { bad "no state saved: $(cat $d/err)"; exit 1; }
cmp -s $d/j $d/in || bad "the journal isn't the whole input"
same "restart" used
exact "first state"
# a state made from the one before it (enough lines that one is due,
# wherever in the first input that one was made)
awk 'BEGIN { for (i = 61; i <= 300; i++) printf "fill : struct(id = %d, order_id = %d, qty = %d)\n", i, i % 6 + 1, i }' > $d/in2
cp $d/j.state $d/first
(cat $d/in2; for _ in $(seq 600); do cmp -s $d/first $d/j.state || break; sleep 0.1; done) | run --savestate=0 $d/p.ray > /dev/null 2>&1
cmp -s $d/first $d/j.state && bad "no second state saved"
cmp -s $d/j <(cat $d/in $d/in2) || bad "the journal isn't the whole input (2)"
same "second state" used
exact "second state"
echo 'fill : struct(id = 100, order_id = 2, qty = 7)' >> $d/j
same "lines after the state" used
touch -d "+1 minute" $d/p.ray; same "the program written again, the same" used
# not used:
echo 10 > $d/rate; same "a file read changed" replayed; echo 1 > $d/rate
same "changed back" used
cp $d/p.ray $d/p0; sed -i 's/fill.qty ?? 0/fill.qty ?? 1/' $d/p.ray; same "the program changed" replayed; cp $d/p0 $d/p.ray
cp $d/j $d/full; sed -i '10s/qty = 5/qty = 6/' $d/j; cmp -s $d/j $d/full && bad "the edit changed nothing"
same "the journal edited" replayed; cp $d/full $d/j
cp $d/j.state $d/keep; echo garbage > $d/j.state; same "a damaged state" replayed
LC_ALL=C sed '2s/i\([A-Z]\)/i!\1/' $d/keep > $d/j.state; cmp -s $d/keep $d/j.state && bad "the damage changed nothing"
same "a state damaged inside" replayed; cp $d/keep $d/j.state
echo .snapshot | run $d/p.ray > /dev/null 2>&1 # (the journal starts again, with the same lines)
cp $d/full $d/j; run --savestate=1000000 $d/p.ray < /dev/null 2> /dev/null | tail -1 > $d/a; run $d/p.ray < /dev/null 2> /dev/null | tail -1 | cmp -s - $d/a || bad "a snapshot since: a different state"
# events that have come before (once) are still known
rm -f $d/j $d/j.*
{ echo 'once fill.id'; cat $d/p0; } > $d/once.ray
saving $d/in "" 0 $d/once.ray; [ -s $d/j.state ] || bad "once: no state saved: $(cat $d/err)"
echo 'fill : struct(id = 1, order_id = 2, qty = 1)' | run --savestate=1000000 $d/once.ray 2> /dev/null > $d/got
used && [ "$(tail -1 $d/got)" = '%fill ~ 1' ] || bad "once: a repeat after a restart: $(tail -1 $d/got)"
# a program that reads the clock
rm -f $d/j $d/j.*
{ echo 'T = time.now().year'; cat $d/p0; } > $d/clock.ray
(cat $d/in; sleep 4) | run --savestate=0 $d/clock.ray > /dev/null 2> $d/err
[ -e $d/j.state ] && bad "a program that reads the clock has a saved state"
[ -s $d/err ] && grep -q "wasn't saved" $d/err && bad "$(cat $d/err)"
# the files that the program wrote stay as it left them: startup's values
# aren't those of the state restored
cat > $d/files.ray <<'P'
def put(n):
    write_file("out/savestate/total", str(n))
    return n

total : put((total ?? 0) + (fill.qty ?? 0))
an old_fill:
    id id: fill.id
P
rm -f $d/j $d/j.*
echo "fill : struct(id = 1, qty = 6)" > $d/in3
saving $d/in3 "" 0 $d/files.ray
[ "$(cat $d/total)" = 6 ] || bad "the file: $(cat $d/total)"
run --savestate=1000000 $d/files.ray < /dev/null > $d/got 2>&1
grep -q '%total = 6' $d/got && ! grep -q '%fill +' $d/got || bad "the state wasn't used: $(cat $d/got)"
[ "$(cat $d/total)" = 6 ] || bad "the file after a restart: $(cat $d/total)"
# in shards: each copy's state, and the router's
rm -f $d/j $d/j.*
cat > $d/shards.ray <<'P'
an order:
    id id: request.id
    id request_id: request.id
    qty: request.qty
    n: (order.n ?? 0) + 1
word : "none"
said : struct(text = word)
P
{ echo 'word : "a"'; awk 'BEGIN { for (i = 1; i <= 60; i++) printf "request : struct(qty = %d)\n", i; for (i = 3; i <= 60; i += 4) printf "request : struct(id = %d, qty = 0)\n", i }'; echo 'word : "b"'; } > $d/in4
saving $d/in4 "" 0 "--shards=3 $d/shards.ray"; [ -s $d/j.state ] || bad "shards: no state saved: $(cat $d/err)"
cmp -s <(grep -c . $d/j) <(grep -c . $d/in4) || bad "shards: the journal isn't the whole input"
echo 'request : struct(qty = 7)' > $d/more
after() { # after <shards> <used|replayed> [option]
  cp $d/j $d/j0; run --shards=$1 --savestate=1000000 $3 $d/shards.ray < $d/more 2> $d/goterr | grep '^%order +' > $d/got; mv $d/j0 $d/j
  if [ $(grep -c . $d/got) = 1 ]; then u=used; else u=replayed; fi
  [ $u = $2 ] || bad "$1 shards $3: the state was $u, want $2: $(cat $d/goterr)"
  [ "$(tail -1 $d/got)" = '%order + struct(id = 61, n = 1, qty = 7, request_id = 61)' ] || bad "$1 shards $3: after a restart: $(tail -1 $d/got)"
}
after 3 used; after 3 used --releases; after 2 replayed; rm -rf $d/j.releases
rm -f $d/k $d/k.*
head -c $(head -1 $d/j.state | sed 's/.*"offset":\([0-9]*\).*/\1/') $d/j > $d/k
echo .snapshot | node host/run.mjs --journal=$d/k --shards=3 $d/shards.ray > /dev/null 2>&1
cmp -s <(tail -n +2 $d/j.state) <(tail -n +2 $d/k.snapshot) || bad "shards: not the state of the lines it holds"
[ $fail = 0 ] && echo "savestate: ok"
exit $fail
