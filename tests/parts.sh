#!/bin/sh
# The parts of ./test.sh that have no script of their own (tests/parts.txt
# lists them all): tests/parts.sh NAME runs part NAME, prints what it found
# and exits 1 if anything failed.
set -u
cd "$(dirname "$0")/.."
mkdir -p out
fail=0

# Starlark unit tests, interpreted by starlark-go. Tools (unit tests, the
# interpreted compiler, generators) are recursive: bin/raisinhost
# --recursion. Test programs get only the options they name.
unit() {
  for t in tests/*_test.ray; do
    bin/raisinhost --recursion "$t" || fail=1
  done
}

# An example module, built, and its exports' output against golden files.
demo() {
  bin/raisinhost --recursion examples/demo.ray out/demo.wasm || { fail=1; return; }
  run demo answer
  run demo fact 20
  run demo main
}
run() { # run <name> <export> [args...]
  name=$1; shift
  golden="tests/golden/$name.$1.txt"
  got=$(node host/run.mjs "out/$name.wasm" "$@")
  if [ "$got" = "$(cat "$golden")" ]; then
    echo "$name.$1: ok"
  else
    echo "$name.$1: MISMATCH"; echo "--- want"; cat "$golden"; echo "--- got"; echo "$got"
    fail=1
  fi
}

# Runtime: the same program as plain Starlark (run by starlark-go) and as
# Wasm built on the generated runtime (run by Node) must print the same.
# Then its error paths: each export must exit 1 with the golden message.
runtime() {
  bin/raisinhost tests/runtime/expect.ray > out/runtime_expect.txt
  bin/raisinhost --recursion tests/runtime/build.ray out/runtime_test.wasm
  node host/run.mjs out/runtime_test.wasm main > out/runtime_got.txt || true
  if diff -u out/runtime_expect.txt out/runtime_got.txt; then
    echo "runtime differential: ok ($(wc -l < out/runtime_expect.txt | tr -d ' ') lines)"
  else
    echo "runtime differential: MISMATCH (diff above is starlark-go vs wasm)"
    fail=1
  fi
  : > out/runtime_errors.txt
  for e in $(sed 's/:.*//' tests/golden/runtime_errors.txt); do
    printf '%s: ' "$e" >> out/runtime_errors.txt
    status=0
    node host/run.mjs out/runtime_test.wasm "$e" 2>> out/runtime_errors.txt >/dev/null || status=$?
    if [ "$status" != 1 ]; then
      echo "$e: expected exit status 1, got $status"
      fail=1
    fi
  done
  if diff -u tests/golden/runtime_errors.txt out/runtime_errors.txt; then
    echo "runtime errors: ok"
  else
    echo "runtime errors: MISMATCH"
    fail=1
  fi
}

# Extensions starlark-go lacks, with GlobalReassign on (tests/extensions.sh
# is a part of its own with it off).
extensions_reassign() {
  RUNFLAGS=--globalreassign tests/extensions.sh > out/extensions_reassign.txt || { cat out/extensions_reassign.txt; fail=1; }
  echo "extensions with --globalreassign: $(grep -c ': ok' out/extensions_reassign.txt) ok"
}

# starlark-go's own test files (tests/upstream/README.md): fails on any
# failure not in tests/upstream/known_failures.txt.
upstream() {
  node tests/upstream/run.mjs > out/upstream.txt || { cat out/upstream.txt; fail=1; }
  grep '^upstream: [0-9]' out/upstream.txt
}

