#!/bin/sh
# The tests of journals, releases and servers, with native programs and servers (RAISIN=tests/native_run.sh,
# RAISIN_SERVE=tests/native_serve.sh), built in a second or a few by one process that stays (raisin build --quick SOCKET,
# host/zig/quick.zig; design/native.md, "Quick builds"): what tests/native.sh does with programs that LLVM optimized,
# which takes far longer, for some of them.
#   tests/native_quick.sh            all of them
#   tests/native_quick.sh TEST...    those (tests/journal.sh, say)
# It says so and does nothing without Zig, or not on Linux on x86-64.
set -u
cd "$(dirname "$0")/.."

if [ "$(uname -sm)" != "Linux x86_64" ]; then
  echo "native_quick: skipped (only for Linux on x86-64)"; exit 0
fi
if [ -z "${ZIG:-}" ] && ! command -v zig > /dev/null && ! python3 -c 'import ziglang' 2> /dev/null; then
  echo "native_quick: skipped (no Zig: pip install ziglang==0.17.1)"; exit 0
fi
if [ ! -x bin/raisin ] || [ -n "$(find host/zig -type f -newer bin/raisin)" ]; then
  host/zig/build.sh || exit 1
fi

if [ $# -gt 0 ]; then
  tests=$*
else
  tests="tests/journal.sh tests/releases.sh tests/native_releases.sh tests/native_serving.sh tests/rollback.sh tests/backup.sh
    tests/snapshot.sh tests/savestate.sh tests/write_failed.sh tests/rework.mjs tests/serve.sh tests/http.mjs tests/grpc.sh
    tests/exchange.sh tests/grpc_refire.sh tests/grpc_once.sh tests/grpc_stop.sh tests/grpc_cut.sh tests/h2.mjs tests/many.mjs
    tests/journal_serve.sh tests/backup_serve.sh tests/upgrade.sh tests/upgrade_grpc.sh tests/rollback_grpc.sh"
fi

out=out/native_quick
rm -rf "$out"
mkdir -p "$out/kept"
export RAISIN=tests/native_run.sh RAISIN_SERVE=tests/native_serve.sh NATIVE_KEEP=$PWD/$out/kept
# (a socket's name is short)
export RAISIN_QUICK=${TMPDIR:-/tmp}/raisin-quick-$$.sock
bin/raisin build --quick "$RAISIN_QUICK" > "$out/quick.txt" 2>&1 &
quick=$!
trap 'kill $quick 2> /dev/null' EXIT
# (until it listens, whoever asks would build it with LLVM, which takes long)
while [ ! -S "$RAISIN_QUICK" ]; do
  kill -0 $quick 2> /dev/null || { echo "native_quick: raisin build --quick failed"; cat "$out/quick.txt"; exit 1; }
  sleep 0.2
done

# (the first program of each kind takes Zig half a minute or more, and servers that a test starts together would not
# wait that long for each other: one of each, first)
for x in examples/hello.ray examples/total.ray "--serve examples/order/order.ray"; do
  # shellcheck disable=SC2086
  bin/raisin build $x -o "$out/first" >> "$out/quick.txt" 2>&1 || { echo "native_quick: raisin build $x failed"; cat "$out/quick.txt"; exit 1; }
done

# (each test builds what it needs itself, one at a time, in the one that stays: more would wait)
JOBS=${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}
cat > "$out/one.sh" <<'ONE'
t=$1
name=$(basename "$t")
case "$t" in *.mjs) run=node ;; *) run= ;; esac
began=$(date +%s)
if $run "$t" > "$NATIVE_QUICK_OUT/$name.txt" 2>&1; then
  echo "native_quick: $name ok ($(( $(date +%s) - began )) s)"
else
  echo "native_quick: $name FAILED ($(( $(date +%s) - began )) s)"; grep -v ': ok' "$NATIVE_QUICK_OUT/$name.txt" | tail -20
  exit 1
fi
ONE
printf '%s\n' $tests | NATIVE_QUICK_OUT=$out xargs -P "$JOBS" -n 1 sh "$out/one.sh"
