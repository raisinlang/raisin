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
# A test with a line "# option:globalreassign", "# option:recursion",
# "# option:starlarkcompat", "# option:descriptor_set=FILE" or "# option:forms=DIR" (the templates
# that it is served with: a give that no page reads is a file) is compiled with that option. One with a line
# "# option:changes" is run with --changes (it prints the change feed:
# EXTENSIONS.md, "The change feed"). One with a line "# option:unchecked" has
# type errors (host/run.mjs checks a program with reactive variables
# first, and doesn't run one with errors): it tests what the run time
# does with such a program, and its compiled Wasm is run (tests/wasm_of.mjs). A test with a line "# skip:globalreassign" is
# skipped when RUNFLAGS has --globalreassign (it tests what that allows). Each is compiled (if needed) and run by
# node host/run.mjs, with the options RUNFLAGS as in tests/compile.sh.
cd "$(dirname "$0")/.."
# What runs the programs: node host/run.mjs, or bin/raisin (host/zig).
export RAISIN="${RAISIN:-node host/run.mjs}"
mkdir -p out
# its files: out/ext_NAME.*, and out/ext_globalreassign_NAME.* with RUNFLAGS=--globalreassign
# (the two run side by side: tests/parts.txt)
o=out/ext_
[ -n "$RUNFLAGS" ] && o=out/ext_$(printf '%s' "$RUNFLAGS" | tr -cs 'a-z0-9' '_' | sed 's/^_//; s/_$//')_
fail=0
nerr=0
for src in tests/extensions/*.ray; do
  name=$(basename "$src" .ray)
  case " $RUNFLAGS " in *" --globalreassign "*) grep -q '^# skip:globalreassign' "$src" && continue;; esac
  want=$(head -1 "$src" | sed -n 's/^# error: //p')
  opts="$(grep -q '^# option:globalreassign' "$src" && printf ' --globalreassign')$(grep -q '^# option:recursion' "$src" && printf ' --recursion')$(grep -q '^# option:starlarkcompat' "$src" && printf ' --starlarkcompat')$(sed -n 's/^# option:descriptor_set=/ --descriptor_set=/p' "$src")$(sed -n 's/^# option:forms=/ --forms=/p' "$src")"
  prog=$src
  grep -q '^# option:unchecked' "$src" && prog=$(node tests/wasm_of.mjs "$src" $RUNFLAGS $opts)
  if [ -n "$want" ]; then
    if $RAISIN --compile $RUNFLAGS $opts "$src" 2> "$o$name.cerr"; then
      echo "extensions/$name: compiled, but expected error: $want"; fail=1
    elif ! grep -qF -- "$want" "$o$name.cerr"; then
      echo "extensions/$name: wrong error"; echo "    want: $want"; echo "    got:  $(tail -1 "$o$name.cerr")"; fail=1
    else
      nerr=$((nerr+1))
    fi
    continue
  fi
  if ! $RAISIN --compile $RUNFLAGS $opts "$src" 2> "$o$name.cerr"; then
    echo "extensions/$name: COMPILE FAILED"; sed 's/^/    /' "$o$name.cerr"; fail=1; continue
  fi
  input=/dev/null
  [ -f "tests/extensions/$name.in" ] && input="tests/extensions/$name.in"
  # a test with a line "# status: N" must exit with status N (else 0)
  wantst=$(sed -n 's/^# status: //p' "$src" | head -1)
  [ "$prog" = "$src" ] && popts="$RUNFLAGS $opts" || popts=""
  grep -q '^# option:changes' "$src" && popts="$popts --changes"
  st=0; $RAISIN $popts "$prog" < "$input" > "$o$name.got" 2> "$o$name.goterr" || st=$?
  if [ "$st" != "${wantst:-0}" ]; then
    echo "extensions/$name: FAILED (exit status $st)"; sed 's/^/    /' "$o$name.goterr"; fail=1; continue
  fi
  experr=/dev/null
  [ -f "tests/extensions/$name.err" ] && experr="tests/extensions/$name.err"
  if ! cmp -s "tests/extensions/$name.out" "$o$name.got"; then
    echo "extensions/$name: OUTPUT MISMATCH (expected vs got)"
    diff "tests/extensions/$name.out" "$o$name.got" | head -20 | sed 's/^/    /'
    fail=1
  elif ! cmp -s "$experr" "$o$name.goterr"; then
    echo "extensions/$name: STDERR MISMATCH (expected vs got)"
    diff "$experr" "$o$name.goterr" | head -20 | sed 's/^/    /'
    fail=1
  else
    echo "extensions/$name: ok ($(wc -l < "$o$name.got" | tr -d ' ') lines)"
  fi
done
[ $nerr -gt 0 ] && echo "extensions: $nerr compile-error tests ok"
exit $fail
