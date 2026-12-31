// Test of a disk that is nearly full (host/zig/room.zig; design/balance.md,
// "When disk or memory runs low"), with what the servers are told is free
// (RAISIN_ROOM):
//
//   node tests/room.mjs
//
// A server refuses events while there
// are under 200 MB, with RESOURCE_EXHAUSTED (gRPC) or 503, before the program
// gets them; pages go on; and once there is room it takes events again by
// itself. One of three servers that share groups hands over and ends instead, and starts again once there is room.
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Server, enter, symbols, raisin, serve } from "./groups/exchange.mjs";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const dir = "out/room";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const base = Number(process.env.ROOM_PORT ?? 19020);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const bad = (text) => {
  console.log(`room: FAIL: ${text}`);
  failed = true;
};
const GB = 2 ** 30;
const free = (s, bytes) => writeFileSync(s.env.RAISIN_ROOM, JSON.stringify({ disk: bytes, disk_total: 100 * GB }));
const make = (name, at, ...args) => {
  const room = `${dir}/${name}.room`;
  const s = new Server(dir, name, at, { env: { RAISIN_ROOM: room, RAISIN_ROOM_EVERY: "100ms" } }, ...args);
  free(s, 50 * GB);
  return s;
};
const log = (s) => readFileSync(s.log, "utf8");
let n = 0;
const order = (s, symbol = "ACME") => s.send(enter("CY", `o${++n}`, symbol, 1, 1, 1));
const until = async (what, test, ms = 30000) => {
  for (const end = Date.now() + ms; !(await test()); await sleep(100)) if (Date.now() > end) return bad(`${what}: not after ${ms / 1000} s`);
};
const post = async (s) => {
  const r = await fetch(`${s.web}/?symbol=ACME`, { method: "POST", body: "x=1", headers: { "content-type": "application/x-www-form-urlencoded" } });
  return { status: r.status, text: (await r.text()).trim() };
};

for (const name of ["alone"]) {
  const s = make(name, base);
  if (!(await s.start())) {
    bad(`${name} doesn't start: ${log(s).slice(-600)}`);
    continue;
  }
  const first = await order(s);
  if (first.code !== 0) bad(`${name}: an order is refused: ${JSON.stringify(first)}`);
  free(s, 150 * 2 ** 20);
  await until(`${name} refuses orders`, async () => (await order(s, symbols[n % 3])).code === 8);
  const refused = await order(s, "BOLT");
  if (refused.code !== 8 || refused.text !== "the disk is nearly full") bad(`${name}: refused with ${JSON.stringify(refused)}`);
  const p = await post(s);
  if (p.status !== 503 || p.text !== "the disk is nearly full") bad(`${name}: a post is answered ${JSON.stringify(p)}`);
  const had = (await s.book("ACME")).length; // (and those taken before it refused)
  if (had < 1) bad(`${name}: the page doesn't show the order taken`);
  if (!log(s).includes("the disk is nearly full (150 MB free): events are refused until there is room again")) bad(`${name} doesn't say why: ${log(s).slice(-400)}`);
  free(s, 2 * GB);
  await until(`${name} takes orders again`, async () => (await order(s)).code === 0);
  if (!log(s).includes("there is room on the disk again")) bad(`${name} doesn't say that there is room`);
  if ((await s.book("ACME")).length !== had + 1) bad(`${name}: the order taken again isn't on the page`);
  await s.stop("SIGTERM");
}

// three that share groups: the one whose disk is full hands over and ends
const names = [0, 1, 2].map((i) => `localhost:${base + 20 + i}`);
const servers = names.map((address, i) => make(`s${i + 1}`, base + 4 + 2 * i, ...(i === 0 ? ["--independent-by=symbol", "--groups=3"] : []), `--join=${names[0]}`, `--address=${address}`, `--cluster=${dir}/cluster`, "--backups_timeout=1s"));
for (const s of servers) if (!(await s.start())) bad(`${s.name} doesn't start: ${log(s).slice(-600)}`);
const spread = async () => {
  const text = await new Promise((done) => execFile(raisin, [...serve, `--join=${names}`, `--cluster=${dir}/cluster`, "--servers"], (err, out) => done(out)));
  return text.split("\n").filter((l) => /keeps the journal of \d/.test(l)).length === 3 && !text.includes("on the way");
};
await until("three servers share the groups", spread, 90000);
const last = servers[2];
free(last, 100 * 2 ** 20);
const ended = await Promise.race([last.ended, sleep(30000).then(() => "running")]);
if (ended !== 1) bad(`the server whose disk is full: ended with ${ended}, not 1`);
if (!log(last).includes("this server hands what it leads to the others, and ends")) bad(`it doesn't say why it ends: ${log(last).slice(-600)}`);
let taken = 0;
for (let k = 0; k < 30; k++) {
  const { code } = await order(servers[k % 2], symbols[k % symbols.length]);
  if (code === 0) taken++;
  else await sleep(200);
}
if (taken < 25) bad(`only ${taken} of 30 orders taken by the other two`);
if (await last.start()) bad("it starts again while its disk is full");
if (!log(last).includes("the disk is nearly full (100 MB free): make room, then start it again")) bad(`it doesn't say why it doesn't start: ${log(last).slice(-400)}`);
free(last, 50 * GB);
if (!(await last.start())) bad(`it doesn't start once there is room: ${log(last).slice(-600)}`);
await until("the third has its groups again", spread, 90000);
await Promise.all(servers.map((s) => s.stop("SIGTERM")));
console.log(failed ? "room: FAILED" : "room: ok");
process.exit(failed ? 1 : 0);