# Self-hosting preview: compile the compiler's own front end (lexer +
# parser), run it on every source file in the project, and compare its
# token/AST dump with the interpreted front end's. (The bootstrap checks
# the whole compiler; this covers the sources.)
frontend() {
  bin/raisinhost --recursion tests/selfhost/gen_frontend_test.ray out/frontend.ray || { fail=1; return; }
  n=0
  for f in lib/*.ray compiler/*.ray compiler/ext/*.ray typecheck/*.ray tests/*.ray tests/runtime/*.ray tests/selfhost/*.ray examples/*.ray; do
    # Files in tests/compile_errors fail to lex/parse: both must fail alike.
    s1=0; bin/raisinhost --recursion out/frontend.ray "$f" > out/fe.expect 2> out/fe.experr || s1=1
    s2=0; node host/run.mjs --recursion --starlarkcompat out/frontend.ray -- "$f" > out/fe.got 2> out/fe.goterr || s2=1
    if cmp -s out/fe.expect out/fe.got && [ $s1 = $s2 ]; then
      n=$((n+1))
    else
      echo "frontend self-test: MISMATCH on $f"; diff out/fe.expect out/fe.got | head -5; fail=1
    fi
  done
  echo "frontend self-test: $n files parsed identically by interpreted and compiled front ends"
}

# Bootstrap: the compiler compiles itself.
#   stage1 = interpreted compiler (starlark-go) compiling the compiler
#   stage2 = stage1 compiling the compiler;  stage3 = stage2 compiling it
# All three must be byte-identical (a fixpoint). (The compiler is
# recursive, and plain Starlark that compares with None: it is compiled
# with --recursion --starlarkcompat.) The parts bootstrap and repl use
# out/stage2.wasm.
stages() {
  bin/raisinhost --recursion compiler/main.ray --recursion --starlarkcompat compiler/main.ray out/stage1.wasm &&
    node host/run.mjs out/stage1.wasm -- --recursion --starlarkcompat compiler/main.ray out/stage2.wasm &&
    node host/run.mjs out/stage2.wasm -- --recursion --starlarkcompat compiler/main.ray out/stage3.wasm || fail=1
  if [ $fail = 0 ] && cmp -s out/stage1.wasm out/stage2.wasm && cmp -s out/stage2.wasm out/stage3.wasm; then
    echo "bootstrap: fixpoint reached, stage1 == stage2 == stage3 ($(wc -c < out/stage1.wasm | tr -d ' ') bytes)"
  else
    echo "bootstrap: MISMATCH between stages"; ls -l out/stage*.wasm; fail=1
  fi
}

# The self-compiled compiler must emit the same bytes (or the same compile
# error) for every test program as the interpreted one. (So the tests run
# with the compiler host/run.mjs builds, i.e. stage1, hold for both
# compilers.) bootstrap I/N: only every Nth program, from the Ith (several
# parts share them out, since each takes the interpreted compiler a while).
bootstrap() {
  slice=${1:-1/1}
  i=${slice%/*} each=${slice#*/}
  o=out/bs_$i
  n=0
  nerr=0
  k=0
  for src in tests/compile/*.ray tests/compile_errors/*.ray tests/extensions/*.ray; do
    k=$((k+1))
    [ $(( (k - i) % each )) = 0 ] || continue
    gr="$(grep -q '^# option:globalreassign' "$src" && printf ' --globalreassign' || true)$(grep -q '^# option:globalredefine' "$src" && printf ' --globalredefine' || true)$(grep -q '^# option:recursion' "$src" && printf ' --recursion' || true)$(grep -q '^# option:starlarkcompat' "$src" && printf ' --starlarkcompat' || true)"
    case "$src" in tests/extensions/*) ;; *) gr="$gr --starlarkcompat" ;; esac  # (starlark-go's programs)
    s1=0; bin/raisinhost --recursion compiler/main.ray $gr "$src" ${o}_interp.wasm 2> ${o}_interp.err || s1=1
    s2=0; node host/run.mjs out/stage2.wasm -- $gr "$src" ${o}_self.wasm 2> ${o}_self.err || s2=1
    if [ $s1 = 0 ] && [ $s2 = 0 ] && cmp -s ${o}_interp.wasm ${o}_self.wasm; then
      n=$((n+1))
    elif [ $s1 = 1 ] && [ $s2 = 1 ] && [ "$(tail -1 ${o}_interp.err)" = "$(tail -1 ${o}_self.err)" ]; then
      nerr=$((nerr+1))
    else
      echo "bootstrap: self-compiled compiler differs from the interpreted one on $src"; fail=1
    fi
  done
  echo "bootstrap: self-compiled compiler: identical output on $n programs, identical compile errors on $nerr${1:+ (programs $slice)}"
}

# A transcript test: the command (its last arguments: the files) must exit 0
# and print exactly the expected file.
#   same <label> <expected> <output> <command...> < input
same() {
  label=$1 want=$2 got=$3; shift 3
  if "$@" > "$got" 2>&1 && diff -u "$want" "$got"; then
    echo "$label: ok"
  else
    echo "$label: MISMATCH"; fail=1
  fi
}
# A test that says itself whether it passed.
passes() { # passes <label> <command...>
  label=$1; shift
  if "$@" > /dev/null; then
    echo "$label: ok"
  else
    echo "$label: FAILED"; fail=1
  fi
}

# REPL (host/repl.mjs, on the self-compiled compiler, out/stage2.wasm).
repl() {
  # A scripted session against its expected transcript. (Checking each
  # input, the default: as the browser REPL starts, whose transcripts are
  # the same.)
  if node host/repl.mjs out/stage2.wasm < tests/repl/session.in > out/repl.out 2>&1 &&
     diff -u tests/repl/session.out out/repl.out; then
    echo "repl: ok ($(grep -c . tests/repl/session.in | tr -d ' ') input lines)"
  else
    echo "repl: MISMATCH"; fail=1
  fi
  # Redefining reactive variables (--globalreassign), in a session of its own.
  same "repl redefine" tests/repl/redefine.out out/repl_redefine.out node host/repl.mjs out/stage2.wasm --globalreassign < tests/repl/redefine.in
  # Case values (EXTENSIONS.md, "Case values and match"), and defs redefined.
  same "repl cases" tests/repl/cases.out out/repl_cases.out node host/repl.mjs out/stage2.wasm --globalredefine < tests/repl/cases.in
  # The same session as the browser REPL (web/) runs it: files in memory.
  same "repl (browser mode)" tests/repl/session.out out/repl_browser.out node tests/repl/browser_mode.mjs out/stage2.wasm < tests/repl/session.in
  # The type checker in the REPL (.type, .types, .check), both ways.
  if node host/repl.mjs out/stage2.wasm < tests/repl/types.in > out/repl_types.out 2>&1 &&
     diff -u tests/repl/types.out out/repl_types.out &&
     node tests/repl/browser_mode.mjs out/stage2.wasm < tests/repl/types.in > out/repl_types_browser.out 2>&1 &&
     diff -u tests/repl/types.out out/repl_types_browser.out; then
    echo "repl types: ok"
  else
    echo "repl types: MISMATCH"; fail=1
  fi
  # Tab completion (the browser REPL's; Session.complete).
  same "repl completion" tests/repl/complete.out out/repl_complete.out node tests/repl/complete.mjs out/stage2.wasm
  # Protocol buffers in the REPL (--descriptor_set): run, and typed from the
  # schema by .type, .types, .check and Tab completion.
  if node host/repl.mjs out/stage2.wasm --descriptor_set=tests/proto/test.binpb < tests/repl/proto.in > out/repl_proto.out 2>&1 &&
     diff -u tests/repl/proto.out out/repl_proto.out &&
     node tests/repl/proto_complete.mjs out/stage2.wasm > out/repl_proto_complete.out 2>&1 &&
     diff -u tests/repl/proto_complete.out out/repl_proto_complete.out; then
    echo "repl proto: ok"
  else
    echo "repl proto: MISMATCH"; fail=1
  fi
  # The indentation that "..." lines start with (next_indent).
  passes "repl indent" node tests/repl/indent.mjs
  # Pasting from a REPL session (pasted_input).
  passes "repl paste" node tests/repl/paste.mjs
  # Editing an earlier input (Session.edit).
  passes "repl edit" node tests/repl/edit.mjs out/stage2.wasm
  # .snapshot in the REPL.
  if node tests/repl/snapshot.mjs out/stage2.wasm > out/repl_snapshot.out 2>&1; then
    echo "repl snapshot: ok"
  else
    cat out/repl_snapshot.out; echo "repl snapshot: FAILED"; fail=1
  fi
  # The type errors that the browser REPL marks (Session.diagnose).
  passes "repl diagnose" node tests/repl/diagnose.mjs out/stage2.wasm
}

# The web REPL's files on GitHub (web/github/), against a fake GitHub.
github() {
  if node web/github/test/file_test.mjs out/stage2.wasm > /dev/null && node web/github/test/saver_test.mjs > /dev/null && node web/github/test/definitions_test.mjs > /dev/null && node web/github/test/review_test.mjs > /dev/null; then
    echo "repl github: ok"
  else
    echo "repl github: FAILED"; fail=1
  fi
}

# The pages of the repository's files (web/pages/): most of the tests,
# as the pages run them, and with changes. (All of them: without the names.)
site() {
  if node web/build.mjs out/site > out/site.txt 2>&1 && node web/pages/test/tests_test.mjs out/site guide unit compile_errors extensions/ types/ changed > out/pages.txt 2>&1; then
    tail -1 out/pages.txt
  else
    echo "pages' tests: MISMATCH"; cat out/site.txt out/pages.txt; fail=1
  fi
}

# Independent validation of the Wasm the other parts made, if wasm-tools is
# installed.
validate() {
  if command -v wasm-tools > /dev/null; then
    for f in out/*.wasm $(find . -path '*/__wasmcache__/*.wasm'); do
      wasm-tools validate --features all "$f" || { echo "wasm-tools: $f invalid"; fail=1; }
    done
    echo "wasm-tools validate: done"
  else
    echo "wasm-tools validate: not installed, skipped"
  fi
}

case ${1:-} in
  bootstrap) bootstrap ${2:-} ;;
  unit|demo|runtime|extensions_reassign|upstream|frontend|stages|repl|github|site|validate) "$1" ;;
  *) echo "usage: tests/parts.sh unit|demo|runtime|extensions_reassign|upstream|frontend|stages|bootstrap [I/N]|repl|github|site|validate" >&2; exit 2 ;;
esac
exit $fail
