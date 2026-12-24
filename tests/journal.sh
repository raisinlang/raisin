#!/bin/sh
# The --journal option of host/run.mjs: a reactive program interrupted
# after part of its input, with a line cut short at the end of the journal
# (as by a crash mid-write), then restarted on the rest of the input, must
# print exactly what one run on all of it prints (the replay re-runs the
# journaled updates), and leave the journal equal to the whole input, the
# cut line dropped. A restart with no input then reproduces it again.
cd "$(dirname "$0")/.."
mkdir -p out
src=tests/extensions/reactive_basic.ray
in=tests/extensions/reactive_basic.in
j=out/journal.log
rm -f $j
fail=0
head -15 $in | node host/run.mjs --changes $RUNFLAGS --journal=$j $src > /dev/null 2>&1 || fail=1
printf 'width : 99' >> $j
tail -n +16 $in | node host/run.mjs --changes $RUNFLAGS --journal=$j $src > out/journal.got 2> out/journal.goterr || fail=1
cmp -s out/journal.got tests/extensions/reactive_basic.out || fail=1
cmp -s out/journal.goterr tests/extensions/reactive_basic.err || fail=1
cmp -s $j $in || fail=1
node host/run.mjs --changes $RUNFLAGS --journal=$j $src < /dev/null 2> /dev/null | cmp -s - tests/extensions/reactive_basic.out || fail=1
cmp -s $j $in || fail=1
# --changes=live: nothing of the replay, but each value after it, and then
# what each update changes; --changes_of: of those variables only
echo 'width : 5' | node host/run.mjs --changes=live --changes_of=width,size $RUNFLAGS --journal=$j $src 2> /dev/null | grep '^%[a-z]' > out/journal_live.got
printf '%%width = 6\n%%size = 30\n%%width = 5\n%%size = 25\n' | cmp -s - out/journal_live.got || fail=1
# a query (`.query`) isn't journaled, but answered by the state replayed
cat > out/journal_query.ray <<'EOT'
a n:
    v: i.v
query all(least = 0): return [m.v for m in n if m.v >= least]
EOT
q=out/journal_query.log
rm -f $q $q.*
printf '.query all()\ni : struct(v = 1)\n.query all()\ni : struct(v = 2)\n.query all(x = 1)\n' |
  node host/run.mjs $RUNFLAGS --journal=$q out/journal_query.ray > out/journal_query.got 2>&1 || fail=1
printf '.query all(least = 2)\n.snapshot\n.query all()\n' | node host/run.mjs $RUNFLAGS --journal=$q out/journal_query.ray >> out/journal_query.got 2>&1 || fail=1
echo '.query all()' | node host/run.mjs $RUNFLAGS --journal=$q out/journal_query.ray >> out/journal_query.got 2>&1 || fail=1
printf '%%all = []\n%%all = [1]\nquery not answered: all has no parameter x\n%%all !\n%%all = [2]\n%%all = [1, 2]\n%%all = [1, 2]\n' | cmp -s - out/journal_query.got || fail=1
if [ $fail = 0 ]; then echo "journal: ok"; else echo "journal: MISMATCH (see out/journal.*)"; fi
exit $fail
