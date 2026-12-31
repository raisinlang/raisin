// Test of a server that runs its program once for each group of keys
// (--independent-by; EXTENSIONS.md, "Groups"; host/zig/groups.zig):
//
//   node tests/groups.mjs
//
// The exchange (examples/exchange) is given the same orders and cancels, for
// many symbols, whole and split by symbol: each symbol's reports must be the
// same, but for the numbers that count over all of them, and no two orders
// have one number. Then the split one is stopped, and killed, under load:
// every order that was answered is there when it starts again.
//
// And a small shop, for the pages: a split server's show what a whole one's do,
// or are refused; and --independent-by=check, which finds what splitting would change.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Server, enter, symbols, trade, raisin, serve } from "./groups/exchange.mjs";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const dir = "out/groups";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const base = Number(process.env.GROUPS_PORT ?? 18740);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const bad = (text) => {
  if (!failed) console.log(`groups: FAIL: ${text}`);
  failed = true;
};
const same = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) bad(`${what}: got ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};

const whole = new Server(dir, "whole", base);
const split = new Server(dir, "split", base + 2, "--independent-by=symbol", "--groups=3");
if (!(await whole.start()) || !(await split.start())) {
  console.log(`groups: a server didn't start: ${readFileSync(split.log, "utf8").slice(-1000)}`);
  process.exit(1);
}
const [a, b] = await Promise.all([trade(whole, { bad, same }), trade(split, { bad, same })]);
const unnumbered = ({ code, text }) => [code, text.replace(/id \d+/g, "id")];
for (const [k, answer] of a.answers.entries()) same(`the answer to request ${k}`, unnumbered(b.answers[k]), unnumbered(answer));
for (const [k, reports] of a.bySymbol.entries()) same("a symbol's reports", b.bySymbol[k], reports);
same("symbols", b.bySymbol.length, a.bySymbol.length);
same("each symbol's book", b.books, a.books);
if (a.count < 100 || !a.answers.some((x) => x.code !== 0)) bad(`too few reports, or none refused: ${a.count}`);
const used = [1, 2, 3].map((k) => readFileSync(`${split.journal}.group${k}`, "utf8").split("Enter_request").length - 1);
if (used.some((n) => n === 0)) bad(`a group has no orders: ${used}`);
// what has no symbol
const page = await fetch(`${split.web}/`);
same("a page that names no symbol", [page.status, (await page.text()).trim()], [400, "book can be asked for one symbol only, since this server is split by it: its symbol is empty"]);
await whole.stop("SIGTERM");

// orders until the server is gone: those that were taken
async function load(prefix) {
  const taken = [];
  await Promise.all([...Array(8).keys()].map(async (w) => {
    for (let k = 0; ; k++) {
      const symbol = symbols[(w + k) % symbols.length];
      const { code } = await split.send(enter("CY", `${prefix}-${w}-${k}`, symbol, 1, 1, 1));
      if (code !== 0) return;
      taken.push(symbol);
    }
  }));
  return taken;
}
let all = [];
const there = async (what) => {
  for (const [i, symbol] of symbols.entries()) {
    const n = (await split.book(symbol)).length - b.books[i].length;
    const want = all.filter((s) => s === symbol).length;
    // (one for each client may have been taken, and its answer lost)
    if (n < want || n > want + 16) bad(`${what}: ${n} orders for ${symbol}, not ${want}`);
  }
};
let under = load("s");
await sleep(700);
same("the exit status", await split.stop("SIGTERM"), 0);
same("the streams' ends", (await Promise.all(b.streams)).map((e) => e.code), [14, 14]);
all = await under;
await split.start();
await there("after a stop");
under = load("k");
await sleep(700);
await split.stop("SIGKILL");
all = all.concat(await under);
// (its groups end by themselves, and let go of their journals)
if (!(await split.start())) bad("it doesn't start after a kill");
await there("after a kill");
if (all.length < 50) bad(`too few orders: ${all.length}`);
// a group that ends ends the server, which would lack its symbols
const children = readdirSync("/proc").filter((p) => /^\d+$/.test(p)).filter((p) => {
  try {
    const [, parent] = readFileSync(`/proc/${p}/stat`, "utf8").match(/^\d+ \(.*\) \S+ (\d+)/);
    return Number(parent) === split.proc.pid && readFileSync(`/proc/${p}/cmdline`, "utf8").includes("--%group=");
  } catch {
    return false;
  }
});
same("groups", children.length, 3);
process.kill(Number(children[1]), "SIGKILL");
same("the exit status without a group", await split.ended, 1);
// a journal's events stay in the groups that they are in
same("starting with another number of groups", await new Server(dir, "split", base + 2, "--independent-by=symbol", "--groups=4").start(), false);
same("starting whole", await new Server(dir, "split", base + 2).start(), false);
same("splitting a journal that is whole", await new Server(dir, "whole", base, "--independent-by=symbol", "--groups=3").start(), false);

