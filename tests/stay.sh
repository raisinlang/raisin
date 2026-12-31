# . tests/stay.sh (from a script in the repository's root): has what the script
# runs with bin/raisin done by one that stays, whose compiler and type checker are loaded and warm
# (bin/raisin stay, host/zig/stay.zig), until the script ends. ./test.sh has one for all its parts
# (tests/parts.mjs), and then this does nothing.
#   RAISIN_STAY= tests/compile.sh   without: each command is a process that starts cold
if [ -z "${RAISIN_STAY+set}" ] && [ "${RAISIN:-bin/raisin}" = bin/raisin ] && [ "$(uname -s)" = Linux ]; then
  stay_dir=$(mktemp -d "${TMPDIR:-/tmp}/stay.XXXXXX")
  export RAISIN_STAY="$stay_dir/socket"
  bin/raisin stay "$RAISIN_STAY" &
  stay_pid=$!
  trap 'kill $stay_pid 2> /dev/null; rm -rf "$stay_dir"' EXIT
  trap 'exit 130' INT TERM
  while [ ! -S "$RAISIN_STAY" ] && kill -0 $stay_pid 2> /dev/null; do sleep 0.05; done
fi
