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
# tests of that path. The bucket: lib/prelude.ray's cast and unrepr,
# and system/host.ray's json decoding and how it
# calls serve.ray (what makes data of unknown shape).
#
# The type checker (bin/raisin check --print) on every Starlark and
# raisin source file in the repository (git ls-files '*.ray' '*.star', but
# for repl/, the web REPL's sessions: web/github/, and starlark-go's own tests: tests/upstream/), each
# checked as it is run:
#   --starlarkcompat  for the tools that are plain Starlark (the compiler, the
#                     libraries, the checker, the template language, the
#                     unit tests); and for
#                     plain Starlark programs (tests/compile, compile_errors,
#                     errors, upstream), as tests/compile_one.sh compiles
#                     them; and for any file with a line
#                     "# option:starlarkcompat"
#                     (Not for the server, serve/* and
#                     tests/serve/host_json.ray: it is compiled in raisin's
#                     own dialect, and checked so.)
#   --descriptor_set  tests/proto/test.binpb (the gRPC examples and tests:
#                     examples/grpc/shop.binpb; the exchange and its
#                     test: examples/exchange/fix.binpb; the OMS:
#                     examples/oms/oms.binpb), or the file's own
#                     ("# descriptor_set: FILE" on its first line)
#   --host=serve      for the programs that a host calls (serve/*, session/*, release/*, system/*, journal/*, load/*, cluster/*, tests/files/main.ray, tests/together.ray: test_catch)
#   --forms=DIR       "# forms: DIR" in its first lines; else, for a file
#                     next to HTML templates, its directory (as
#                     bin/raisin serve's default --templates)
# Each file's result, one line ("<file>: ok", "<file>: N type errors",
# "<file>: <the syntax error>" or "<file>: exit S, <last line>"), must be exactly its line in
# tests/typecheck_all.expected: so a file that now checks, or checks with
# fewer errors, is reported too (update the file: --update).
#   tests/typecheck_all.sh --update    rewrites the expected file
# The gate (step 4 of the plan): implementation code (all but tests/,
# examples/, testdata/ and *_test.ray) is either checked, with 0 errors,
# or not checked yet; no count of errors is recorded for it. Each of its
# lines must be "ok" (out/typecheck_all.gate), else this fails, whatever
# tests/typecheck_all.expected says. DIALECT: the modules also checked
# in raisin's own dialect (contagious None, no --starlarkcompat), a line
# "<file> (raisin's dialect): ok"; a module joins it when it reaches 0
# there. Only test programs' results are recorded
# in tests/typecheck_all.expected (those meant to fail with their errors).
# Files that are meant to fail (tests/types/err_*, the error tests) are in
# it with their errors; tests/types.sh and tests/frp.sh check their
# messages.
cd "$(dirname "$0")/.."
update=0
[ "${1:-}" = "--update" ] && update=1
DIALECT="template/template.ray compiler/lexer.ray compiler/parser.ray compiler/resolve.ray compiler/ext/field_template.ray compiler/ext/case.ray compiler/descriptors.ray compiler/reflect.ray compiler/recursion.ray compiler/ext/component.ray compiler/ext/dir.ray compiler/ext/loop.ray compiler/ext/matching.ray compiler/ext/method.ray compiler/ext/none.ray compiler/ext/pack.ray lib/wasm.ray lib/dsl.ray lib/runtime.ray lib/literal.ray lib/builtins.ray compiler/ext/reads.ray compiler/ext/ask.ray compiler/ext/reactive.ray compiler/extensions.ray compiler/link.ray compiler/codegen.ray typecheck/terms.ray typecheck/preds.ray typecheck/facts.ray typecheck/precedence.ray typecheck/types.ray typecheck/times.ray typecheck/nones.ray typecheck/given.ray typecheck/frames.ray typecheck/mutation.ray typecheck/stalls.ray typecheck/chart.ray typecheck/shapes.ray typecheck/gives.ray typecheck/takes.ray compiler/ext/take.ray compiler/ext/files.ray typecheck/proto.ray typecheck/unify.ray typecheck/annots.ray typecheck/stubs.ray typecheck/decls.ray typecheck/scopes.ray typecheck/builtins.ray typecheck/bindings.ray typecheck/contexts.ray typecheck/envs.ray typecheck/implicits.ray typecheck/names.ray typecheck/definitions.ray typecheck/infer.ray typecheck/main.ray compiler/scopes.ray compiler/spell.ray lib/math.ray lib/prelude.ray lib/proto.ray lib/time.ray lib/unicode_tables.ray compiler/options.ray compiler/main.ray lib/zig.ray compiler/native.ray serve/admin.ray serve/host.ray serve/prompt.ray serve/serve.ray serve/grpc.ray serve/main.ray system/host.ray system/programs.ray system/files.ray system/wanted.ray system/make.ray system/clock.ray system/apart.ray journal/times.ray journal/journal.ray journal/backup.ray journal/copy.ray journal/release.ray journal/recording.ray journal/states.ray journal/running.ray journal/main.ray session/text.ray session/marks.ray session/updates.ray session/chart.ray session/drawing.ray session/feed.ray session/help.ray session/program.ray session/complete.ray session/session.ray session/main.ray release/nodes.ray release/program.ray release/values.ray release/facts.ray release/safe.ray release/compare.ray release/rollback.ray release/again.ray release/file.ray release/record.ray release/upgrade.ray release/back.ray release/backup.ray release/split.ray release/together.ray release/main.ray cluster/raft.ray cluster/moves.ray cluster/servers.ray cluster/placing.ray cluster/list.ray cluster/main.ray load/report.ray load/balance.ray load/main.ray"

