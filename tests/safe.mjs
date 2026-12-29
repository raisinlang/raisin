// safe.mjs — `--mode=safe` (release/safe.ray): which changes to a program are
// safe and which can't be told, and that the ones called safe are: both
// programs run on the same random events, with nothing new in them, and
// every variable of the old one has the same value after each event in the
// new one, but for its new fields. node tests/safe.mjs [orders|slots|exchange]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { definitionsOf, formOptions } from "../host/check.mjs";
import { unsafe } from "../host/compare.mjs";
import { compileStar } from "../host/wasmcache.mjs";
import { loadModule, runModule } from "../host/wasmhost.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const dir = `${repo}out/safe/`;
mkdirSync(dir, { recursive: true });

let seed = 7;
const rnd = (n) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return Math.floor(seed / 65536) % n;
};

// ---- the programs, and changes to each: [what is replaced, by what]

const ORDERS = `def fee(o):
    if o.qty > 5:
        return o.qty * 2
    return 1

def clean(e):
    if e.qty < 0:
        fail("negative")
    return e

def view(least = 0):
    return:
        big: [o for o in order if o.qty >= int(least)]

take a cancel
take a note
take a place

RATE = 3

an order on new(place) or matching(cancel) or matching(note):
    id order_id: order.order_id ?? place.order_id
    who: order.who ?? clean(place).who
    qty: order.qty ?? place.qty
    canceled: cancel is not None or (order.canceled ?? False)
    text: note.text ?? order.text ?? ""
    left: 0 if order.canceled else order.qty
    fee: fee(order)
    touched: (order.touched ?? 0) + 1

a customer from(order):
    id who: order.who
    n: customer.n + 1
    total: customer.total + order.left

last on from(note): note.text
notes on from(note): (notes ?? 0) + 1
seen on from(order): (seen ?? 0) + 1
seenc on from(customer): (seenc ?? 0) + 1
opens: sorted([o for o in order if o.left > 0], key = lambda o: (-o.qty, o.order_id))
top: opens[0].qty if len(opens) > 0 else 0
sum_: sum([o.fee for o in order]) * RATE

a log from(place):
    id place_id: place.id
    text: "placed %d" % place.qty

an entry from(order):
    id order_id: order.order_id
    line: "%s %d" % (order.who, order.left)
`;

