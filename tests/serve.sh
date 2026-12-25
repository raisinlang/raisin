#!/bin/sh
# Test of bin/raisinserve (EXTENSIONS.md, "Serving reactive programs"): serves
# examples/order/order.ray, sends it the requests below with curl, and
# compares the responses (status line, Location, body) with
# tests/serve/order.out. Then restarts it on the same journal, and checks
# that the orders are back. Then the same for tests/serve/forms/forms.ray,
# whose input is typed by its form (tests/serve/forms.out), and
# examples/payment/, a relation made by either of two forms' relations,
# which the page chooses between (tests/serve/payment.out).
cd "$(dirname "$0")/.."
if ! command -v curl > /dev/null; then
  echo "serve: skipped (no curl)"; exit 0
fi
mkdir -p out
port=${SERVE_PORT:-18473}
u=http://localhost:$port
journal=out/serve_order.journal
rm -f "$journal" "$journal.history"
pid=
program=examples/order/order.ray
start() {
  bin/raisinserve --addr=localhost:$port --now=${now:-2026-11-13T12:00:00Z} --journal="$journal" $program > out/serve.log 2>&1 &
  pid=$!
  for _ in $(seq 100); do
    curl -s -o /dev/null $u/ && return 0
    kill -0 $pid 2> /dev/null || break
    sleep 0.2
  done
  echo "serve: the server did not start"; sed 's/^/    /' out/serve.log; exit 1
}
stop() {
  kill $pid 2> /dev/null; wait $pid 2> /dev/null
}
req() { # req <curl args...>: the request, then the response
  echo "== $*"
  curl -s -i "$@" | tr -d '\r' | grep -v '^Date:\|^Content-Length:\|^Content-Type:'
  echo
}
start
{
  req $u/
  req $u/new
  req $u/style.css -o /dev/null -w '%{http_code} %{content_type}\n'
  req -e $u/new -d 'symbol=ZVZZT&qty=1&price=1.0' $u/order_request
  req -e $u/new -d 'symbol=A<b>"&qty=5&price=2' $u/order_request
  req -e $u/new -d 'symbol=X&qty=abc&price=2' $u/order_request
  req -e $u/new -d 'symbol=X&qty=1&price=1e999' $u/order_request
  req "$u/edit?order=1"
  req -e "$u/edit?order=1" -d 'id=1&order.version=1&symbol=ZVZZT&qty=7&price=1.5' $u/order_request
  req -e "$u/edit?order=1" -d 'id=1&order.version=1&symbol=ZVZZT&qty=9&price=1.5' $u/order_request
  req -d 'id=2&qty=8' $u/order_request
  req -e $u/new -d 'symbol=+&qty=0&price=1' $u/order_request
  req -e $u/new -d 'qty=2&price=1' $u/order_request
  req -e $u/new -d 'symbol=BIG&qty=1000000&price=2' "$u/order_request?next=/"
  req -g -e $u/new -d 'symbol=N&qty=2&price=3' "$u/order_request?next=/edit?order={id}"
  req -e "$u/edit?order=3" -d 'id=3&cancel=yes' "$u/order_request?next=/"
  req -d 'value=1' $u/order_error
  req $u/api
  req -H 'Content-Type: application/json' -d '{"symbol": "IBM", "qty": 10, "price": 99.5}' $u/api/order_request
  req -H 'Content-Type: application/json' -d '{"symbol": "IBM", "qty": 0}' $u/api/order_request
  req -H 'Content-Type: application/json' -d '{"id": 4, "qty": 20}' $u/api/order_request
  req -H 'Content-Type: application/json' -d 'nope' $u/api/order_request
  req -H 'Content-Type: application/json' -d '{}' $u/api/order
  req "$u/api/order?id=4"
  req "$u/api/order?id=99"
  req $u/index
  req "$u/edit?order=9"
  req $u/nosuch
  req -d 'qty=1' $u/order
  req -d 'qty=1' $u/nosuch
  req -X DELETE $u/order_request
  stop
  start
  echo "== after a restart"
  req $u/index.html
} > out/serve_order.got
stop
if cmp -s tests/serve/order.out out/serve_order.got; then
  echo "serve: ok ($(grep -c '^== ' out/serve_order.got) requests)"
