// Test of a server split by two keys (--independent-by=order_id --related-by=symbol;
// EXTENSIONS.md, "Groups", #259): the order management system
// (examples/oms), whole and in 3 groups. An order's events go to one group,
// a price, which only names its symbol, to every group: each group checks
// its orders against the same prices; so does a form that halts a symbol.
// A page shows the orders, prices and halts once. The answers must be those
// of the whole server, and --independent-by=check must find nothing that differs.
// With --spread=1,ACME=2 too, only 2 groups have ACME's prices, and 1 each
// other symbol's.
//
//   node tests/groups_related.mjs
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Server, raisin, serve } from "./groups/exchange.mjs";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const dir = "out/groups_related";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const base = Number(process.env.GROUPS_RELATED_PORT ?? 18980);
let failed = false;
const bad = (text) => {
  console.log(`groups_related: FAIL: ${text}`);
  failed = true;
};
const same = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) bad(`${what}: got ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};

const oms = { program: "examples/oms/oms.ray", descriptor: "examples/oms/oms.binpb", service: "oms.Oms" };
const whole = new Server(dir, "whole", base, oms);
const split = new Server(dir, "split", base + 2, oms, "--independent-by=order_id", "--related-by=symbol", "--groups=3");
// ... and with ACME's data in 2 of the groups, and each other symbol's in 1
const spread = new Server(dir, "spread", base + 4, oms, "--independent-by=order_id", "--related-by=symbol", "--spread=1,ACME=2", "--groups=3");
for (const s of [whole, split, spread]) {
  if (!(await s.start())) {
    console.log(`groups_related: a server didn't start: ${readFileSync(s.log, "utf8").slice(-1000)}`);
    process.exit(1);
  }
}

// messages (oms.proto): fields as [number, value]
const price = (symbol, bid, ask) => ["Price", [[1, symbol], [2, { double: bid }], [3, { double: ask }]]];
const place = (id, symbol, side, qty, limit) => ["Place", [[1, id], [2, symbol], [3, side], [4, qty], [5, { double: limit }], [6, "desk"]]];
const fill = (id, qty, px, symbol) => ["Fill", [[1, id], [2, qty], [3, { double: px }], [4, symbol]]];
const requests = [
  place("A0", "ACME", 1, 10, 10.0), // (no price yet: refused)
  price("ACME", 9.9, 10.1),
  price("BOLT", 20.0, 20.2),
  ...[...Array(12).keys()].map((k) => place(`A${k + 1}`, k % 3 ? "ACME" : "BOLT", 1 + (k % 2), 5 + k, k % 3 ? 10.0 : 20.1)),
  place("A20", "ACME", 1, 10, 11.0), // (too far above the ask)
  price("ACME", 10.9, 11.1),
  place("A21", "ACME", 1, 10, 11.0), // (now in the band)
  ...[1, 2, 4, 21].map((k) => fill(`A${k}`, 3, 10.05, k === 21 || (k - 1) % 3 ? "ACME" : "BOLT")),
  fill("A2", 2, 10.1, "ACME"),
  fill("NONE", 1, 1.0, "ACME"), // (no such order)
];
const answers = async (s) => {
  const out = [];
  for (const r of requests) {
    const got = [];
    const end = await s.send(r, (m) => got.push(m));
    out.push([r[0], end.code, end.text.replace(/id \d+/g, "id"), got]);
  }
  return out;
};
const a = await answers(whole);
const b = await answers(split);
const c = await answers(spread);
for (const [k, answer] of a.entries()) same(`the answer to request ${k} (${requests[k][0]})`, b[k], answer);
for (const [k, answer] of a.entries()) same(`the answer to request ${k} (${requests[k][0]}), with --spread`, c[k], answer);
const nameless = await spread.send(["Fill", [[1, "A2"], [2, 1], [3, { double: 10.0 }]]], () => {});
if (nameless.code !== 3) bad(`with --spread, a fill that names no symbol isn't refused with INVALID_ARGUMENT: ${JSON.stringify(nameless)}`);
if (a.filter((x) => x[1] !== 0).length < 3 || a.filter((x) => x[1] === 0).length < 15) bad(`too few answers, or refusals: ${JSON.stringify(a)}`);

