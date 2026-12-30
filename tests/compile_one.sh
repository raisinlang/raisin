#!/bin/sh
# One test of tests/compile.sh: writes
# out/c_<name>.result = first line "ok" or "FAIL", then the report text.
# The program is compiled (if needed) and run by $RAISIN, with
# RUNFLAGS (e.g. --compiler=out/stage2.wasm) as its options.
# (in $COMPILE_OUT in place of out/, if that is set)
o=${COMPILE_OUT:-out}
src=$1
beside=${src%.ray}
name=$(basename "$src" .ray)
case "$src" in tests/errors/*) name="errors_$name" ;; esac
res="$o/c_$name.result"
# the proto module's descriptor pool (tests/proto/README.md)
ds=--descriptor_set=tests/proto/test.binpb
# a program with a line "# option:globalreassign" or "# option:recursion"
# runs with that dialect option (as starlark-go's own test files)
ds="$(grep -q '^# option:globalreassign' "$src" && printf ' --globalreassign')$(grep -q '^# option:recursion' "$src" && printf ' --recursion') $ds"
# and every one is compiled with --starlarkcompat: they are starlark-go's
# programs (no contagious None, expression statements with no effect
# allowed; starlark-go has no option for it)
sc=" --starlarkcompat"
want="$beside.out" wanterr="$beside.err"
[ -f "$want" ] || want=/dev/null
{
  if ! $RAISIN --compile $RUNFLAGS $ds$sc "$src" 2> "$o/c_$name.cerr"; then
    echo FAIL; echo "compile/$name: COMPILE FAILED"; sed 's/^/    /' "$o/c_$name.cerr"; exit 0
  fi
  got=0; $RAISIN $RUNFLAGS $ds$sc "$src" > "$o/c_$name.got" 2> "$o/c_$name.goterr" || got=$?
  # (a line that comes over a thousand times in a row, as when the stack ran out: once, and how often)
  if [ "$(wc -c < "$o/c_$name.goterr")" -gt 100000 ]; then
    uniq -c "$o/c_$name.goterr" | sed -E 's/^ *([0-9]{4,}) (.*)$/\2 [\1 times]/; s/^ *[0-9]+ //' > "$o/c_$name.short" && mv "$o/c_$name.short" "$o/c_$name.goterr"
  fi
  if ! cmp -s "$want" "$o/c_$name.got"; then
    echo FAIL; echo "compile/$name: OUTPUT MISMATCH (expected vs got)"
    diff "$want" "$o/c_$name.got" | head -20 | sed 's/^/    /'
    [ -s "$o/c_$name.goterr" ] && sed 's/^/    stderr: /' "$o/c_$name.goterr"
  elif [ ! -f "$wanterr" ] && [ "$got" != 0 ]; then
    echo FAIL; echo "compile/$name: it failed"; sed 's/^/    /' "$o/c_$name.goterr"
  elif [ -f "$wanterr" ] && [ "$got" = 0 ]; then
    echo FAIL; echo "compile/$name: it was expected to fail"
  elif [ -f "$wanterr" ] && ! cmp -s "$wanterr" "$o/c_$name.goterr"; then
    echo FAIL; echo "compile/$name: TRACEBACK MISMATCH (expected vs got)"
    diff "$wanterr" "$o/c_$name.goterr" | head -20 | sed 's/^/    /'
  else
    case "$name" in
      err_*|errors_*)
        if [ ! -f "$wanterr" ]; then echo FAIL; echo "compile/$name: it needs a $wanterr, what it is to say as it fails"
        else echo ok; echo "compile/$name: ok (same traceback: $(tail -1 "$o/c_$name.goterr"))"; fi ;;
      *) echo ok; echo "compile/$name: ok ($(wc -l < "$o/c_$name.got" | tr -d ' ') lines)" ;;
    esac
  fi
} > "$res"