const ORDERS_EDITS = {
  safe: {
    chan: [["    fee: fee(order)\n", "    fee: fee(order)\n    channel: order.channel ?? place.channel ?? \"web\"\n"]],
    chanUse: [["    fee: fee(order)\n", "    fee: 0 if (order.channel ?? \"\") == \"app\" else fee(order)\n    channel: order.channel ?? place.channel ?? \"web\"\n"]],
    feeArg: [["def fee(o):\n", "def fee(o, chan = \"web\"):\n    if chan == \"app\":\n        return 0\n"], ["fee(order)", "fee(order, place.chan ?? \"web\")"]],
    feeLocal: [["    return 1\n", "    base = 1\n    return base\n"]],
    extra: [["order.left\n\nlast", "order.left + (place.tip ?? 0)\n\nlast"]],
    tip: [["place.qty\n    canceled", "(place.qty + (place.more ?? 0))\n    canceled"]],
    dbl: [["    touched: (", "    dbl: order.qty * 2\n    touched: ("]],
    divq: [["    touched: (", "    dbl: ([10][order.qty]) ?? 0\n    touched: ("]],
    entry2: [["    line: \"%s", "    also: notes ?? 0\n    line: \"%s"]],
    cust3: [["    n: customer.n + 1", "    n: customer.n + 1\n    vip: customer.vip ?? place.vip ?? False"], ["customer.total + order.left", "customer.total + (order.left * 2 if (customer.vip ?? False) else order.left)"]],
    newrel: [["RATE = 3\n", "RATE = 3\n\na sale from(place):\n    id place_id: place.id\n    q: place.qty\n"]],
    newview: [["last on from", "a spot from(order):\n    id text: order.text\n    q: (spot.q ?? 0) + order.qty\n\nlast on from"]],
    newin: [["RATE = 3\n", "RATE = 3\n\ntake a boost\nboosts on from(boost): (boosts ?? 0) + boost.n\n"], ["order.left\n\nlast", "order.left + (boosts ?? 0)\n\nlast"]],
    sortk: [["key = lambda o: (-o.qty, o.order_id)", "key = lambda x: (-x.qty, x.order_id)"]],
    sorth: [["if o.left > 0]", "if o.left > 0 and not o.hidden]"], ["    touched: (", "    hidden: order.hidden ?? place.hidden ?? False\n    touched: ("]],
    filt: [["seen on from(order):", "seen on from(order) and not order.hid:"], ["    touched: (", "    hid: order.hid ?? place.hid ?? False\n    touched: ("]],
    cleanNew2: [["    if e.qty < 0:", "    if e.qty < 0 and e.back is None:"]],
    del: [["    touched: (", "    del: order.gone\n    gone: order.gone ?? place.gone ?? False\n    touched: ("]],
    viewx: [["        big: [", "        n: len(order)\n        big: ["]],
    loop: [["    if o.qty > 5:\n        return o.qty * 2\n    return 1", "    q = o.qty\n    if q > 5:\n        return q * 2\n    return 1"]],
    noteId: [["    text: note.text ?? order.text", "    noted: note.id ?? 0\n    text: note.text ?? order.text"]],
    noteId2: [["    text: note.text ?? order.text", "    noted: (note.id ?? order.noted) ?? 0\n    text: note.text ?? order.text"]],
  },
  not: {
    chanTrap: [["    fee: fee(order)\n", "    fee: 0 if (order.channel ?? \"\") == \"web\" else fee(order)\n    channel: order.channel ?? place.channel ?? \"web\"\n"]],
    feeTrap: [["o.qty > 5", "o.qty >= 5"]],
    tipTrap: [["place.qty\n    canceled", "(place.qty + (place.more ?? 1))\n    canceled"]],
    dep: [["note.text ?? order.text ?? \"\"", "(note.text ?? order.text ?? \"\") if (place.mark ?? \"\") == \"\" else \"m\""]],
    depTrap: [["text: note.text ??", "text: (note.text if cancel is None or (place.mark ?? \"\") == \"\" else note.text) ??"]],
    whoTrap: [["who: order.who ?? clean(place).who", "who: (place.who ?? order.who ?? \"\") if cancel is None or (place.mark ?? \"\") == \"\" else order.who ?? \"\""]],
    count: [["    touched: (", "    hits: (order.hits ?? 0) + 1\n    touched: ("]],
    cust2: [["    n: customer.n + 1", "    n: customer.n + 1\n    most: max(customer.most ?? 0, order.qty)"]],
    newrelTrap: [["RATE = 3\n", "RATE = 3\n\na sale from(place):\n    id w: place.who\n    q: place.qty\n"]],
    newrelTrap2: [["RATE = 3\n", "RATE = 3\n\na sale on new(place):\n    id who: place.who\n    q: place.qty\n"]],
    newlone: [["last on from", "worst: min([o.qty for o in order])\nlast on from"]],
    newlone2: [["last on from", "worst: min([o.qty for o in order]) if len(order) > 0 else 0\nlast on from"]],
    newinTrap: [["RATE = 3\n", "RATE = 3\n\ntake a boost\nboosts: (boost.n ?? 0) + 1\n"], ["order.left\n\nlast", "order.left + (boosts ?? 0)\n\nlast"]],
    rate: [["RATE = 3", "RATE = 4 - 1"]],
    rate4: [["RATE = 3", "RATE = 4"]],
    sorthTrap: [["if o.left > 0]", "if o.left > 0 and not o.hidden]"], ["    touched: (", "    hidden: order.hidden ?? place.hidden ?? (order.qty == 3)\n    touched: ("]],
    filtTrap: [["seen on from(order):", "seen on from(order) and order.qty > 0:"]],
    cleanNew: [["        fail(\"negative\")\n", "        fail(\"negative\")\n    if e.mode == \"x\":\n        fail(\"x\")\n"]],
    req: [["who: order.who ?? clean(place).who\n", "who: order.who ?? (clean(place).who + (\"!\" if place.loud else \"\"))\n"]],
    delTrap: [["    touched: (", "    del: order.canceled and order.qty == 1\n    touched: ("]],
    keep: [["take a note\n", "take a note on held id\n"]],
    viewTrap: [["o.qty >= int(least)]", "o.qty > int(least)]"]],
    whole: [["top: opens[0].qty if", "top: opens[0].qty + len(str(opens[0])) * 0 if"]],
    cur: [["    n: customer.n + 1", "    n: customer.n + 1\n    lastt: order.touched"]],
  },
};

