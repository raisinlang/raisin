#!/bin/bash
# Playing (--mode=play: host/play.mjs), and what a release is checked against:
# the journal's last one, or PROGRAM.release beside the program
# (host/releasefile.mjs). With host/run.mjs, then with bin/raisinserve.
cd "$(dirname "$0")/.."
d=out/play
rm -rf $d; mkdir -p $d
fail=0
bad() { echo "play: $*"; sed 's/^/    /' $d/out.txt; fail=1; }
run() { node host/run.mjs "$@" > $d/out.txt 2>&1; }
real() { run --journal=$d/j --releases --changes "$@" $d/shop.ray; }
play() { real --mode=play "$@"; }
has() { grep -qF -- "$2" $d/out.txt || bad "$1: no \"$2\""; }
hasnt() { grep -qF -- "$2" $d/out.txt && bad "$1: \"$2\""; }
in_() { echo "order_in : struct(id=$1, qty=$2${3:+, $3})"; }
cat > $d/shop.ray <<'P'
an order from(order_in):
    id order_in_id: order_in.id
    qty: order_in.qty

total: sum([o.qty for o in order])
P
cp $d/shop.ray $d/shop1

# ---- a release, and the file that says what it is
{ in_ 1 2; in_ 2 3; } | real || bad "the first release"
has "the first release" "%total = 5"
[ -s $d/shop.release ] || bad "no shop.release"
cp $d/shop.release $d/first
real < /dev/null || bad "the same program again"
cmp -s $d/first $d/shop.release || bad "shop.release changed without a release"
grep -q "$PWD\|/$d/" $d/shop.release && bad "shop.release says where the program is"

# ---- a change that can't be released: with its place, whatever the journal
sed -i 's/^    qty: .*/&\n    note: order_in.note\n    dear: order.qty > 2/' $d/shop.ray
real < /dev/null && bad "released, with a field that old rows can't have"
has "not to be released" "shop.ray:4:5: order.note is new, and has no value for the members that are there"
has "not to be released" "--mode=play"
real --mode=safe < /dev/null && bad "released as safe"
run $d/shop.ray < /dev/null && bad "run without a journal, though shop.release says otherwise"
has "without a journal" "shop.ray:4:5: order.note is new"
run --mode=play $d/shop.ray < /dev/null || bad "not run in play mode"
node host/typecheck.mjs $d/shop.ray > $d/out.txt 2>&1 || bad "typecheck.mjs, without a mode"
node host/typecheck.mjs --mode=releasable $d/shop.ray > $d/out.txt 2>&1 && bad "typecheck.mjs --mode=releasable"
has "typecheck.mjs" "shop.ray:4:5: order.note is new"
cmp -s $d/first $d/shop.release || bad "shop.release changed without a release (2)"

# ---- it can be played with, on a copy
cp $d/j $d/j.was
in_ 3 4 'note="n"' | play || bad "play"
has "play" "a copy of $d/j, which stays as it is"
has "play" "%total = 4"
play < /dev/null || bad "play again"
has "play again" "that was made before"
cmp -s $d/j $d/j.was || bad "the real journal changed"
sed -i '/    note:/d' $d/shop.ray
play --fresh < /dev/null || bad "play --fresh"
has "play --fresh, with all the events" "%total = 5"
has "play --fresh, with all the events" "dear = True"
in_ 9 1 | play || bad "play on"
# ... from which nothing can be released
run --journal=$d/j.play --releases $d/shop.ray < /dev/null && bad "released from the copy"
has "released from the copy" "was run in play mode, and no release can be made from it"
run --journal=$d/new --releases --mode=play $d/shop.ray < /dev/null || bad "play on a new journal"
run --journal=$d/new --releases --mode=play $d/shop.ray < /dev/null || bad "play on it again"
in_ 1 1 | run --journal=$d/new --releases --mode=play $d/shop.ray || bad "play on it a third time"
run --journal=$d/new --releases $d/shop.ray < /dev/null && bad "released from a journal that began in play mode"
rm $d/new
run --journal=$d/new --releases $d/shop.ray < /dev/null || bad "a mark that is left of a journal that is gone counts"
cmp -s $d/j $d/j.was || bad "the real journal changed (2)"

# ---- the real one goes on, with the change that can be released
cp $d/first $d/shop.release
real < /dev/null || bad "the second release"
has "the second release" "%total = 5"
has "the second release" "dear = True, id = 2"
cmp -s $d/first $d/shop.release && bad "shop.release is still the first one"
node host/typecheck.mjs --mode=releasable $d/shop.ray > $d/out.txt 2>&1 || bad "typecheck.mjs after the release"
# ... and playing on it has all that ever came, before that release too
play --fresh < /dev/null || bad "play after an upgrade"
has "play after an upgrade" "%total = 5"

# ---- the state isn't divided anew
grep -v "^total" $d/shop1 > $d/apart.ray
{ in_ 1 2; in_ 2 3; } | run --journal=$d/a --releases --changes --shards=2 $d/apart.ray || bad "--shards=2"
sed -i 's/^    qty: .*/&\n    twice: order.qty * 2/' $d/apart.ray
run --journal=$d/a --releases --shards=3 $d/apart.ray < /dev/null && bad "another number of --shards"
has "another number of --shards" "ran with --shards=2, and this program with --shards=3"
run --journal=$d/a --releases --changes --shards=2 $d/apart.ray < /dev/null || bad "the same --shards"
has "the same --shards" "twice = 6"
run --journal=$d/a --releases --changes --shards=3 --replay $d/apart.ray < /dev/null || bad "another number of --shards, with --replay"

