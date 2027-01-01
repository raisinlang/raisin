#!/bin/sh
# Serves a program as bin/raisin serve does, with the same arguments, but built to a native
# server first (raisin build --serve; without optimization, which takes longer):
#   RAISIN_SERVE=tests/native_serve.sh tests/serve.sh
# With NATIVE_KEEP=DIR, a program built before, with the same name and text (not what it loads),
# templates and options, isn't built again. (Nor with other spaces between them: a program that is built again by
# raisin build --quick isn't the same file, and a server that starts with another file makes a release of it.)
root=$(cd "$(dirname "$0")/.." && pwd)
build= file= templates= journal=
for x in "$@"; do
  case "$x" in
    --templates=*) templates=${x#*=}; build="$build $x" ;;
    --descriptor_set=*|--globalreassign|--recursion|--starlarkcompat) build="$build $x" ;;
    --journal=*) journal=$x ;;
    # (what asks the servers of a cluster, or only reads a journal, isn't served)
    --servers|--load|--balance=now|--%balance=*|--divide=*|--remove=*|--failover*|--independent-by=check*) exec "$root/bin/raisin" serve "$@" ;;
    --*) ;;
    *) file=$x ;;
  esac
done
# (what needs no program it does itself, on the native one's releases)
[ -n "$file" ] || exec "$root/bin/raisin" serve "$@"
[ -n "$templates" ] || templates=$(dirname "$file")
export OPT="${OPT:-Debug}" PARTS="${PARTS:-1}"
keep=${NATIVE_KEEP:-$(mktemp -d "${TMPDIR:-/tmp}/native.XXXXXX")}
kept=$keep/$({ echo "serve $build ${file##*/}" | sed 's/ --templates=[^ ]*//'; cat "$file"; find "$templates" -maxdepth 1 \( -name '*.html' -o -name '*.css' -o -name '*.js' \) -exec cat {} +; } | cksum | tr -d ' ')
# (one at a time, as each takes much memory)
exec 9> "${NATIVE_KEEP:-$keep}/lock"
flock 9
[ -x "$kept" ] || "$root/bin/raisin" build --serve --mode=play $build "$file" -o "$kept" || exit
exec 9>&-
# puts it beside the program (at once: others may start it meanwhile)
own() {
  own=${file%.ray}
  ln "$kept" "$own.$$" 2> /dev/null || cp "$kept" "$own.$$"
  mv -f "$own.$$" "$own"; rm -f "$own.$$" # (one that is the same already stays)
  kept=$own
}
# (what a test writes there is upgraded where it is)
case "${file#"$root/"}" in out/*)
  own ;;
esac
[ -z "${NATIVE_ONLY:-}" ] || exit 0
for x in "$@"; do # (as "$@", without what it was built with)
  shift
  case "$x" in
    --templates=*|--descriptor_set=*|--globalreassign|--recursion|--starlarkcompat) ;;
    --*) set -- "$@" "$x" ;;
  esac
done
# (its journal is beside it)
if [ -z "$journal" ] && [ "$kept" != "${file%.ray}" ]; then
  own
fi
case $kept in */*) ;; *) kept=./$kept ;; esac
exec "$kept" "$@"
