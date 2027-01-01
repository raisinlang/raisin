#!/bin/sh
# The compiling that "raisin build" does (../native.zig). It needs what ../build.sh does.
#   build.sh units DIR [BASE]       each DIR/UNIT-N/prog.zig (lib/zig.ray's) to DIR/UNIT.N.o;
#                                   BASE: where the base is that they were compiled against
#   build.sh clean DIR              without those
#   build.sh program DIR HOST [MORE...]  those in DIR and MOREs, with the host and Whippet, to DIR/program
#   build.sh quick DIR HOST BASE    what a program is linked with by quick.zig, whose names it writes to DIR/objects-HOST;
#                                   DIR/names.zig: the base's names (lib/zig.ray)
# HOST: main, or serve for a server, which has nghttp2 too.
# The host is only compiled again when it changed, and so is Whippet, whose source it gets
# once: both are kept in $RAISIN_CACHE.
set -eu
what=$1
dir=$(cd "$2" && pwd)
[ "$what" != program ] && [ "$what" != quick ] || { kind=$3; shift; }
shift 2
cd "$(dirname "$0")/.."

if [ -z "${ZIG:-}" ]; then
  if command -v zig > /dev/null; then ZIG=zig
  elif python3 -c 'import ziglang' 2> /dev/null; then ZIG="python3 -m ziglang"
  else echo "raisin build: no Zig: pip install ziglang==0.17.1" >&2; exit 1
  fi
fi
flags="-fllvm -fno-omit-frame-pointer -fstrip -lc"

# Each part of a unit has a directory (native.zig's compile). As many are compiled at the
# same time as there are processors.
# (Zig keeps something of every source it is given, forever: not of these)
if [ "$what" = units ]; then
  export ZIG_GLOBAL_CACHE_DIR="$dir/cache"
  base=${1:-}
  s=0
  for d in "$dir"/*-*/; do
    d=${d%/}
    part=$(basename "$d")
    unit=${part%-*}
    opt=${OPT:-ReleaseFast}
    case $unit in # (they are kept)
      base|journal|parts|serve) opt=ReleaseFast ;;
      releases|release) opt=ReleaseSmall ;; # (large, or seldom run)
    esac
    echo "$ZIG build-obj $flags -O$opt --dep rt --dep own --dep prog -Mroot=native/part.zig -Mrt=native/rt.zig" \
      "--dep rt --dep own ${base:+--dep base} '-Mprog=$d/prog.zig' '-Mown=$d/own.zig'" \
      "${base:+--dep rt --dep own=base_own '-Mbase=$base/base.zig' '-Mbase_own=$base/own.zig'} --name '$unit${part##*-}' '-femit-bin=$dir/$unit.${part##*-}.o'"
  done | tr '\n' '\0' | xargs -0 -n 1 -P "$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)" sh -c || s=$?
  rm -rf "$dir/cache"
  exit $s
fi
if [ "$what" = clean ]; then # (what they were made from)
  rm -rf "$dir"/*-*/
  exit
fi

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

# (Zig compiles for the processor that it runs on, and a home may move to another machine)
cpu=$(grep -m1 "^flags\|^Features" /proc/cpuinfo 2>/dev/null || uname -m)

# The collector: compiled again when what connects it changes.
own=$( (echo "$cpu"; cat native/build.sh native/raisin-embedder.h native/whippet.c native/collector.c) | cksum | tr -d ' ')
lib="$cache/whippet-$own"
if [ ! -d "$lib" ]; then
  mkdir "$temp"
  pids=
  for f in gc-platform-gnu-linux gc-stack gc-options gc-tracepoint gc-ephemeron gc-finalizer collector whippet; do
    c="$whippet/src/$f.c"
    [ $f != whippet ] && [ $f != collector ] || c=native/$f.c # (collector.c is mmc.c, and more)
    $ZIG cc -c "$c" -o "$temp/$f.o" -O2 -DNDEBUG -fno-sanitize=undefined -fno-strict-aliasing -Wno-everything \
      -DGC_CONSERVATIVE_ROOTS=1 -DGC_GENERATIONAL=1 -DGC_PARALLEL=1 -I"$whippet/api" -I"$whippet/src" \
      "-DGC_ATTRS=\"$whippet/api/mmc-attrs.h\"" "-DGC_EMBEDDER=\"$PWD/native/raisin-embedder.h\"" &
    pids="$pids $!"
  done
  for p in $pids; do wait "$p" || exit 1; done
  mv "$temp" "$lib" 2>/dev/null || true
fi

# The host.
own=$( (echo "$cpu"; cat *.zig native/*.zig native/build.sh) | cksum | tr -d ' ')
host="$cache/host-$kind-$own.o"
if [ ! -f "$host" ]; then
  mkdir "$temp"
  $ZIG build-obj $flags -OReleaseSafe native_$kind.zig --name host -femit-bin="$temp/host.o"
  mv "$temp/host.o" "$host"
fi

if [ "$what" = quick ]; then
  base=$1
  if [ ! -f "$dir/quick.o" ]; then # (DIR is another when what these are made from changes)
    for x in start stop; do $ZIG cc -c native/quick/$x.s -o "$dir/$x.o"; done
    $ZIG build-obj $flags -OReleaseFast --dep rt --dep names -Mroot=native/quick/objects.zig -Mrt=native/rt.zig \
      --dep base "-Mnames=$dir/names.zig" --dep rt --dep own "-Mbase=$base/base.zig" "-Mown=$base/own.zig" --name quick "-femit-bin=$dir/quick.new.o"
    mv "$dir/quick.new.o" "$dir/quick.o"
  fi
  printf '%s\n' "$dir/start.o" "$host" "$base"/*.o "$dir/quick.o" "$lib"/*.o "$dir/stop.o" > "$dir/objects-$kind"
  exit
fi

objects=
for d in "$@"; do objects="$objects $d/*.o"; done
h2=
[ "$kind" = main ] || h2=$(ZIG="$ZIG" sh ./nghttp2.sh)
$ZIG build-exe $flags "$host" "$dir"/*.o $objects "$lib"/*.o $h2 --name program -femit-bin="$dir/program"