# ---- what is safe
sed -i 's/^    dear: .*/&\n    tip: order_in.tip ?? 0/; s/^total: .*/total: sum([o.qty + o.tip for o in order])/' $d/shop.ray
node host/typecheck.mjs --mode=safe $d/shop.ray > $d/out.txt 2>&1 || bad "a new field that adds nothing is safe"
{ echo; in_ 5 5 "tip=2"; } | real --mode=safe || bad "not released as safe"
has "a safe release" "%total = 12"
sed -i 's/^    dear: .*/    dear: order.qty > 3/' $d/shop.ray
real --mode=safe < /dev/null && bad "a changed limit is safe"
has "a changed limit" "order.dear is worked out in another way"
node host/typecheck.mjs --mode=safe $d/shop.ray > $d/out.txt 2>&1 && bad "a changed limit is safe, says typecheck.mjs"
real < /dev/null || bad "a changed limit can be released"

# ---- written by hand, to be committed with the program
rm $d/shop.release
node host/typecheck.mjs --mode=safe --write_release $d/shop.ray > $d/out.txt 2>&1 || bad "--write_release"
[ -s $d/shop.release ] || bad "--write_release wrote nothing"
echo "{" > $d/shop.release
node host/typecheck.mjs --mode=safe $d/shop.ray > $d/out.txt 2>&1 && bad "a broken shop.release"
has "a broken shop.release" "shop.release"
rm $d/shop.release
# (a field called as what the checker calls a place in the program)
mkdir $d/at
echo '<form method="post" action="/request"><input name="at"></form>' > $d/at/index.html
cat > $d/at/at.ray <<'P'
a booked from(request):
    id request_id: request.id
    what: request
    when: request.at + ":00"
P
node host/typecheck.mjs --forms=$d/at --write_release $d/at/at.ray > $d/out.txt 2>&1 || bad "--write_release, of a field \`at\`"
grep -q '"at":{' $d/at/at.release || bad "a field \`at\` isn't in at.release"
node host/typecheck.mjs --forms=$d/at --mode=releasable $d/at/at.ray > $d/out.txt 2>&1 || bad "an unchanged program with a field \`at\`"

# ---- a server
if [ -x bin/raisinserve ] && command -v curl > /dev/null; then
  port=${PLAY_PORT:-18560}
  u=http://localhost:$port
  mkdir $d/site; cp $d/shop1 $d/site/shop.ray
  echo '<p $for="order">$order.qty;</p><form method="post" action="/order_in"><input name="qty" type="number" required></form>' > $d/site/index.html
  serve() {
    bin/raisinserve --addr=localhost:$port --journal=$d/s "$@" $d/site/shop.ray > $d/out.txt 2>&1 &
    pid=$!
    for _ in $(seq 600); do curl -s -o /dev/null $u/ && return; kill -0 $pid 2> /dev/null || break; sleep 0.1; done
    return 1
  }
  stop() { kill $pid; wait $pid 2> /dev/null; }
  trap 'kill $pid 2> /dev/null; wait $pid 2> /dev/null' EXIT
  post() { curl -s -o /dev/null -e $u/ -d "qty=$1" $u/order_in; }
  rows() { curl -s $u/ | grep -o '<p>[^;]*' | sed 's/<p>//' | tr '\n' ' '; }
  serve || bad "no server"
  post 4; post 7; stop
  sed -i 's/^    qty: .*/    qty: order_in.qty\n    mark: "a" if order_in.qty > 3 else "b"/' $d/site/shop.ray
  serve && { bad "a server with a change that can't be released"; stop; }
  has "a server" "order.mark is new, and has no value"
  sed -i '/    mark:/d; s/^    qty: .*/    amount: order_in.qty\n    qty: 1/' $d/site/shop.ray
  serve --mode=play || bad "a server that plays"
  post 5
  [ "$(rows)" = "1 1 1 " ] || bad "a server that plays shows \"$(rows)\""
  stop
  cp $d/shop1 $d/site/shop.ray
  serve || bad "the server after playing"
  [ "$(rows)" = "4 7 " ] || bad "the server after playing shows \"$(rows)\""
  stop
  bin/raisinserve --journal=$d/s --mode=what $d/site/shop.ray > $d/out.txt 2>&1 && bad "--mode=what"
  # a start with a changed program goes on from the state
  sed -i 's/^    qty: .*/&\n    half: order.qty \/ 2/' $d/site/shop.ray
  sed -i 's/^\(<p[^>]*>\)$order.qty/\1$order.half/' $d/site/index.html
  serve || bad "a start with a changed program"
  [ "$(rows)" = "2.0 3.5 " ] || bad "a start with a changed program shows \"$(rows)\""
  stop
  # what is kept as it came may have had the field all along
  serve > /dev/null && stop # (site/shop.release is there now)
  rm -rf $d/s $d/s.*
  sed -i 's/^    qty: .*/&\n    note: order_in.note/' $d/site/shop.ray
  sed -i 's/ required>/&<input name="note">/' $d/site/index.html
  serve && { bad "served, with a field that old rows can't have"; stop; }
  has "a server that can't start its program says why" "order.note is new"
  { echo 'keep order_in.id'; cat $d/shop1; } > $d/kept.ray
  node host/typecheck.mjs --write_release $d/kept.ray > $d/out.txt 2>&1
  sed -i 's/^    qty: order_in.qty/& + (order_in.tip ?? 0)/' $d/kept.ray
  node host/typecheck.mjs --mode=safe $d/kept.ray > $d/out.txt 2>&1 && bad "a new field of events that were kept is safe"
  has "a field of events that were kept" "order_in.tip isn't new: the last release keeps all of what it gets as order_in"
fi
[ $fail = 0 ] && echo "play: ok"
exit $fail
