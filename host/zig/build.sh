#!/bin/sh
# Builds bin/raisin: host/zig/build.sh [zig's options]. It needs Zig 0.17.1
# (`zig`, or `pip install ziglang==0.17.1`), and gets V8 as a library once:
# what Deno publishes for its Rust bindings (rusty_v8, whose C functions
# v8.zig declares), into $RAISIN_CACHE (default ~/.cache/raisin).
# OPT is Zig's optimization mode: ReleaseSafe by default, Debug to build faster.
set -eu
cd "$(dirname "$0")"

V8=158.1.0
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) target=x86_64-unknown-linux-gnu hash=c5182b69b5530da17d086a99deb595509af439cc26cc3612713087ebd75b7894 ;;
  Linux-aarch64) target=aarch64-unknown-linux-gnu hash=cba08428385cbcd7f62e0ebd47646a65656372d6e762356f7212cb0d5dfafbe7 ;;
  Darwin-arm64) target=aarch64-apple-darwin hash=f122dc10a7007ed2f7473c3f99abef18d728f78b12bbc110ebf3254bd5d21985 ;;
  Darwin-x86_64) target=x86_64-apple-darwin hash=7df8397d1e516232b0d773368c346f9d1e242bc6819a1304391d3e565708e603 ;;
  *) echo "build.sh: no V8 library for $(uname -sm)" >&2; exit 1 ;;
esac
lib="${RAISIN_CACHE:-$HOME/.cache/raisin}/librusty_v8-$V8-$target.a"
if [ ! -f "$lib" ]; then
  mkdir -p "$(dirname "$lib")"
  tmp="$lib.$$"
  trap 'rm -f "$tmp" "$tmp.gz"' EXIT
  echo "getting V8 ($target, 42 MB)" >&2
  curl -fsSL -o "$tmp.gz" "https://github.com/denoland/rusty_v8/releases/download/v$V8/librusty_v8_release_$target.a.gz"
  got=$({ sha256sum "$tmp.gz" 2>/dev/null || shasum -a 256 "$tmp.gz"; } | cut -d' ' -f1)
  if [ "$got" != "$hash" ]; then
    echo "build.sh: the V8 library isn't the one expected (sha256 $got, not $hash)" >&2
    exit 1
  fi
  gunzip -c "$tmp.gz" > "$tmp"
  mv "$tmp" "$lib"
fi

if [ -z "${ZIG:-}" ]; then
  if command -v zig > /dev/null; then ZIG=zig
  elif python3 -c 'import ziglang' 2> /dev/null; then ZIG="python3 -m ziglang"
  else echo "build.sh: no Zig: pip install ziglang==0.17.1" >&2; exit 1
  fi
fi

# HTTP/2, for gRPC: a C library, compiled once.
H2=1.72.0
h2="${RAISIN_CACHE:-$HOME/.cache/raisin}/libnghttp2-$H2-$target.a"
if [ ! -f "$h2" ]; then
  mkdir -p "$(dirname "$h2")"
  dir="$h2.$$"
  mkdir "$dir"
  trap 'rm -rf "$dir"' EXIT
  echo "getting nghttp2 (4 MB)" >&2
  curl -fsSL -o "$dir/tar.gz" "https://github.com/nghttp2/nghttp2/releases/download/v$H2/nghttp2-$H2.tar.gz"
  got=$({ sha256sum "$dir/tar.gz" 2>/dev/null || shasum -a 256 "$dir/tar.gz"; } | cut -d' ' -f1)
  if [ "$got" != 443b05d6cae9ffe934257d350c6fb93a68d0a082503f09030a08f4b32d798dcd ]; then
    echo "build.sh: nghttp2 isn't what was expected (sha256 $got)" >&2
    exit 1
  fi
  tar xzf "$dir/tar.gz" -C "$dir"
  (cd "$dir/nghttp2-$H2/lib" && for f in *.c; do
    $ZIG cc -c -O2 -DNGHTTP2_STATICLIB -DHAVE_ARPA_INET_H -DHAVE_NETINET_IN_H -Iincludes "$f" -o "../../${f%.c}.o" || exit 1
  done)
  $ZIG ar rcs "$dir/lib.a" "$dir"/*.o
  mv "$dir/lib.a" "$h2"
fi
mkdir -p ../../bin
$ZIG build-exe main.zig "$lib" "$h2" -lc $([ "$(uname -s)" = Linux ] && echo -lunwind) -O"${OPT:-ReleaseSafe}" -fstrip --name raisin -femit-bin=../../bin/raisin "$@"