else
  echo "serve: MISMATCH (expected vs got)"
  diff tests/serve/order.out out/serve_order.got | head -30 | sed 's/^/    /'
  exit 1
fi

# a form's types: an int, a float that may be left empty (None), a checkbox
program=tests/serve/forms/forms.ray
journal=out/serve_forms.journal
rm -f "$journal" "$journal.history"
start
{
  req -e $u/ -d 'name=a&qty=2&price=' $u/item
  req -e $u/ -d 'name=b&qty=3&price=2.5&gift=on' $u/item
  req -e $u/ -d 'name=c&qty=1.5&price=' $u/item
  req -e $u/ -d 'name=c&qty=4&price=x' $u/item
  req -e $u/ -d 'id=2&name=b&qty=3&price=' $u/item
  req $u/
} > out/serve_forms.got
stop
if cmp -s tests/serve/forms.out out/serve_forms.got; then
  echo "serve forms: ok ($(grep -c '^== ' out/serve_forms.got) requests)"
else
  echo "serve forms: MISMATCH (expected vs got)"
  diff tests/serve/forms.out out/serve_forms.got | head -30 | sed 's/^/    /'
  exit 1
fi

# `transaction`: what a POST did, on the page it answers with (a failed
# one's page) or redirects to (a cookie hands it on, once); POST
# /transaction is 405, and an API answer has its own
program=tests/serve/txn/shop.ray
journal=out/serve_txn.journal
rm -f "$journal" "$journal.history" out/serve_txn.jar
start
{
  req $u/
  req -c out/serve_txn.jar -e $u/ -d 'fruit=pear&qty=2' $u/buy
  req -b out/serve_txn.jar -c out/serve_txn.jar $u/
  req -b out/serve_txn.jar $u/
  req -e $u/ -d 'fruit=plum&qty=5' $u/buy
  req -d 'x=1' $u/transaction
  req -H 'Content-Type: application/json' -d '{"fruit": "plum", "qty": 1}' $u/api/buy
  req -H 'Content-Type: application/json' -d '{"fruit": "kiwi", "qty": 1}' $u/api/buy
  req $u/api/transaction
} > out/serve_txn.raw
stop
sed 's/^\(Set-Cookie: [a-z]*=[^.;]*\)\.[^;]*/\1.../' out/serve_txn.raw > out/serve_txn.got
if cmp -s tests/serve/txn.out out/serve_txn.got; then
  echo "serve txn: ok ($(grep -c '^== ' out/serve_txn.got) requests)"
else
  echo "serve txn: MISMATCH (expected vs got)"
  diff tests/serve/txn.out out/serve_txn.got | head -30 | sed 's/^/    /'
  exit 1
fi

# `once`: a POST repeated, later and after a restart, has the answer it had,
# and changes nothing; one with the same id and other content is 409
program=tests/serve/once/fills.ray
journal=out/serve_once.journal
rm -f "$journal" "$journal.history"
json='Content-Type: application/json'
start
{
  req -H "$json" -d '{"exec_id": "a", "account": 1, "qty": 5}' $u/api/fill
  req -H "$json" -d '{"exec_id": "b", "account": 1, "qty": 2}' $u/api/fill
  req -H "$json" -d '{"exec_id": "a", "account": 1, "qty": 6}' $u/api/fill
} > out/serve_once.got
stop
now=2026-11-13T13:00:00Z
start
{
  req -H "$json" -d '{"exec_id": "a", "account": 1, "qty": 5}' $u/api/fill
  req -g -e $u/ -d 'exec_id=a&account=1&qty=5' "$u/fill?next=/?fill={id}"
  req -e $u/ -d 'exec_id=a&account=1&qty=6' $u/fill
  req -H "$json" -d '{"account": 1, "qty": 5}' $u/api/fill
  req -H "$json" -d '{"id": 7, "account": 1}' $u/api/note
  req -H "$json" -d '{"id": 7, "account": 1}' $u/api/note
  req -H "$json" -d '{"id": 7, "account": 2}' $u/api/note
  req -H "$json" -d '{"account": 1}' $u/api/note
  req $u/
} >> out/serve_once.got
stop
now=
if cmp -s tests/serve/once.out out/serve_once.got; then
  echo "serve once: ok ($(grep -c '^== ' out/serve_once.got) requests)"
