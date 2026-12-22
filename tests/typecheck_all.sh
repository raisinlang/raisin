#!/bin/sh
# Which changes need tests (NOTES.md, "Checking raisin's own code: the
# plan", step 5). A module in the gate below type-checks with 0 errors in
# raisin's dialect (DIALECT). A change to it that still checks is safe
# from None mistakes, from mutation in a reactive definition and
# functions kept in reactive values, from typos of a struct's fields and
# of a node's entries, and from values of the wrong type, for the values
# the checker has a type for: those that checked code makes. It needs
# tests for what it does (output, order, policy), for values that come
# from outside (what the host passes in, data decoded from JSON or posted
# by a form: they are Any, so a typo in reading them still checks), and
# for the keys of a plain dict (d["key_"] of a dict that isn't a record,
# and any d.get("key_"), still check). A change that adds or moves a cast
# (grep -n 'cast(' in the module), or that touches the bucket, needs
# tests of that path. The bucket: lib/prelude.rey's cast and unrepr,
# host/main.go's cast, and serve/host.rey's json decoding and how it
# calls serve.rey (what makes data of unknown shape).
#
# The type checker (node host/typecheck.mjs --print) on every Starlark and
# raisin source file in the repository (git ls-files '*.rey' '*.star'), each
# checked as it is run:
#   --starlarkcompat  for the tools run by starlark-go (the compiler, the
#                     libraries, the checker, the template language, the
#                     partitioner, the unit tests); and for
#                     starlark-go's programs (tests/compile, compile_errors,
#                     errors, upstream), as tests/compile_one.sh compiles
#                     them; and for any file with a line
#                     "# option:starlarkcompat"
#   --lax_any         for a file with a line "# option:lax_any"
#                     (Not for the server, serve/* and
#                     tests/serve/host_json.rey: it is compiled in raisin's
#                     own dialect, and checked so. serve.rey, grpc.rey and
#                     main.rey walk dicts of
#                     anything, whose every value the checker takes for one
#                     that may be None: their counts of errors, hundreds,
#                     are a tripwire, which a new None problem trips. They
#                     count the errors of the modules they load, which serve
#                     runs in raisin's dialect too (compiler/reflect.rey,
#                     parser.rey, resolve.rey, ext/field_template.rey,
#                     template/template.rey), so a change there moves them
#                     too. Look at what changed in out/typecheck_all/
#                     before --update.) The server is also checked with
#                     --lax_any (experimental: an Any is None only if a None
#                     went into it), a line "<file> --lax_any: ...": all ok,
#                     so that any error there is a new one to read.
#   --descriptor_set  tests/proto/test.binpb, or the file's own
#                     ("# descriptor_set: FILE" on its first line)
#   --host=serve      for the server (serve/*: serve/main.rey's test_catch)
#   --forms=DIR       "# forms: DIR" in its first lines; else, for a file
#                     next to HTML templates, its directory (as
#                     bin/raisinserve's default --templates)
# Each file's result, one line ("<file>: ok", "<file>: N type errors",
# "<file>: <the syntax error>" or "<file>: exit S, <last line>"), must be exactly its line in
# tests/typecheck_all.expected: so a file that now checks, or checks with
# fewer errors, is reported too (update the file: --update).
#   tests/typecheck_all.sh --update    rewrites the expected file
# The gate (step 4 of the plan): implementation code (all but tests/,
# examples/, testdata/ and *_test.rey) is either checked, with 0 errors,
# or not checked yet; no count of errors is recorded for it. Each of its
# lines must be "ok" (out/typecheck_all.gate), else this fails, whatever
# tests/typecheck_all.expected says. DIALECT: the modules also checked
# in raisin's own dialect (contagious None, no --starlarkcompat), a line
# "<file> (raisin's dialect): ok"; a module joins it when it reaches 0
# there. NOT_YET: the files whose raisin's dialect line isn't checked
# yet (the server: not at 0). Only test programs' results are recorded
# in tests/typecheck_all.expected (those meant to fail with their errors).
# Files that are meant to fail (tests/types/err_*, the error tests) are in
# it with their errors; tests/types.sh and tests/frp.sh check their
# messages.
cd "$(dirname "$0")/.."
update=0
[ "${1:-}" = "--update" ] && update=1
DIALECT="template/template.rey compiler/lexer.rey compiler/parser.rey compiler/resolve.rey compiler/ext/field_template.rey compiler/reflect.rey compiler/recursion.rey compiler/ext/component.rey compiler/ext/dir.rey compiler/ext/none.rey lib/wasm.rey lib/dsl.rey lib/runtime.rey lib/builtins.rey compiler/ext/reactive.rey compiler/extensions.rey compiler/codegen.rey typecheck/terms.rey typecheck/preds.rey typecheck/facts.rey typecheck/precedence.rey typecheck/types.rey typecheck/nones.rey typecheck/frames.rey typecheck/mutation.rey typecheck/proto.rey typecheck/unify.rey typecheck/annots.rey typecheck/stubs.rey typecheck/decls.rey typecheck/scopes.rey typecheck/builtins.rey typecheck/bindings.rey typecheck/contexts.rey typecheck/envs.rey typecheck/implicits.rey compiler/scopes.rey compiler/spell.rey lib/math.rey lib/prelude.rey lib/proto.rey lib/time.rey lib/unicode_tables.rey compiler/main.rey partition/partition.rey serve/admin.rey serve/host.rey serve/serve.rey serve/grpc.rey serve/main.rey"
NOT_YET=""

