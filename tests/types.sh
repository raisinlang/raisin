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
# Each is checked by the checker interpreted by starlark-go (bin/raisinhost)
# and by the checker compiled by raisin (node host/typecheck.mjs); and
# for the ones that succeed, checking again with <name>.ray_it.expected as
# the annotations must give the same types again (the two files are in
# one language).
#   tests/types.sh --update    rewrites the expected files instead
cd "$(dirname "$0")/.."
mkdir -p out/types_rt
update=0
[ "${1:-}" = "--update" ] && update=1
fail=0
n=0
nerr=0
starts=$(for f in tests/types/modules/*.ray_t; do printf ' --start=%s' "$f"; done)
# the proto tests' schemas (tests/proto/README.md), for every program but
# one whose first line names another: "# descriptor_set: FILE"
ds0=--descriptor_set=tests/proto/test.binpb
# a program whose first lines say "# forms: DIR" is checked with the forms
# of DIR's templates (--forms=DIR; the interpreted checker: --form=FILE...)
# a program with a line "# option:starlarkcompat" is checked without
# contagious None (--starlarkcompat), as starlark-go's programs are compiled;
# one with "# option:lax_any", with --lax_any (experimental: an Any is None
# only if a None went into it)

# interpreted <file.ray> [--start=...]: prints what the driver would
# (types on stdout; else diagnostics and the summary line)
interpreted() {
  if bin/raisinhost --recursion typecheck/main.ray --print $sc $ds $forms "$@" > out/types.out 2> out/types.stderr; then
    cat out/types.out
  else
    cat out/types.out
    tail -1 out/types.stderr | sed -e 's/^Error in fail: fail: //' -e 's/^typecheck: //'
    return 1
  fi
}

for src in tests/types/*.ray; do
  name=$(basename "$src" .ray)
  ds=$ds0
  own_ds=$(sed -n '1s/^# descriptor_set: //p' "$src")
  [ -n "$own_ds" ] && ds=--descriptor_set=$own_ds
  forms=""; dforms=""
  fdir=$(sed -n '1,3s/^# forms: //p' "$src")
  if [ -n "$fdir" ]; then
    forms=$(for f in "$fdir"/*.html; do printf ' --form=%s' "$f"; done)
    dforms=--forms=$fdir
  fi
  sc=""
  grep -q '^# option:starlarkcompat' "$src" && sc=--starlarkcompat
  grep -q '^# option:lax_any' "$src" && sc=--lax_any
  own=""
  [ -f "tests/types/$name.ray_t" ] && own="--start=tests/types/$name.ray_t"
  s1=0; interpreted $own $starts "$src" > "out/types_$name.interp" || s1=1
  s2=0; node host/typecheck.mjs --print $sc $ds $dforms "$src" > "out/types_$name.compiled" 2>&1 || s2=$?
  if [ -f "tests/types/$name.err" ] || { [ $update = 1 ] && [ $s1 = 1 ]; }; then
    want="tests/types/$name.err"; ws=1
  else
    want="tests/types/$name.ray_it.expected"; ws=0
  fi
  [ $update = 1 ] && cp "out/types_$name.interp" "$want"
  if [ $s1 != $ws ] || ! cmp -s "$want" "out/types_$name.interp"; then
    echo "types/$name: MISMATCH (interpreted checker; expected vs got)"
    diff "$want" "out/types_$name.interp" | head -20 | sed 's/^/    /'
    fail=1; continue
  fi
  if [ $s2 != $ws ] || ! cmp -s "$want" "out/types_$name.compiled"; then
    echo "types/$name: MISMATCH (compiled checker, status $s2; expected vs got)"
    diff "$want" "out/types_$name.compiled" | head -20 | sed 's/^/    /'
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
  rstarts=$(for f in out/types_rt/modules/*.ray_t; do printf ' --start=%s' "$f"; done)
  # (warnings, comments in the types, name the copy: named as the original)
  rm -f out/types_rt.raw out/types_rt.out
  if ! interpreted "--start=out/types_rt/$name.ray_t" $rstarts "out/types_rt/$name.ray" > out/types_rt.raw ||
     ! sed "s#^\# out/types_rt/#\# tests/types/#" out/types_rt.raw > out/types_rt.out || ! cmp -s "$want" out/types_rt.out; then
    echo "types/$name: ROUND TRIP MISMATCH ($name.ray_it.expected as $name.ray_t; expected vs got)"
    diff "$want" out/types_rt.out | head -20 | sed 's/^/    /'
    tail -3 out/types.stderr | sed 's/^/    /'
    fail=1; continue
  fi
  n=$((n+1))
done
echo "types: $n programs ok (interpreted, compiled, and with their inferred types as annotations), $nerr with the expected errors"
exit $fail