else
  echo "serve once: MISMATCH (expected vs got)"
  diff tests/serve/once.out out/serve_once.got | head -30 | sed 's/^/    /'
  exit 1
fi

# case values (EXTENSIONS.md, "Case values and match"): a form's field whose
# value is a case takes its name; pages and the API have cases as names, or
# {name: value}; the admin shows them as the program writes them
program=tests/serve/cases/pay.ray
journal=out/serve_cases.journal
rm -f "$journal" "$journal.history"
start
{
  req $u/
  req -d 'amount=3&method=cheque' $u/payment
  req -L -d 'amount=x&method=cheque' $u/payment
  req $u/
  req -H "$json" -d '{"amount": 4, "method": "cash"}' $u/api/payment
  req -H "$json" -d '{"amount": 4, "method": "cash"}' $u/api/payment
  req -H "$json" -d '{"amount": 5, "method": "check"}' $u/api/payment
  req -H "$json" -d '{"amount": 5, "method": "a b"}' $u/api/payment
  req $u/api/payment
  req $u/api/receipt
  echo "== the admin"
  curl -s "$u/admin/payment" | grep -o '<code class="literal">[^/]*</code>'
  curl -s "$u/admin/payment?f.method=.cheque" | grep -c '<th scope="row" class="num">'
  curl -s "$u/admin/payment/1" | grep -o '<input[^>]*name="method"[^>]*>'
} > out/serve_cases.got
stop
if cmp -s tests/serve/cases.out out/serve_cases.got; then
  echo "serve cases: ok ($(grep -c '^== ' out/serve_cases.got) requests)"
else
  echo "serve cases: MISMATCH (expected vs got)"
  diff tests/serve/cases.out out/serve_cases.got | head -30 | sed 's/^/    /'
  exit 1
fi

# a form that changes an event which the program forgets: it doesn't start
bin/raisinserve --journal=none --addr=localhost:$port tests/serve/keep/notes.ray > out/serve_keep.log 2>&1 && fail_keep=1 || fail_keep=0
if [ $fail_keep = 0 ] && grep -q "tests/serve/keep/edit.html:2:1: the form changes the note_request that its .id. names, but note_request's events are gone once used: write .keep note_request.id. in tests/serve/keep/notes.ray" out/serve_keep.log; then
  echo "serve keep: ok"
else
  echo "serve keep: MISMATCH"; sed 's/^/    /' out/serve_keep.log; exit 1
fi

# one relation made by two forms' relations (a field template over both);
# the page shows the form `method` names
program=examples/payment/payment.ray
journal=out/serve_payment.journal
rm -f "$journal" "$journal.history"
start
{
  req $u/
  req -e $u/ -d 'amount=12.50&number=4242424242424242' $u/card
  req -e $u/ -d 'method=bank' $u/method
  req $u/
  req -e $u/ -d 'amount=99&iban=DE89370400440532013000&reference=rent' $u/bank
  req -e $u/ -d 'amount=abc&iban=X' $u/bank
  req -e $u/ -d 'amount=5&number=5555' $u/card
  req $u/
} > out/serve_payment.got
stop
if cmp -s tests/serve/payment.out out/serve_payment.got; then
  echo "serve payment: ok ($(grep -c '^== ' out/serve_payment.got) requests)"
else
  echo "serve payment: MISMATCH (expected vs got)"
  diff tests/serve/payment.out out/serve_payment.got | head -30 | sed 's/^/    /'
  exit 1
fi

