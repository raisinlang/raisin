#!/bin/bash
# Test of partitions (EXTENSIONS.md, "Partitions"): host/partition.mjs's
# plans of the examples against tests/partition/plans/; a run of
# tests/partition/shop.ray with --shards=3 against its expected output
# (tests/partition/shop.out, .err: as a run as one, but for the
# differences the section lists); a sharded run equal to a run as one on
# input those differences don't touch; the same for a program with time
# and a reader of transaction (tests/partition/timed.ray); and a sharded run interrupted and
# restarted on its journal, equal to one run on all the input.
cd "$(dirname "$0")/.."
mkdir -p out
fail=0
n=0
for f in examples/order/order.ray examples/tasks/tasks.ray examples/grpc/shop.ray examples/grpc/prices.ray \
    examples/spa/spa.ray examples/payment/payment.ray tests/serve/txn/shop.ray \
    tests/extensions/reactive_transaction.ray tests/extensions/reactive_time.ray tests/partition/shop.ray tests/partition/edge.ray tests/partition/timed.ray tests/partition/once.ray tests/partition/keep.ray tests/partition/cases.ray tests/partition/for.ray tests/partition/query.ray; do
  name=$(echo "$f" | sed 's#^[a-z]*/##; s#/#_#g; s#\.ray$##')
  if node host/partition.mjs "$f" > out/partition.plan 2>&1 &&
     diff -u "tests/partition/plans/$name.plan" out/partition.plan; then
    n=$((n+1))
  else
    echo "partition plan of $f: MISMATCH"; fail=1
  fi
done
echo "partition plans: $n ok"

src=tests/partition/shop.ray
in=tests/partition/shop.in
node host/run.mjs --changes --shards=3 $src < $in > out/partition_shop.out 2> out/partition_shop.err
if cmp -s out/partition_shop.out tests/partition/shop.out && cmp -s out/partition_shop.err tests/partition/shop.err; then
  echo "partition sharded run: ok"
else
  echo "partition sharded run: MISMATCH"
  diff -u tests/partition/shop.out out/partition_shop.out; diff -u tests/partition/shop.err out/partition_shop.err
  fail=1
fi

# (The first 6 lines: no failure, no fill, no malformed line.)
head -6 $in | node host/run.mjs --changes $src > out/partition_one.out 2>&1
head -6 $in | node host/run.mjs --changes --shards=3 $src > out/partition_sharded.out 2>&1
if cmp -s out/partition_one.out out/partition_sharded.out; then
  echo "partition sharded = as one: ok"
else
  echo "partition sharded = as one: MISMATCH"; diff -u out/partition_one.out out/partition_sharded.out; fail=1
fi

# A program with time and a reader of transaction (run.mjs gives both in
# the global copy): its expected output, and equal to a run as one on its
# first 6 lines (after them: a line the router refuses, and keys that one
# program gives again).
t=tests/partition/timed
node host/run.mjs --changes --shards=3 $t.ray < $t.in > out/partition_timed.out 2> out/partition_timed.err
head -6 $t.in | node host/run.mjs --changes $t.ray > out/partition_timed_one.out 2>&1
head -6 $t.in | node host/run.mjs --changes --shards=3 $t.ray > out/partition_timed_sharded.out 2>&1
if cmp -s out/partition_timed.out $t.out && cmp -s out/partition_timed.err $t.err &&
   cmp -s out/partition_timed_one.out out/partition_timed_sharded.out; then
  echo "partition time and transaction: ok"
else
  echo "partition time and transaction: MISMATCH"
  diff -u $t.out out/partition_timed.out; diff -u $t.err out/partition_timed.err
  diff -u out/partition_timed_one.out out/partition_timed_sharded.out
  fail=1
fi

# `once`: as a run as one (but for the key that a shard gives an error).
t=tests/partition/once
node host/run.mjs --changes --shards=3 $t.ray < $t.in > out/partition_once.out 2> out/partition_once.err
node host/run.mjs --changes $t.ray < $t.in 2> out/partition_once_one.err | sed 's/fill_id = None, id = 2,/fill_id = None, id = 4,/' > out/partition_once_one.out
if cmp -s out/partition_once.out $t.out && cmp -s out/partition_once_one.out $t.out &&
   cmp -s out/partition_once.err $t.err && cmp -s out/partition_once_one.err $t.err; then
  echo "partition once: ok"
else
  echo "partition once: MISMATCH"
  diff -u $t.out out/partition_once.out; diff -u $t.err out/partition_once.err
  diff -u $t.out out/partition_once_one.out; diff -u $t.err out/partition_once_one.err
  fail=1
fi

# Inputs whose events are gone once used: as a run as one.
t=tests/partition/keep
node host/run.mjs --changes --shards=3 $t.ray < $t.in > out/partition_keep.out 2>&1
node host/run.mjs --changes $t.ray < $t.in > out/partition_keep_one.out 2>&1
if cmp -s out/partition_keep.out $t.out && cmp -s out/partition_keep_one.out $t.out; then
  echo "partition keep: ok"
else
  echo "partition keep: MISMATCH"
  diff -u $t.out out/partition_keep.out; diff -u $t.out out/partition_keep_one.out
  fail=1
fi

# Case values on the lines, which the router reads: as a run as one.
t=tests/partition/cases
node host/run.mjs --changes --shards=3 $t.ray < $t.in > out/partition_cases.out 2>&1
node host/run.mjs --changes $t.ray < $t.in > out/partition_cases_one.out 2>&1
if cmp -s out/partition_cases.out $t.out && cmp -s out/partition_cases_one.out $t.out; then
  echo "partition cases: ok"
