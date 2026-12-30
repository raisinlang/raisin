#!/bin/sh
# One differential compile test (see tests/compile.sh): writes
# out/c_<name>.result = first line "ok" or "FAIL", then the report text.
# The program is compiled (if needed) and run by node host/run.mjs, with
# RUNFLAGS (e.g. --compiler=out/stage2.wasm) as its options.
# (in $COMPILE_OUT in place of out/, if that is set)
o=${COMPILE_OUT:-out}
src=$1
name=$(basename "$src" .ray)
case "$src" in tests/errors/*) name="errors_$name" ;; esac
res="$o/c_$name.result"
# the proto module's descriptor pool (tests/proto/README.md), for both
ds=--descriptor_set=tests/proto/test.binpb
# a program with a line "# option:globalreassign" or "# option:recursion"
# runs with that dialect option, in both (as starlark-go's own test files)
ds="$(grep -q '^# option:globalreassign' "$src" && printf ' --globalreassign')$(grep -q '^# option:recursion' "$src" && printf ' --recursion') $ds"
# and every one is compiled with --starlarkcompat: they are starlark-go's
# programs (no contagious None, expression statements with no effect
# allowed; starlark-go has no option for it)
sc=" --starlarkcompat"
{
  exp=0; bin/raisinhost $ds "$src" > "$o/c_$name.expect" 2> "$o/c_$name.experr" || exp=$?
  if ! $RAISIN --compile $RUNFLAGS $ds$sc "$src" 2> "$o/c_$name.cerr"; then
    echo FAIL; echo "compile/$name: COMPILE FAILED"; sed 's/^/    /' "$o/c_$name.cerr"; exit 0
  fi
  got=0; $RAISIN $RUNFLAGS $ds$sc "$src" > "$o/c_$name.got" 2> "$o/c_$name.goterr" || got=$?
  if ! cmp -s "$o/c_$name.expect" "$o/c_$name.got"; then
    echo FAIL; echo "compile/$name: OUTPUT MISMATCH (starlark-go vs wasm)"
    diff "$o/c_$name.expect" "$o/c_$name.got" | head -20 | sed 's/^/    /'
    [ -s "$o/c_$name.goterr" ] && sed 's/^/    stderr: /' "$o/c_$name.goterr"
  elif [ "$exp" = 0 ] && [ "$got" != 0 ]; then
    echo FAIL; echo "compile/$name: wasm failed but starlark-go succeeded"; sed 's/^/    /' "$o/c_$name.goterr"
  elif [ "$exp" != 0 ] && [ "$got" = 0 ]; then
    echo FAIL; echo "compile/$name: starlark-go failed but wasm succeeded"
  elif [ "$exp" != 0 ] && ! cmp -s "$o/c_$name.experr" "$o/c_$name.goterr"; then
    echo FAIL; echo "compile/$name: TRACEBACK MISMATCH (starlark-go vs wasm)"
    diff "$o/c_$name.experr" "$o/c_$name.goterr" | sed 's/^/    /'
  else
    case "$name" in
      err_*|errors_*)
        if [ "$exp" = 0 ]; then echo FAIL; echo "compile/$name: expected a failure"
        else echo ok; echo "compile/$name: ok (same traceback: $(tail -1 "$o/c_$name.goterr"))"; fi ;;
      *) echo ok; echo "compile/$name: ok ($(wc -l < "$o/c_$name.got" | tr -d ' ') lines)" ;;
    esac
  fi
} > "$res"