# implementation <file>: is it raisin's code, not a test program?
implementation() {
  case "$1" in
    tests/*|examples/*|*/testdata/*|*_test.rey) return 1 ;;
  esac
  return 0
}

# one <file>: writes out/typecheck_all/<file, with / as %>.line
one() {
  src=$1
  case "$src" in
    compiler/*|lib/*|typecheck/*|template/*.rey|partition/*|tests/*_test.rey|\
    tests/selfhost/*|tests/runtime/*|tests/upstream/*|\
    tests/compile/*|tests/compile_errors/*|tests/errors/*) sc=--starlarkcompat ;;
    *) sc="" ;;
  esac
  grep -q '^# option:starlarkcompat' "$src" && sc=--starlarkcompat
  grep -q '^# option:lax_any' "$src" && sc=--lax_any
  ds=--descriptor_set=tests/proto/test.binpb
  own=$(sed -n '1s/^# descriptor_set: //p' "$src")
  [ -n "$own" ] && ds=--descriptor_set=$own
  forms=""
  dir=$(dirname "$src")
  fdir=$(sed -n '1,3s/^# forms: //p' "$src")
  if [ -n "$fdir" ]; then forms=--forms=$fdir
  elif ls "$dir"/*.html > /dev/null 2>&1; then forms=--forms=$dir
  fi
  host=""
  case "$src" in serve/*) host=--host=serve ;; esac
  key=$(printf '%s' "$src" | tr / %)
  case " $NOT_YET " in
    *" $src "*) : > "out/typecheck_all/$key.line" ;;  # (not checked yet)
    *) result "$src" "$key" $sc $host $ds $forms > "out/typecheck_all/$key.line" ;;
  esac
  case "$src" in
    serve/*) result "$src --lax_any" "$key.lax" --lax_any $host $ds $forms >> "out/typecheck_all/$key.line" ;;
  esac
  case " $DIALECT " in
    *" $src "*) result "$src (raisin's dialect)" "$key.dialect" $host $ds $forms >> "out/typecheck_all/$key.line" ;;
  esac
}

# result <name> <key> <option>...: the line for $src checked with the options
result() {
  name=$1; k=$2; shift 2
  s=0; node host/typecheck.mjs --print "$@" "$src" > /dev/null 2> "out/typecheck_all/$k.err" || s=$?
  last=$(tail -1 "out/typecheck_all/$k.err")
  case $s in
    0) line="$name: ok" ;;
    1) n=$(printf '%s' "$last" | sed -n 's/^\([0-9]* type errors\{0,1\}\) in .*/\1/p')
       if [ -n "$n" ]; then line="$name: $n"; else line="$name: $last"; fi ;;  # (a syntax error)
    *) line="$name: exit $s, $last" ;;
  esac
  printf '%s\n' "$line"
}

if [ "${1:-}" = "--one" ]; then one "$2"; exit 0; fi
rm -rf out/typecheck_all; mkdir -p out/typecheck_all
git ls-files '*.rey' '*.star' | xargs -P "$(nproc 2>/dev/null || echo 4)" -n 1 sh tests/typecheck_all.sh --one
: > out/typecheck_all.txt
: > out/typecheck_all.gate
git ls-files '*.rey' '*.star' | while read -r f; do
  l="out/typecheck_all/$(printf '%s' "$f" | tr / %).line"
  if implementation "$f"; then cat "$l" >> out/typecheck_all.gate; else cat "$l" >> out/typecheck_all.txt; fi
done

gated=$(wc -l < out/typecheck_all.gate | tr -d ' ')
if grep -v ': ok$' out/typecheck_all.gate > out/typecheck_all.gate_failed; then
  echo "typecheck all: the gate FAILED (a checked module must have 0 errors; the messages are in out/typecheck_all/):"
  sed 's/^/    /' out/typecheck_all.gate_failed
  exit 1
fi
total=$(wc -l < out/typecheck_all.txt | tr -d ' ')
ok=$(grep -c ': ok$' out/typecheck_all.txt)
if [ $update = 1 ]; then
  cp out/typecheck_all.txt tests/typecheck_all.expected
elif ! diff -u tests/typecheck_all.expected out/typecheck_all.txt > out/typecheck_all.diff; then
  echo "typecheck all: MISMATCH (tests/typecheck_all.expected vs got; the messages are in out/typecheck_all/)"
  sed 's/^/    /' out/typecheck_all.diff | head -40
  exit 1
fi
echo "typecheck all: $gated checks of raisin's code at 0 errors; $total test programs, $ok type check, $((total - ok)) fail as tests/typecheck_all.expected records"