// each group took every price, and some of the orders
const journals = [1, 2, 3].map((k) => readFileSync(`${split.journal}.group${k}`, "utf8"));
same("the prices that each group took", journals.map((j) => j.split("Price_request").length - 1), [3, 3, 3]);
const orders = journals.map((j) => j.split("Place_request").length - 1);
if (orders.some((n) => n === 0)) bad(`a group has no orders: ${orders}`);

// a form that names only the symbol goes to every group too: halting ACME
// refuses its new orders in each
const post = async (s, form) => {
  const res = await fetch(`${s.web}/halt`, { method: "POST", body: new URLSearchParams(form), redirect: "manual" });
  return res.status;
};
const halts = async (s) => {
  const out = [];
  out.push(await post(s, { symbol: "ACME", halted: "true" }));
  for (const r of [place("A22", "ACME", 1, 5, 11.0), place("A23", "BOLT", 1, 5, 20.1)]) {
    const end = await s.send(r, () => {});
    out.push([end.code, end.text.replace(/id \d+/g, "id")]);
  }
  out.push(await post(s, { symbol: "ACME", halted: "false" }));
  const end = await s.send(place("A24", "ACME", 1, 5, 11.0), () => {});
  out.push([end.code, end.text.replace(/id \d+/g, "id")]);
  return out;
};
const ha = await halts(whole);
same("halting ACME, split", await halts(split), ha);
same("halting ACME, with --spread", await halts(spread), ha);
if (!(ha[0] < 400 && ha[1][0] !== 0 && ha[2][0] === 0 && ha[4][0] === 0)) bad(`halting ACME doesn't refuse its orders, and only while it is halted: ${JSON.stringify(ha)}`);
same("the halts that each group took", [1, 2, 3].map((k) => readFileSync(`${split.journal}.group${k}`, "utf8").split("halt : ").length - 1), [2, 2, 2]);

// a page shows each order once, and each price and halt once though every
// group has them
const page = async (s) => {
  const text = await (await fetch(`${s.web}/`)).text();
  return [/<tr><td>A\d+</g, /<tr><td>(ACME|BOLT)<\/td><td>[0-9.]+</g, /<li>ACME: /g].map((re) => text.match(re)?.length ?? 0);
};
const pw = await page(whole);
same("orders, prices and halts on the page", await page(split), pw);
same("orders, prices and halts on the page, with --spread", await page(spread), pw);

// with --spread, ACME's prices and halts are in 2 groups, BOLT's price in 1,
// and each order in one of its symbol's
const spreadJournals = [1, 2, 3].map((k) => readFileSync(`${spread.journal}.group${k}`, "utf8"));
const count = (j, re) => j.match(re)?.length ?? 0;
same("ACME's prices, BOLT's and the halts, in all groups", ["ACME", "BOLT", "halt"].map((x) =>
  spreadJournals.reduce((n, j) => n + count(j, x === "halt" ? /halt : /g : new RegExp(`Price_request : struct\\(symbol = "${x}"`, "g")), 0)), [4, 1, 4]);
