// divide_state.mjs — a group's state divided in two ("\0divide":
// compiler/ext/reactive.ray), against groups that had their own events only from
// the start: for programs and random events, each half's variables are those
// that such a group has, also after more events.
// node tests/divide_state.mjs [program] [how many runs] [seed]
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { compileStar } from "../tools/wasmcache.mjs";
import { loadModule, runModule } from "../host/wasmhost.mjs";

const dir = fileURLToPath(new URL("../out/divide_state/", import.meta.url));
mkdirSync(dir, { recursive: true });

let seed = 1;
const rnd = (n) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return Math.floor(seed / 65536) % n;
};
const pick = (xs) => xs[rnd(xs.length)];

// {source, keys, related, events(): a function that gives the next event, as
// {line, key, related}: whose it is; differs: the variables that aren't
// worked out from rows alone, and go on from the whole's}
const PROGRAMS = {
  // rows made by events, rows made of rows (of both halves), values worked out from all
  orders: {
    keys: [["order_id", { cancel: "gone" }]],
    source: `take a cancel
take a fill
take an order_in

an order on new(order_in) or matching(fill) or matching(cancel):
    id order_id: order.order_id ?? order_in.order_id
    *f in sku, qty, price: order.f ?? order_in.f
    cum: (order.cum ?? 0) + (fill.qty ?? 0)
    del: cancel is not None
    leaves: max(order.qty - order.cum, 0)
a trade:
    order_id: fill.order_id
    qty: fill.qty
a total from(order) and order.leaves > 0:
    id sku: order.sku
    qty: (total.qty ?? 0) + order.qty
    n: (total.n ?? 0) + 1
    first: total.first ?? order.order_id
a size from(total):
    id n: total.n
    skus: (size.skus ?? 0) + 1
open: sorted([(o.price, o.order_id) for o in order if o.leaves > 0])
least: open[0][0] if open else 0
twice: least * 2
events on from(fill): (events ?? 0) + 1
`,
    differs: ["events"],
    events: () => {
      const live = [];
      let id = 0;
      return () => {
        const k = rnd(10);
        if (k < 5 || !live.length) {
          live.push(++id);
          return { key: id, line: `order_in : struct(order_id=${id}, sku="${pick("abc")}", qty=${1 + rnd(9)}, price=${1 + rnd(4)})` };
        }
        const x = pick(live);
        if (k < 8) return { key: x, line: `fill : struct(order_id=${x}, qty=${1 + rnd(4)})` };
        live.splice(live.indexOf(x), 1);
        return { key: x, line: `cancel : struct(gone=${x}, order_id=${x})` };
      };
    },
  },
  // inputs that are kept, and corrected; elements of lists; two keys, one named
  items: {
    keys: [["item_id", {}], ["shop", {}]],
    source: `take an item_in on held item_id
take a visit

an item from(item_in):
    id: item_in.item_id
    tags: item_in.tags
    n: item_in.n
    x: item_in.x
    band: item_in.n // 3
    del: item_in.n == 0
a tag for t in item.tags:
    id tag: t
    n: (tag.n ?? 0) + 1
    items: (tag.items ?? []) + [item.id]
a band from(item) and item.n < 8:
    id band: item.band
    x: (band.x ?? 0) + item.x
a guest from(visit):
    id shop: visit.shop
    n: (guest.n ?? 0) + 1
most: max([g.n for g in guest] + [0])
`,
    events: () => () => {
      if (rnd(3) === 0) {
        const s = pick(["ann", "bob", "cy", "7", "é"]);
        return { key: `shop=${s}`, line: `visit : struct(shop="${s}")` };
      }
      const k = 1 + rnd(9);
      return { key: `item_id=${k}`, line: `item_in : struct(item_id=${k}, tags=${pick(['["a"]', '["a", "b"]', '["c", "b"]', "[]"])}, n=${rnd(10)}, x=${rnd(100)})` };
    },
  },
  // time: each half's alarm is its own
  expiring: {
    keys: [["order_id", {}]],
    time: true,
    source: `time : 0
take a place
take a fill

def due(orders, now):
    return [o.order_id for o in orders if o.open and o.expires <= now]

a cancel for d in due([o for o in previous(order)], time):
    id order_id: d
    at: time

an order on new(place) or matching(fill) or matching(cancel):
    id order_id: order.order_id ?? place.order_id
    filled: order.filled + (fill.qty if fill is not None else 0)
    expires: order.expires ?? (time + place.ttl)
    open: cancel is None and order.filled < 10

alarm : min([o.expires for o in order if o.open] or [1000000000])
`,
    events: () => {
      let t = 0;
      let id = 0;
      return () => {
        t += rnd(4);
        const fill = id && rnd(3) === 0;
        const x = fill ? 1 + rnd(id) : ++id;
        return { key: x, time: t, line: !fill ? `time : ${t}; place : struct(order_id=${id}, ttl=${1 + rnd(20)})` : null, x };
      };
    },
  },
  // a related key's rows are in both halves; what an order's event did, or an order's row, isn't
  prices: {
    keys: [["order_id", {}]],
    related: "symbol",
    source: `take a price_in
take an order_in

a price from(price_in):
    id symbol: price_in.symbol
    at: price_in.at
    n: (price.n ?? 0) + 1
an order from(order_in):
    id order_id: order_in.order_id
    symbol: order_in.symbol
    limit: order_in.limit
    seen: price[order_in.symbol].at ?? 0
a watch from(order):
    id order_id: order.order_id
    symbol: order.symbol
a book from(order) or from(price):
    id symbol: order.symbol ?? price.symbol ?? book.symbol
    orders: (book.orders ?? 0) + (1 if order is not None else 0)
    at: price.at ?? book.at ?? 0
highest: max([p.at for p in price] + [0])
waiting: sum([1 for o in order if o.limit > highest])
`,
    only: ["", "ACME"],
    events: () => {
      let id = 0;
      return () => {
        const s = pick(["ACME", "BOLT", "CORE"]);
        if (rnd(3) === 0) return { related: s, line: `price_in : struct(symbol="${s}", at=${rnd(9)})` };
        const x = id && rnd(4) === 0 ? 1 + rnd(id) : ++id;
        const of = ["ACME", "BOLT", "CORE"][x % 3];
        return { key: x, related: of, line: `order_in : struct(order_id=${x}, symbol="${of}", limit=${rnd(9)})` };
      };
    },
  },
};

