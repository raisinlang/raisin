// upgrade_state.mjs — upgrades from the state, against replays: for pairs of
// programs and random events, the new one's variables after "\0upgrade" with
// the plan that release/compare.ray makes, and after more events, are those that
// it (or, where facts are kept, a program that says so) has after all the
// events. node tests/upgrade_state.mjs [pair] [how many runs] [seed]
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { definitionsOf } from "../host/check.mjs";
import { compare } from "../host/compare.mjs";
import { compileStar } from "../host/wasmcache.mjs";
import { loadModule, runModule } from "../host/wasmhost.mjs";

const dir = fileURLToPath(new URL("../out/upgrade_state/", import.meta.url));
mkdirSync(dir, { recursive: true });

let seed = 1;
const rnd = (n) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return Math.floor(seed / 65536) % n;
};
const pick = (xs) => xs[rnd(xs.length)];

// ---- the pairs: {old, next, replay: what next's values are compared with
// (next itself, if not given), events(old): a function that gives the next
// event, before or after the upgrade}

const FILLS = `
    id order_id: order.order_id ?? order_in.order_id
    *f in sku, qty, price: order.f ?? order_in.f
    cum: (order.cum ?? 0) + (fill.qty ?? 0)
    del: cancel is not None
`;
const ORDER = "an order on new(order_in) or matching(fill) or matching(cancel):";
const VIEWS = `
a total from(order) and order.leaves > 0:
    id sku: order.sku
    qty: (total.qty ?? 0) + order.qty
    fee: (total.fee ?? 0) + order.fee
    n: (total.n ?? 0) + 1
    first: total.first ?? order.order_id
    band: total.qty // 20
a size from(total):
    id band: total.band
    skus: (size.skus ?? 0) + 1
    fee: (size.fee ?? 0) + total.fee
open: sorted([(o.price, o.order_id, o.value) for o in order if o.leaves > 0])
`;
const orderEvents = () => {
  const live = [];
  const gone = [];
  let id = 0;
  return (old) => {
    const k = rnd(10);
    if (k < 5 || !live.length) {
      const again = gone.length && rnd(3) === 0 ? gone.pop() : ++id;
      live.push(again);
      return `order_in : struct(order_id=${again}, sku="${pick("abc")}", qty=${1 + rnd(9)}, price=${1 + rnd(4)}, old=${old ? "True" : "False"}${old ? "" : ', channel="app"'})`;
    }
    const x = pick(live);
    if (k < 8) return `fill : struct(order_id=${x}, qty=${1 + rnd(4)})`;
    live.splice(live.indexOf(x), 1);
    gone.push(x);
    return `cancel : struct(order_id=${x})`;
  };
};

