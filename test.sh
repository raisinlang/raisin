#!/bin/sh
# Builds the hosts if needed, then runs the tests: the parts that
# tests/parts.txt lists, several at a time (tests/parts.mjs). Each part's
# output is printed when it ends; at the end, which failed, and how long
# each took.
#   ./test.sh              all of them
#   ./test.sh NAME...      only those parts (and what they need)
#   ./test.sh -j 1         one at a time (default: as many as there are cores)
#   ./test.sh --list       the parts, and how long each took last time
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

mkdir -p out
case " $* " in
  *" --list "*) ;;
  *) rm -f examples/*.release examples/*/*.release ;; # (of a run with a journal: a changed example would have to be a release after it)
esac
exec node tests/parts.mjs "$@"
