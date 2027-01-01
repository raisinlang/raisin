#!/bin/bash
# Rolling back to the release before (bin/raisin --rollback;
# release/back.ray): the old program goes on from its own state, with the
# events that the new one accepted since, and what the new one sent to
# other systems as it was sent. (tests/rollback_grpc.sh: bin/raisin serve's.)
cd "$(dirname "$0")/.."
run=$PWD/${RAISIN:-bin/raisin}
d=out/rollback
rm -rf $d; mkdir -p $d
cd $d || exit 1
fail=0
bad() { echo "rollback: $*"; fail=1; }
cat > old.ray <<'P'
FEE = int((read_file("fee") ?? "0").strip()) ?? 0

take an ask

def report(text):
    write_file("report.txt", text)
    return text

an order:
    id id: ask.id
    qty: ask.qty
    fee: ask.qty * FEE

a Pay_call:
    id id: order.id
    amount: order.fee

total : (total ?? 0) + Pay_call.amount
said : report("total %d\n" % (total ?? 0))
P
# the new release: another fee from 100 on, a field that the old one needs
# not to be there, and a file of its own
sed -e 's/^    fee: .*/    fee: ask.qty * FEE + (1 if ask.qty >= 100 else 0)/' \
    -e 's/^    qty: ask.qty$/    qty: ask.qty ?? 1/' \
    -e 's/ask.qty \* /(ask.qty ?? 1) * /; s/ask.qty >= 100/(ask.qty ?? 1) >= 100/' \
    -e 's/^    return text/    write_file("new.txt", text)\n    return text/' old.ray > new.ray
echo 10 > fee
start() { p=$1; shift; cp $p.ray p.ray; $run --journal=j --releases --replay --publishes=Pay_call "$@" p.ray; }
back() { $run --journal=j "--rollback$1" 2>&1; }
ask() { echo "ask : struct(id = $1${2:+, qty = $2})"; }
sent() { echo ".sent {\"Pay_call\": [\"struct(id = $1, amount = $2)\"]}"; }
has() { grep -qF -- "$1" out.txt || { bad "$2: no \"$1\""; sed 's/^/    /' out.txt; }; }
hasnt() { grep -qF -- "$1" out.txt && { bad "$2: \"$1\""; sed 's/^/    /' out.txt; }; }
sums() { find j* report.txt new.txt -type f ! -name running | sort | xargs sha256sum; }

back > out.txt && bad "a journal that isn't there is rolled back"
{ ask 1 2; sent 1 20; ask 2 3; sent 2 30; } | start old > /dev/null
back > out.txt && bad "the first release is rolled back"
has "the first one kept" "the first release"

# all is well: a refused event stays refused, a file of the old one's is
# rewritten, one that only the new one wrote stays
echo 11 > fee  # (what the old release read is recorded)
sed -i 's/^FEE.*/FEE = 10/' new.ray
{ ask 3 4; sent 3 40; echo 'ask : struct(id = 4, qty = "x")'; echo .snapshot; ask 5 5; sent 5 50; } | start new > /dev/null 2>&1
[ "$(cat report.txt new.txt)" = "$(printf 'total 140\ntotal 140')" ] || bad "the new release's files"
sums > before
back =check > out.txt || bad "the check fails"
has "3 events since then" check
has "2 apply" check
has "1 refused, and stays so" check
has "0 different, 0 extra, 0 missing" check
has "Check passed." check
sums | cmp -s - before || bad "a check changed something"
# a check of a program that runs reads what was sent after the events: for more of them, by then
cp j whole.txt; : > j
back =check > out.txt || bad "the check of a program that goes on fails"
has "2 events since then" "going on"
hasnt "Pay_call 5" "going on"
cp whole.txt j
back > out.txt || bad "the rollback fails"
has "Rolled back: release 3" rollback
has "new.txt, which only release 2 wrote, stays" rollback
[ "$(cat j.releases/current)" = 3 ] || bad "release 3 isn't the current one"
ls j.releases/events-2-*/1 > /dev/null || bad "the events up to the rollback aren't kept"
# the program that was rolled back is given again: the old one runs, with
# the files it read, also with its state saved and its snapshot taken
{ ask 6 1; echo .snapshot; ask 7 1; } | start new --changes --savestate=0 > out.txt 2>&1
has "running release 3, not the program given: release 2 was rolled back" restart
has "%total = 150" restart
start new --changes < /dev/null > out.txt 2>&1
has "%total = 160" "a restart from a snapshot"
[ "$(cat j.releases/current)" = 3 ] || bad "a restart is another release"
# ... rolled back itself: the new one's program goes on from its own state
back > out.txt || bad "rolling back the rollback"
has "2 events since then" undo
start new --changes < /dev/null > out.txt 2>&1
has "%total = 160" "after undoing it"
[ "$(cat j.releases/current)" = 4 ] || bad "undoing it isn't release 4"
[ "$(cat report.txt new.txt)" = "$(printf 'total 160\ntotal 160')" ] || bad "the new release's files after undoing it"
start old --changes < /dev/null > out.txt 2>&1
has "running release 4, not the program given: release 3" "the program that was rolled back last"

