#!/bin/sh
# The --journal option of host/run.mjs: a reactive program interrupted
# after part of its input, with a line cut short at the end of the journal
# (as by a crash mid-write), then restarted on the rest of the input, must
# print exactly what one run on all of it prints (the replay re-runs the
# journaled updates), and leave the journal equal to the whole input, the
# cut line dropped. A restart with no input then reproduces it again.
cd "$(dirname "$0")/.."
# What runs the programs: node host/run.mjs, or bin/raisin (host/zig).
export RAISIN="${RAISIN:-node host/run.mjs}"
mkdir -p out
src=tests/extensions/reactive_basic.ray
in=tests/extensions/reactive_basic.in
j=out/journal.log
rm -f $j
fail=0
head -15 $in | $RAISIN --changes $RUNFLAGS --journal=$j $src > /dev/null 2>&1 || fail=1
printf 'width : 99' >> $j
tail -n +16 $in | $RAISIN --changes $RUNFLAGS --journal=$j $src > out/journal.got 2> out/journal.goterr || fail=1
cmp -s out/journal.got tests/extensions/reactive_basic.out || fail=1
cmp -s out/journal.goterr tests/extensions/reactive_basic.err || fail=1
cmp -s $j $in || fail=1
$RAISIN --changes $RUNFLAGS --journal=$j $src < /dev/null 2> /dev/null | cmp -s - tests/extensions/reactive_basic.out || fail=1
cmp -s $j $in || fail=1
# --changes=live: nothing of the replay, but each value after it, and then
# what each update changes; --changes_of: of those variables only
echo 'width : 5' | $RAISIN --changes=live --changes_of=width,size $RUNFLAGS --journal=$j $src 2> /dev/null | grep '^%[a-z]' > out/journal_live.got
printf '%%width = 6\n%%size = 30\n%%width = 5\n%%size = 25\n' | cmp -s - out/journal_live.got || fail=1
# `.ask` isn't journaled, but answered by the state replayed
cat > out/journal_ask.ray <<'EOT'
take an i
an n:
    v: i.v
def all_(least = 0):
    return:
        vs: [m.v for m in n if m.v >= least]
EOT
q=out/journal_ask.log
rm -f $q $q.*
printf '.ask all_()\ni : struct(v = 1)\n.ask all_()\ni : struct(v = 2)\n.ask all_(x = 1)\n' |
  $RAISIN $RUNFLAGS --journal=$q out/journal_ask.ray > out/journal_ask.got 2>&1 || fail=1
printf '.ask all_(least = 2)\n.snapshot\n.ask all_()\n' | $RAISIN $RUNFLAGS --journal=$q out/journal_ask.ray >> out/journal_ask.got 2>&1 || fail=1
echo '.ask all_()' | $RAISIN $RUNFLAGS --journal=$q out/journal_ask.ray >> out/journal_ask.got 2>&1 || fail=1
printf '%%all_ = struct(vs = [])\n%%all_ = struct(vs = [1])\nnot answered: all_ has no parameter x\n%%all_ !\n%%all_ = struct(vs = [2])\n%%all_ = struct(vs = [1, 2])\n%%all_ = struct(vs = [1, 2])\n' | cmp -s - out/journal_ask.got || fail=1
if [ $fail = 0 ]; then echo "journal: ok"; else echo "journal: MISMATCH (see out/journal.*)"; fi
exit $fail
