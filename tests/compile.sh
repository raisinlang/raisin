#!/bin/sh
# Programs of plain Starlark (--starlarkcompat), and what they print: each tests/compile/*.ray
# and tests/errors/*.ray must print what is in the .out file beside it (nothing,
# if there is none). It must fail if there is an .err file, and say exactly what
# is in that (a traceback with file:line:col of every frame, and the message), else not.
# Programs named err_*, and all in tests/errors/, are to fail.
#
# For a new program, or a change that is meant, they are what raisin says, once you
# have checked it. Local time is UTC. Tests run in parallel (JOBS, default: CPU count);
# each is tests/compile_one.sh. A program with a line
# "# option:globalreassign" or "# option:recursion" runs with that option
# on.
cd "$(dirname "$0")/.."
. tests/stay.sh
# What runs the programs: bin/raisin, or another that is to be tested.
export RAISIN="${RAISIN:-bin/raisin}"
# Programs are compiled and run by bin/raisin (which caches their
# Wasm in __wasmcache__/), with the options RUNFLAGS, e.g.
# RUNFLAGS=--compiler=out/stage2.wasm; default: none (the compiler built
# from compiler/main.ray).
export RUNFLAGS
export TZ=UTC
JOBS=${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}
mkdir -p out
files=$(ls tests/compile/*.ray tests/errors/*.ray)
rm -f out/c_*.result
printf '%s\n' $files | xargs -P "$JOBS" -n 1 sh tests/compile_one.sh
fail=0
for src in $files; do
  name=$(basename "$src" .ray)
  case "$src" in tests/errors/*) name="errors_$name" ;; esac
  res="out/c_$name.result"
  if [ ! -s "$res" ]; then echo "compile/$name: NO RESULT"; fail=1; continue; fi
  [ "$(head -1 "$res")" = ok ] || fail=1
  tail -n +2 "$res"
done
exit $fail