// What a group can't be divided for: [program, events, why]
const CANT = [
  ["rows that time makes, with nothing that says whose they are", `time : 0
take a place

an order from(place):
    id order_id: place.order_id
a tick:
    at: time
`, [["order_id", {}]], ["time : 1; place : struct(order_id=1)", "time : 5", "time : 10"], /^answer undivided \d+ rows of tick came of no event with order_id/m],
];

function program(name, source) {
  writeFileSync(`${dir}${name}.ray`, source);
  return loadModule(compileStar(`${dir}${name}.ray`));
}

function run(module, lines) {
  const queue = [...lines, "\0changes", "\0dump"].map((l) => Buffer.from(l)).reverse();
  const host = [];
  let err = "";
  const status = runModule(module, {
    progArgs: ["%keys=1/2"],
    host: (t) => host.push(Buffer.from(t)),
    stderr: (t) => (err += t),
    writeFile: () => {},
    readLine: (before) => (before !== 0 || queue.length === 0 ? null : queue.pop()),
  });
  const all = Buffer.concat(host);
  const at = all.indexOf("snapshot ");
  if (status !== 0 || at < 0) throw new Error(`exit status ${status}: ${err}`);
  const said = all.subarray(0, at).toString();
  return { err, said, state: all.subarray(at + 9, all.length - 1), values: new Map([...said.matchAll(/^%([\w~]+) = (.*)$/gm)].map((m) => [m[1], m[2]])) };
}

