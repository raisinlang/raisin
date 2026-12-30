#!/bin/bash
# Releases of native programs (raisin build, design/native.md), but for what tests/native.sh tests with the
# scripts for all: what such a program does itself (--rollback, --backup, --restore, --mode=play), and a journal
# that goes over from V8 to native code, and back.
cd "$(dirname "$0")/.."
d=out/native_releases
rm -rf $d; mkdir -p $d
export OPT=${OPT:-Debug} PARTS=${PARTS:-1}
fail=0
bad() { echo "native releases: $*"; sed 's/^/    /' $d/err $d/out; fail=1; }
says() { grep -qF -- "$2" $d/out $d/err || bad "$1: no \"$2\""; }
do_() { "$@" > $d/out 2> $d/err; }
order() { echo "order_in : struct(id=$1, qty=$2)"; }
now() { cat $1.releases/current; }
native_() { grep -c '"native": true' $1.releases/$(now $1)/release.json; }
cat > $d/shop.ray <<'P'
take an order_in

an order from(order_in):
    id order_in_id: order_in.id
    qty: order_in.qty

total: sum([o.qty for o in order])
P
cp $d/shop.ray $d/one.ray
sed 's/o.qty for/o.qty * 10 for/' $d/shop.ray > $d/two.ray
sed 's/    qty: .*/&\n    note: order_in.note/' $d/shop.ray > $d/bad.ray
for p in one two bad; do bin/raisin build $d/$p.ray -o $d/$p > $d/$p.txt 2>&1 & done; wait
for p in one two bad; do [ -x $d/$p ] || { cat $d/$p.txt; exit 1; }; done

# ---- V8's program first, then native ones
{ order 1 2; order 2 3; } | do_ bin/raisin --changes --journal=$d/j --releases $d/shop.ray || bad "in V8"
says "in V8" "%total = 5"
[ "$(native_ $d/j)" = 0 ] || bad "a release that V8 runs is native"
order 3 1 | do_ $d/two --changes --journal=$d/j --releases && bad "a native program went over from V8's by itself"
says "from V8's" 'bin/raisin --journal=FILE --releases PROGRAM'
order 3 1 | do_ bin/raisin --changes --journal=$d/j --releases $d/two || bad "from V8 to native"
says "from V8 to native" "Release 2 goes on from the state of release 1"
says "from V8 to native" "%total = 60"
[ "$(now $d/j) $(native_ $d/j)" = "2 1" ] || bad "the native release"
order 4 1 | do_ $d/two --changes --journal=$d/j --releases || bad "the native program again"
says "the native program again" "%total = 70"
do_ $d/bad --journal=$d/j --releases < /dev/null && bad "a release that old rows have no value for"
says "a release that can't be" "order.note is new, and has no value for the members that are there"

# ---- itself: another native one, back, and by the one that was rolled back
order 5 1 | do_ $d/one --changes --journal=$d/j --releases || bad "from native to native"
says "from native to native" "%total = 8"
do_ $d/one --journal=$d/j --backup=$d/backup || bad "a backup"
do_ $d/one --backup=check:$d/backup || bad "the backup's check"
do_ $d/one --journal=$d/j --rollback=check || bad "a rollback's check"
do_ $d/one --journal=$d/j --rollback || bad "a rollback"
[ "$(now $d/j)" = 4 ] || bad "the rollback's release: $(now $d/j)"
order 6 1 | do_ $d/one --changes --journal=$d/j --releases --savestate=0 || bad "after the rollback"
says "after the rollback" "not the program given: release 3 was rolled back"
says "after the rollback" "%total = 90"
printf '.snapshot\n%s\n' "$(order 7 1)" | do_ $d/one --changes --journal=$d/j --releases || bad "a snapshot of what was rolled back to"
says "a snapshot" "%total = 100"
[ -s $d/j.snapshot ] || bad "no snapshot"
order 8 1 | do_ bin/raisin --changes --journal=$d/j --releases $d/one || bad "after the rollback, by raisin"
says "after the rollback, by raisin" "%total = 110"
do_ node host/run.mjs --journal=$d/j --rollback=check && bad "Node ran a native program"
says "Node" "is a native program"

# ---- a copy to play with, a journal restored, and back to V8
order 9 1 | do_ $d/bad --changes --mode=play --journal=$d/j || bad "play"
says "play" "a copy of $d/j"
do_ $d/one --journal=$d/k --restore=$d/backup || bad "a restore"
do_ $d/one --changes --journal=$d/k --releases < /dev/null || bad "on the restored journal"
says "on the restored journal" "%total = 8"
order 10 2 | do_ bin/raisin --changes --journal=$d/k --releases $d/shop.ray || bad "back to V8"
says "back to V8" "%total = 10"
[ "$(native_ $d/k)" = 0 ] || bad "back to V8: the release is native"
do_ bin/raisin --journal=$d/k --rollback || bad "a rollback to a native program"
do_ bin/raisin --changes --journal=$d/k --releases $d/shop.ray < /dev/null || bad "after it"
says "after it" "%total = 10"

# ---- a build is checked with PROGRAM.release
cp $d/bad.ray $d/shop.ray
do_ bin/raisin build $d/shop.ray -o $d/shop && bad "built, though it can't be released"
says "a build" "order.note is new"
[ $fail = 0 ] && echo "native releases: ok"
exit $fail