# users (examples/tasks/): signing up, logging in and out, `me`, the field
# `user`, what only a task's owner may do, and a post from another site
program=examples/tasks/tasks.ray
journal=out/serve_tasks.journal
rm -f "$journal" "$journal.history" out/serve_tasks_*.jar
echo 000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f > "$journal.secret"
start
a="-b out/serve_tasks_a.jar -c out/serve_tasks_a.jar"
b="-b out/serve_tasks_b.jar -c out/serve_tasks_b.jar"
{
  req $u/
  req -e $u/ -d 'title=x' $u/task_request
  req -e $u/signup -d 'name=alice&password=short' "$u/user?next=/"
  req $a -e $u/signup -d 'name=alice&password=secret123' "$u/user?next=/"
  req -e $u/signup -d 'name=alice&password=other1234' "$u/user?next=/"
  req $a -e $u/ -d 'title=Write <docs>' $u/task_request
  req $a $u/
  req $b -e "$u/login?next=/edit?task=1" -d 'name=alice&password=wrong' $u/login
  req $b -e $u/signup -d 'name=bob&password=bobsecret' "$u/user?next=/"
  req $b -e "$u/edit?task=1" -d 'id=1&title=mine now&user=alice' "$u/task_request?next=/"
  req $b -e $u/ -d 'id=1&name=alice' "$u/user"
  req $a -H "Origin: http://evil.example" -e $u/ -d 'title=forged' $u/task_request
  req $a -H "Origin: $u" -e "$u/edit?task=1" -d 'id=1&title=Write docs&done=on' "$u/task_request?next=/"
  req $a $u/
  req $a $u/
  req $u/api/task
  req $a $u/api/user
  req $b $u/admin
  req $a $u/admin
  req $a "$u/admin/task?sort=-title&q=docs"
  req $a "$u/admin/user/2"
  req $a -e "$u/admin/user/2" -d 'id=2&name=alice&password=' "$u/user?next=/admin/user"
  req $a -d '' $u/logout
  req $a $u/admin
  req $a $u/edit?task=1
  stop
  start
  echo "== after a restart"
  req $b -e "$u/login?next=/edit?task=1" -d 'name=bob&password=bobsecret' $u/login
  req $b "$u/edit?task=1"
} > out/serve_tasks.raw
stop
sed 's/^\(Set-Cookie: session=\)[^;]*/\1.../' out/serve_tasks.raw > out/serve_tasks.got
if cmp -s tests/serve/tasks.out out/serve_tasks.got; then
  echo "serve tasks: ok ($(grep -c '^== ' out/serve_tasks.got) requests)"
else
  echo "serve tasks: MISMATCH (expected vs got)"
  diff tests/serve/tasks.out out/serve_tasks.got | head -30 | sed 's/^/    /'
  exit 1
fi
if grep -q secret123 "$journal"; then
  echo "serve tasks: a password is in the journal"; exit 1
fi

# behind a reverse proxy: a Unix socket, and --proxy (the proxy's
# X-Forwarded-Host and X-Forwarded-Proto say where the client is)
sock=$PWD/out/serve_proxy.sock
journal=out/serve_proxy.journal
rm -f "$journal" "$journal.history" "$sock" out/serve_proxy.jar
bin/raisinserve --addr=unix:$sock --proxy --now=2026-11-13T12:00:00Z --journal="$journal" examples/tasks/tasks.ray > out/serve.log 2>&1 &
pid=$!
for _ in $(seq 100); do
  curl -s -o /dev/null --unix-socket "$sock" http://x/ && break
  sleep 0.2