const SLOTS = `def kind_of(e):
    return .BIG(e.qty) if e.qty > 4 else .SMALL

def label(k):
    match k:
        case .BIG(n):
            return ("big %d" % n) ?? None
        case .SMALL:
            return "small"

def split(e, rows):
    out = []
    left = e.qty
    for r in rows:
        take = min(left, r.free)
        if take > 0:
            out.append(struct(slot_id = r.slot_id, n = take))
            left -= take
    return out

def best(rows):
    top = 0
    for r in rows:
        if r.free > top:
            top = r.free
    return top

take an open
take a place

take for t in split(place, previous(free_slots)): t

a slot on new(open) or matching(take):
    id slot_id: slot.slot_id ?? open.slot_id
    size: slot.size ?? open.size
    used: (slot.used ?? 0) + (take.n ?? 0)
    free: slot.size - slot.used
    takes: (slot.takes ?? 0) + (0 if take is None else 1)

free_slots: sorted([s for s in slot if s.free > 0], key = lambda s: s.slot_id)
last: struct(q = place.qty, who = place.who)
asks_ on from(place): (asks_ ?? 0) + last.q

a job from(place):
    id place_id: place.id
    k: kind_of(place)
    text: label(job.k)
    who: last.who ?? ""

bigs: len([j for j in job if j.text != "small"])
most: best(free_slots)
moved on from(slot): (moved ?? 0) + slot.free - (previous(slot).free ?? 0)
`;

