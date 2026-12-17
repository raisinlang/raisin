#!/bin/sh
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
#                     main.rey walk the parser's ASTs and other dicts of
#                     anything, whose every value the checker takes for one
#                     that may be None: their counts of errors, hundreds,
#                     are a tripwire, which a new None problem trips. They
#                     count the errors of the modules they load, which serve
#                     runs in raisin's dialect too (compiler/parser.rey,
#                     resolve.rey, ext/field_template.rey,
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
# Files that are meant to fail (tests/types/err_*, the error tests) are in
# it with their errors; tests/types.sh and tests/frp.sh check their
# messages.
cd "$(dirname "$0")/.."
update=0
[ "${1:-}" = "--update" ] && update=1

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
  result "$src" "$key" $sc $host $ds $forms > "out/typecheck_all/$key.line"
  case "$src" in
    serve/*) result "$src --lax_any" "$key.lax" --lax_any $host $ds $forms >> "out/typecheck_all/$key.line" ;;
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
git ls-files '*.rey' '*.star' | while read -r f; do cat "out/typecheck_all/$(printf '%s' "$f" | tr / %).line"; done > out/typecheck_all.txt

total=$(wc -l < out/typecheck_all.txt | tr -d ' ')
ok=$(grep -c ': ok$' out/typecheck_all.txt)
if [ $update = 1 ]; then
  cp out/typecheck_all.txt tests/typecheck_all.expected
elif ! diff -u tests/typecheck_all.expected out/typecheck_all.txt > out/typecheck_all.diff; then
  echo "typecheck all: MISMATCH (tests/typecheck_all.expected vs got; the messages are in out/typecheck_all/)"
  sed 's/^/    /' out/typecheck_all.diff | head -40
  exit 1
fi
echo "typecheck all: $total files, $ok type check, $((total - ok)) fail as tests/typecheck_all.expected records"
