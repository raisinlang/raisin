#!/bin/sh
# Builds bin/raisin if needed (host/zig/build.sh), then runs the tests: the parts that
# tests/parts.txt lists, several at a time (tests/parts.mjs). Each part's
# output is printed when it ends; at the end, which failed, and how long
# each took.
#   ./test.sh              all of them
#   ./test.sh NAME...      only those parts (and what they need)
#   ./test.sh -j 1         one at a time (default: as many as there are cores)
#   ./test.sh --list       the parts, and how long each took last time
set -eu
cd "$(dirname "$0")"

if [ ! -x bin/raisin ] || [ -n "$(find host/zig -type f -newer bin/raisin)" ]; then
  host/zig/build.sh
fi

mkdir -p out
case " $* " in
  *" --list "*) ;;
  *) rm -f examples/*.release examples/*/*.release ;; # (of a run with a journal: a changed example would have to be a release after it)
esac
exec node tests/parts.mjs "$@"
