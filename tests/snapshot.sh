#!/bin/bash
# Snapshots of host/run.mjs's journal (`.snapshot` on standard input): a
# reactive program's state must be the same however it got there:
#   1. one run on all of the input, never restarted;
#   2. a run on part of it, then a restart on the rest: the journal
#      replayed;
#   3. the same with `.snapshot` given (several times) before the restart:
#      the snapshot restored, then the lines after it replayed.
# The state compared is the snapshot of each, taken at the end. After a
# restart from a snapshot, the program prints what its startup prints, then
# what the lines after the restart print (those before it aren't replayed):
# the same as in 1. Then a crash's leftovers: a segment no snapshot holds
# yet is replayed, one it holds is ignored (and removed). And without a
# journal, `.snapshot` is refused.
cd "$(dirname "$0")/.."
# What runs the programs: node host/run.mjs, or bin/raisin (host/zig).
export RAISIN="${RAISIN:-node host/run.mjs}"
mkdir -p out/snapshot
d=out/snapshot
fail=0
bad() { echo "snapshot: $*"; fail=1; }
state() { tail -n +2 "$1.snapshot"; } # (the first line says which segments it holds)

check() { # check <program> <input> <restart after line N>
  src=$1 in=$2 n=$3 name=$(basename "$1" .ray)
  flags="$(grep -q '^# option:starlarkcompat' "$src" && printf -- ' --starlarkcompat')"
  rm -f $d/$name.*
  prog=$src popts="$RUNFLAGS $flags"
  if grep -q '^# option:unchecked' "$src"; then # (tests/extensions.sh)
    [ "$RAISIN" = tests/native_run.sh ] && return # (it runs no .wasm)
    $RAISIN --compile $RUNFLAGS $flags "$src" && prog=$(node tests/wasm_of.mjs "$src" $RUNFLAGS $flags) popts=""
  fi
  run() { $RAISIN --changes $popts --journal=$d/$name.$1 "$prog"; }
  # 1
  (cat "$in"; echo .snapshot) | run all > $d/$name.all.out 2> $d/$name.all.err
  # 2
  head -$n "$in" | run journal > $d/$name.part.out 2> $d/$name.part.err
  (tail -n +$((n + 1)) "$in"; echo .snapshot) | run journal > /dev/null 2>&1
  # 3: snapshots after a third of the lines, two thirds, and at the restart
  # (each with a line or two before it, so that none is a no-op)
  third=$((n / 3))
  (head -$third "$in"; echo .snapshot; sed -n "$((third + 1)),$((2 * third))p" "$in"; echo "  .snapshot  ";
   sed -n "$((2 * third + 1)),${n}p" "$in"; echo .snapshot) | run snap > /dev/null 2>&1
  [ -s $d/$name.snap ] && bad "$name: the journal after .snapshot isn't empty"
  ls $d/$name.snap.[0-9]* > /dev/null 2>&1 && bad "$name: segments left after the snapshots"
  (tail -n +$((n + 1)) "$in"; echo .snapshot) | run snap > $d/$name.snap.out 2> $d/$name.snap.err
  for x in journal snap; do
    [ -s $d/$name.$x.snapshot ] || bad "$name ($x): no snapshot"
    cmp -s <(state $d/$name.all) <(state $d/$name.$x) || bad "$name ($x): a different state"
  done
  # what 3's restart printed: the startup's output, then the values
  # restored (the change feed: as many lines as startup's gives values),
  # then what the lines after the restart print in 1
  $RAISIN --changes $popts "$prog" < /dev/null > $d/$name.ray_t.out 2> $d/$name.ray_t.err
  start=$(wc -l < $d/$name.ray_t.out) vars=$(grep -c '^%[A-Za-z_][A-Za-z0-9_]* = ' $d/$name.ray_t.out)
  awk -v a=$start -v b=$((start + vars)) 'NR <= a || NR > b' $d/$name.snap.out > $d/$name.snap.rest
  for o in out err; do
    got=$d/$name.snap.$o; [ $o = out ] && got=$d/$name.snap.rest
    { cat $d/$name.ray_t.$o; tail -c +$(($(wc -c < $d/$name.part.$o) + 1)) $d/$name.all.$o; } |
      cmp -s - $got || bad "$name: the restart from the snapshot printed something else on std$o"
  done
  echo "snapshot: $name: ok"
}

