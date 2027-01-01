# Sourced by the tests of native programs and servers (tests/native_quick.sh, native_cluster.sh): `quick_builder DIR`
# starts one process that stays and builds them (bin/raisin build --quick SOCKET, design/native.md, "Quick builds"),
# which bin/raisin build asks then (RAISIN_QUICK), and builds one of each kind first. It writes what it says in DIR.
# With RAISIN_QUICK set already, it does nothing: that one builds them, or, with RAISIN_QUICK= (empty), each is built
# by LLVM, optimized, which takes far longer.
quick_builder() {
  [ -z "${RAISIN_QUICK+set}" ] || return 0
  # (a socket's name is short)
  export RAISIN_QUICK=${TMPDIR:-/tmp}/raisin-quick-$$.sock
  bin/raisin build --quick "$RAISIN_QUICK" > "$1/quick.txt" 2>&1 &
  quick=$!
  trap 'kill $quick 2> /dev/null' EXIT
  # (until it listens, whoever asks would build it with LLVM)
  while [ ! -S "$RAISIN_QUICK" ]; do
    kill -0 $quick 2> /dev/null || { echo "raisin build --quick failed"; cat "$1/quick.txt"; return 1; }
    sleep 0.2
  done
  # (the first program of each kind takes Zig half a minute or more, and servers that a test starts together would not
  # wait that long for each other: one of each, first)
  for x in examples/hello.ray examples/total.ray "--serve examples/order/order.ray"; do
    # shellcheck disable=SC2086
    bin/raisin build $x -o "$1/first" >> "$1/quick.txt" 2>&1 || { echo "raisin build $x failed"; cat "$1/quick.txt"; return 1; }
  done
  rm -f "$1/first"
}