# problems: sent otherwise (100), an event that the old one can't take, one
# sent for it, a file that something else changed; and ones that are none:
# a call that wasn't sent
rm -rf j j.* report.txt; echo 10 > fee
ask 1 2 | start old > /dev/null
{ ask 2 100; sent 2 1001; ask 3; sent 3 10; ask 4 100; ask 5 1; sent 5 10; } | start new > /dev/null 2>&1
echo mine > report.txt
sums > before
back > out.txt && bad "a rollback with problems goes ahead"
has "Pay_call 2, sent at event 1" problems
has "would have been struct(amount = 1000, id = 2)" problems
has "event 2 (ask : struct(id = 3)) can't be applied: ask should have a field qty" problems
hasnt "Pay_call 4" problems
hasnt "event 3" problems
has "report.txt was changed by something else, and stays as it is" problems
has "Nothing was changed." problems
sums | cmp -s - before || bad "a rollback that fails changed something"
id=$(sed -n 's/.*--rollback=accept://p' out.txt)
back =accept:12345678 > out.txt && bad "another list is accepted"
has "That isn't the list you accepted" "another list"
ask 6 100 | start new > /dev/null 2>&1
sent 6 1001 | start new > /dev/null 2>&1
back =accept:$id > out.txt && bad "a list with a problem more is accepted"
id=$(sed -n 's/.*--rollback=accept://p' out.txt)
echo mine > report.txt
back =accept:$id > out.txt || bad "the list isn't accepted"
[ "$(cat j.releases/3/aside)" = "$(ask 3)" ] || bad "the event set aside"
[ "$(cat report.txt)" = mine ] || bad "a file that something else changed"
start new --changes < /dev/null > out.txt 2>&1
has "struct(amount = 1001, id = 2)" "what was sent"
has "struct(amount = 1000, id = 4)" "what wasn't"
has "struct(amount = 10, id = 3)" "what was sent for an event set aside"

# --release runs the program that was rolled back, as a new release; and
# so is another one
start new --release < /dev/null > /dev/null 2>&1
[ "$(cat j.releases/current)" = 4 ] || bad "--release isn't a new release"
start new --changes < /dev/null 2>&1 | grep -q "running release" && bad "--release's program isn't kept"

# a program that runs: a check, but no rollback
mkfifo in
start new < in > /dev/null 2>&1 &
exec 3> in
for _ in $(seq 50); do [ -e j.releases/running ] && break; sleep 0.1; done
back > out.txt && bad "a program that runs is rolled back"
has "stop it first" running
back =check > out.txt
has "the program is still running" running
exec 3>&-; wait
[ -e j.releases/running ] && bad "a program that ended runs"

# a rollback cut short after it was decided: the next start finishes it
rm -rf j j.* report.txt
ask 1 2 | start old > /dev/null
ask 2 3 | start new > /dev/null 2>&1
cp -r j.releases k.releases; cp j k
back > out.txt || bad "the rollback to cut short"
r=j.releases/3; e=$(echo j.releases/events-2-*)
sed -i 's/"pending": false/"pending": true/' $r/release.json
mv "$e/1" j; rm -r "$e"; rm j.snapshot; echo "total 50 by new" > report.txt
start new --changes < /dev/null > out.txt 2>&1
has "%total = 50" "a rollback cut short"
[ "$(cat "$e/1")" = "$(cat k)" ] || bad "a rollback cut short: the events"
[ ! -s j ] || bad "a rollback cut short: the journal"

