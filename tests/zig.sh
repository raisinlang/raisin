#!/bin/sh
# The host in Zig (host/zig, design/native.md): its own tests, and
# those of programs with bin/raisin in place of node host/run.mjs. (Those of servers use it as it is.)
set -u
cd "$(dirname "$0")/.."

# What the servers of a cluster say to each other, encrypted (link.zig, with Noise's own test vectors), and what they keep (log.zig, checks.zig).
for f in link log checks; do
  if ${ZIG:-$(command -v zig || echo python3 -m ziglang)} test -lc -fllvm host/zig/$f.zig > out/zig_$f.txt 2>&1; then echo "zig: $f.zig ok"
  else echo "zig: $f.zig FAILED"; tail -20 out/zig_$f.txt; exit 1
  fi
done

export RAISIN=bin/raisin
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
exit $status
