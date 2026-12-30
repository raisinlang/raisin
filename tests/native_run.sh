#!/bin/sh
# Runs a program as bin/raisin does, with the same arguments, but built to
# native code first (without optimization, which takes longer):
#   RAISIN=tests/native_run.sh tests/compile_one.sh tests/compile/floats.ray
# With NATIVE_KEEP=DIR, a program built before, with the same text (of its own file: not what
# it loads) and options, isn't built again.
root=$(cd "$(dirname "$0")/.." && pwd)
case " $* " in *" --compile "*) exec "$root/bin/raisin" "$@" ;; esac
build= run= file= other=
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift; break ;;
    --changes*|--keys=*|--journal=*|--savestate*|--mode=*|--fresh|--releases|--release_with=*|--publishes=*|--replay|--release|--resume) run="$run $1" ;;
    --optimize) ;;
    --rollback*|--backup=*|--restore=*|--until=*) other=1; run="$run $1" ;;
    -*) build="$build $1" ;;
    *) [ -z "$file" ] || { echo "native_run.sh: no exports: $1" >&2; exit 2; }; file=$1 ;;
  esac
  shift
done
# (bin/raisin does what needs no program, on the native one's releases)
[ -z "$other$( [ -n "$file" ] || echo none )" ] || exec "$root/bin/raisin" $run "$@"
build="$build --mode=play" # (a journal's release says more than PROGRAM.release)
export OPT="${OPT:-Debug}" PARTS="${PARTS:-1}"
if [ -n "${NATIVE_KEEP:-}" ]; then
  kept=$NATIVE_KEEP/$({ echo "$build $file"; cat "$file"; } | cksum | tr -d ' ')
  [ -x "$kept" ] || "$root/bin/raisin" build $build "$file" -o "$kept" || exit
  exec "$kept" $run -- "$@"
fi
dir=$(mktemp -d "${TMPDIR:-/tmp}/native.XXXXXX")
trap 'rm -rf "$dir"' EXIT
"$root/bin/raisin" build $build "$file" -o "$dir/program" || exit
"$dir/program" $run -- "$@"