// ---- pages over the groups
mkdirSync(`${dir}/shop`);
writeFileSync(`${dir}/shop/shop.ray`, `take an order on held id

give count : len(order)

give a position:
    id symbol: order.symbol
    qty: (position.qty ?? 0) + order.qty

give def of(symbol = ""):
    return:
        orders: [o for o in order if o.symbol == symbol]
`);
const form = `<form method="post" action="/order"><input name="symbol" required><input name="qty" type="number" required></form>`;
writeFileSync(`${dir}/shop/index.html`, `<p $for="position">$position.symbol $position.qty</p><i $for="order">$order.symbol $order.qty</i>${form}`);
writeFileSync(`${dir}/shop/one.html`, `<i $for="of(query.symbol).orders">$of.orders.symbol $of.orders.qty</i>`);
writeFileSync(`${dir}/shop/count.html`, `<p>$count</p>`);
writeFileSync(`${dir}/shop/note.css`, `p { color: red }`);
class Shop extends Server {
  constructor(name, at, ...args) {
    super(dir, name, at);
    this.args = [`--addr=localhost:${at}`, `--journal=${this.journal}`, ...args, `${dir}/shop/shop.ray`];
  }
  async get(path) {
    const r = await fetch(this.web + path);
    return [r.status, await r.text()];
  }
  async order(symbol, qty, json) {
    const r = json
      ? await fetch(`${this.web}/api/order`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ symbol, qty }) })
      : await fetch(`${this.web}/order`, { method: "POST", redirect: "manual", body: new URLSearchParams({ symbol, qty }) });
    if (r.status !== (json ? 200 : 303)) bad(`${this.name}: an order: ${r.status} ${await r.text()}`);
  }
}
const one = new Shop("one", base + 4);
const three = new Shop("three", base + 6, "--independent-by=symbol", "--groups=3", "--readers=2");
if (!(await one.start()) || !(await three.start())) bad(`the shop doesn't start: ${readFileSync(three.log, "utf8").slice(-1000)}`);
else {
  for (const s of [one, three]) for (let k = 0; k < 40; k++) await s.order(symbols[(k * k) % 11], k + 1, k % 3 === 0);
  // (rows of the groups come in another order, and with other ids)
  const rows = ([status, text]) => [status, (text.match(/<([pi])>.*?<\/\1>/g) ?? []).sort()];
  same("the page over all symbols", rows(await three.get("/")), rows(await one.get("/")));
  same("its rows", rows(await three.get("/"))[1].length > 40, true);
  const plain = ([status, text]) => [status, JSON.parse(text).map(({ id, time, ...m }) => JSON.stringify(m)).sort()];
  for (const name of ["order", "position"]) same(`/api/${name}`, plain(await three.get(`/api/${name}`)), plain(await one.get(`/api/${name}`)));
  const ids = JSON.parse((await three.get("/api/order"))[1]).map((o) => o.id);
  same("the orders' ids, in order", ids, [...new Set(ids)].sort((a, b) => a - b));
  for (const symbol of [...symbols, "none"]) {
    const q = `?symbol=${encodeURIComponent(symbol)}`;
    same(`a component on a page, for ${symbol}`, await three.get(`/one${q}`), await one.get(`/one${q}`));
    same(`the page over all symbols, with ${q}`, rows(await three.get(`/${q}`)), rows(await one.get("/")));
  }
  same("a file", await three.get("/note.css"), await one.get("/note.css"));
  const refused = "count has no one value, since this server is split by symbol: a page can show relations, and ask components for one symbol";
  same("a page with a lone variable", await three.get("/count"), [400, `${refused}\n`]);
  same("/api of a lone variable", await three.get("/api/count"), [400, `${JSON.stringify({ error: refused })}\n`]);
  same("the admin's page without a symbol", (await three.get("/admin"))[0], 400);
  same("the admin's page of a group", (await three.get("/admin?symbol=ACME"))[0], 200);
  same("what groups are asked, from outside", (await three.get("/%25group/config"))[0], 404);
  // what was answered is on every page asked for afterwards
  await Promise.all([...Array(6).keys()].map(async (w) => {
    for (let k = 0; k < 25; k++) {
      const qty = 1000 + w * 100 + k;
      const symbol = symbols[(w + k) % 11];
      await three.order(symbol, qty);
      const [, page] = await three.get("/");
      if (!page.includes(`<i>${symbol.replace("&", "&amp;")} ${qty}</i>`)) bad(`an order that was answered isn't on the page: ${symbol} ${qty}`);
      // (a group's orders and their total are of one moment)
      const total = {};
      for (const [, s, n] of page.matchAll(/<i>(.*?) (\d+)<\/i>/g)) total[s] = (total[s] ?? 0) + Number(n);
      for (const [, s, n] of page.matchAll(/<p>(.*?) (\d+)<\/p>/g)) if (total[s] !== Number(n)) bad(`the page has a total of ${n} for ${s}, whose orders add up to ${total[s]}`);
    }
  }));
  await one.stop("SIGTERM");
  same("the shop's exit status", await three.stop("SIGTERM"), 0);
}

