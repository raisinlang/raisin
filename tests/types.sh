#!/bin/sh
# Tests of the type checker (typecheck/, EXTENSIONS.md "Static types").
# For each tests/types/<name>.ray, checked with the annotations in
# <name>.ray_t if there is one (modules it loads are in tests/types/modules/):
#   <name>.err exists: the check must fail, and print exactly <name>.err
#                      (the diagnostics, then the summary line)
#   else:              it must succeed, and the inferred types must be
#                      exactly <name>.ray_it.expected
# (Not <name>.ray_it: that is the checker's own output, which it writes
# next to a program checked without --print, and which .gitignore
# leaves out, as a build product.)
# For the ones that succeed, checking again with <name>.ray_it.expected as
# the annotations must give the same types again (the two files are in
# one language).
#   tests/types.sh --update    rewrites the expected files instead
cd "$(dirname "$0")/.."
. tests/stay.sh
mkdir -p out/types_rt
update=0
[ "${1:-}" = "--update" ] && update=1
fail=0
n=0
nerr=0
# the proto tests' schemas (tests/proto/README.md), for every program but
# one whose first line names another: "# descriptor_set: FILE"
ds0=--descriptor_set=tests/proto/test.binpb
# a program whose first lines say "# forms: DIR" is checked with the forms
# of DIR's templates (--forms=DIR)
# a program with a line "# option:starlarkcompat" is checked without
# contagious None (--starlarkcompat), as starlark-go's programs are compiled

for src in tests/types/*.ray; do
  name=$(basename "$src" .ray)
  ds=$ds0
  own_ds=$(sed -n '1s/^# descriptor_set: //p' "$src")
  [ -n "$own_ds" ] && ds=--descriptor_set=$own_ds
  forms=""
  fdir=$(sed -n '1,3s/^# forms: //p' "$src")
  if [ -n "$fdir" ]; then
    forms=--forms=$fdir
  fi
  sc=""
  grep -q '^# option:starlarkcompat' "$src" && sc=--starlarkcompat
  st=0; bin/raisin check --print $sc $ds $forms "$src" > "out/types_$name.got" 2>&1 || st=$?
  if [ -f "tests/types/$name.err" ] || { [ $update = 1 ] && [ $st = 1 ]; }; then
    want="tests/types/$name.err"; ws=1
  else
    want="tests/types/$name.ray_it.expected"; ws=0
  fi
  [ $update = 1 ] && cp "out/types_$name.got" "$want"
  if [ $st != $ws ] || ! cmp -s "$want" "out/types_$name.got"; then
    echo "types/$name: MISMATCH (status $st; expected vs got)"
    diff "$want" "out/types_$name.got" | head -20 | sed 's/^/    /'
    fail=1; continue
  fi
  if [ $ws = 1 ]; then
    nerr=$((nerr+1)); continue
  fi
  # round trip: the inferred types, as annotations
  rm -rf out/types_rt; mkdir -p out/types_rt
  cp -r tests/types/modules out/types_rt/modules
  cp "$src" out/types_rt/
  cp "$want" "out/types_rt/$name.ray_t"
  # (warnings, comments in the types, name the copy: named as the original)
  rm -f out/types_rt.raw out/types_rt.out
  if ! bin/raisin check --print $sc $ds $forms "out/types_rt/$name.ray" > out/types_rt.raw 2> out/types.stderr ||
     ! sed "s#^\# out/types_rt/#\# tests/types/#" out/types_rt.raw > out/types_rt.out || ! cmp -s "$want" out/types_rt.out; then
    echo "types/$name: ROUND TRIP MISMATCH ($name.ray_it.expected as $name.ray_t; expected vs got)"
    diff "$want" out/types_rt.out | head -20 | sed 's/^/    /'
    tail -3 out/types.stderr | sed 's/^/    /'
    fail=1; continue
  fi
  n=$((n+1))
done
echo "types: $n programs ok (also with their inferred types as annotations), $nerr with the expected errors"
exit $fail