const SLOTS_EDITS = {
  safe: {
    prio2: [["take = min(left, r.free)", "take = min(left, r.free if not r.held else 0)"], ["    takes: (", "    held: slot.held ?? open.held ?? False\n    takes: ("]],
    lim: [["def best(rows):\n    top = 0", "def best(rows, low = 0):\n    top = low"]],
    cap: [["    top = 0\n    for r in rows:\n", "    top = 0\n    for r in rows:\n        if r.shut:\n            continue\n"], ["    takes: (", "    shut: slot.shut ?? open.shut ?? False\n    takes: ("]],
    brk: [["    top = 0\n    for r in rows:\n", "    top = 0\n    for r in rows:\n        if r.stop:\n            break\n"], ["    takes: (", "    stop: slot.stop ?? open.stop ?? False\n    takes: ("]],
    huge2: [["def kind_of(e):\n    return .BIG(e.qty) if e.qty > 4 else .SMALL", "def kind_of(e, vip = False):\n    if vip:\n        return .VIP(e.qty)\n    return .BIG(e.qty) if e.qty > 4 else .SMALL"], ["        case .SMALL:", "        case .VIP(n):\n            return \"vip\"\n        case .SMALL:"], ["kind_of(place)", "kind_of(place, vip = place.vip ?? False)"]],
    lastf: [["who = place.who)", "who = place.who, tag = place.tag ?? \"\")"]],
    lastT: [["take a place\n", "take a close\ntake a place\n"], ["who = place.who)", "who = place.who, tag = close.tag ?? \"\")"]],
    lastU: [["q = place.qty,", "q = place.qty + (place.add ?? 0),"]],
    app2: [["            left -= take\n", "            left -= take\n    if also > 0:\n        out.append(struct(slot_id = 1, n = 1))\n"], ["def split(e, rows):", "def split(e, rows, also = 0):"], ["split(place, previous(free_slots))", "split(place, previous(free_slots), also = place.also ?? 0)"]],
    close: [["take a place\n", "take a close\ntake a place\n"], ["or matching(take):", "or matching(take) or matching(close):"], ["(take.n ?? 0)\n", "(take.n ?? 0) + (close.n ?? 0)\n"]],
    closeT: [["take a place\n", "take a close\ntake a place\n"], ["or matching(take):", "or matching(take) or matching(close):"], ["(0 if take is None else 1)", "(0 if take is None and close is None else 1)"]],
    rel: [["last: struct", "a row for s in free_slots:\n    id slot_id: s.slot_id\n    f: s.free\n\nlast: struct"]],
  },
  not: {
    prio: [["take = min(left, r.free)", "take = min(left, r.free) if not e.lazy else 0"]],
    prio3: [["take = min(left, r.free)", "take = min(left, r.free if not r.held else 0)"], ["    takes: (", "    held: slot.held ?? open.held ?? (slot.size == 3)\n    takes: ("]],
    lim1: [["def best(rows):\n    top = 0", "def best(rows, low = 1):\n    top = low"]],
    brkT: [["    top = 0\n    for r in rows:\n", "    top = 0\n    n = 0\n    for r in rows:\n        n += 1\n        if n > r.many:\n            break\n"], ["    takes: (", "    many: slot.many ?? open.many ?? 2\n    takes: ("]],
    huge: [["    return .BIG(e.qty) if e.qty > 4 else .SMALL", "    if e.vip:\n        return .VIP(e.qty)\n    return .BIG(e.qty) if e.qty > 4 else .SMALL"], ["        case .SMALL:", "        case .VIP(n):\n            return \"vip\"\n        case .SMALL:"], ["kind_of(place)", "kind_of(struct(qty = place.qty, vip = place.vip ?? False))"]],
    huge3: [["def kind_of(e):\n    return .BIG(e.qty) if e.qty > 4 else .SMALL", "def kind_of(e, vip = False):\n    if vip or e.qty == 3:\n        return .VIP(e.qty)\n    return .BIG(e.qty) if e.qty > 4 else .SMALL"], ["        case .SMALL:", "        case .VIP(n):\n            return \"vip\"\n        case .SMALL:"], ["kind_of(place)", "kind_of(place, vip = place.vip ?? False)"]],
    app: [["            left -= take\n", "            left -= take\n    if e.also is not None:\n        out.append(struct(slot_id = 1, n = 1))\n"], ["split(place,", "split(struct(qty = place.qty, also = place.also ?? None),"]],
    app3: [["            left -= take\n", "            left -= take\n    if len(out) == 0 and also > 0 or left > 5:\n        out.append(struct(slot_id = 1, n = 1))\n"], ["def split(e, rows):", "def split(e, rows, also = 0):"], ["split(place, previous(free_slots))", "split(place, previous(free_slots), also = place.also ?? 0)"]],
    closeU: [["take a place\n", "take a close\ntake a place\n"], ["or matching(take):", "or matching(take) or matching(close):"], ["(0 if take is None else 1)", "(1 if close is None else 0)"]],
    prev: [["(previous(slot).free ?? 0)", "(previous(slot).free ?? slot.zero)"], ["    takes: (", "    zero: slot.zero ?? open.zero ?? 0\n    takes: ("]],
    prevT: [["(previous(slot).free ?? 0)", "(previous(slot).zero ?? 0)"], ["    takes: (", "    zero: slot.zero ?? open.zero ?? 0\n    takes: ("]],
    sortT: [["key = lambda s: s.slot_id)", "key = lambda s: (s.rank, s.slot_id))"], ["    takes: (", "    rank: slot.rank ?? open.rank ?? 0\n    takes: ("]],
    mutate: [["def best(rows):\n    top = 0", "def grow(xs):\n    xs.append(1)\n    return xs\n\ndef best(rows):\n    ys = []\n    grow(ys)\n    top = 7 if len(ys) > 0 else 0"]],
    mutate2: [["def best(rows):\n    top = 0", "def best(rows):\n    ys = []\n    for r in rows:\n        ys.append(r)\n    top = 7 if len(ys) > 2 else 0"]],
    mutate3: [["def best(rows):\n    top = 0", "def best(rows):\n    ys = []\n    zs = ys\n    zs.append(1)\n    top = 0\n    for y in ys:\n        top = 2"]],
    closure: [["def best(rows):\n    top = 0", "def best(rows):\n    lim = 0\n    f = lambda: lim\n    lim = 4\n    top = f()"]],
    nested: [["def best(rows):\n    top = 0", "def best(rows):\n    def f(x):\n        return x + 2\n    top = f(0)"]],
    shadow: [["def best(rows):\n    top = 0", "def best(rows):\n    top = len([slot for slot in rows if slot.free > 3])"]],
  },
};
const orderEvents = () => {
  const out = [];
  let id = 0;
  while (out.length < 40) {
    const k = rnd(6);
    const some = rnd(9) + 1;
    if (k < 3) out.push(`place : struct(order_id = ${rnd(12) ? ++id : some}, who = "${"abc"[rnd(3)]}", qty = ${rnd(9) - 1})`);
    else if (k === 3) out.push(`cancel : struct(order_id = ${some})`);
    else out.push(`note : struct(order_id = ${some}, text = "${"xyz"[rnd(3)]}")`);
  }
  return out;
};

const slotEvents = () => {
  const out = [];
  let id = 0;
  while (out.length < 30) out.push(rnd(4) === 0 || id < 2 ? `open : struct(slot_id = ${++id}, size = ${rnd(9) + 1})` : `place : struct(qty = ${rnd(9)}, who = "${"abc"[rnd(3)]}")`);
  return out;
};

