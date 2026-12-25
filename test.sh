#!/bin/sh
# Build the host if needed, run Starlark unit tests, build example modules
# and compare their output against golden files, and run the runtime's
# differential test against starlark-go.
set -eu
cd "$(dirname "$0")"

if [ ! -x bin/raisinhost ] || [ host/main.go -nt bin/raisinhost ]; then
  (cd host && go build -o ../bin/raisinhost .)
fi
if [ ! -x bin/upstreamhost ] || [ host/upstream/main.go -nt bin/upstreamhost ]; then
  (cd host && go build -o ../bin/upstreamhost ./upstream)
fi

if [ ! -x bin/raisinserve ] || [ -n "$(find host/serve -maxdepth 1 -name "*.go" -newer bin/raisinserve)" ]; then
  (cd host && go build -o ../bin/raisinserve ./serve)
fi

# Tools (unit tests, the interpreted compiler, generators) are recursive:
# bin/raisinhost --recursion. Test programs get only the options they name.
for t in tests/*_test.ray; do
  bin/raisinhost --recursion "$t"
done

mkdir -p out
rm -f examples/*.release examples/*/*.release # (of a run with a journal: a changed example would have to be a release after it)
fail=0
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

bin/raisinhost --recursion examples/demo.ray out/demo.wasm
run demo answer
run demo fact 20
run demo main

# Runtime: the same program as plain Starlark (run by starlark-go) and as
# Wasm built on the generated runtime (run by Node) must print the same.
bin/raisinhost tests/runtime/expect.ray > out/runtime_expect.txt
bin/raisinhost --recursion tests/runtime/build.ray out/runtime_test.wasm
node host/run.mjs out/runtime_test.wasm main > out/runtime_got.txt || true
if diff -u out/runtime_expect.txt out/runtime_got.txt; then
  echo "runtime differential: ok ($(wc -l < out/runtime_expect.txt | tr -d ' ') lines)"
else
  echo "runtime differential: MISMATCH (diff above is starlark-go vs wasm)"
  fail=1
fi

# Runtime error paths: each export must exit 1 with the golden message.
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

# Compiler: differential tests of compiled programs vs starlark-go.
# .ray programs are run by node host/run.mjs, which compiles them when
# needed (see host/wasmcache.mjs), with the compiler built from
# compiler/main.ray (by bin/raisinhost, whenever compiler/ or lib/ changes).
# (The interpreted compiler is checked against the self-compiled one below.)
tests/compile.sh || fail=1
tests/compile_errors.sh || fail=1
# Extensions starlark-go lacks: compared against expected output files,
# with GlobalReassign off (the default) and on.
tests/extensions.sh || fail=1
tests/journal.sh || fail=1
tests/write_failed.sh || fail=1
# Partitions: plans, and runs with --shards.
tests/partition.sh || fail=1
tests/snapshot.sh || fail=1
tests/savestate.sh || fail=1
# the admins' prompt: where a question gets the state, and its limits
node tests/prompt.mjs || fail=1
tests/releases.sh || fail=1
tests/rollback.sh || fail=1
tests/rollback_shards.sh || fail=1
# Playing, what a release is checked against, upgrades from the state
# against replays, and which releases are safe.
tests/play.sh || fail=1
node tests/upgrade_state.mjs || fail=1
node tests/safe.mjs || fail=1
# Backups, made beside a program and a server, and what is restored.
tests/backup.sh || fail=1
# The scenarios of "Functional Reactive Programming" as reactive programs:
# each must type check, and print its expected output.
tests/frp.sh || fail=1
# ... and the same when their host calls them for each line.
node tests/called.mjs || fail=1
node tests/settle.mjs || fail=1
node tests/guide.mjs || fail=1
# Relations after random corrections, moves and deletions of rows equal
# those made from the last rows alone.
node tests/rework.mjs || fail=1
node tests/index.mjs || fail=1
node tests/lists.mjs || fail=1
# The template language (template/) and the web server on it (serve/).
template/test.sh || fail=1
tests/serve.sh || fail=1
tests/backup_serve.sh || fail=1
# Where a server keeps its events if nobody says, and that no other keeps its own there.
tests/journal_serve.sh || fail=1
# ... and as a browser runs it (host/serve_web.mjs): tests/serve.sh's
# requests of examples/spa/, the same answers
node tests/serve_web.mjs || fail=1
# ... and every page and form it makes for the example programs, followed
# and posted as a visitor and an admin would: none may fail
node tests/serve_crawl.mjs || fail=1
tests/grpc.sh || fail=1
tests/grpc_refire.sh || fail=1
tests/rollback_grpc.sh || fail=1
tests/rollback_grpc.sh --shards=2 || fail=1
tests/upgrade.sh || fail=1
tests/upgrade.sh --shards=2 || fail=1
tests/upgrade.sh --replay || fail=1
tests/upgrade.sh --replay --shards=2 || fail=1
tests/upgrade_grpc.sh || fail=1
tests/upgrade_grpc.sh --shards=2 || fail=1
tests/grpc_once.sh || fail=1
tests/grpc_stop.sh || fail=1
tests/grpc_cut.sh || fail=1
tests/exchange.sh || fail=1
node tests/pages.mjs || fail=1
# Several copies of a server, killed, stopped and held under load.
node tests/copies.mjs || fail=1
node tests/copies.mjs ledger --shards=2 || fail=1