const PAIRS = {
  // facts are kept, what is derived from them isn't
  facts: {
    old: `take a cancel
take a fill
take an order_in

${ORDER}${FILLS}    fee: order.fee ?? (order_in.qty * 5)
    leaves: order.qty - order.cum
    note: order.note ?? "x"
a total from(order):
    id sku: order.sku
    qty: (total.qty ?? 0) + order.qty
    fee: (total.fee ?? 0) + order.fee
`,
    next: `take a cancel
take a fill
take an order_in

${ORDER}${FILLS}    fee: order.fee ?? (order_in.qty * 10)
    leaves: max(order.qty - order.cum, 0)
    value: order.leaves * order.price
    channel: order.channel ?? order_in.channel ?? "web"
${VIEWS}`,
    replay: `take a cancel
take a fill
take an order_in

${ORDER}${FILLS}    fee: order.fee ?? (order_in.qty * (5 if order_in.old else 10))
    leaves: max(order.qty - order.cum, 0)
    value: order.leaves * order.price
    channel: order.channel ?? order_in.channel ?? "web"
${VIEWS}`,
    events: orderEvents,
  },
  // rows that are corrected, deleted and made again; elements; lookups; floats
  views: {
    old: `take an item_in

keep item_in.item_id
an item from(item_in):
    id: item_in.item_id
    shop: item_in.shop
    tags: item_in.tags
    n: item_in.n
    x: item_in.x
    del: item_in.n == 0
a shop from(item):
    id shop: item.shop
    n: (shop.n ?? 0) + item.n
a tag for t in item.tags:
    id tag: t
    n: (tag.n ?? 0) + 1
`,
    next: `take an item_in

keep item_in.item_id
an item from(item_in):
    id: item_in.item_id
    shop: item_in.shop
    tags: item_in.tags
    n: item_in.n
    x: item_in.x
    big: item.n > 4
    del: item_in.n == 0
a shop from(item) and item.n < 8:
    id shop: item.shop
    n: (shop.n ?? 0) + item.n
    x: (shop.x ?? 0.0) + item.x
    big: (shop.big ?? 0) + (1 if item.big else 0)
    first: shop.first ?? item.id
    last: item.id
a tag for t in item.tags if (t ?? "c") != "c":
    id tag: t
    n: (tag.n ?? 0) + 2
    items: (tag.items ?? []) + [item.id]
a raw from(item_in):
    id shop: item_in.shop
    n: (raw.n ?? 0) + 1
most: max([s.n for s in shop] + [0])
twice: most * 2
`,
    events: () => () => `item_in : struct(item_id=${1 + rnd(8)}, shop="${pick("pq")}", tags=${pick(['["a"]', '["a", "b"]', '["c", "b"]', "[]"])}, n=${rnd(10)}, x=${pick(["0.1", "0.2", "0.7", "1e10"])})`,
  },
  // another key, all fields derived, and a relation that is gone
  keys: {
    old: `take a sale

keep sale.sold_id
a sold from(sale):
    id: sale.sold_id
    who: sale.who
    day: sale.day
    n: sale.n
a week from(sold):
    id day: sold.day
    n: (week.n ?? 0) + sold.n
a sum from(week):
    id n: week.n
    days: (sum.days ?? 0) + 1
`,
    next: `take a sale

keep sale.sold_id
a sold from(sale):
    id: sale.sold_id
    who: sale.who
    day: sale.day
    n: sale.n
a week from(sold):
    id who: sold.who
    n: (week.n ?? 0) + sold.n
`,
    events: () => () => `sale : struct(sold_id=${1 + rnd(9)}, who="${pick("xyz")}", day=${rnd(4)}, n=${rnd(5)})`,
  },
};

// ---- one by one: what is there after the upgrade, or why there can't be one

