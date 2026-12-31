// Test of upgrading, and rolling back, a server whose program runs once for each group of keys,
// and all servers of a cluster (EXTENSIONS.md, "Upgrading a server";
// release/together.ray, host/zig/groups.zig):
//
//   node tests/groups_upgrade.mjs
//
// A small shop charges a fee for each order: 1 for each piece, in the next
// version 2, then 3. One server has it in three groups; and then three servers,
// that each have files of their own, while clients place orders. One upgrade
// has all groups go over: fees that were charged stay, totals are worked out from
// them, and each server shows the new version's page. What can't take the place
// of the release changes no group; a server that is killed meanwhile
// follows, or its groups go over when asked again; and one that joins with
// the first version's files runs what the others do. A rollback brings all of
// them back.
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Server, symbols, built, native, raisin, serve as own } from "./groups/exchange.mjs";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const dir = "out/groups_upgrade";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const base = Number(process.env.GROUPS_UPGRADE_PORT ?? 18800);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const bad = (text) => {
  if (!failed || process.env.GROUPS_UPGRADE_STEPS) console.log(`upgrading groups: FAIL: ${text}`);
  failed = true;
};
const same = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) bad(`${what}: got ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};
const began = Date.now();
const step = (text) => process.env.GROUPS_UPGRADE_STEPS && console.log(`${((Date.now() - began) / 1000).toFixed(1)} s: ${text}`);

// version v's files, in the server's directory
function put(at, v, { fee = `order.qty * ${v}` } = {}) {
  mkdirSync(`${at}`, { recursive: true });
  writeFileSync(`${at}/shop.ray`, `take an order

give a charge:
    id order_id: order.id
    symbol: order.symbol
    qty: ${v < 3 ? 'order.qty if order.qty < 100000 else fail("too many")' : "order.qty"}
    fee: ${fee}

give a total:
    id symbol: charge.symbol
    fees: sum([c.fee for c in charge if c.symbol == total.symbol])
`);
  writeFileSync(`${at}/index.html`, `<h1>version ${v}</h1><i $for="charge">$charge.symbol $charge.qty $charge.fee</i><p $for="total">$total.symbol $total.fees</p>
<form method="post" action="/order"><input name="symbol" required><input name="qty" type="number" required></form>`);
  built(`${at}/shop.ray`);
  return `${at}/shop.ray`;
}

class Shop extends Server {
  constructor(name, at, ...args) {
    super(dir, name, at);
    this.files = `${dir}/${name}`;
    this.args = [`--addr=localhost:${at}`, `--journal=${this.journal}`, ...args, put(this.files, 1)];
  }
  // {version, rows: [symbol, qty, fee], totals: {symbol: fees}}, or null
  async page() {
    try {
      const r = await fetch(`${this.web}/`);
      const text = await r.text();
      this.said = text.slice(0, 300);
      if (r.status !== 200) return null;
      return {
        version: Number(text.match(/version (\d+)/)[1]),
        rows: [...text.matchAll(/<i>(.*?) (\d+) (\d+)<\/i>/g)].map(([, s, q, f]) => [s, Number(q), Number(f)]),
        totals: Object.fromEntries([...text.matchAll(/<p>(.*?) (\d+)<\/p>/g)].map(([, s, n]) => [s, Number(n)])),
      };
    } catch {
      return null;
    }
  }
  async order(symbol, qty) {
    try {
      return (await fetch(`${this.web}/order`, { method: "POST", redirect: "manual", body: new URLSearchParams({ symbol, qty }) })).status === 303;
    } catch {
      return false;
    }
  }
  // `raisin serve --rollback` beside it, as below
  rollback(how = "") {
    return new Promise((done) => execFile(raisin, [...own, `--journal=${this.journal}`, `--rollback${how}`], (err, out, said) => done({ code: err?.code ?? 0, text: out + said })));
  }
  // `raisin serve --upgrade` beside it: {code, text}
  upgrade(program, ...args) {
    return new Promise((done) => execFile(raisin, [...own, `--journal=${this.journal}`, ...(args.length > 0 ? args : ["--upgrade"]), program], (err, out, said) => done({ code: err?.code ?? 0, text: out + said })));
  }
}
const until = async (what, test, ms = 40000, about = () => "") => {
  for (const end = Date.now() + ms; !(await test()); await sleep(200)) if (Date.now() > end) {
    bad(`${what}: not after ${ms / 1000} s ${about()}`);
    process.exit(1);
  }
};

// every order has a qty of its own; charged: qty -> its fee, once a page had it
let qty = 0;
let refused = 0;
const taken = new Set();
async function orders(servers, n) {
  for (let k = 0; k < n; k++) {
    const q = ++qty;
    if (await servers[k % servers.length].order(symbols[(k * k) % symbols.length], q)) taken.add(q);
    else refused++;
  }
}
const charged = new Map();
// the server's page is version v's, has every order that was taken, once, and
// no fee is another than it was
async function right(what, server, v) {
  let page = null;
  await until(`${what}: a page of version ${v}`, async () => (page = await server.page())?.version === v, 40000, () => `(${server.name}: ${server.said})`);
  const total = {};
  const seen = new Set();
  for (const [s, q, fee] of page.rows) {
    if (seen.has(q)) bad(`${what}: order ${q} is there twice`);
    seen.add(q);
    if (charged.has(q) && charged.get(q) !== fee) bad(`${what}: the fee of order ${q} was ${charged.get(q)}, and is ${fee}`);
    if (fee % q !== 0 || fee / q > v) bad(`${what}: the fee of order ${q} is ${fee}`);
    charged.set(q, fee);
    total[s] = (total[s] ?? 0) + fee;
  }
  for (const q of taken) if (!seen.has(q)) bad(`${what}: order ${q} is lost`);
  same(`${what}: the totals`, Object.entries(page.totals).sort(), Object.entries(total).sort());
}
// (orders since the release that went are charged as the one before does)
const goneBack = (v) => {
  for (const [q, fee] of charged) if (fee > q * v) charged.delete(q);
};
const releases = (s, n) => [...Array(n).keys()].map((k) => {
  try {
    const at = `${s.journal}.group${k + 1}.releases`;
    return JSON.parse(readFileSync(`${at}/${readFileSync(`${at}/current`, "utf8").trim()}/release.json`, "utf8")).id;
  } catch {
    return null;
  }
});

// ---- one server
const one = new Shop("one", base, "--independent-by=symbol", "--groups=3", "--readers=2");
if (!(await one.start())) {
  console.log(`upgrading groups: it doesn't start: ${readFileSync(one.log, "utf8").slice(-1000)}`);
  process.exit(1);
}
await orders([one], 20);
await right("before", one, 1);
step("started, and 20 orders");
const before = releases(one, 3);
const wrong = await one.upgrade(put(one.files, 9, { fee: "order.price * 2" }));
if (wrong.code !== 1 || !wrong.text.includes(native ? "not built" : "Not upgraded: all groups go on as before.")) bad(`what can't take its place: ${JSON.stringify(wrong)}`);
same("the releases after a refusal", releases(one, 3), before);
step("refused");
let said = await one.upgrade(put(one.files, 2), "--upgrade=check");
if (said.code !== 0 || !said.text.includes("Nothing was changed")) bad(`--upgrade=check: ${JSON.stringify(said)}`);
step("checked");
same("the releases after a check", releases(one, 3), before);
said = await one.upgrade(`${one.files}/shop.ray`);
if (said.code !== 0 || !said.text.includes("No group was paused for longer than")) bad(`the upgrade: ${JSON.stringify(said)}`);
step(said.text);
await right("after", one, 2);
await orders([one], 20);
await right("orders after", one, 2);
if (![...charged].some(([q, f]) => f === q) || ![...charged].some(([q, f]) => f === 2 * q)) bad("no order has the old fee, or none the new one");
said = await one.upgrade(`${one.files}/shop.ray`);
if (said.code !== 0 || !said.text.includes("is this program already")) bad(`the same again: ${JSON.stringify(said)}`);
// back, and again, and back with an order that the old version refuses
said = await one.rollback("=check");
if (said.code !== 0 || !said.text.includes("20 events since then.\n  20 apply\n") || !said.text.includes("Nothing was changed")) bad(`--rollback=check: ${JSON.stringify(said)}`);
await right("after a check", one, 2);
said = await one.rollback();
step(said.text);
if (said.code !== 0 || !said.text.includes("Rolled back: all groups")) bad(`the rollback: ${JSON.stringify(said)}`);
goneBack(1);
await right("rolled back", one, 1);
said = await one.rollback();
if (said.code !== 0) bad(`the rollback's rollback: ${JSON.stringify(said)}`);
charged.clear();
await right("again", one, 2);
put(one.files, 3);
said = await one.upgrade(`${one.files}/shop.ray`);
if (said.code !== 0) bad(`the next upgrade: ${JSON.stringify(said)}`);
await orders([one], 5);
if (!(await one.order(symbols[0], 100000))) bad("a large order is refused");
said = await one.rollback();
step(said.text);
const list = said.text.match(/--rollback=accept:([0-9a-f]{8})\n/)?.[1];
if (said.code !== 1 || !list || !/group \d:   event \d+ .* can't be applied: .*too many/.test(said.text)) bad(`a rollback with a problem: ${JSON.stringify(said)}`);
await right("after a check that failed", one, 3);
if ((await one.rollback("=accept:00000000")).code !== 1) bad("another list is accepted");
said = await one.rollback(`=accept:${list}`);
step(said.text);
if (said.code !== 0 || !said.text.includes("The events set aside are in")) bad(`the list accepted: ${JSON.stringify(said)}`);
goneBack(2);
await right("rolled back all the same", one, 2);
// each group backed up while it runs; all of them restored, for another server
const serve = (...args) => new Promise((done) => execFile(raisin, [...own, ...args], (err, out, said) => done({ code: err?.code ?? 0, text: out + said })));
said = await serve(`--backup=${dir}/backup`, `--journal=${one.journal}`);
if (said.code !== 1 || !said.text.includes("each group is backed up by itself")) bad(`a backup of all groups: ${JSON.stringify(said)}`);
const other = new Shop("other", base + 10, "--independent-by=symbol", "--groups=3");
put(other.files, 2);
writeFileSync(`${other.journal}.groups`, readFileSync(`${one.journal}.groups`));
for (const k of [1, 2, 3]) for (const args of [[`--backup=${dir}/backup/group${k}`, `--journal=${one.journal}.group${k}`], [`--restore=${dir}/backup/group${k}`, `--journal=${other.journal}.group${k}`]]) {
  said = await serve(...args);
  if (said.code !== 0) bad(`${args}: ${JSON.stringify(said)}`);
}
if (!(await other.start())) bad(`it doesn't start with what was restored: ${readFileSync(other.log, "utf8").slice(-1000)}`);
await right("restored", other, 2);
await other.stop("SIGTERM");
step("backed up and restored");
put(one.files, 2);
same("the exit status", await one.stop("SIGTERM"), 0);
if (!(await one.start())) bad("it doesn't start again");
await right("started again", one, 2);
await one.stop("SIGTERM");
said = await one.upgrade(`${one.files}/shop.ray`);
if (said.code !== 1 || !said.text.includes("no server runs on")) bad(`beside no server: ${JSON.stringify(said)}`);
step("one server");

// ---- several
taken.clear();
charged.clear();
const N = 4; // groups
const names = [20, 21, 22, 23].map((i) => `localhost:${base + i}`);
const servers = names.map((n, i) => new Shop(`s${i + 1}`, base + 2 + i * 2, ...(i === 0 ? ["--independent-by=symbol", `--groups=${N}`] : []), "--backups_timeout=1s", `--join=${names[0]}`, `--address=${n}`, `--cluster=${dir}/cluster`));
const about = () => new Promise((done) => execFile(raisin, [...own, `--join=${names}`, `--cluster=${dir}/cluster`, "--servers"], (err, out) => done(out)));
const settled = async (many) => {
  const text = await about();
  const all = [...text.matchAll(/ leads (\S+)  backs up (\S+)(?:  keeps the journal of (\S+))?$/gm)];
  return all.length === many && !text.includes("on the way") && all.every(([, leads]) => leads !== "-");
};
if (!(await servers[0].start())) bad(`the first doesn't start: ${readFileSync(servers[0].log, "utf8").slice(-1000)}`);
if ((await Promise.all([servers[1].start(), servers[2].start()])).includes(false)) bad("the others don't start");
await until("three servers share the groups", () => settled(3), 60000);
step("three servers");
let three = servers.slice(0, 3);
await orders(three, 15);
for (const s of three) await right("three servers", s, 1);

// orders until stop(), to the servers at
function load(at) {
  let on = true;
  const done = Promise.all([0, 1, 2].map(async () => {
    while (on) await orders(at, 2), await sleep(150);
  }));
  return () => ((on = false), done);
}

const all1 = releases(servers[0], N);
for (const s of three) put(s.files, 2);
put(servers[0].files, 2, { fee: "2 * order.qty" }); // (the first has other files)
said = await servers[2].upgrade(`${servers[2].files}/shop.ray`);
if (said.code !== 1 || !said.text.includes("put the new version there too")) bad(`servers with other files: ${JSON.stringify(said)}`);
step("refused");
same("the releases then", releases(servers[0], N), all1);
put(servers[0].files, 2);
said = await servers[2].upgrade(resolve(`${servers[2].files}/shop.ray`));
step(said.text);
if (said.code !== 0) bad(`the upgrade of three servers: ${JSON.stringify(said)}`);
for (const s of three) await right("three servers upgraded", s, 2);
for (const s of three) if (releases(s, N).some((id) => id !== null && all1.includes(id))) bad("a copy has the old release");
await orders(three, 15);
for (const s of three) await right("orders after", s, 2);

// again, under load, with a server killed on the way
let v = 2;
for (const wait of [1000, 3000]) {
  v++;
  for (const s of three) put(s.files, v);
  const stop = load(servers.slice(0, 2));
  const asked = servers[0].upgrade(`${servers[0].files}/shop.ray`);
  await sleep(wait);
  await servers[2].stop("SIGKILL");
  said = await asked;
  step(`killed after ${wait} ms: ${said.code} ${said.text}`);
  if (said.code !== 0) {
    said = await servers[0].upgrade(`${servers[0].files}/shop.ray`);
    if (said.code !== 0) bad(`the upgrade, asked again: ${JSON.stringify(said)}`);
  }
  await stop();
  for (const s of servers.slice(0, 2)) await right(`a server killed after ${wait} ms`, s, v);
  if (!(await servers[2].start())) bad(`the one that was killed doesn't start again: ${readFileSync(servers[2].log, "utf8").slice(-1000)}`);
  await until("three servers share the groups again", () => settled(3), 60000);
  await right("the server that was killed", servers[2], v);
}

// one joins with the first version's files
if (!(await servers[3].start())) bad(`the fourth doesn't start: ${readFileSync(servers[3].log, "utf8").slice(-1000)}`);
await until("four servers share the groups", () => settled(4), 60000);
await orders(servers, 20);
for (const s of servers) await right("four servers", s, v);

// all go back, while the one that leads the first group is killed; and then
// that is rolled back, with the kill in the middle of a switch
const others = (i) => servers.filter((_, k) => k !== i);
for (const [wait, to] of [[1500, v - 1], [0, v]]) {
  // (the one that is killed leads the first group)
  const [, name] = (await about()).match(/^(\S+)  leads (?:1|1,\S+) /m);
  const i = names.indexOf(name);
  const [beside, second, third] = others(i);
  const stop = load([beside, second]);
  const had = releases(servers[i], 1)[0];
  const asked = beside.rollback();
  if (wait > 0) await sleep(wait);
  // (0: as soon as its group has gone back, when the others may not have heard that it did)
  else for (const end = Date.now() + 20000; Date.now() < end && releases(servers[i], 1)[0] === had; ) await sleep(2);
  await servers[i].stop("SIGKILL");
  said = await asked;
  step(`rolled back, ${name} killed after ${wait > 0 ? `${wait} ms` : "its group went back"}: ${said.code} ${said.text}`);
  // (asked again only if some haven't, or it would bring back what went)
  if (said.code !== 0) {
    said = await beside.rollback();
    if (said.code !== 0) bad(`the rollback, asked again: ${JSON.stringify(said)}`);
  }
  await stop();
  if (to < v) goneBack(to);
  else charged.clear();
  for (const s of [beside, second, third]) await right(`rolled back to ${to}`, s, to);
  if (!(await servers[i].start())) bad("the one that was killed doesn't start again");
  await until("four servers share the groups again", () => settled(4), 60000);
  await right(`rolled back to ${to}, and started`, servers[i], to);
}

if (!failed) console.log(`upgrading groups: ok (${taken.size} orders; ${refused} refused after a kill)`);
process.exit(failed ? 1 : 0);