done
p="--unix-socket $sock -H X-Forwarded-Proto:https -H X-Forwarded-Host:tasks.example.com"
{
  req $p -e https://tasks.example.com/signup -H 'Origin: https://tasks.example.com' -d 'name=alice&password=secret123' "http://x/user?next=/"
  req $p -e https://tasks.example.com/ -H 'Origin: http://tasks.example.com' -d 'title=plain http' http://x/task_request
  req $p -b out/serve_proxy.jar -c out/serve_proxy.jar -e https://tasks.example.com/login -H 'Origin: https://tasks.example.com' -d 'name=alice&password=secret123' http://x/login
} > out/serve_proxy.raw
stop
sed -e 's/^\(Set-Cookie: session=\)[^;]*/\1.../' -e "s|$sock|out/serve_proxy.sock|" out/serve_proxy.raw > out/serve_proxy.got
if cmp -s tests/serve/proxy.out out/serve_proxy.got; then
  echo "serve proxy: ok ($(grep -c '^== ' out/serve_proxy.got) requests)"
else
  echo "serve proxy: MISMATCH (expected vs got)"
  diff tests/serve/proxy.out out/serve_proxy.got | head -30 | sed 's/^/    /'
  exit 1
fi

# the admin (tests/serve/admin/): the index, a relation's members
# filtered, searched, sorted and exported, the forms (with the site's
# forms' widgets and checks), what an admin's post says, deleting (one,
# then several: the program's del), the history, lone variables' forms
program=tests/serve/admin/shop.ray
journal=out/serve_admin.journal
rm -f "$journal" "$journal.history" out/serve_admin.jar
start
j="-b out/serve_admin.jar -c out/serve_admin.jar"
{
  req $u/admin
  req -e $u/ -d 'name=Lego set&price=49.5&kind=toy&on_sale=on&available=2026-11-13&notes=Bricks, 500' $u/item
  req -e $u/ -d 'name=Atlas&price=20&kind=book&available=2026-10-01&notes=' $u/item
  req -e $u/ -d 'name=Apples&kind=food&available=&notes=A <dozen>' $u/item
  req "$u/admin/product"
  req "$u/admin/product?f.kind=book&sort=-price"
  req "$u/admin/product?q=lego&d.available=today"
  req "$u/admin/product?format=csv"
  req "$u/admin/item/new"
  req $j -e $u/admin/item/new -d 'name=Pear&kind=fruit&available=&notes=' "$u/item?next=/admin/item"
  req $j -g -e $u/admin/item/1 -d 'id=1&name=Lego castle&price=49.5&kind=toy&on_sale=on&available=2026-11-13&notes=Bricks' "$u/item?next=/admin/item/{id}"
  req $j "$u/admin/item/1"
  req "$u/admin/product/1"
  req "$u/admin/product/1/delete"
  req $j -e $u/admin/product/1/delete -X POST $u/admin/product/1/delete
  req $j -e $u/admin/product -d 'action=export_csv&_selected=2&_selected=3' $u/admin/product/actions
  req $j -e $u/admin/product -d 'action=delete_selected' $u/admin/product/actions
  req $j "$u/admin/product"
  req -e $u/admin/product -d 'action=delete_selected&_selected=2&_selected=3' $u/admin/product/actions
  req $j -e $u/admin/product -d 'action=delete_selected&post=yes&_selected=2&_selected=3' $u/admin/product/actions
  req $j "$u/admin/product"
  req "$u/admin/product/1/history"
  req "$u/admin/page_size"
  req -e $u/admin/page_size -d 'value=abc' $u/admin/page_size
  req $j -e $u/admin/page_size -d 'value=50' $u/admin/page_size
  req -e $u/admin/subscribers -d 'value="bob"' $u/admin/subscribers
  req $j -e $u/admin/subscribers -d 'value=["ann@example.com", "bob@example.com"]' $u/admin/subscribers
  req $j "$u/admin/subscribers"
  req "$u/admin/catalog_size"
  req "$u/admin/product/9"
  req "$u/admin/item/9/delete"
  req "$u/admin/nosuch"
  req $u/admin
} > out/serve_admin.raw
stop
# (a messages cookie is signed with the journal's secret, new in each
# checkout: its message is kept, its signature masked)
sed 's/^\(Set-Cookie: messages=[^.;]*\.\)[^;]*/\1.../' out/serve_admin.raw > out/serve_admin.got
if cmp -s tests/serve/admin.out out/serve_admin.got; then
  echo "serve admin: ok ($(grep -c '^== ' out/serve_admin.got) requests)"
