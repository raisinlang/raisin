// Test of requests that every group takes (--related-by; host/serve/related.go) on
// several servers: prices for the order management system (examples/oms), sent
// to three servers at once, while one of them stops, and is there again, and
// while one is killed. Every price that was answered is in the journal of every
// group, none is there twice, and at the end each group's journals are the same.
//
//   node tests/groups_related_servers.mjs
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "./groups/exchange.mjs";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const dir = "out/groups_related_servers";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const base = Number(process.env.GROUPS_RELATED_SERVERS_PORT ?? 19100);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const bad = (text) => {
  console.log(`groups_related_servers: FAIL: ${text}`);
  failed = true;
};

const N = 3; // servers, and groups
const oms = { program: "examples/oms/oms.ray", descriptor: "examples/oms/oms.binpb", service: "oms.Oms" };
const names = [...Array(N).keys()].map((i) => `localhost:${base + 20 + i}`);
const servers = names.map((name, i) => new Server(dir, `s${i + 1}`, base + 2 * i, oms, "--backups_timeout=1s", `--address=${name}`, `--join=${names[0]}`,
  `--cluster=${dir}/cluster`, ...(i === 0 ? ["--independent-by=order_id", "--related-by=symbol", `--groups=${N}`] : [])));
const log = (s) => readFileSync(s.log, "utf8");
const start = async (...at) => {
  for (const s of at) if (!(await s.start())) {
    bad(`${s.name} doesn't start: ${log(s).slice(-800)}`);
    process.exit(1);
  }
};
await start(servers[0]);
await start(...servers.slice(1));

const journal = (s, k) => `${dir}/s${s + 1}.journal.group${k}`;
const bids = (text) => [...text.matchAll(/Price_request : struct\(symbol = "S\d+", bid = ([0-9.]+)/g)].map((m) => Number(m[1]));
const all = (at) => at.flatMap((s) => [1, 2, 3].map((k) => [s, k])); // each group's copy at each of the servers
const until = async (what, test) => {
  for (const end = Date.now() + 40000; !test(); await sleep(200)) if (Date.now() > end) {
    bad(`${what}: not after 40 s`);
    process.exit(1);
  }
};
await until("each server has each group", () => all([0, 1, 2]).every(([s, k]) => existsSync(journal(s, k))));

// prices to the servers at, each with a bid of its own, until stop()
let next = 0;
const answered = [];
const load = (at) => {
  let on = true;
  const refused = [];
  const done = Promise.all([...Array(12).keys()].map(async (w) => {
    while (on) {
      const n = ++next;
      const { code, text } = await servers[at[w % at.length]].send(["Price", [[1, `S${n % 7}`], [2, { double: n }], [3, { double: n + 1 }]]], () => {});
      if (code === 0) answered.push(n);
      else refused.push(`${code} ${text}`), await sleep(20);
    }
  }));
  return { refused, stop: () => ((on = false), done) };
};
const check = async (what) => {
  await until(`${what}: each group's journals are the same`, () => [1, 2, 3].every((k) => new Set([0, 1, 2].map((s) => readFileSync(journal(s, k), "utf8"))).size === 1));
  for (const k of [1, 2, 3]) {
    const had = bids(readFileSync(journal(0, k), "utf8"));
    const is = new Set(had);
    if (is.size !== had.length) bad(`${what}: group ${k} has ${had.length - is.size} prices twice`);
    const lost = answered.filter((n) => !is.has(n));
    if (lost.length > 0) bad(`${what}: group ${k} lacks ${lost.length} prices that were answered`);
  }
};

let under = load([0, 1, 2]);
await sleep(2000);
await under.stop();
if (under.refused.length > 0) bad(`${under.refused.length} prices were refused: ${under.refused[0]}`);
await check("three servers");

under = load([0, 2]);
await sleep(500);
await servers[1].stop("SIGTERM");
await sleep(1500);
await under.stop();
if (under.refused.length > 0) bad(`${under.refused.length} prices were refused while a server stopped: ${under.refused[0]}`);
await start(servers[1]);
await check("after one stopped");

under = load([0, 1]);
await sleep(500);
await servers[2].stop("SIGKILL");
await sleep(4000);
const before = answered.length;
await sleep(1000);
await under.stop();
if (answered.length === before) bad("no prices are taken 4 seconds after a server was killed");
if (under.refused.some((r) => !r.startsWith("14 "))) bad(`refused with something else than UNAVAILABLE: ${under.refused.find((r) => !r.startsWith("14 "))}`);
await start(servers[2]);
await check("after one was killed");

await Promise.all(servers.map((s) => s.stop("SIGTERM")));
if (!failed) console.log(`groups_related_servers: ok (${answered.length} prices, ${under.refused.length} refused after a kill)`);
process.exit(failed ? 1 : 0);