# what else can differ: a value that wouldn't be sent any more, one more,
# an answer in place of a failure, and a repeated event
cat > old.ray <<'P'
take an ask on unique qty
take a big
take a Go_request

an asked:
    id id: ask.id
    qty: ask.qty

a going:
    id id: Go_request.id

a Pay_call:
    id id: big.id
    amount: big.qty

a Go_response:
    id Go_request_id: Go_request.id
    size: {1: 100, 2: 50, 4: 25}.get(Go_request.size)
P
sed -e 's/^take an ask on unique qty$/take an ask/; s/^take a Go_request$/&\ntake a ready/; s/big\./ask./; s/, 4: 25//; /^a Go_resp/,$s/: Go_request/: ready/; s/Go_request.size/ready.size/' -e 's/^an asked/a bigger:\n    id id: big.id\n\n&/' old.ray > new.ray
rm -rf j j.*
ask 1 2 | start old > /dev/null
{ ask 2 3; sent 2 3; echo 'big : struct(id = 7, qty = 70)'; ask 8 3
  echo 'Go_request : struct(id = 2, size = 4)'; echo 'ready : struct(id = 2, size = 4)'
  echo '.sent {"Go_response_error": ["struct(code = \"INTERNAL\", message = \"no size\", request_id = 2)"]}'
} > in.txt
start new --publishes=Go_response:Go_request_id < in.txt > /dev/null 2>&1
back > out.txt && bad "a rollback that sends otherwise goes ahead"
has "Pay_call 2, sent at event 1 (ask : struct(id = 2, qty = 3)), would not have been sent" otherwise
has "Pay_call, not sent, would have been sent at event 2 (big : struct(id = 7, qty = 70)): struct(amount = 70, id = 7)" otherwise
has "event 3 (ask : struct(id = 8, qty = 3)) repeats one that came before, and is ignored" otherwise
has "Go_response to request 2, a failure at event 5" otherwise
has "1 different, 1 extra, 1 missing" otherwise
has "Check failed: 3 problems" otherwise

# what the old release can't take, or ignores: said when the new one begins,
# and what is ignored in the check
cat > old.ray <<'P'
take an ask
take a big

def size(x):
    return x.size

an order:
    id id: ask.id
    qty: ask.qty
    size: size(big ?? struct(size = 1))
    who: big.who ?? 0
    zone: (ask ?? big).zone ?? ""
P
sed -e 's/ask.qty$/ask.qty ?? 1\n    note: ask.note ?? ""/' old.ray > new.ray
cat >> new.ray <<'P'
    all: big.all ?? 0

take a coupon
a gift:
    id id: coupon.id
    ask_id: ask.gift_id ?? 0
limit : 5
P
rm -rf j j.*
ask 1 2 | start old > /dev/null 2> out.txt
hasnt "wouldn't take whole" "the first release"
{ echo 'ask : struct(id = 2, qty = 3, note = "x", other = 1, zone = "a")'; echo 'ask : struct(id = 3, qty = 3, note = "y")'; ask 4 1; } | start new > /dev/null 2> out.txt
grep '^  ' out.txt | sort > lost.txt
diff - lost.txt <<'T' || bad "what a rollback would lose"
  ask.gift_id: release 1 doesn't read it, so it would be ignored
  ask.note: release 1 doesn't read it, so it would be ignored
  ask.qty: release 1 needs it, so events without it would be set aside
  coupon: release 1 takes no events of it, so they would be set aside
  limit: release 1 takes no events of it, so they would be set aside
T
start new < /dev/null > /dev/null 2> out.txt
hasnt "wouldn't take whole" "a restart"
back =check > out.txt
has "Fields that release 1 doesn't read, and ignores: ask.note (2 events)" "a field that is ignored"
[ $fail = 0 ] && echo "rollback: ok"
exit $fail
