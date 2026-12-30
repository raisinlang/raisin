// Test of a disk that is nearly full (host/zig/room.zig; design/balance.md,
// "When disk or memory runs low"), with what the servers are told is free
// (RAISIN_ROOM):
//
//   node tests/room.mjs
//
// A server refuses events while there
// are under 200 MB, with RESOURCE_EXHAUSTED (gRPC) or 503, before the program
// gets them; pages go on; and once there is room they take events again by
// itself.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Server, enter, symbols } from "./groups/exchange.mjs";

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

console.log(failed ? "room: FAILED" : "room: ok");
process.exit(failed ? 1 : 0);
