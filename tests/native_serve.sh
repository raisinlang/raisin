#!/bin/sh
# Serves a program as bin/raisin serve does, with the same arguments, but built to a native
# server first (raisin build --serve; without optimization, which takes longer):
#   RAISIN_SERVE=tests/native_serve.sh tests/serve.sh
# With NATIVE_KEEP=DIR, a program built before, with the same text (not what it loads),
# templates and options, isn't built again.
root=$(cd "$(dirname "$0")/.." && pwd)
build= file= templates= journal=
for x in "$@"; do
  case "$x" in
    --templates=*) templates=${x#*=}; build="$build $x" ;;
    --descriptor_set=*|--globalreassign|--recursion|--starlarkcompat) build="$build $x" ;;
    --journal=*) journal=$x ;;
    # (what asks the servers of a cluster, and needs no program)
    --servers|--load|--balance=now|--divide=*|--remove=*|--failover*) exec "$root/bin/raisin" serve "$@" ;;
    --*) ;;
    *) file=$x ;;
  esac
done
# (what needs no program it does itself, on the native one's releases)
[ -n "$file" ] || exec "$root/bin/raisin" serve "$@"
[ -n "$templates" ] || templates=$(dirname "$file")
export OPT="${OPT:-Debug}" PARTS="${PARTS:-1}"
keep=${NATIVE_KEEP:-$(mktemp -d "${TMPDIR:-/tmp}/native.XXXXXX")}
kept=$keep/$({ echo "serve $build $file"; cat "$file"; find "$templates" -maxdepth 1 \( -name '*.html' -o -name '*.css' -o -name '*.js' \) -exec cat {} +; } | cksum | tr -d ' ')
[ -x "$kept" ] || "$root/bin/raisin" build --serve --mode=play $build "$file" -o "$kept" || exit
[ -z "${NATIVE_ONLY:-}" ] || exit 0
for x in "$@"; do # (as "$@", without what it was built with)
  shift
  case "$x" in
    --templates=*|--descriptor_set=*|--globalreassign|--recursion|--starlarkcompat) ;;
    --*) set -- "$@" "$x" ;;
  esac
done
# (its journal is beside it)
if [ -z "$journal" ]; then
  own=${file%.ray}
  rm -f "$own"
  ln "$kept" "$own" 2> /dev/null || cp "$kept" "$own"
  kept=$own
fi
case $kept in */*) ;; *) kept=./$kept ;; esac
exec "$kept" "$@"
