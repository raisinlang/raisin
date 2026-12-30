#!/bin/sh
# Runs a program as bin/raisin does, with the same arguments, but built to
# native code first (without optimization, which takes longer):
#   RAISIN=tests/native_run.sh tests/compile_one.sh tests/compile/floats.ray
root=$(cd "$(dirname "$0")/.." && pwd)
case " $* " in *" --compile "*) exec "$root/bin/raisin" "$@" ;; esac
build= run= file=
while [ $# -gt 0 ]; do
  case "$1" in
    --) shift; break ;;
    --changes*|--keys=*) run="$run $1" ;;
    --optimize|--mode=*) ;;
    -*) build="$build $1" ;;
    *) [ -z "$file" ] || { echo "native_run.sh: no exports: $1" >&2; exit 2; }; file=$1 ;;
  esac
  shift
done
dir=$(mktemp -d "${TMPDIR:-/tmp}/native.XXXXXX")
trap 'rm -rf "$dir"' EXIT
export OPT="${OPT:-Debug}" PARTS="${PARTS:-1}"
"$root/bin/raisin" build $build "$file" -o "$dir/program" || exit
"$dir/program" $run -- "$@"