// ---- a group for each core (with less memory, fewer)
const cores = new Shop("cores", base + 8, "--independent-by=symbol");
if (!(await cores.start())) bad(`split without --groups: ${readFileSync(cores.log, "utf8").slice(-1000)}`);
const { groups } = JSON.parse(readFileSync(`${cores.journal}.groups`, "utf8"));
if (groups < 1 || groups > availableParallelism()) bad(`${groups} groups on ${availableParallelism()} cores`);
await cores.stop("SIGTERM");

// ---- --independent-by=check
const check = (journal, ...args) => {
  const { status, stdout, stderr } = spawnSync(raisin, [...serve, "--independent-by=check:symbol", "--groups=3", `--journal=${dir}/${journal}`, ...args], { encoding: "utf8" });
  return [status, stdout + stderr];
};
const [exchangeSame, exchangeSaid] = check("whole.journal", "--descriptor_set=examples/exchange/fix.binpb", "examples/exchange/exchange.ray");
if (exchangeSame !== 0 || !/^152 events with 11 values of symbol, in 3 of 3 groups/.test(exchangeSaid) || exchangeSaid.includes("DIFFERENT") || !exchangeSaid.includes("no page can show it: ") || !exchangeSaid.includes("\n- Reports_response.exec_id: ")) bad(`the exchange's check: ${exchangeSame} ${exchangeSaid}`);
// (a program that adds up over all symbols, which its groups can't)
writeFileSync(`${dir}/shop/shop.ray`, `take an order on held id

a sale:
    id order_id: order.id
    symbol: order.symbol
    before: sum([o.qty for o in order if o.id < sale.order_id])

a big_order on from(order) and len(order) > 5:
    id order_id: order.id
`);
const [shopSame, shopSaid] = check("one.journal", `${dir}/shop/shop.ray`);
if (shopSame !== 1 || !/DIFFERENT:\n(- .*\n)*- sale.before: \d+ of 40; the first, event \d+: \d+ whole, \d+ split\n/.test(shopSaid) || !/\n- the rows of big_order: /.test(shopSaid)) bad(`the other shop's check: ${shopSame} ${shopSaid}`);
if (!failed) console.log(`groups: ok (${a.count} reports, ${used.join(", ")} orders in the groups; ${all.length} more under load)`);
process.exit(failed ? 1 : 0);