// ---- the exchange, with iceberg orders (tests/safe/fix.proto has the new kind of order, two new fields and a new method)

const EXCHANGE = readFileSync(`${repo}examples/exchange/exchange.ray`, "utf8");
const ICEBERG = [
  ["new.ord_type != .ORD_TYPE_LIMIT", "new.ord_type not in [.ORD_TYPE_LIMIT, .ORD_TYPE_ICEBERG]"],
  ["    canceled: cancel is", "    kind: order.kind ?? Enter_request.ord_type\n    display: order.display ?? Enter_request.display_qty\n    shown: 0 if order.kind == .ORD_TYPE_ICEBERG and cancel is not None else min(order.display, order.leaves_qty) if order.kind == .ORD_TYPE_ICEBERG else order.leaves_qty\n    canceled: cancel is"],
  ["            qty = min(left, o.leaves_qty)", "            avail = o.shown if o.kind == .ORD_TYPE_ICEBERG else o.leaves_qty\n            qty = min(left, avail)"],
  ["cum_qty, leaves_qty, ord_status: order.f", "cum_qty, ord_status: order.f\n    leaves_qty: order.shown if order.kind == .ORD_TYPE_ICEBERG else order.leaves_qty"],
];
const AMEND = [
  ["take a Cancel_request\n", "take an Amend_request\ntake a Cancel_request\n"],
  ["or matching(cancel):\n    id id", "or matching(cancel) or matching(amend):\n    id id"],
  ["cancel: struct(id", "amend: struct(id = Amend_request.id, cl_ord_id = Amend_request.orig_cl_ord_id, qty = Amend_request.order_qty)\n\ncancel: struct(id"],
  ["    *f in symbol, order_qty, price: order.f ?? Enter_request.f", "    *f in symbol, price: order.f ?? Enter_request.f\n    order_qty: amend.qty ?? order.order_qty ?? Enter_request.order_qty\n    amended: (order.amended ?? 0) + (1 if amend is not None else 0)"],
  ["give a Cancel_response:", "give an Amend_response:\n    id Amend_request_id: Amend_request.id\n\ngive a Cancel_response:"],
];
const EXCHANGE_EDITS = {
  safe: {
    same: [],
    blank: [["\nbids : ", "\n\nbids : "]],
    iceberg: ICEBERG,
    amend: AMEND,
    both: [...ICEBERG, ...AMEND],
  },
  not: {
    leaves: [["else order.order_qty - order.cum_qty", "else max(0, order.order_qty - order.cum_qty)"]],
    // the kind isn't looked at first, so another part of the program would now do more with it
    any_kind: [...ICEBERG.slice(1), [/    if new.ord_type != .*\n.*\n/, ""]],
    limit_too: [...ICEBERG, ["else min(order.display, order.leaves_qty) if order.kind == .ORD_TYPE_ICEBERG", "else 1 if order.kind == .ORD_TYPE_LIMIT"], ["order.shown if order.kind == .ORD_TYPE_ICEBERG", "order.shown if order.kind != .ORD_TYPE_ICEBERG"]],
    report: [...ICEBERG, ["    target_comp_id: order.client", "    target_comp_id: order.client\n    text: order.kind"]],
  },
};
// (a release that took every kind of order: that .ORD_TYPE_ICEBERG has a name now is a change)
const LAX = EXCHANGE.replace(/    if new.ord_type != .*\n.*\n/, "");
const LAX_EDITS = { safe: {}, not: { iceberg: ICEBERG.slice(1) } };
const exchangeEvents = (fresh) => {
  const out = [`Reports_request : struct(id=1, sender_comp_id="ANN")`, `Reports_request : struct(id=2, sender_comp_id="BOB")`];
  for (let i = 1; i <= 40; i++) {
    if (i > 5 && rnd(6) === 0) {
      const k = 1 + rnd(i - 1);
      out.push(`Cancel_request : struct(id=${i}, sender_comp_id="${["ANN", "BOB"][k % 2]}", cl_ord_id="C${i}", orig_cl_ord_id="O${k}", transact_time="")`);
    } else out.push(`Enter_request : struct(id=${i}, sender_comp_id="${["ANN", "BOB"][i % 2]}", cl_ord_id="O${i}", symbol="S${rnd(2)}", side=.SIDE_${rnd(2) ? "BUY" : "SELL"}, transact_time="", order_qty=${1 + rnd(9)}, ord_type=.ORD_TYPE_${rnd(12) ? "LIMIT" : "UNSPECIFIED"}, price=${8 + rnd(5)}.0${fresh ? `, display_qty=0, note=""` : ""})`);
  }
  return out;
};