check tests/extensions/reactive_basic.ray tests/extensions/reactive_basic.in 15
check tests/extensions/reactive_merge.ray tests/extensions/reactive_merge.in 12
check tests/extensions/none_reactive_relation.ray tests/extensions/none_reactive_relation.in 8
check tests/extensions/reactive_relation_instances.ray tests/extensions/reactive_relation_instances.in 9
check tests/extensions/reactive_relation_instances_drag.ray tests/extensions/reactive_relation_instances_drag.in 4
check tests/extensions/reactive_snapshot_shared.ray tests/extensions/reactive_snapshot_shared.in 6
check tests/extensions/reactive_state_values.ray tests/extensions/reactive_state_values.in 5
check tests/extensions/case_match_fields.ray tests/extensions/case_match_fields.in 5
check tests/extensions/reactive_transaction.ray tests/extensions/reactive_transaction.in 3
check tests/extensions/lookup_rows.ray tests/extensions/lookup_rows.in 8
check tests/extensions/for_rows.ray tests/extensions/for_rows.in 5
check tests/extensions/for_events.ray tests/extensions/for_events.in 8

# A snapshot that an earlier raisin took, of the first 4 lines of that input,
# written as it did then (_r_unpack_old in compiler/ext/reactive.ray).
if [ "$RAISIN" != tests/native_run.sh ]; then
j=$d/old; rm -f $j $j.*
cp tests/extensions/reactive_state_values.old $j.snapshot
(tail -n +5 tests/extensions/reactive_state_values.in; echo .snapshot) |
  $RAISIN --journal=$j $(node tests/wasm_of.mjs tests/extensions/reactive_state_values.ray $RUNFLAGS) > /dev/null 2>&1
cmp -s <(state $d/reactive_state_values.all) <(state $j) || bad "old: a different state"
echo "snapshot: old: ok"
fi

# A crash's leftovers: in the middle of a snapshot, the journal has become
# segment <n>, which is replayed on restart; after the new snapshot was
# written, a segment it holds may be left: ignored, and removed.
src=tests/extensions/reactive_basic.ray in=tests/extensions/reactive_basic.in j=$d/crash
rm -f $j $j.*
(head -10 $in; echo .snapshot) | $RAISIN $RUNFLAGS --journal=$j $src > /dev/null 2>&1
sed -n 11,20p $in > $j.2             # renamed, but no snapshot of it yet
sed -n 21,25p $in > $j               # the lines after it
printf 'tax : 77\n' > $j.1           # held by the snapshot already: never replayed
(tail -n +26 $in; echo .snapshot) | $RAISIN $RUNFLAGS --journal=$j $src > /dev/null 2>&1
cmp -s <(state $d/reactive_basic.all) <(state $j) || bad "crash: a different state"
ls $j.[0-9]* > /dev/null 2>&1 && bad "crash: segments left"
echo "snapshot: crash: ok"

# No journal: .snapshot is refused (and isn't an input line); nor is a line
# starting with a NUL byte (the host's commands to the program).
printf 'width : 7\n.snapshot\n\000dump\nheight : 1\n' | $RAISIN --changes $RUNFLAGS $src > $d/nojournal.out 2> $d/nojournal.err
grep -q '^\(run.mjs\|raisin\): .snapshot needs a journal' $d/nojournal.err || bad "no journal: .snapshot not refused"
grep -q '^\(run.mjs\|raisin\): a line of standard input starting with a NUL byte: ignored' $d/nojournal.err || bad "no journal: NUL line not refused"
grep -qa 'snapshot' $d/nojournal.out && bad "no journal: the program got a command"
grep -q '^%shown1 = "size: 7"$' $d/nojournal.out || bad "no journal: the lines around .snapshot not applied"
echo "snapshot: no journal: ok"

if [ $fail = 0 ]; then echo "snapshot: ok"; else echo "snapshot: MISMATCH (see out/snapshot/)"; fi
exit $fail