# Several gRPC requests at once (--shards).
node tests/many.mjs || fail=1
node tests/many.mjs --readers=2 || fail=1
# The program run once for each group of keys (--split).
node tests/groups.mjs || fail=1
node tests/groups_file.mjs || fail=1
(cd host && go test ./serve) || fail=1
node tests/groups_servers.mjs || fail=1
node tests/groups_upgrade.mjs || fail=1
# Servers of one program started together from one directory.
node tests/serve_together.mjs || fail=1
# The type checker (typecheck/): expected inferred types and diagnostics,
# with the checker interpreted and self-compiled.
tests/types.sh || fail=1
# Every Starlark and raisin file in the repository, type checked: each must
# give its result in tests/typecheck_all.expected (ok, or its errors).
tests/typecheck_all.sh || fail=1
RUNFLAGS=--globalreassign tests/extensions.sh > out/extensions_reassign.txt || { cat out/extensions_reassign.txt; fail=1; }
echo "extensions with --globalreassign: $(grep -c ': ok' out/extensions_reassign.txt) ok"

# starlark-go's own test files (tests/upstream/README.md): fails on any
# failure not in tests/upstream/known_failures.txt.
node tests/upstream/run.mjs > out/upstream.txt || { cat out/upstream.txt; fail=1; }
grep '^upstream: [0-9]' out/upstream.txt

# Self-hosting preview: compile the compiler's own front end (lexer +
# parser), run it on every source file in the project, and compare its
# token/AST dump with the interpreted front end's.
bin/raisinhost --recursion tests/selfhost/gen_frontend_test.ray out/frontend.ray
n=0
# (The bootstrap below checks the whole compiler; this covers the sources.)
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

# Bootstrap: the compiler compiles itself.
#   stage1 = interpreted compiler (starlark-go) compiling the compiler
#   stage2 = stage1 compiling the compiler;  stage3 = stage2 compiling it
# All three must be byte-identical (a fixpoint), and the self-compiled
# compiler must emit the same bytes (or the same compile error) for every
# test program as the interpreted one. (So the tests above, run with the
# compiler host/run.mjs builds, i.e. stage1, hold for both compilers.)
# (the compiler is recursive, and plain Starlark that compares with None:
# it is compiled with --recursion --starlarkcompat)
bin/raisinhost --recursion compiler/main.ray --recursion --starlarkcompat compiler/main.ray out/stage1.wasm
node host/run.mjs out/stage1.wasm -- --recursion --starlarkcompat compiler/main.ray out/stage2.wasm
node host/run.mjs out/stage2.wasm -- --recursion --starlarkcompat compiler/main.ray out/stage3.wasm
if cmp -s out/stage1.wasm out/stage2.wasm && cmp -s out/stage2.wasm out/stage3.wasm; then
  echo "bootstrap: fixpoint reached, stage1 == stage2 == stage3 ($(wc -c < out/stage1.wasm | tr -d ' ') bytes)"
else
  echo "bootstrap: MISMATCH between stages"; ls -l out/stage*.wasm; fail=1