# implementation <file>: is it raisin's code, not a test program?
implementation() {
  case "$1" in
    tests/*|examples/*|*/testdata/*|*_test.ray) return 1 ;;
  esac
  return 0
}

# one <file>: writes out/typecheck_all/<file, with / as %>.line
one() {
  src=$1
  case "$src" in
    compiler/*|lib/*|typecheck/*|template/*.ray|tests/*_test.ray|\
    tests/selfhost/*|tests/runtime/*|tests/upstream/*|\
    tests/compile/*|tests/compile_errors/*|tests/errors/*) sc=--starlarkcompat ;;
    *) sc="" ;;
  esac
  grep -q '^# option:starlarkcompat' "$src" && sc=--starlarkcompat
  ds=--descriptor_set=tests/proto/test.binpb
  case "$src" in examples/exchange/*|tests/exchange/*) ds=--descriptor_set=examples/exchange/fix.binpb ;; esac
  case "$src" in examples/grpc/*|tests/grpc*/*) ds=--descriptor_set=examples/grpc/shop.binpb ;; esac
  case "$src" in examples/oms/*) ds=--descriptor_set=examples/oms/oms.binpb ;; esac
  own=$(sed -n '1s/^# descriptor_set: //p' "$src")
  [ -n "$own" ] && ds=--descriptor_set=$own
  forms=""
  dir=$(dirname "$src")
  fdir=$(sed -n '1,3s/^# forms: //p' "$src")
  if [ -n "$fdir" ]; then forms=--forms=$fdir
  elif ls "$dir"/*.html > /dev/null 2>&1; then forms=--forms=$dir
  fi
  host=""
  case "$src" in serve/*|session/*|release/*|system/*|journal/*|load/*|cluster/*|tests/files/main.ray|tests/together.ray) host=--host=serve ;; esac
  key=$(printf '%s' "$src" | tr / %)
  result "$src" "$key" $sc $host $ds $forms > "out/typecheck_all/$key.line"
  case " $DIALECT " in
    *" $src "*) result "$src (raisin's dialect)" "$key.dialect" $host $ds $forms >> "out/typecheck_all/$key.line" ;;
  esac
}

# result <name> <key> <option>...: the line for $src checked with the options
result() {
  name=$1; k=$2; shift 2
  s=0; bin/raisin check --print "$@" "$src" > /dev/null 2> "out/typecheck_all/$k.err" || s=$?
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
. tests/stay.sh
rm -rf out/typecheck_all; mkdir -p out/typecheck_all
git ls-files '*.ray' '*.star' ':!repl/' ':!tests/upstream/starlark-go/' | xargs -P "$(nproc 2>/dev/null || echo 4)" -n 1 sh tests/typecheck_all.sh --one
: > out/typecheck_all.txt
: > out/typecheck_all.gate
git ls-files '*.ray' '*.star' ':!repl/' ':!tests/upstream/starlark-go/' | while read -r f; do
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
