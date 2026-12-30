#!/bin/sh
# bin/raisin's own tests, those that are in its sources (host/zig): what the servers of a
# cluster say to each other, encrypted (link.zig, with Noise's own test vectors), what
# they keep (log.zig, checks.zig), files that are written all or none (files.zig), and
# which group an event is for (keys.zig).
set -u
cd "$(dirname "$0")/.."
status=0
for f in link log checks files keys; do
  ${ZIG:-$(command -v zig || echo python3 -m ziglang)} test -lc -fllvm host/zig/$f.zig > out/zig_$f.txt 2>&1 &
  eval "$f=$!"
done
for f in link log checks files keys; do
  if eval "wait \$$f"; then echo "zig: $f.zig ok"
  else echo "zig: $f.zig FAILED"; tail -20 out/zig_$f.txt; status=1
  fi
done
exit $status
