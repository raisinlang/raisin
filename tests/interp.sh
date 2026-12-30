#!/bin/sh
# The interpreter (compiler/interp.ray) prints what compiled programs do:
# the programs of tests/compile/ (as starlark-go) and tests/extensions/ (as
# their .out). Compared is standard output only, since the positions of
# errors aren't the program's yet; so these, which print positions, are left out:
#   none_nested, reactive_statement_fails
# As is what needs a host's help that it doesn't get: "option:unchecked", "option:forms".
cd "$(dirname "$0")/.."
if [ $# = 0 ]; then
  mkdir -p out/interp
  bin/raisinhost --recursion compiler/main.ray --test --natives --recursion --starlarkcompat compiler/interp.ray out/interp.wasm || exit 1
  ls tests/compile/*.ray tests/extensions/*.ray | xargs -P "$(nproc)" -n 1 sh tests/interp.sh > out/interp/results.txt
  grep -v '^ok' out/interp/results.txt && exit 1
  echo "interp: $(grep -c '^ok' out/interp/results.txt) programs print what they do compiled"
  exit
fi
src=$1
name=$(basename "$src" .ray)
o=out/interp/$name
in=/dev/null
option() { grep -q "^# option:$1" "$src" && printf %s "--$1"; }
opts="$(option globalreassign) $(option recursion)"
case "$src" in
  tests/compile/*)
    bin/raisinhost $opts --descriptor_set=tests/proto/test.binpb "$src" > "$o.want" 2> /dev/null
    opts="$opts --starlarkcompat --descriptor_set=tests/proto/test.binpb" ;;
  *)
    case $name in none_nested|reactive_statement_fails) exit 0 ;; esac
    head -1 "$src" | grep -q '^# error' && exit 0
    grep -qE '^# option:(unchecked|forms)' "$src" && exit 0
    cp "tests/extensions/$name.out" "$o.want"
    [ -f "tests/extensions/$name.in" ] && in=tests/extensions/$name.in
    opts="$opts $(option starlarkcompat) $(sed -n 's/^# option:descriptor_set=/--descriptor_set=/p' "$src")" ;;
esac
node host/run.mjs $(option changes) out/interp.wasm -- $opts "$src" < "$in" > "$o.got" 2> "$o.err"
if cmp -s "$o.want" "$o.got"; then echo "ok $name"; else
  echo "interp/$name: OUTPUT MISMATCH"; diff "$o.want" "$o.got" | head -10; tail -2 "$o.err"
fi