const restore = (state) => Buffer.concat([Buffer.from("\0restore "), state]);
// (a member that is made again goes to the list's end; and the halves give other keys)
const sorted = (t) => (t?.startsWith("[struct(") ? t.replace(/\bid = \d+, |, id = \d+/g, "").slice(1, -1).split(/, (?=struct\()/).sort().join("\n") : t);
const ids = (t) => [...(t ?? "").matchAll(/\bid = (\d+)/g)].map((m) => Number(m[1]));

// which half an event goes to, as compiler/ext/reactive.ray's _r_half has it; null: both
export function half(spec, key, related) {
  if (key === undefined) return spec.only && related !== spec.only ? 0 : null;
  if (spec.only && related !== spec.only) return 0;
  if (spec.goes.includes(String(key))) return 1;
  if (spec.stays.includes(String(key))) return 0;
  const text = spec.named ? String(key).replace(/^[^=]*=/, "") : String(key);
  let h = 2166136261;
  for (const b of Buffer.from(text)) h = Math.imul(h ^ b, 16777619) >>> 0;
  h = (h ^ Math.imul(spec.new, 0x1e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d) >>> 0;
  h = Math.imul(h ^ (h >>> 12), 0x297a2d39) >>> 0;
  return (h >>> 15) & 1;
}

function tryProgram(name, runs) {
  const { source, keys, related = "", events, differs = [], only = [""] } = PROGRAMS[name];
  const module = program(name, source);
  const owns = `\0owns ${JSON.stringify({ keys, related })}`;
  let bad = 0;
  let same = 0;
  for (let i = 0; i < runs && bad < 3; i++) {
    const next = events();
    const event = () => {
      const e = next();
      return e.line ? e : { ...e, line: `time : ${e.time}; fill : struct(order_id=${e.x}, qty=${1 + rnd(6)})` };
    };
    const known = (es) => es.filter((e, k) => !e.line.includes("; fill") || es.slice(0, k).some((o) => o.key === e.key && o.line.includes("place")));
    const all = known(Array.from({ length: 5 + rnd(40) }, event));
    const cut = Math.floor(all.length * (0.5 + rnd(50) / 100));
    const [before, after] = [all.slice(0, cut), all.slice(cut)];
    const some = before.filter((e) => e.key !== undefined);
    const spec = { new: 2 + rnd(9), only: pick(only), goes: [], stays: [], named: keys.length > 1 ? 1 : 0 };
    if (some.length && rnd(2)) spec.goes.push(String(pick(some).key));
    if (some.length && rnd(2)) spec.stays.push(...[String(pick(some).key)].filter((k) => !spec.goes.includes(k)));
    const whole = run(module, [owns, ...before.map((e) => e.line)]);
    const asked = run(module, [restore(whole.state), `\0divides ${JSON.stringify(spec)}`]);
    const fail = (why) => {
      bad++;
      console.log(`${name}: run ${i}, ${JSON.stringify(spec)}: ${why}\nafter\n${before.map((e) => e.line).join("\n")}`);
    };
    if (!/^answer divides \d+ \d+$/m.test(asked.said)) fail(asked.said.split("\n")[0]);
    if (!asked.state.equals(whole.state)) fail("asking whether it could be divided changed the state");
    const made = [];
    for (const mine of [0, 1]) {
      // (what the other's events did at their time is this one's to know: time goes on for both)
      const of = (es) => es.flatMap((e) => {
        const h = half(spec, e.key, e.related);
        return h === null || h === mine ? [e.line] : e.time !== undefined ? [`time : ${e.time}`] : [];
      });
      const divided = run(module, [restore(whole.state), `\0divide ${JSON.stringify({ ...spec, mine })}`]);
      if (divided.err) fail(divided.err);
      for (const [when, lines] of [["at once", []], ["later", of(after)]]) {
        const got = run(module, [restore(divided.state), ...lines]);
        const want = run(module, [owns, ...of(before), ...lines]);
        for (const [v, w] of want.values) {
          if (v.endsWith("_error") || differs.includes(v) || /_in$|^(visit|fill|cancel|place)$/.test(v) && !source.includes(`${v} on held`)) continue;
          if (sorted(got.values.get(v)) === sorted(w)) same++;
          else fail(`half ${mine}, ${when}: ${v} is\n${sorted(got.values.get(v))}\nnot\n${sorted(w)}\n(then ${lines.join("\n")})`);
        }
        if (when === "later") made.push(got.values);
      }
    }
    // no key that a half gave since is the other's
    for (const [v, a] of made[0]) {
      const was = ids(whole.values.get(v));
      const twice = ids(a).filter((k) => !was.includes(k) && ids(made[1].get(v)).includes(k));
      if (name === "orders" && v === "trade" && twice.length) fail(`both gave ${v} ${twice}`);
    }
  }
  console.log(`divide_state: ${name}: ${bad ? `${bad} DIFFER` : `${same} values are those of a group that had its own events only`}`);
  return bad === 0;
}

const [which, runs = "20", from = "1"] = process.argv.slice(2);
let ok = true;
for (const name of which ? [which] : Object.keys(PROGRAMS)) {
  seed = Number(from);
  ok = tryProgram(name, Number(runs)) && ok;
}
if (!which) {
  for (const [what, source, keys, lines, why] of CANT) {
    const said = run(program("cant", source), [`\0owns ${JSON.stringify({ keys, related: "" })}`, ...lines, `\0divides ${JSON.stringify({ new: 2, only: "", goes: [], stays: [], named: 0 })}`]).said;
    if (!why.test(said)) {
      ok = false;
      console.log(`divide_state: ${what}: it says ${said}`);
    }
  }
}
console.log(ok ? "divide_state: ok" : "divide_state: MISMATCH");
process.exit(ok ? 0 : 1);