const CASES = [
  {
    what: "a total of an event's and of what is worked out again",
    old: `take a payment
take an order_in

an order from(order_in):
    id order_id: order_in.order_id
    who: order_in.who
    qty: order_in.qty
    fee: order.qty * 1
an account on from(order) or from(payment):
    id who: order.who ?? payment.who ?? account.who
    balance: (account.balance ?? 0) + (order.fee ?? 0) - (payment.amount ?? 0)
`,
    next: `take a payment
take an order_in

an order from(order_in):
    id order_id: order_in.order_id
    who: order_in.who
    qty: order_in.qty
    fee: order.qty * 2
an account on from(order) or from(payment):
    id who: order.who ?? payment.who ?? account.who
    balance: (account.balance ?? 0) + (order.fee ?? 0) - (payment.amount ?? 0)
`,
    errors: [/^account.balance keeps its old values.* adds up order.fee, which is worked out again/],
  },
  {
    what: "... each in a field of its own",
    old: `take a payment
take an order_in

an order from(order_in):
    id order_id: order_in.order_id
    who: order_in.who
    qty: order_in.qty
    fee: order.qty * 1
an account on from(order) or from(payment):
    id who: order.who ?? payment.who ?? account.who
    charged: (account.charged ?? 0) + (order.fee ?? 0)
    paid: (account.paid ?? 0) + (payment.amount ?? 0)
    balance: account.charged - account.paid
`,
    next: `take a payment
take an order_in

an order from(order_in):
    id order_id: order_in.order_id
    who: order_in.who
    qty: order_in.qty
    fee: order.qty * 2
an account on from(order) or from(payment):
    id who: order.who ?? payment.who ?? account.who
    charged: (account.charged ?? 0) + (order.fee ?? 0)
    paid: (account.paid ?? 0) + (payment.amount ?? 0)
    balance: account.charged - account.paid
`,
    before: ['order_in : struct(order_id = 1, who = "a", qty = 5)', 'payment : struct(who = "a", amount = 3)'],
    want: { account: '[struct(balance = 7, charged = 10, id = 1, paid = 3, who = "a")]' },
  },
  {
    what: "a changed rate counts from the next event on; a new field is filled in",
    old: `take an order_in
take rate

rate: 5
an order from(order_in):
    qty: order_in.qty
    fee: order_in.qty * rate
double: rate * 2
sumfee: sum([o.fee for o in order])
`,
    next: `take an order_in
take rate

rate: 7
an order from(order_in):
    qty: order_in.qty
    fee: order_in.qty * rate * 10
    big: order.qty > 2
    who: order_in.who ?? "nobody"
double: rate * 3
sumfee: sum([o.fee + 1 for o in order])
`,
    before: ["order_in : struct(order_id=1, qty=2)", "order_in : struct(order_id=2, qty=3)"],
    want: {
      order: '[struct(big = False, fee = 10, id = 1, qty = 2, who = "nobody"), struct(big = True, fee = 15, id = 2, qty = 3, who = "nobody")]',
      rate: "5",
      double: "10",
      sumfee: "27",
    },
    says: ["count order.who 2 2"],
    after: ["rate : 1", "order_in : struct(order_id=3, qty=1)"],
    then: { double: "3", sumfee: "38" },
  },
  {
    what: "the last event isn't that of the rows that are there",
    old: `take an order_in

an order from(order_in):
    qty: order_in.qty
`,
    next: `take an order_in

an order from(order_in):
    qty: order_in.qty
    twice: (order_in.qty * 2) ?? 0
`,
    before: ["order_in : struct(order_id=1, qty=2)", "order_in : struct(order_id=2, qty=3)"],
    want: { order: "[struct(id = 1, qty = 2, twice = 0), struct(id = 2, qty = 3, twice = 0)]", order_in: "[struct(id = 2, order_id = 2, qty = 3)]" },
    says: ["count order.twice 2 2"],
    after: ["order_in : struct(order_id=3, qty=1)"],
  },
  {
    what: "what was looked up when a row came stays, with the fields that it has now",
    old: `take a customer_in
take an order_in

keep order_in.order_id
a customer from(customer_in):
    id: customer_in.customer_id
    rate: customer_in.rate
an order from(order_in):
    id: order_in.order_id
    who: order_in.who
    rate: customer[order_in.who].rate ?? 0
a line from(order):
    id order_id: order.id
    rate: customer[order.who].rate ?? 0
`,
    next: `take a customer_in
take an order_in

keep order_in.order_id
a customer from(customer_in):
    id: customer_in.customer_id
    rate: customer_in.rate
    twice: customer.rate * 2
an order from(order_in):
    id: order_in.order_id
    who: order_in.who
    rate: customer[order_in.who].rate ?? 0
a line from(order):
    id order_id: order.id
    rate: (customer[order.who].rate ?? 0) + 100
    twice: customer[order.who].twice ?? 0
`,
    before: ["customer_in : struct(customer_id=1, rate=5)", "order_in : struct(order_id=1, who=1)", "customer_in : struct(customer_id=1, rate=6)", "order_in : struct(order_id=2, who=1)", "order_in : struct(order_id=3, who=9)"],
    want: { line: "[struct(id = 1, order_id = 1, rate = 105, twice = 12), struct(id = 2, order_id = 2, rate = 106, twice = 12), struct(id = 3, order_id = 3, rate = 100, twice = 0)]" },
    after: ["order_in : struct(order_id=1, who=1)"],
  },
  {
    what: "events that aren't kept any more: what they did stays",
    old: `take a pay

keep pay.id
an account from(pay):
    id who: pay.who
    sum: (account.sum ?? 0) + pay.n
`,
    next: `take a pay

an account from(pay):
    id who: pay.who
    sum: (account.sum ?? 0) + pay.n
    rich: account.sum > 5
`,
    before: ['pay : struct(id=1, who="a", n=3)', 'pay : struct(id=2, who="a", n=4)', 'pay : struct(id=3, who="b", n=4)'],
    want: { account: '[struct(id = 1, rich = True, sum = 7, who = "a"), struct(id = 2, rich = False, sum = 4, who = "b")]' },
    after: ['pay : struct(id=4, who="b", n=2)'],
    then: { account: '[struct(id = 1, rich = True, sum = 7, who = "a"), struct(id = 2, rich = True, sum = 6, who = "b")]' },
  },
  {
    what: "events that are kept from now on",
    old: `take a pay

an account from(pay):
    id who: pay.who
    sum: (account.sum ?? 0) + pay.n
`,
    next: `take a pay

keep pay.id
an account from(pay):
    id who: pay.who
    sum: (account.sum ?? 0) + pay.n
a day from(pay):
    id day: pay.day
    n: (day.n ?? 0) + 1
`,
    before: ['pay : struct(who="a", n=3, day=1)', 'pay : struct(who="a", n=4, day=1)'],
    want: { account: '[struct(id = 1, sum = 7, who = "a")]', pay: "[]", day: "[]" },
    after: ['pay : struct(who="a", n=2, day=1)'],
    then: { account: '[struct(id = 1, sum = 9, who = "a")]', day: "[struct(day = 1, id = 1, n = 1)]", pay: '[struct(day = 1, id = 3, n = 2, who = "a")]' },
  },
  {
    what: "what is sent stays whole; a new relation that is sent starts empty, also for what is corrected later",
    old: `take a pay

keep pay.id
a report from(pay):
    id pay_id: pay.id
    n: pay.n
    double: report.n * 2
`,
    next: `take a pay

keep pay.id
a report from(pay) and pay.n > 3:
    id pay_id: pay.id
    n: pay.n
    double: report.n * 3
    third: report.n * 3
a notice from(pay):
    id pay_id: pay.id
    n: pay.n
`,
    sent: ["report", "notice"],
    before: ["pay : struct(id=1, n=3)", "pay : struct(id=2, n=4)"],
    want: { report: "[struct(double = 6, id = 1, n = 3, pay_id = 1, third = 9), struct(double = 8, id = 2, n = 4, pay_id = 2, third = 12)]", notice: "[]" },
    after: ["pay : struct(id=2, n=5)", "pay : struct(id=3, n=6)"],
    then: { notice: "[struct(id = 1, n = 6, pay_id = 3)]" },
  },
  {
    what: "a lone block gets its new fields, and keeps the others",
    old: `take click

click: struct(x=0)
last from(click):
    x: click.x
`,
    next: `take click

click: struct(x=0, y=7)
last from(click):
    x: click.x + 1
    y: click.y ?? 0
`,
    before: ["click : struct(x=4)"],
    want: { last: "struct(id = 2, x = 4, y = 0)", click: "struct(x = 4, y = 7)" },
    after: ["click : struct(x=4, y=2)"],
    then: { last: "struct(id = 3, x = 5, y = 2)" },
  },
  {
    what: "nothing for a new field",
    old: `take an order_in

an order from(order_in):
    qty: order_in.qty
`,
    next: `take an order_in

an order from(order_in):
    qty: order_in.qty
    fee: order_in.qty * 2
`,
    errors: [/order\.fee is new, and has no value for the members that are there: it refers to order_in/],
  },
  {
    what: "another type for old values",
    old: `take an order_in

an order from(order_in):
    qty: order_in.qty + 0
`,
    next: `take an order_in

an order from(order_in):
    qty: str(order_in.qty)
`,
    errors: [/order\.qty keeps its old values, which are int, but it is str now/],
  },
  {
    what: "what may fail",
    old: `take an order_in

an order from(order_in):
    qty: order_in.qty + 0
    n: order_in.n + 0
`,
    next: `take an order_in

def check(q):
    if q > 5:
        fail("too many")
    return q
an order from(order_in):
    qty: order_in.qty + 0
    n: order_in.n + 0
    each: order.qty / order.n
    ok: check(order.qty)
    fine: check(order.qty) ?? 5
`,
    errors: [/order\.each .*divides by what may be 0/, /order\.ok .*check: it calls fail\(\)/],
  },
  {
    what: "another key for old values",
    old: `take an order_in

an order from(order_in):
    id place: order_in.place
    who: order_in.who
    n: (order.n ?? 0) + order_in.n
`,
    next: `take an order_in

an order from(order_in):
    id who: order_in.who
    n: (order.n ?? 0) + order_in.n
`,
    errors: [/order has another key, but order\.who, order\.n keep the old values/],
  },
  {
    what: "a total of what isn't known step by step",
    old: `take an order_in

an order from(order_in):
    n: (order.n ?? 0) + order_in.n
`,
    next: `take an order_in

an order from(order_in):
    n: (order.n ?? 0) + order_in.n
    area: (order.area ?? 0) + order.n
`,
    errors: [/order\.area is new, and adds up order\.n, which events set/],
  },
  {
    what: "a relation where there was a value",
    old: "x: 1\n",
    next: `take a y

an x from(y):
    n: y.n
`,
    errors: [/x was a single value, and is a relation now/],
  },
  {
    what: "old values that aren't of the type the new release takes them for",
    old: `take an order_in

an order from(order_in):
    sku: order_in.sku
`,
    next: `take an order_in

an order from(order_in):
    sku: order_in.sku
    text: order.sku.upper()
`,
    before: ["order_in : struct(order_id=1, sku=5)"],
    fails: /order\.sku of the member with id 1 can't be worked out: it is 5, which isn't of the type/,
  },
];

