#!/bin/sh
# Tests of raisin's extensions (EXTENSIONS.md). starlark-go lacks them, so
# there is nothing to compare against: each tests/extensions/<name>.ray
# must compile, run successfully and print exactly <name>.out next to it.
# Optional files next to it:
#   <name>.in    standard input for the program (else it gets none)
#   <name>.err   its exact standard error (else stderr must be empty)
# A test whose first line is "# error: <text>" must instead fail to compile
# with a message containing <text>. One with a line "# status: N" must
# exit with status N (a startup that fails: 1).
# A test with a line "# option:globalreassign", "# option:globalredefine", "# option:recursion",
# "# option:starlarkcompat" or "# option:descriptor_set=FILE" is compiled with that option. One with a line
# "# option:changes" is run with --changes (it prints the change feed:
# EXTENSIONS.md, "The change feed"). One with a line "# option:unchecked" has
# type errors (host/run.mjs checks a program with reactive variables
# first, and doesn't run one with errors): it tests what the run time
# does with such a program, and its compiled Wasm is run (tests/wasm_of.mjs). A test with a line "# skip:globalreassign" is
# skipped when RUNFLAGS has --globalreassign (it tests what that allows). Each is compiled (if needed) and run by
# node host/run.mjs, with the options RUNFLAGS as in tests/compile.sh.
cd "$(dirname "$0")/.."
mkdir -p out
fail=0
nerr=0
for src in tests/extensions/*.ray; do
  name=$(basename "$src" .ray)
  case " $RUNFLAGS " in *" --globalreassign "*) grep -q '^# skip:globalreassign' "$src" && continue;; esac
  want=$(head -1 "$src" | sed -n 's/^# error: //p')
  opts="$(grep -q '^# option:globalreassign' "$src" && printf ' --globalreassign')$(grep -q '^# option:globalredefine' "$src" && printf ' --globalredefine')$(grep -q '^# option:recursion' "$src" && printf ' --recursion')$(grep -q '^# option:starlarkcompat' "$src" && printf ' --starlarkcompat')$(sed -n 's/^# option:descriptor_set=/ --descriptor_set=/p' "$src")"
  prog=$src
  grep -q '^# option:unchecked' "$src" && prog=$(node tests/wasm_of.mjs "$src" $RUNFLAGS $opts)
  if [ -n "$want" ]; then
    if node host/run.mjs --compile $RUNFLAGS $opts "$src" 2> "out/ext_$name.cerr"; then
      echo "extensions/$name: compiled, but expected error: $want"; fail=1
    elif ! grep -qF -- "$want" "out/ext_$name.cerr"; then
      echo "extensions/$name: wrong error"; echo "    want: $want"; echo "    got:  $(tail -1 "out/ext_$name.cerr")"; fail=1
    else
      nerr=$((nerr+1))
    fi
    continue
  fi
  if ! node host/run.mjs --compile $RUNFLAGS $opts "$src" 2> "out/ext_$name.cerr"; then
    echo "extensions/$name: COMPILE FAILED"; sed 's/^/    /' "out/ext_$name.cerr"; fail=1; continue
  fi
  input=/dev/null
  [ -f "tests/extensions/$name.in" ] && input="tests/extensions/$name.in"
  # a test with a line "# status: N" must exit with status N (else 0)
  wantst=$(sed -n 's/^# status: //p' "$src" | head -1)
  [ "$prog" = "$src" ] && popts="$RUNFLAGS $opts" || popts=""
  grep -q '^# option:changes' "$src" && popts="$popts --changes"
  st=0; node host/run.mjs $popts "$prog" < "$input" > "out/ext_$name.got" 2> "out/ext_$name.goterr" || st=$?
  if [ "$st" != "${wantst:-0}" ]; then
    echo "extensions/$name: FAILED (exit status $st)"; sed 's/^/    /' "out/ext_$name.goterr"; fail=1; continue
  fi
  experr=/dev/null
  [ -f "tests/extensions/$name.err" ] && experr="tests/extensions/$name.err"
  if ! cmp -s "tests/extensions/$name.out" "out/ext_$name.got"; then
    echo "extensions/$name: OUTPUT MISMATCH (expected vs got)"
    diff "tests/extensions/$name.out" "out/ext_$name.got" | head -20 | sed 's/^/    /'
    fail=1
  elif ! cmp -s "$experr" "out/ext_$name.goterr"; then
    echo "extensions/$name: STDERR MISMATCH (expected vs got)"
    diff "$experr" "out/ext_$name.goterr" | head -20 | sed 's/^/    /'
    fail=1
  else
    echo "extensions/$name: ok ($(wc -l < "out/ext_$name.got" | tr -d ' ') lines)"
  fi
done
[ $nerr -gt 0 ] && echo "extensions: $nerr compile-error tests ok"
exit $fail
