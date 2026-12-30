#!/bin/sh
# Files that an update writes and that can't be written: none of them is,
# the update stands, the program goes on and is told (write_failed), once,
# also with a journal, whose replay gives the same state.
# On startup, the program ends (exit status 1).
cd "$(dirname "$0")/.."
# What runs the programs: node host/run.mjs, or bin/raisin (host/zig).
export RAISIN="${RAISIN:-node host/run.mjs}"
src=tests/write_failed.ray
d=out/write_failed
rm -rf $d; mkdir -p $d
fail=0
check() { # check <what> <want> <got>
  if [ "$2" != "$3" ]; then echo "write_failed: $1: MISMATCH"; echo "--- want"; echo "$2"; echo "--- got"; echo "$3"; fail=1; fi
}
contents() { (cd "$1" && find . -type f ! -name 'j*' | sort | while read -r f; do echo "$f $(cat "$f")"; done); }
last() { grep "^%$1 " | tail -1; }

input='save : struct(dir = "sub", text = "second")
save : struct(dir = "none", text = "third")
.echo done
save : struct(dir = "none", text = "fourth")'
why='cannot write /none/two.txt: ENOENT: no such file or directory'
for opts in "" "--journal"; do
  r=$d/run$(echo "$opts" | tr -dc 'a-z')
  mkdir -p $r/sub
  case "$opts" in *--journal) opts="$opts=$r/j";; esac
  echo "$input" | $RAISIN --changes $opts $src -- $r > $r.out 2> $r.err || { echo "write_failed: $opts: exit status $?"; fail=1; }
  check "files $opts" "./one.txt second
./start.txt started
./sub/two.txt second" "$(contents $r)"
  check "state $opts" '%save = struct(dir = "none", text = "fourth")' "$(last save < $r.out)"
  check "events $opts" 2 "$(grep -c '^%problem +' $r.out)"
  check "event $opts" "%problem + struct(files = [\"/one.txt\", \"/none/two.txt\"], id = 1, noted = \"ok\", why = \"$why\", write_failed_id = 1)" "$(grep '^%problem +' $r.out | head -1)"
  # (transaction still says what the line did)
  check "transaction $opts" '%event = "save"' "$(last event < $r.out)"
  check "stderr $opts" 3 "$(grep -c 'files not written: cannot write' $r.err)"
  # a restart: the same state, and no event given again
  if [ -f $r/j ]; then
    cp $r/j $r.j
    check "journal $opts" 2 "$(grep -c '^write_failed : ' $r/j)"
    $RAISIN --changes $opts $src -- $r < /dev/null > $r.again 2> /dev/null
    check "replay $opts" "$(grep '^%' $r.out)" "$(grep '^%' $r.again)"
    cmp -s $r/j $r.j || { echo "write_failed: $opts: the replay changed the journal"; fail=1; }
  fi
done
# the program is told before the next line
check "order" '%problem done' "$(grep -o '^%problem +\|^done' $d/run.out | head -2 | tr -d '+\n')"
# a crash between a line and the event about it: given on restart
sed -i.bak '$d' $d/runjournal/j
$RAISIN --journal=$d/runjournal/j $src -- $d/runjournal < /dev/null 2> /dev/null
check "event cut off" 2 "$(grep -c '^write_failed : ' $d/runjournal/j)"

st=0; $RAISIN $src -- $d startup < /dev/null 2> $d/startup.err || st=$?
check "startup status" 1 $st
check "startup" "$src: startup failed: files not written: cannot write $d/none/start.txt: ENOENT: no such file or directory" "$(cat $d/startup.err)"

# a program that is not reactive: an error like any other
printf "write_file(argv[0], \"x\")\n" > $d/plain.ray
st=0; $RAISIN $d/plain.ray -- $d/none/x 2> $d/plain.err || st=$?
check "plain status" 1 $st
check "plain" "Error in write_file: write_file: cannot write $d/none/x: ENOENT: no such file or directory" "$(tail -1 $d/plain.err)"

node tests/write_files.mjs || fail=1
[ $fail = 0 ] && echo "write_failed: ok"
exit $fail
