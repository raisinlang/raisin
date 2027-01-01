#!/bin/sh
# Native programs (raisin build, design/native.md): programs of the other
# tests, built and run by tests/native_run.sh, print what those tests
# expect: tests/compile's and tests/errors' what starlark-go prints (with
# its tracebacks), and tests/extensions' and tests/frp's their .out.
#   tests/native.sh           a few of each: a build takes 5 to 20 seconds
#   tests/native.sh N         every Nth program of all (1: all, half an hour)
# Then it builds all of them, or every Nth (and of those every 20th again, anew), in processes that stay (tests/quick.mjs: about 20 s on 4 cores), and runs tests/journal.sh, releases.sh, native_releases.sh and native_serving.sh with native programs, and
# with N the other tests of a journal, and those of servers (tests/native_serve.sh; about 15 minutes).
# It says so and does nothing without Zig, or not on Linux on x86-64, which
# is all that the translator knows.
set -u
cd "$(dirname "$0")/.."

if [ "$(uname -sm)" != "Linux x86_64" ]; then
  echo "native: skipped (only for Linux on x86-64)"; exit 0
fi
if [ -z "${ZIG:-}" ] && ! command -v zig > /dev/null && ! python3 -c 'import ziglang' 2> /dev/null; then
  echo "native: skipped (no Zig: pip install ziglang==0.17.1)"; exit 0
fi
if [ ! -x bin/raisin ] || [ -n "$(find host/zig -type f -newer bin/raisin)" ]; then
  host/zig/build.sh || exit 1
fi

if [ $# -gt 0 ]; then
  files=$(ls tests/compile/*.ray tests/errors/*.ray tests/extensions/*.ray tests/frp/*.ray |
    awk -v n="$1" 'NR % n == 0')
else
  # floats and ints, 64-bit numbers and bytes; exceptions inside of
  # functions that the runtime calls; too deep recursion; reactive programs
  files="tests/compile/floats2.ray tests/compile/proto_wire.ray
    tests/errors/lazy_28.ray tests/errors/stack_overflow.ray
    tests/extensions/reactive_rejected.ray tests/extensions/reactive_relation_on_relation.ray
    tests/frp/c01_airline.ray"
fi

export RAISIN=tests/native_run.sh
export NATIVE_OUT=out/native
export RAISIN_QUICK= # (built by LLVM, optimized, as they are shipped: not as tests/native_quick.sh builds them)
rm -rf "$NATIVE_OUT"
mkdir -p "$NATIVE_OUT"

# (once first: what all builds share is compiled then, which it says)
OPT=Debug bin/raisin build examples/total.ray -o "$NATIVE_OUT/total" > "$NATIVE_OUT/total.txt" 2>&1 || { cat "$NATIVE_OUT/total.txt"; exit 1; }

cat > "$NATIVE_OUT/one.sh" <<'ONE'
src=$1
name=$(basename "$src" .ray)
to=$NATIVE_OUT/$(basename "$(dirname "$src")")_$name
case "$src" in
  tests/compile/*|tests/errors/*)
    COMPILE_OUT=$NATIVE_OUT sh tests/compile_one.sh "$src"
    exit ;;
esac
# those that must not compile, and those that aren't checked, aren't for here
grep -q '^# error: \|^# option:unchecked\|^# typecheck: ' "$src" && exit
opts="$(grep -q '^# option:globalreassign' "$src" && printf ' --globalreassign')$(grep -q '^# option:recursion' "$src" && printf ' --recursion')$(grep -q '^# option:starlarkcompat' "$src" && printf ' --starlarkcompat')$(sed -n 's/^# option:descriptor_set=/ --descriptor_set=/p' "$src")$(sed -n 's/^# option:forms=/ --forms=/p' "$src")"
case "$src" in tests/frp/*) opts="$opts --changes" ;; esac
grep -q '^# option:changes' "$src" && opts="$opts --changes"
base=${src%.ray}
input=/dev/null; [ -f "$base.in" ] && input=$base.in
err=/dev/null; [ -f "$base.err" ] && err=$base.err
want=$(sed -n 's/^# status: //p' "$src" | head -1)
st=0; $RAISIN $opts "$src" < "$input" > "$to.got" 2> "$to.goterr" || st=$?
if [ "$st" = "${want:-0}" ] && cmp -s "$base.out" "$to.got" && cmp -s "$err" "$to.goterr"; then
  printf 'ok\n%s: ok\n' "$base" > "$to.result"
else
  { echo FAIL; echo "$base: FAILED (exit status $st)"
    diff "$base.out" "$to.got" | head -10; diff "$err" "$to.goterr" | head -10; } > "$to.result"
fi
ONE

JOBS=${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}
printf '%s\n' $files | xargs -P "$JOBS" -n 1 sh "$NATIVE_OUT/one.sh"
fail=0
n=0
for r in "$NATIVE_OUT"/*.result; do
  if [ "$(head -1 "$r")" = ok ]; then n=$((n+1)); else fail=1; tail -n +2 "$r"; fi
done
echo "native: $n programs ok"
# (built by processes that stay, one for each core: design/native.md, "Quick builds")
node tests/quick.mjs $([ $# -eq 0 ] && echo 1 || echo "$1 --fresh=20") || fail=1
[ "$n" -gt 0 ] || fail=1

mkdir -p "$NATIVE_OUT/kept"
export NATIVE_KEEP=$PWD/$NATIVE_OUT/kept
export RAISIN_SERVE=tests/native_serve.sh
for t in journal.sh releases.sh native_releases.sh native_serving.sh $([ $# -eq 0 ] || echo rollback.sh backup.sh snapshot.sh savestate.sh write_failed.sh rework.mjs \
  serve.sh http.mjs grpc.sh exchange.sh grpc_refire.sh grpc_once.sh grpc_stop.sh grpc_cut.sh h2.mjs many.mjs \
  journal_serve.sh backup_serve.sh upgrade.sh upgrade_grpc.sh rollback_grpc.sh); do
  case "$t" in *.mjs) run=node ;; *) run= ;; esac
  if $run "tests/$t" > "$NATIVE_OUT/$t.txt" 2>&1; then echo "native: $t ok"
  else fail=1; echo "native: $t FAILED"; grep -v ': ok' "$NATIVE_OUT/$t.txt" | tail -20
  fi
done
exit $fail
