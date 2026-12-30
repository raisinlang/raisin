#!/bin/sh
# HTTP/2, for gRPC: a C library, compiled once, into $RAISIN_CACHE. Prints where it is.
# (For any processor of the kind: a home may move to another machine.) ZIG is the compiler's command (build.sh).
set -eu
H2=1.72.0
h2="${RAISIN_CACHE:-$HOME/.cache/raisin}/libnghttp2-$H2-any-$(uname -sm | tr " " -).a"
if [ ! -f "$h2" ]; then
  mkdir -p "$(dirname "$h2")"
  dir="$h2.$$"
  mkdir "$dir"
  trap 'rm -rf "$dir"' EXIT
  echo "getting nghttp2 (4 MB)" >&2
  curl -fsSL -o "$dir/tar.gz" "https://github.com/nghttp2/nghttp2/releases/download/v$H2/nghttp2-$H2.tar.gz"
  got=$({ sha256sum "$dir/tar.gz" 2>/dev/null || shasum -a 256 "$dir/tar.gz"; } | cut -d' ' -f1)
  if [ "$got" != 443b05d6cae9ffe934257d350c6fb93a68d0a082503f09030a08f4b32d798dcd ]; then
    echo "nghttp2.sh: nghttp2 isn't what was expected (sha256 $got)" >&2
    exit 1
  fi
  tar xzf "$dir/tar.gz" -C "$dir"
  (cd "$dir/nghttp2-$H2/lib" && for f in *.c; do
    $ZIG cc -c -O2 -mcpu=baseline -DNGHTTP2_STATICLIB -DHAVE_ARPA_INET_H -DHAVE_NETINET_IN_H -Iincludes "$f" -o "../../${f%.c}.o" || exit 1
  done)
  $ZIG ar rcs "$dir/lib.a" "$dir"/*.o
  mv "$dir/lib.a" "$h2"
fi
echo "$h2"
