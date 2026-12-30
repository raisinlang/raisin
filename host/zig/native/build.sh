#!/bin/sh
# native/build.sh DIR: compiles DIR/prog.zig (lib/zig.ray's) with the host
# and Whippet, to DIR/program. For "raisin build" (../native.zig). It needs what ../build.sh does,
# and gets Whippet's source once, into $RAISIN_CACHE.
set -eu
dir=$(cd "$1" && pwd)
cd "$(dirname "$0")/.."

COMMIT=0a8c9125a3ff4bd4aa0838ff5018936bb05b2fec
HASH=cadc3d371a813873e9cce47a37fb8750ce391168a5c5e13f8471ad3c8eeb704e # of the tar file
cache="${RAISIN_CACHE:-$HOME/.cache/raisin}"
mkdir -p "$cache"
cache=$(cd "$cache" && pwd)
whippet="$cache/whippet-$COMMIT"
temp="$cache/new.$$"
trap 'rm -rf "$temp"' EXIT
if [ ! -d "$whippet" ]; then
  mkdir "$temp"
  curl -fsSL "https://codeload.github.com/wingo/whippet/tar.gz/$COMMIT" | gunzip -c > "$temp/tar"
  got=$({ sha256sum "$temp/tar" 2>/dev/null || shasum -a 256 "$temp/tar"; } | cut -d' ' -f1)
  if [ "$got" != "$HASH" ]; then
    echo "raisin build: Whippet's source isn't the one expected (sha256 $got, not $HASH)" >&2
    exit 1
  fi
  tar xf "$temp/tar" -C "$temp"
  mv "$temp/whippet-$COMMIT" "$whippet" 2>/dev/null || true # (another build may have been first)
  rm -rf "$temp"
fi

if [ -z "${ZIG:-}" ]; then
  if command -v zig > /dev/null; then ZIG=zig
  elif python3 -c 'import ziglang' 2> /dev/null; then ZIG="python3 -m ziglang"
  else echo "raisin build: no Zig: pip install ziglang==0.17.1" >&2; exit 1
  fi
fi

# The collector: compiled again when what connects it changes.
own=$(cat native/build.sh native/raisin-embedder.h native/whippet.c | cksum | tr -d ' ')
lib="$cache/whippet-$own"
if [ ! -d "$lib" ]; then
  mkdir "$temp"
  pids=
  for f in gc-platform-gnu-linux gc-stack gc-options gc-tracepoint gc-ephemeron gc-finalizer mmc whippet; do
    c="$whippet/src/$f.c"
    [ $f != whippet ] || c=native/whippet.c
    $ZIG cc -c "$c" -o "$temp/$f.o" -O2 -DNDEBUG -fno-sanitize=undefined -fno-strict-aliasing -Wno-everything \
      -DGC_CONSERVATIVE_ROOTS=1 -DGC_GENERATIONAL=1 -DGC_PARALLEL=1 -I"$whippet/api" -I"$whippet/src" \
      "-DGC_ATTRS=\"$whippet/api/mmc-attrs.h\"" "-DGC_EMBEDDER=\"$PWD/native/raisin-embedder.h\"" &
    pids="$pids $!"
  done
  for p in $pids; do wait "$p" || exit 1; done
  mv "$temp" "$lib" 2>/dev/null || true
fi

# The program, in as many parts as there are processors, but none tiny.
n=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)
most=$(($(wc -c < "$dir/prog.zig") / 1000000 + 1))
[ "$n" -le "$most" ] || n=$most
n=${PARTS:-$n}
[ "$n" -le 32 ] || n=32
flags="-fllvm -O${OPT:-ReleaseFast} -fno-omit-frame-pointer -fstrip -lc"
modules="--dep prog --dep opt -Mrt=native/rt.zig --dep rt --dep host=root -Mprog=$dir/prog.zig"
pids=
objects=
i=0
while [ $i -lt "$n" ]; do
  echo "pub const part = $i; pub const count = $n;" > "$dir/opt$i.zig"
  if [ $i -gt 0 ]; then
    $ZIG build-obj $flags --dep prog -Mroot=native/part.zig $modules "-Mopt=$dir/opt$i.zig" --name "part$i" -femit-bin="$dir/part$i.o" &
    pids="$pids $!"
    objects="$objects $dir/part$i.o"
  fi
  i=$((i + 1))
done
$ZIG build-obj $flags --dep rt --dep prog -Mroot=native_main.zig $modules "-Mopt=$dir/opt0.zig" --name part0 -femit-bin="$dir/part0.o" || { wait; exit 1; }
for p in $pids; do wait "$p" || exit 1; done
$ZIG build-exe $flags native/start.zig "$dir/part0.o" $objects "$lib"/*.o --name program -femit-bin="$dir/program"