function tryCase({ what, old, next, sent = [], before = [], want = {}, says = [], after = [], then = {}, errors: wrong = [], fails = null }, n) {
  const [a, b] = [program(`case${n}`, "old", old), program(`case${n}`, "new", next)];
  const { plan, errors } = compare(definitionsOf(a.file), definitionsOf(b.file), new Set(sent));
  const not = (why) => {
    console.log(`upgrade_state: ${what}: ${why}`);
    return false;
  };
  if (errors.length !== wrong.length || wrong.some((w, i) => !w.test(errors[i].text))) return not(`errors:\n${errors.map((e) => `  ${e.at}: ${e.text}`).join("\n")}`);
  if (wrong.length) return true;
  const was = run(a.module, before);
  if (was.err) return not(was.err);
  const u = run(b.module, [command("upgrade", JSON.stringify(plan), "\0", was.state)]);
  if (fails) return fails.test(u.err) || not(`got ${u.err}`);
  if (!u.state) return not(u.err);
  for (const s of says) if (!u.said.includes(`${s}\n`)) return not(`it says ${u.said}`);
  let ok = true;
  for (const [lines, wants] of [[[], want], [after, then]]) {
    const r = run(b.module, [command("restore", u.state), ...lines, "\0changes"]);
    if (r.err) ok = not(r.err);
    for (const [v, w] of Object.entries(wants)) if (values(r).get(v) !== w) ok = not(`${v} is\n  ${values(r).get(v)}\nnot\n  ${w}\n${lines.join("\n")}`);
  }
  return ok;
}