// ----

const SENT = new Set(["Reports_response", "Enter_response", "Cancel_response", "Amend_response"]);
const FIX = [`--descriptor_set=${repo}examples/exchange/fix.binpb`];
const FIX2 = [`--descriptor_set=${repo}tests/safe/fix.binpb`];
// (the exchange's pages: what has `give` is checked against them)
const PAGES = { exchange: formOptions(`${repo}examples/exchange`) };
const GROUPS = {
  orders: [[ORDERS, ORDERS_EDITS, orderEvents, [], []]],
  slots: [[SLOTS, SLOTS_EDITS, slotEvents, [], []]],
  exchange: [[EXCHANGE, EXCHANGE_EDITS, exchangeEvents, FIX, FIX2], [LAX, LAX_EDITS, exchangeEvents, FIX, FIX2]],
};

function program(name, source, flags, group) {
  const file = `${dir}${name}.ray`;
  writeFileSync(file, source);
  return { file, flags, defs: definitionsOf(file, [...flags, ...(PAGES[group] ?? [])]) };
}

// The values of all variables after each event, as text.
function run({ file, flags }, events) {
  const queue = events.flatMap((e) => [e, "\0changes"]).map((l) => Buffer.from(l)).reverse();
  let said = "";
  const after = [];
  const module = loadModule(compileStar(file, flags));
  runModule(module, {
    progArgs: [],
    host: (t) => (said += Buffer.from(t).toString()),
    stderr: () => {},
    writeFile: () => {},
    readLine: (before) => {
      if (before !== 0 || queue.length === 0) return null;
      if (said) after.push(said);
      said = "";
      return queue.pop();
    },
  });
  after.push(said);
  return after.map((t) => new Map([...t.matchAll(/^%([\w~]+) = (.*)$/gm)].map((m) => [m[1], m[2]])));
}

let bad = 0;
const which = process.argv[2];
for (const [group, sets] of Object.entries(GROUPS)) {
  if (which && which !== group) continue;
  let told = 0;
  let values = 0;
  for (const [base, edits, events, flags, flags2] of sets) {
    const old = program(`${group}_old`, base, flags, group);
    const names = new Set([...old.defs.defs.keys(), ...old.defs.inputs.keys()]);
    for (const [want, cases] of Object.entries(edits)) for (const [name, changes] of Object.entries(cases)) {
      let source = base;
      for (const [from, to] of changes) {
        if (source.search(typeof from === "string" ? from.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : from) < 0) throw new Error(`${name}: no ${from}`);
        source = source.replace(from, () => to);
      }
      const next = program(`${group}_${name}`, source, flags2, group);
      const why = unsafe(old.defs, next.defs, SENT);
      if ((why.length === 0) !== (want === "safe")) {
        bad++;
        console.log(`safe: ${group}: ${name} is ${why.length ? why.map((w) => w.text).join("\n  ") : "called safe"}`);
      } else told++;
      if (why.length) continue;
      const fields = (p) => new Set(p.defs.defs.flatMap((d) => (d.node.value?.args ?? []).map((a) => a.name)).concat(p.defs.inputs.flatMap((i) => Object.keys(i.type?.rec ?? {}))));
      const had = fields(old);
      const fresh = [...fields(next)].filter((f) => f && !had.has(f)).join("|") || "-";
      const strip = (t) => t.replace(new RegExp(`(?:, )?\\b(?:${fresh}) = (?:"[^"]*"|\\[[^\\]]*\\]|[^,()\\[\\]]*)`, "g"), "").replaceAll("(, ", "(");
      const from = seed;
      const was = run(old, events(false));
      seed = from;
      const is = run(next, events(true));
      let differs = null;
      was.forEach((m, i) => m.forEach((v, n) => {
        if (n.endsWith("_error")) return;
        values++;
        if (names.has(n) && strip(is[i]?.get(n) ?? "") !== strip(v)) differs ??= `${n} after ${i} events is\n${is[i]?.get(n)}\nnot\n${v}`;
      }));
      if (differs) {
        bad++;
        console.log(`safe: ${group}: ${name}, called safe, differs: ${differs}`);
      }
    }
  }
  console.log(`safe: ${group}: ${told} changes told right, ${values} values the same`);
}
console.log(bad ? "safe: MISMATCH" : "safe: ok");
process.exit(bad ? 1 : 0);
