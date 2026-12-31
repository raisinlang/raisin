// Test of what servers note of how they do (raisin serve --load; EXTENSIONS.md, "How busy a
// server is"; host/zig/load.zig, load/report.ray): the order management system (examples/oms) on a server
// without groups, one with 3 groups, and a cluster of two. After a minute, each says how many
// events it took, how long the clients waited, and which keys were the busiest; so it does
// once the servers have stopped, or been killed.
//
//   node tests/load.mjs
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "./groups/exchange.mjs";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const dir = "out/load";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const base = Number(process.env.LOAD_PORT ?? 19260);
let failed = false;
const bad = (text) => {
  console.log(`load: FAIL: ${text}`);
  failed = true;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const oms = { program: "examples/oms/oms.ray", descriptor: "examples/oms/oms.binpb", service: "oms.Oms" };
const keys = ["--independent-by=order_id", "--related-by=symbol"];
const seed = `localhost:${base + 10}`;
const whole = new Server(dir, "whole", base, oms);
const split = new Server(dir, "split", base + 2, oms, ...keys, "--groups=3");
const first = new Server(dir, "first", base + 4, oms, ...keys, "--groups=2", "--backups_timeout=2s", `--join=${seed}`, `--cluster=${dir}/raisin-cluster`);
const second = new Server(dir, "second", base + 6, oms, "--backups_timeout=2s", `--join=${seed}`, `--address=localhost:${base + 11}`, `--cluster=${dir}/raisin-cluster`);
for (const s of [whole, split, first, second]) {
  if (!(await s.start())) {
    console.log(`load: a server didn't start: ${readFileSync(s.log, "utf8").slice(-1000)}`);
    process.exit(1);
  }
}

const price = (symbol, bid, ask) => ["Price", [[1, symbol], [2, { double: bid }], [3, { double: ask }]]];
const place = (id, symbol) => ["Place", [[1, id], [2, symbol], [3, 1], [4, 1], [5, { double: 10 }], [6, "desk"]]];
const fill = (id, symbol) => ["Fill", [[1, id], [2, 1], [3, { double: 10 }], [4, symbol]]];
// 80 of the 100 prices are ACME's, and O1 is named by 50 of the 100 other events
const requests = [];
for (let k = 0; k < 100; k++) requests.push(price(k % 5 ? "ACME" : "BOLT", 9.9, 10.1));
for (let k = 1; k <= 51; k++) requests.push(place(`O${k}`, "ACME"));
for (let k = 0; k < 49; k++) requests.push(fill("O1", "ACME"));
const cli = (...args) => {
  const { status, stdout, stderr } = spawnSync("bin/raisin", ["serve", ...args], { encoding: "utf8", timeout: 20000 });
  return { status, text: stdout + stderr };
};

// (all in one minute, so that the rates are known)
if (Date.now() % 60000 > 45000) await sleep(60000 - (Date.now() % 60000));
for (const s of [whole, split, second]) {
  const ends = await Promise.all(requests.slice(0, 100).map((r) => s.send(r)));
  for (const r of requests.slice(100)) ends.push(await s.send(r));
  const refused = ends.filter((e) => e.code !== 0);
  if (refused.length > 0) bad(`${s.name}: ${refused.length} refused: ${JSON.stringify(refused[0])}`);
}
await sleep(60000 - (Date.now() % 60000) + 1500);

// the table's rows: {group: [events in the hour, ...the rest of the line]}
const about = (what, got, { groups, servers, events, by, keyed = true }) => {
  const { status, text } = got;
  const lines = text.split("\n");
  if (status !== 0 || !/^last (hour|\d+ hours), busiest hour \w+ \d\d:00/.test(lines[0])) return bad(`${what}: --load says ${status}: ${text}`);
  if (!lines[0].endsWith(by)) bad(`${what}: the first line isn't about ${by}: ${lines[0]}`);
  const at = lines.findIndex((l) => l.trim().startsWith("group"));
  const rows = lines.slice(at + 1, at + 1 + groups).map((l) => l.trim().split(/\s{2,}/));
  for (const row of rows) if (!/^\d+$/.test(row[0]) || !/^\d+%$/.test(row[2])) bad(`${what}: not a group's row: ${row}`);
  const all = lines[at + 1 + groups] ?? "";
  if (!/^ *all /.test(all) || !/room for \S+ times the events in bursts/.test(all)) bad(`${what}: no row of all: ${text}`);
  // (it says events a second, of the hour's minutes so far)
  const minutes = events / 60 / Number(all.trim().split(/\s+/)[1]);
  if (!(minutes > 0.8 && minutes < 10)) bad(`${what}: ${all} isn't about ${events} events in a few minutes`);
  if (keyed && !/ACME (8\d|9\d)%/.test(text)) bad(`${what}: ACME isn't most of a group's prices: ${text}`);
  if (keyed && !/O1 \d\d%/.test(text)) bad(`${what}: O1 isn't a busy key: ${text}`);
  const table = lines.slice(lines.findIndex((l) => l.trim().startsWith("server")) + 1).filter((l) => / of \d+ /.test(l));
  if (table.length !== servers) bad(`${what}: ${table.length} servers, not ${servers}: ${text}`);
  return text;
};
const journal = (s) => `--journal=${s.journal}`;
const oms_ = "examples/oms/oms.ray";
const wholeText = about("without groups", cli("--load", journal(whole), oms_), { groups: 1, servers: 1, events: 200, by: "1 server", keyed: false });
// (each price is an event of all 3 groups)
const splitText = about("3 groups", cli("--load", journal(split), oms_), { groups: 3, servers: 1, events: 400, by: "--related-by=symbol, 3 groups" });
const text = about("two servers", cli("--load", `--cluster=${dir}/raisin-cluster`, oms_), { groups: 2, servers: 2, events: 300, by: "2 groups, --backups=2" });
if (text && !(text.includes(`led by localhost:${base + 10}`) && text.includes(`led by localhost:${base + 11}`))) bad(`two servers: each should lead a group: ${text}`);

// stopped, or killed: what was noted stays
await whole.stop("SIGTERM");
if (existsSync(`${whole.journal}.load.now`) && existsSync(`${whole.journal}.load`)) bad("a stopped server leaves its hour in two files");
await split.stop("SIGKILL");
const again = (what, s, was) => {
  const now = cli("--load", journal(s), oms_);
  const row = (t) => /^ *all +(\S+)/m.exec(t ?? "")?.[1];
  if (now.status !== 0 || !row(now.text)) bad(`${what}: ${JSON.stringify(now)}`);
  else if (Math.abs(row(now.text) - row(was)) > 0.6 * row(was)) bad(`${what}: ${now.text} was ${was}`);
};
again("stopped", whole, wholeText);
again("killed", split, splitText);
await second.stop("SIGKILL");
const without = cli("--load", `--cluster=${dir}/raisin-cluster`, oms_);
if (!without.text.includes(`localhost:${base + 11} can't be asked`)) bad(`one of two servers away: ${without.text}`);
await first.stop("SIGKILL");
if (process.env.LOAD_SHOW) console.log(`${wholeText}\n${splitText}\n${text}`);
if (failed) process.exit(1);
console.log("load: ok");
process.exit(0);