// ----

const files = new Map();
function program(name, what, source) {
  const file = `${dir}${name}_${what}.ray`;
  writeFileSync(file, source);
  const p = { file, module: loadModule(compileStar(file)) };
  files.set(file, p);
  return p;
}

export function run(module, lines) {
  const queue = [...lines, "\0dump"].map((l) => Buffer.from(l)).reverse();
  const host = [];
  let err = "";
  const status = runModule(module, {
    progArgs: [],
    host: (t) => host.push(Buffer.from(t)),
    stderr: (t) => (err += t),
    writeFile: () => {},
    readLine: (before) => (before !== 0 || queue.length === 0 ? null : queue.pop()),
  });
  const all = Buffer.concat(host);
  const at = all.indexOf("snapshot ");
  return { status, err, said: all.subarray(0, at < 0 ? all.length : at).toString(), state: at < 0 ? null : all.subarray(at + 9, all.length - 1) };
}

const values = (r) => new Map([...r.said.matchAll(/^%([\w~]+) = (.*)$/gm)].map((m) => [m[1], m[2]]));
const command = (name, ...parts) => Buffer.concat([Buffer.from(`\0${name} `), ...parts.map((p) => Buffer.from(p))]);
// (the order of a list isn't the same, as a member that is changed goes to its end)
// (and a member that stays keeps its key, where a replay may give it another)
const sorted = (t) => (t?.startsWith("[struct(") ? t.replace(/\bid = \d+, |, id = \d+/g, "").slice(1, -1).split(/, (?=struct\()/).sort().join("\n") : t);

function tryPair(name, runs) {
  const { old, next, replay, events } = PAIRS[name];
  const [a, b] = [program(name, "old", old), program(name, "new", next)];
  const c = replay ? program(name, "replay", replay) : b;
  const { plan, errors } = compare(definitionsOf(a.file), definitionsOf(b.file));
  if (errors.length) throw new Error(`${name}: not to be released: ${JSON.stringify(errors)}`);
  let bad = 0;
  let same = 0;
  for (let i = 0; i < runs && bad < 3; i++) {
    const event = events();
    const before = Array.from({ length: 5 + rnd(25) }, () => event(true));
    const after = Array.from({ length: rnd(12) }, () => event(false));
    const was = run(a.module, before);
    if (was.err) throw new Error(`${name}: ${was.err}`);
    const u = run(b.module, [command("upgrade", JSON.stringify(plan), "\0", was.state)]);
    if (!u.state) {
      console.log(`${name}: run ${i}: ${u.err}${before.join("\n")}`);
      bad++;
      continue;
    }
    for (const lines of [[], after]) {
      const got = values(run(b.module, [command("restore", u.state), ...lines, "\0changes"]));
      const want = values(run(c.module, [...before, ...lines, "\0changes"]));
      for (const [v, w] of want) {
        if (v.endsWith("_error") || sorted(got.get(v)) === sorted(w)) {
          same++;
          continue;
        }
        bad++;
        console.log(`${name}: run ${i}, ${lines.length ? "later" : "at once"}: ${v} is\n${sorted(got.get(v))}\nnot\n${sorted(w)}\nafter\n${[...before, "--", ...lines].join("\n")}`);
      }
    }
  }
  console.log(`upgrade_state: ${name}: ${bad ? `${bad} DIFFER` : `${same} values the same as after a replay`}`);
  return bad === 0;
}

const [which, runs = "20", from = "1"] = process.argv.slice(2);
let ok = true;
if (!which || which === "cases") {
  const good = CASES.map(tryCase).filter((x) => x).length;
  console.log(`upgrade_state: cases: ${good} of ${CASES.length} ok`);
  ok = good === CASES.length;
}
for (const name of which === "cases" ? [] : which ? [which] : Object.keys(PAIRS)) {
  seed = Number(from);
  ok = tryPair(name, Number(runs)) && ok;
}
console.log(ok ? "upgrade_state: ok" : "upgrade_state: MISMATCH");
process.exit(ok ? 0 : 1);
