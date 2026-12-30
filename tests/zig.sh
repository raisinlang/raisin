#!/bin/sh
# The host in Zig (host/zig, design/native.md): builds bin/raisin, and runs
# the tests of programs with it in place of node host/run.mjs, and those of
# servers in place of bin/raisinserve. It says so and does nothing if there is no Zig.
set -u
cd "$(dirname "$0")/.."

if [ -z "${ZIG:-}" ] && ! command -v zig > /dev/null && ! python3 -c 'import ziglang' 2> /dev/null; then
  echo "zig: skipped (no Zig: pip install ziglang==0.17.1)"
  exit 0
fi
if [ ! -x bin/raisin ] || [ -n "$(find host/zig -type f -newer bin/raisin)" ]; then
  host/zig/build.sh || exit 1
fi

# What the servers of a cluster say to each other, encrypted (link.zig, with Noise's own test vectors), and what they keep (log.zig, checks.zig).
for f in link log checks; do
  if ${ZIG:-$(command -v zig || echo python3 -m ziglang)} test -lc -fllvm host/zig/$f.zig > out/zig_$f.txt 2>&1; then echo "zig: $f.zig ok"
  else echo "zig: $f.zig FAILED"; tail -20 out/zig_$f.txt; exit 1
  fi
done

export RAISIN=bin/raisin
export RAISINSERVE="bin/raisin serve"
out=out/zig
mkdir -p "$out"
status=0
# (a few at a time: compile.sh and extensions.sh use all cores themselves)
together() {
  pids=
  for t in "$@"; do
    case "$t" in *.mjs) node "tests/$t" ;; *) "tests/$t" ;; esac > "$out/$t.txt" 2>&1 &
    pids="$pids $t:$!"
  done
  for p in $pids; do
    if wait "${p#*:}"; then echo "zig: ${p%:*} ok"
    else status=1; echo "zig: ${p%:*} FAILED"; grep -v ': ok' "$out/${p%:*}.txt" | tail -20
    fi
  done
}
together compile.sh compile_errors.sh
# (programs compiled as one module here, as those that are served are: the
# others of these are compiled against a base, compiler/link.ray)
RAISIN="bin/raisin --whole" together extensions.sh
together frp.sh guide.mjs index.mjs lists.mjs
together journal.sh snapshot.sh savestate.sh write_failed.sh file_vars.mjs rework.mjs
together releases.sh rollback.sh backup.sh play.sh
together serve.sh prompt.mjs http.mjs
together grpc.sh exchange.sh
together grpc_refire.sh grpc_once.sh grpc_stop.sh grpc_cut.sh
together rollback_grpc.sh upgrade_grpc.sh
together many.mjs h2.mjs
together journal_serve.sh backup_serve.sh upgrade.sh
exit $status
