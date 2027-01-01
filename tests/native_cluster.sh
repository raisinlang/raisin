#!/bin/sh
# What several native servers do together, and one with readers or groups (design/native.md, "Native
# servers"): the tests of bin/raisin serve, run with native ones (tests/native_serve.sh), which one process
# that stays builds in a few seconds each (tests/quick_builder.sh).
#   tests/native_cluster.sh        some of them (about 2 minutes)
#   tests/native_cluster.sh all    all (about 15 minutes, nearly all of it what they wait for, as in V8)
# With RAISIN_QUICK= (empty), the servers are built by LLVM, optimized, as they are shipped: all then take about
# 50 minutes, and nearly 16 GB.
# It says so and does nothing where tests/native.sh doesn't run either.
cd "$(dirname "$0")/.."
if [ "$(uname -sm)" != "Linux x86_64" ] || { [ -z "${ZIG:-}" ] && ! command -v zig > /dev/null && ! python3 -c 'import ziglang' 2> /dev/null; }; then
  echo "native cluster: skipped (see tests/native.sh)"; exit 0
fi
export RAISIN_SERVE=tests/native_serve.sh NATIVE_KEEP=$PWD/out/native_cluster
rm -rf out/native_cluster
mkdir -p out/native_cluster
. tests/quick_builder.sh
quick_builder out/native_cluster || exit 1
fail=0
run() {
  name=$(echo "$*" | tr ' =' '__')
  if node "tests/$1.mjs" ${2:+"$2"} > "$NATIVE_KEEP/$name.txt" 2>&1; then echo "native cluster: $* ok"; rm -rf "out/$1" out/copies-* # (its releases take much room)
  else fail=1; echo "native cluster: $* FAILED"; tail -20 "$NATIVE_KEEP/$name.txt"
  fi
}
tests/cluster_commands.sh native || fail=1
run copies rollback
run many --readers=2
run groups_failover
run join
run groups
if [ "${1:-}" = all ]; then
  for t in ledger caller checks cut pages two spare alone upgrade; do run copies $t; done
  for t in groups_file groups_keys groups_related groups_servers groups_related_servers groups_lost groups_upgrade groups_divide balance room; do run $t; done
fi
exit $fail