else
  echo "partition cases: MISMATCH"
  diff -u $t.out out/partition_cases.out; diff -u $t.out out/partition_cases_one.out
  fail=1
fi

# Queries, which the global copy answers: as a run as one.
t=tests/partition/query
node host/run.mjs --changes --shards=3 $t.ray < $t.in > out/partition_query.out 2>&1
node host/run.mjs --changes $t.ray < $t.in > out/partition_query_one.out 2>&1
if cmp -s out/partition_query.out $t.out && cmp -s out/partition_query_one.out $t.out; then
  echo "partition query: ok"
else
  echo "partition query: MISMATCH"
  diff -u $t.out out/partition_query.out; diff -u $t.out out/partition_query_one.out
  fail=1
fi

# What is made with `for`, in the global copy: as a run as one.
t=tests/partition/for
node host/run.mjs --changes --shards=3 $t.ray < $t.in > out/partition_for.out 2>&1
node host/run.mjs --changes $t.ray < $t.in > out/partition_for_one.out 2>&1
if cmp -s out/partition_for.out $t.out && cmp -s out/partition_for_one.out $t.out; then
  echo "partition for: ok"
else
  echo "partition for: MISMATCH"
  diff -u $t.out out/partition_for.out; diff -u $t.out out/partition_for_one.out
  fail=1
fi

# Interrupted after 8 lines (the .echo is the 9th: echoes aren't journaled).
j=out/partition.journal
rm -f $j
head -8 $in | node host/run.mjs --changes --shards=3 --journal=$j $src > /dev/null 2>&1
tail -n +9 $in | node host/run.mjs --changes --shards=3 --journal=$j $src > out/partition_restart.out 2> out/partition_restart.err
if cmp -s out/partition_restart.out tests/partition/shop.out && cmp -s out/partition_restart.err tests/partition/shop.err; then
  echo "partition journal restart: ok"
else
  echo "partition journal restart: MISMATCH"
  diff -u tests/partition/shop.out out/partition_restart.out; diff -u tests/partition/shop.err out/partition_restart.err
  fail=1
fi
# Snapshots (tests/snapshot.sh's checks, with --shards=3): the state at
# the end (each copy's and the router's) is the same after one run on all
# the input, after a restart replaying the journal, and after a restart
# from snapshots taken on the way; and what that restart prints is what
# its startup prints, then the values restored, then what one run prints
# for the lines after it.
# Then a crash's leftovers: a segment the snapshot holds is removed, one
# it doesn't is replayed. For shop.ray, and timed.ray (transaction, time).
d=out/partition_snap
rm -rf $d; mkdir -p $d
n=0
for name in shop timed; do
  src=tests/partition/$name.ray
  grep -v '^\.echo' tests/partition/$name.in > $d/$name.in
  in=$d/$name.in
  run() { node host/run.mjs --changes --shards=3 --journal=$d/$name.$1 $src; }
  state() { tail -n +2 $d/$name.$1.snapshot; }
  ok=1
  (cat $in; echo .snapshot) | run all > $d/$name.all.out 2> $d/$name.all.err
  head -4 $in | run journal > /dev/null 2>&1
  (tail -n +5 $in; echo .snapshot) | run journal > /dev/null 2>&1
  (head -3 $in; echo .snapshot; sed -n 4,6p $in; echo " .snapshot "; echo .snapshot) | run snap > $d/$name.p1.out 2> $d/$name.p1.err
  ls $d/$name.snap.[0-9]* > /dev/null 2>&1 && ok=0
  (tail -n +7 $in; echo .snapshot) | run snap > $d/$name.p2.out 2> $d/$name.p2.err
  node host/run.mjs --changes --shards=3 $src < /dev/null > $d/$name.startup.out 2> /dev/null
  cmp -s <(state all) <(state journal) || ok=0
  cmp -s <(state all) <(state snap) || ok=0
  # (the restart prints its startup's, then the values restored: as many
  # lines as the values startup's ends with, every copy's members in each)
  vars=$(grep -c '^%[A-Za-z_][A-Za-z0-9_]* = ' $d/$name.startup.out)
  cat $d/$name.p1.out <(tail -n +$(($(wc -l < $d/$name.startup.out) + vars + 1)) $d/$name.p2.out) | cmp -s - $d/$name.all.out || ok=0
  cat $d/$name.p1.err $d/$name.p2.err | cmp -s - $d/$name.all.err || ok=0
  # (a crash after the journal became segment 1, before the snapshot of it;
  # then one after the snapshot of segment 2, before its removal)
  head -4 $in | run crash > /dev/null 2>&1
  mv $d/$name.crash $d/$name.crash.1
  sed -n 5,6p $in | run crash > /dev/null 2>&1
  (echo .snapshot) | run crash > /dev/null 2>&1
  echo 'price : 1' > $d/$name.crash.1
  (tail -n +7 $in; echo .snapshot) | run crash > /dev/null 2>&1
  [ -e $d/$name.crash.1 ] && ok=0
  cmp -s <(state all) <(state crash) || ok=0
  if [ $ok = 1 ]; then n=$((n+1)); else echo "partition snapshots of $name: MISMATCH (see $d)"; fail=1; fi
done
echo "partition snapshots: $n ok"
exit $fail