same("the groups with ACME's prices", spreadJournals.filter((j) => j.includes('symbol = "ACME", bid')).length, 2);
for (const [k, j] of spreadJournals.entries()) {
  const symbols = new Set([...j.matchAll(/Price_request : struct\(symbol = "(\w+)"/g)].map((m) => m[1]));
  for (const m of j.matchAll(/Place_request : struct\(order_id = "\w+", symbol = "(\w+)"/g)) if (!symbols.has(m[1])) bad(`group ${k + 1} took an order for ${m[1]}, whose prices it hasn't`);
}
same("prices and halts on the whole's page", pw.slice(1), [2, 1]);

// many prices at once: a group is given those that wait together, each is
// answered for itself, and every group has them in the same order
const many = async (s) => await Promise.all([...Array(300).keys()].map(async (k) => {
  const got = [];
  const end = await s.send(k % 10 === 7 ? ["Price", [[1, `M${k}`]]] : price(`M${k % 5}`, k, k + 1), (m) => got.push(m));
  return [end.code, end.text.replace(/id \d+/g, "id"), got];
}));
const manyWhole = await many(whole);
same("the answers to many prices at once", await many(split), manyWhole);
const bids = [1, 2, 3].map((k) => [...readFileSync(`${split.journal}.group${k}`, "utf8").matchAll(/Price_request : struct\(symbol = "(M\d+)"(?:, bid = ([0-9.]+))?/g)].map((m) => m[2] ?? m[1]));
same("how many of them each group took", bids.map((b) => new Set(b).size), Array(3).fill(new Set(bids[0]).size));
if (bids[0].length < 270) bad(`a group's journal has only ${bids[0].length} of the prices sent at once`);
for (const k of [1, 2]) same(`the order in which group ${k + 1} took them`, bids[k], bids[0]);

// ... also if the program refuses some of them
writeFileSync(`${dir}/strict.ray`, readFileSync("examples/oms/oms.ray", "utf8")
  .replace("bid: Price_request.bid\n", "bid: sane(Price_request.bid)\n")
  .replace("def checked(", 'def sane(bid):\n    if (bid ?? 0.0) >= 1000.0:\n        fail("the bid is too high")\n    return bid\n\ndef checked('));
const strict = new Server(dir, "strict", base + 6, { ...oms, program: `${dir}/strict.ray` }, "--templates=examples/oms", "--independent-by=order_id", "--related-by=symbol", "--groups=3");
if (!(await strict.start())) bad(`the strict program didn't start: ${readFileSync(strict.log, "utf8").slice(-1000)}`);
else {
  const got = await Promise.all([...Array(60).keys()].map((k) => strict.send(price(`N${k % 5}`, k % 6 ? k : 1000 + k, 2000), () => {})));
  for (const [k, end] of got.entries()) if (k % 6 ? end.code !== 0 : end.code !== 3 || !end.text.includes("the bid is too high")) bad(`price ${k} of the strict program: ${JSON.stringify(end)}`);
  await strict.stop("SIGTERM");
}

await whole.stop("SIGTERM");
await split.stop("SIGTERM");
await spread.stop("SIGTERM");

// --independent-by=check: the whole server's journal, split so, does the same
const check = spawnSync(raisin, [...serve, "--independent-by=check:order_id", "--related-by=symbol", "--groups=3", `--journal=${whole.journal}`,
  "--descriptor_set=examples/oms/oms.binpb", "examples/oms/oms.ray"], { encoding: "utf8" });
if (check.status !== 0 || !check.stdout.includes("The rest is the same.")) bad(`--independent-by=check: exit status ${check.status}: ${check.stdout}${check.stderr}`);
else if (!/Price_request: 303 without order_id, given to every group/.test(check.stdout) || !/halt: 2 without order_id/.test(check.stdout)) bad(`--independent-by=check doesn't say that the prices went to every group: ${check.stdout}`);

const spreadCheck = spawnSync(raisin, [...serve, "--independent-by=check:order_id", "--related-by=symbol", "--spread=1,ACME=2", "--groups=3", `--journal=${whole.journal}`,
  "--descriptor_set=examples/oms/oms.binpb", "examples/oms/oms.ray"], { encoding: "utf8" });
if (spreadCheck.status !== 0 || !spreadCheck.stdout.includes("The rest is the same.") || !/Price_request: 303 without order_id, given to the groups of its symbol/.test(spreadCheck.stdout)) {
  bad(`--independent-by=check with --spread: exit status ${spreadCheck.status}: ${spreadCheck.stdout}${spreadCheck.stderr}`);
}

if (!failed) console.log(`groups_related: ok (${requests.length} requests, the orders in groups of ${orders.join(", ")}, the prices in each; with --spread, ACME's in 2 groups)`);
process.exit(failed ? 1 : 0);