else
  echo "serve admin: MISMATCH (expected vs got)"
  diff tests/serve/admin.out out/serve_admin.got | head -30 | sed 's/^/    /'
  exit 1
fi

# tests/serve/ask/: components (EXTENSIONS.md, "Asking a component"), asked by a page
# and by /api, for nobody, for two users (who see only what is theirs) and
# for an admin; then restarted with --shards, which answers the same
program=tests/serve/ask/shop.ray
journal=out/serve_ask.journal
rm -f "$journal" "$journal.history" out/serve_ask_*.jar
echo 000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f > "$journal.secret"
start
for who in ann bob root; do
  jar="-b out/serve_ask_$who.jar -c out/serve_ask_$who.jar"
  curl -s -o /dev/null $jar -e $u/ -d "name=$who&password=secret-$who" "$u/user?next=/"
done
ann="-b out/serve_ask_ann.jar"
bob="-b out/serve_ask_bob.jar"
root="-b out/serve_ask_root.jar"
{
  req $u/
  curl -s -o /dev/null $ann -e $u/ -d 'name=pen&price=1.5' $u/product_in
  curl -s -o /dev/null $ann -e $u/ -d 'name=ink&price=0.5' $u/product_in
  curl -s -o /dev/null $ann -e $u/ -d 'product_id=1&qty=5' $u/order_in
  curl -s -o /dev/null $ann -e $u/ -d 'product_id=2&qty=7' $u/order_in
  curl -s -o /dev/null $bob -e $u/ -d 'product_id=1&qty=9' $u/order_in
  asked() {
    req $1 $u/
    req $1 "$u/?least=6"
    req $1 "$u/api/orders?least=6"
    req $1 $u/api/totals
    req $1 "$u/api/one?id=1"
    req $1 "$u/api/one?id=3"
    req $1 $u/api/people
    req $1 $u/api/busy
  }
  for who in ann bob root; do
    asked "-b out/serve_ask_$who.jar"
  done > out/serve_ask_asked.got
  cat out/serve_ask_asked.got
  req $u/api/totals
  req $u/api
  req $ann $u/api
  req $ann "$u/api/prices?sorted_by=price"
  req $ann "$u/api/prices?over=0.6"
  req $ann "$u/api/prices?over="
  req $ann "$u/api/prices?over=x"
  req $ann "$u/api/prices?under=1"
  req $ann "$u/api/orders?least=1.5"
  req $ann "$u/api/orders?least=-1"
  req $ann $u/api/one
  req $ann "$u/api/one?id=x%22)%20as%20None"
  req $ann -H "$json" -d '{"least": 1}' $u/api/orders
  req $ann "$u/?least=x"
  req $ann "$u/?least=-1"
  req $ann $u/bad
  req $ann $u/counted
  req $ann $u/api/counted
  req $ann $u/api/newest
} > out/serve_ask.got

# the admins' prompt, /admin/ask (EXTENSIONS.md, "Asking a question"), of the
# same program; then with --shards, which answers the same. Only what
# the page says of the question, without how long it took
prompt() {  # prompt QUESTION [KEPT [FORMAT]]
  printf '== %s%s%s\n' "$1" "${2:+ [kept: $2]}" "${3:+ [$3]}"
  curl -s $root -e $u/ --data-urlencode "question=$1" --data-urlencode "kept=$2" --data-urlencode "format=$3" $u/admin/ask > out/serve_prompt.html
  if grep -q '<main' out/serve_prompt.html; then
    sed -n '/value="json"/,/<\/main>/p' out/serve_prompt.html | sed '/value="json"/d;/<\/main>/d;/^  <\/form>/d;s/[0-9]* ms</N ms</'
  else
    cat out/serve_prompt.html
  fi
}
prompts() {
  prompt '[struct(name = product[o.product_id].name, qty = o.qty, by = o.owner) for o in order if o.qty > 5]'
  prompt '[(o.id, o.qty) for o in order]' '' csv
  prompt '[(o.id, o.qty) for o in order]' '' json
  prompt 'def big(o):
    return o.qty > least
least = 6
[o for o in order if big(o)]'
  prompt 'def big(o, least):
    return o.qty > least
least = 6
[o for o in order if big(o, least)]'
  prompt 'least = 8  # (another)
[o.id for o in order if big(o, least)]' 'def big(o, least):
    return o.qty > least
least = 6'
  prompt 'least = 8'
  prompt 'orders(least = 6).total'
  prompt '[one(str(o.id)).order_.qty for o in order]'
  prompt 'user'
  prompt '[u.password for u in user] + [str(user)]'
  prompt '[
  o.qtty for o in order
]'
  prompt '[o for o in order'
  prompt 'order_in : struct(qty = 1)'
  prompt 'order = 1'
  prompt '1; 2'
  prompt '1