fi
n=0
nerr=0
for src in tests/compile/*.ray tests/compile_errors/*.ray tests/extensions/*.ray; do
  gr="$(grep -q '^# option:globalreassign' "$src" && printf ' --globalreassign' || true)$(grep -q '^# option:globalredefine' "$src" && printf ' --globalredefine' || true)$(grep -q '^# option:recursion' "$src" && printf ' --recursion' || true)$(grep -q '^# option:starlarkcompat' "$src" && printf ' --starlarkcompat' || true)"
  case "$src" in tests/extensions/*) ;; *) gr="$gr --starlarkcompat" ;; esac  # (starlark-go's programs)
  s1=0; bin/raisinhost --recursion compiler/main.ray $gr "$src" out/bs_interp.wasm 2> out/bs_interp.err || s1=1
  s2=0; node host/run.mjs out/stage2.wasm -- $gr "$src" out/bs_self.wasm 2> out/bs_self.err || s2=1
  if [ $s1 = 0 ] && [ $s2 = 0 ] && cmp -s out/bs_interp.wasm out/bs_self.wasm; then
    n=$((n+1))
  elif [ $s1 = 1 ] && [ $s2 = 1 ] && [ "$(tail -1 out/bs_interp.err)" = "$(tail -1 out/bs_self.err)" ]; then
    nerr=$((nerr+1))
  else
    echo "bootstrap: self-compiled compiler differs from the interpreted one on $src"; fail=1
  fi
done
echo "bootstrap: self-compiled compiler: identical output on $n programs, identical compile errors on $nerr"

# REPL (host/repl.mjs, on the self-compiled compiler): a scripted session
# against its expected transcript. (Checking each input, the default: as the
# browser REPL starts, whose transcripts are the same.)
if node host/repl.mjs out/stage2.wasm < tests/repl/session.in > out/repl.out 2>&1 &&
   diff -u tests/repl/session.out out/repl.out; then
  echo "repl: ok ($(grep -c . tests/repl/session.in | tr -d ' ') input lines)"
else
  echo "repl: MISMATCH"; fail=1
fi
# Redefining reactive variables (--globalreassign), in a session of its own.
if node host/repl.mjs out/stage2.wasm --globalreassign < tests/repl/redefine.in > out/repl_redefine.out 2>&1 &&
   diff -u tests/repl/redefine.out out/repl_redefine.out; then
  echo "repl redefine: ok"
else
  echo "repl redefine: MISMATCH"; fail=1
fi
# Case values (EXTENSIONS.md, "Case values and match"), and defs redefined.
if node host/repl.mjs out/stage2.wasm --globalredefine < tests/repl/cases.in > out/repl_cases.out 2>&1 &&
   diff -u tests/repl/cases.out out/repl_cases.out; then
  echo "repl cases: ok"
else
  echo "repl cases: MISMATCH"; fail=1
fi
# The same session as the browser REPL (web/) runs it: files in memory, and
# no live programs (each update of reactive variables replays the session).
if node tests/repl/browser_mode.mjs out/stage2.wasm < tests/repl/session.in > out/repl_browser.out 2>&1 &&
   diff -u tests/repl/session.out out/repl_browser.out; then
  echo "repl (browser mode): ok"
else
  echo "repl (browser mode): MISMATCH"; fail=1
fi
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
if node tests/repl/complete.mjs out/stage2.wasm > out/repl_complete.out 2>&1 &&
   diff -u tests/repl/complete.out out/repl_complete.out; then
  echo "repl completion: ok"
else
  echo "repl completion: MISMATCH"; fail=1
fi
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
# The indentation that "..." lines start with (Session.indent).
if node tests/repl/indent.mjs > /dev/null; then
  echo "repl indent: ok"
else
  echo "repl indent: FAILED"; fail=1
fi
# Pasting from a REPL session (pastedInput).
if node tests/repl/paste.mjs > /dev/null; then
  echo "repl paste: ok"
else
  echo "repl paste: FAILED"; fail=1
fi
# Editing an earlier input (Session.edit).
if node tests/repl/edit.mjs out/stage2.wasm > /dev/null; then
  echo "repl edit: ok"
else
  echo "repl edit: FAILED"; fail=1
fi
# The web REPL's files on GitHub (web/github/), against a fake GitHub.
if node web/github/test/file_test.mjs out/stage2.wasm > /dev/null && node web/github/test/saver_test.mjs > /dev/null && node web/github/test/definitions_test.mjs > /dev/null; then
  echo "repl github: ok"
else
  echo "repl github: FAILED"; fail=1
fi
# The pages of the repository's files (web/pages/): most of the tests above,
# as the pages run them, and with changes. (All of them: without the names.)
if node web/build.mjs out/site > out/site.txt 2>&1 && node web/pages/test/tests_test.mjs out/site guide unit compile_errors extensions/ types/ changed > out/pages.txt 2>&1; then
  tail -1 out/pages.txt
else
  echo "pages' tests: MISMATCH"; cat out/site.txt out/pages.txt; fail=1
fi
# .snapshot in the REPL (Session.snapshot), with a live program and replayed.
if node tests/repl/snapshot.mjs out/stage2.wasm > out/repl_snapshot.out 2>&1; then
  echo "repl snapshot: ok"
else
  cat out/repl_snapshot.out; echo "repl snapshot: FAILED"; fail=1
fi
# The type errors that the browser REPL marks (Session.diagnose).
if node tests/repl/diagnose.mjs out/stage2.wasm > /dev/null; then
  echo "repl diagnose: ok"
else
  echo "repl diagnose: FAILED"; fail=1
fi

# Independent validation, if wasm-tools is installed.
if command -v wasm-tools > /dev/null; then
  for f in out/*.wasm $(find . -path '*/__wasmcache__/*.wasm'); do
    wasm-tools validate --features all "$f" || { echo "wasm-tools: $f invalid"; fail=1; }
  done
  echo "wasm-tools validate: done"
fi

exit $fail
