#!/bin/sh
# Test of partitions (EXTENSIONS.md, "Partitions"): host/partition.mjs's
# plans of the examples against tests/partition/plans/; a run of
# tests/partition/shop.rey with --shards=3 against its expected output
# (tests/partition/shop.out, .err: as a run as one, but for the
# differences the section lists); a sharded run equal to a run as one on
# input those differences don't touch; the same for a program with time
# and a reader of transaction (tests/partition/timed.rey); and a sharded run interrupted and
# restarted on its journal, equal to one run on all the input.
cd "$(dirname "$0")/.."
mkdir -p out
fail=0
n=0
for f in examples/order/order.rey examples/tasks/tasks.rey examples/grpc/shop.rey examples/grpc/prices.rey \
    examples/spa/spa.rey examples/payment/payment.rey tests/serve/txn/shop.rey \
    tests/extensions/reactive_transaction.rey tests/extensions/reactive_time.rey tests/partition/shop.rey tests/partition/edge.rey tests/partition/timed.rey; do
  name=$(echo "$f" | sed 's#^[a-z]*/##; s#/#_#g; s#\.rey$##')
  if node host/partition.mjs "$f" > out/partition.plan 2>&1 &&
     diff -u "tests/partition/plans/$name.plan" out/partition.plan; then
    n=$((n+1))
  else
    echo "partition plan of $f: MISMATCH"; fail=1
  fi
done
echo "partition plans: $n ok"

src=tests/partition/shop.rey
in=tests/partition/shop.in
node host/run.mjs --shards=3 $src < $in > out/partition_shop.out 2> out/partition_shop.err
if cmp -s out/partition_shop.out tests/partition/shop.out && cmp -s out/partition_shop.err tests/partition/shop.err; then
  echo "partition sharded run: ok"
else
  echo "partition sharded run: MISMATCH"
  diff -u tests/partition/shop.out out/partition_shop.out; diff -u tests/partition/shop.err out/partition_shop.err
  fail=1
fi

# (The first 6 lines: no failure, no fill, no malformed line.)
head -6 $in | node host/run.mjs $src > out/partition_one.out 2>&1
head -6 $in | node host/run.mjs --shards=3 $src > out/partition_sharded.out 2>&1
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
node host/run.mjs --shards=3 $t.rey < $t.in > out/partition_timed.out 2> out/partition_timed.err
head -6 $t.in | node host/run.mjs $t.rey > out/partition_timed_one.out 2>&1
head -6 $t.in | node host/run.mjs --shards=3 $t.rey > out/partition_timed_sharded.out 2>&1
if cmp -s out/partition_timed.out $t.out && cmp -s out/partition_timed.err $t.err &&
   cmp -s out/partition_timed_one.out out/partition_timed_sharded.out; then
  echo "partition time and transaction: ok"
else
  echo "partition time and transaction: MISMATCH"
  diff -u $t.out out/partition_timed.out; diff -u $t.err out/partition_timed.err
  diff -u out/partition_timed_one.out out/partition_timed_sharded.out
  fail=1
fi

# Interrupted after 8 lines (the .echo is the 9th: echoes aren't journaled).
j=out/partition.journal
rm -f $j
head -8 $in | node host/run.mjs --shards=3 --journal=$j $src > /dev/null 2>&1
tail -n +9 $in | node host/run.mjs --shards=3 --journal=$j $src > out/partition_restart.out 2> out/partition_restart.err
if cmp -s out/partition_restart.out tests/partition/shop.out && cmp -s out/partition_restart.err tests/partition/shop.err; then
  echo "partition journal restart: ok"
else
  echo "partition journal restart: MISMATCH"
  diff -u tests/partition/shop.out out/partition_restart.out; diff -u tests/partition/shop.err out/partition_restart.err
  fail=1
fi
exit $fail