2'
  prompt ''
  prompt 'write_file("out/serve_prompt.txt", "x")'
  prompt 'read_file("tests/serve/ask/shop.ray")'
  prompt 'order[9]'
  prompt 'fail("no")'
  prompt '[o for o in order_in]'
  prompt '"<b>"'
}
{
  req $u/admin/ask
  req $ann $u/admin/ask
  req $ann -e $u/ -d question=1 $u/admin/ask
  req $root -e $u/ -H 'Origin: http://elsewhere' -d question=1 $u/admin/ask
  req $root $u/admin/ask
  prompts > out/serve_prompts.got
  cat out/serve_prompts.got
} > out/serve_prompt.got
stop
bin/raisinserve --addr=localhost:$port --now=2026-11-13T12:00:00Z --shards=2 --journal="$journal" $program > out/serve.log 2>&1 &
pid=$!
for _ in $(seq 100); do
  curl -s -o /dev/null $u/ && break
  sleep 0.2
done
for who in ann bob root; do
  asked "-b out/serve_ask_$who.jar"
done > out/serve_ask_shards.got
prompts > out/serve_prompts_shards.got
stop
if cmp -s tests/serve/ask.out out/serve_ask.got; then
  echo "serve ask: ok ($(grep -c '^== ' out/serve_ask.got) requests)"
else
  echo "serve ask: MISMATCH (expected vs got)"
  diff tests/serve/ask.out out/serve_ask.got | head -30 | sed 's/^/    /'
  exit 1
fi
if cmp -s out/serve_ask_asked.got out/serve_ask_shards.got; then
  echo "serve ask, --shards: ok"
else
  echo "serve ask, --shards: MISMATCH (as one vs sharded)"
  diff out/serve_ask_asked.got out/serve_ask_shards.got | head -30 | sed 's/^/    /'
  exit 1
fi

if cmp -s tests/serve/prompt.out out/serve_prompt.got; then
  echo "serve prompt: ok ($(grep -c '^== ' out/serve_prompt.got) requests)"
else
  echo "serve prompt: MISMATCH (expected vs got)"
  diff tests/serve/prompt.out out/serve_prompt.got | head -30 | sed 's/^/    /'
  exit 1
fi
if cmp -s out/serve_prompts.got out/serve_prompts_shards.got; then
  echo "serve prompt, --shards: ok"
else
  echo "serve prompt, --shards: MISMATCH (as one vs sharded)"
  diff out/serve_prompts.got out/serve_prompts_shards.got | head -30 | sed 's/^/    /'
  exit 1
fi

# tests/serve/refused/: a POST that only a lone variable refuses, with raisin's
# `transaction` and with the program's own
for name in limits own_transaction; do
  bin/raisinserve --journal=none --addr=localhost:$port --templates=tests/serve/refused tests/serve/refused/$name.ray > out/serve.log 2>&1 &
  pid=$!
  for _ in $(seq 100); do
    curl -s -o /dev/null $u/ && break
    sleep 0.2
  done
  echo "---- $name"
  req -e $u/admin/limit -d 'value=20' $u/admin/limit | grep '^==\|^HTTP\|errornote'
  req -e $u/admin/limit -d 'value=5' $u/admin/limit | grep '^==\|^HTTP\|errornote'
  req -e $u/ -d 'qty=20' $u/order
  req -H 'Content-Type: application/json' -d '{"qty": 20}' $u/api/order
  req -e $u/ -d 'qty=2' $u/order | grep '^==\|^HTTP'
  req $u/
  stop
