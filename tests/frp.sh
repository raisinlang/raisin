#!/bin/sh
# The scenarios of "Functional Reactive Programming" (Blackheath and Jones,
# Manning 2016), written as raisin reactive programs: tests/frp/*.ray.
# They record how raisin's approach compares with the book's (Sodium's,
# and RxJS's etc. where the book shows them), gaps included, and
# tests/frp/ANALYSIS.md discusses each. test.sh runs them.
#
# Each tests/frp/<name>.ray must compile, run successfully on <name>.in
# (if there is one; else no input) with --changes and print exactly
# <name>.out (the change feed, EXTENSIONS.md "The change feed": what
# the book's listeners would see), with
# stderr exactly <name>.err (else empty). A test whose first line is
# "# error: <text>" must instead fail to compile with that text. Each
# that compiles must type check (host/typecheck.mjs), or, if it has a
# line "# typecheck: <text>", fail to with that text (and then its
# compiled Wasm is run, which host/run.mjs doesn't check: tests/wasm_of.mjs).
# Each has a line
#   # frp: <book section> <verdict>
# where the verdict is one of
#   direct      raisin says it as the book does, or as simply
#   workaround  it can be said, but differently or with more work
#   gap         raisin can't say it; the test shows the nearest thing
#               and what goes wrong
#   n/a         the scenario doesn't apply to raisin (the test shows
#               why)
# and the summary counts them.
cd "$(dirname "$0")/.."
# What runs the programs: node host/run.mjs, or bin/raisin (host/zig).
export RAISIN="${RAISIN:-node host/run.mjs}"
mkdir -p out/frp
fail=0
direct=0; workaround=0; gap=0; na=0
for src in tests/frp/*.ray; do
  name=$(basename "$src" .ray)
  verdict=$(sed -n 's/^# frp: [^ ]* \([a-z/]*\).*/\1/p' "$src" | head -1)
  case "$verdict" in
    direct) direct=$((direct+1));;
    workaround) workaround=$((workaround+1));;
    gap) gap=$((gap+1));;
    n/a) na=$((na+1));;
    *) echo "frp/$name: no '# frp: <section> direct|workaround|gap|n/a' line"; fail=1; continue;;
  esac
  want=$(head -1 "$src" | sed -n 's/^# error: //p')
  if [ -n "$want" ]; then
    if $RAISIN --compile "$src" 2> "out/frp/$name.cerr"; then
      echo "frp/$name: compiled, but expected error: $want"; fail=1
    elif ! grep -qF -- "$want" "out/frp/$name.cerr"; then
      echo "frp/$name: wrong error"; echo "    want: $want"; echo "    got:  $(tail -1 "out/frp/$name.cerr")"; fail=1
    else
      echo "frp/$name: ok ($verdict; compile error)"
    fi
    continue
  fi
  twant=$(sed -n 's/^# typecheck: //p' "$src" | head -1)
  if node host/typecheck.mjs --print "$src" > /dev/null 2> "out/frp/$name.terr"; then
    if [ -n "$twant" ]; then
      echo "frp/$name: type checked, but expected type error: $twant"; fail=1; continue
    fi
  elif [ -z "$twant" ]; then
    echo "frp/$name: TYPE ERRORS"; sed 's/^/    /' "out/frp/$name.terr" | head -20; fail=1; continue
  elif ! grep -qF -- "$twant" "out/frp/$name.terr"; then
    echo "frp/$name: wrong type error"; echo "    want: $twant"; sed 's/^/    got:  /' "out/frp/$name.terr" | head -5; fail=1; continue
  fi
  input=/dev/null
  [ -f "tests/frp/$name.in" ] && input="tests/frp/$name.in"
  prog=$src
  [ -n "$twant" ] && $RAISIN --compile "$src" && prog=$(node tests/wasm_of.mjs "$src")
  if ! $RAISIN --changes "$prog" < "$input" > "out/frp/$name.got" 2> "out/frp/$name.goterr"; then
    echo "frp/$name: FAILED"; sed 's/^/    /' "out/frp/$name.goterr"; fail=1; continue
  fi
  experr=/dev/null
  [ -f "tests/frp/$name.err" ] && experr="tests/frp/$name.err"
  if ! cmp -s "tests/frp/$name.out" "out/frp/$name.got"; then
    echo "frp/$name: OUTPUT MISMATCH (expected vs got)"
    diff "tests/frp/$name.out" "out/frp/$name.got" | head -20 | sed 's/^/    /'
    fail=1
  elif ! cmp -s "$experr" "out/frp/$name.goterr"; then
    echo "frp/$name: STDERR MISMATCH (expected vs got)"
    diff "$experr" "out/frp/$name.goterr" | head -20 | sed 's/^/    /'
    fail=1
  else
    echo "frp/$name: ok ($verdict)"
  fi
done
echo "frp: $direct direct, $workaround workaround, $gap gap, $na n/a"
exit $fail