done > out/serve_refused.got
if cmp -s tests/serve/refused.out out/serve_refused.got; then
  echo "serve refused: ok ($(grep -c '^== ' out/serve_refused.got) requests)"
else
  echo "serve refused: MISMATCH (expected vs got)"
  diff tests/serve/refused.out out/serve_refused.got | head -30 | sed 's/^/    /'
  exit 1
fi

# examples/spa/ (a port of an appointment app): the day's times from the
# sunset (calendar.ray), booking one, taking it again (another contact:
# refused; the same: moved), the attendants' list, the admin's form (the
# widgets of the fields pick_pay.html posts hidden), and the day's hours
journal=out/serve_spa.journal
rm -f "$journal" "$journal.history" "$journal.secret" out/serve_spa_*.jar
bin/raisinserve --addr=localhost:$port --now=2026-12-10T20:00:00Z --journal="$journal" examples/spa/spa.ray > out/serve.log 2>&1 &
pid=$!
for _ in $(seq 100); do
  curl -s -o /dev/null $u/ && break
  sleep 0.2
done
a="-b out/serve_spa_a.jar -c out/serve_spa_a.jar"
book() { # book <contact> <day> <at>
  req -e $u/pick_pay -d "day=$2&at=$3&prep=bath&contact=$1&textconfirm=&payment=online&notes=" "$u/appointment_request?next=/scheduled"
}
{
  req $u/
  req "$u/pick_time?slots.first=on&slots.prep=bath&slots.day=Monday&contact=212-555-1234"
  book 212-555-1234 Monday 06:10
  book 917-555-0000 Monday 06:10
  book 212-555-1234 Monday 06:20
  book 917-555-0000 Monday 06:10
  req "$u/pick_time?slots.prep=bath&slots.day=Monday&contact=646-555-0000"
  book 646-555-0000 Monday 06:20
  book 646-555-0000 Someday 06:20
  req $u/attendant
  req -e $u/admin/day_config -d 'date=2026-12-14&opening=19:00&closing=&first_come_first_served=' $u/day_config
  req $a -e $u/signup -H "Origin: $u" -d 'name=admin&password=secret123' "$u/user?next=/attendant"
  req $a $u/attendant
  req $a $u/admin/appointment_request/new
  req $a -e $u/admin/day_config -H "Origin: $u" -d 'date=2026-12-14&opening=19:00&closing=&first_come_first_served=' $u/day_config
  req "$u/pick_time?slots.prep=bath&slots.day=Monday&contact=646-555-0000"
  # a restart replays the journal: the program prints long values (slots)
  # faster than the server reads them, and they must still come whole
  stop
  bin/raisinserve --addr=localhost:$port --now=2026-12-10T20:00:00Z --journal="$journal" examples/spa/spa.ray > out/serve.log 2>&1 &
  pid=$!
  for _ in $(seq 100); do
    curl -s -o /dev/null $u/ && break
    kill -0 $pid 2> /dev/null || break
    sleep 0.2
  done
  echo "== after a restart"
  req "$u/pick_time?slots.prep=bath&slots.day=Monday&contact=646-555-0000" -o /dev/null -w '%{http_code}\n'
} > out/serve_spa.raw
stop
sed 's/^\(Set-Cookie: [a-z]*=\)[^;]*/\1.../' out/serve_spa.raw > out/serve_spa.got
if cmp -s tests/serve/spa.out out/serve_spa.got; then
  echo "serve spa: ok ($(grep -c '^== ' out/serve_spa.got) requests)"
else
  echo "serve spa: MISMATCH (expected vs got)"
  diff tests/serve/spa.out out/serve_spa.got | head -30 | sed 's/^/    /'
  exit 1
fi
