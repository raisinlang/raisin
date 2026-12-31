// Test of failing over by hand with groups (--failover; EXTENSIONS.md, "Groups on several
// servers"; host/zig/cluster.zig): two servers share the exchange's groups, so each
// backs up the other's. One hands over all that it leads, though it is there, and
// leads again once it was started again. Then it is killed: its groups wait
// until the other is told to lead them, and to accept that something may be lost.
// Whatever was answered is there at the end, on both.
//
//   node tests/groups_failover.mjs
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { execFile } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Server, enter, symbols, raisin, serve } from "./groups/exchange.mjs";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const dir = "out/groups_failover";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const base = Number(process.env.GROUPS_FAILOVER_PORT ?? 19140);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const bad = (text) => {
  console.log(`groups_failover: FAIL: ${text}`);
  failed = true;
};

const N = 3; // groups
const names = [0, 1].map((i) => `localhost:${base + 20 + i}`);
const servers = names.map((name, i) => new Server(dir, `s${i + 1}`, base + 2 * i, "--backups_timeout=1s", `--address=${name}`, `--join=${names[0]}`,
  `--cluster=${dir}/cluster`, ...(i === 0 ? ["--independent-by=symbol", `--groups=${N}`] : [])));
const log = (s) => readFileSync(s.log, "utf8");
const command = (...args) => new Promise((done) => execFile(raisin, [...serve, `--join=${names}`, `--cluster=${dir}/cluster`, ...args], (err, out, said) => done({ code: err?.code ?? 0, text: out + said })));
// how many groups each leads, and has in all: [[leads, all], ...]; or null while some are on their way
const has = async () => {
  const { text } = await command("--servers");
  if (text.includes("on the way")) return null;
  const n = (t) => (t === undefined || t === "-" ? 0 : t.split(",").length);
  return names.map((name) => {
    const [, leads, backs] = new RegExp(`^${name}  leads (\\S+)  backs up (\\S+)`, "m").exec(text) ?? [];
    return [n(leads), n(leads) + n(backs)];
  });
};
const until = async (what, test, ms = 40000) => {
  for (const end = Date.now() + ms; !test(await has()); await sleep(200)) if (Date.now() > end) {
    bad(`${what}: not after ${ms / 1000} s: ${(await command("--servers")).text}`);
    process.exit(1);
  }
};
const start = async (s) => {
  if (await s.start()) return;
  bad(`${s.name} doesn't start: ${log(s).slice(-800)}`);
  process.exit(1);
};

// an order for each symbol, to the server k: how many are taken
const taken = symbols.map(() => 0);
let unsure = 0;
let number = 0;
const orders = async (k) => (await Promise.all(symbols.map(async (symbol, i) => {
  const { code } = await servers[k].send(enter("CY", `f${number++}`, symbol, 1, 1, 1));
  if (code === 0) taken[i]++;
  else unsure++;
  return code === 0;
}))).filter((x) => x).length;
const all = async (what, k) => {
  const n = await orders(k);
  if (n !== symbols.length) bad(`${what}: ${n} of ${symbols.length} orders are taken`);
};

const share = (x) => x && x[0][0] > 0 && x[1][0] > 0 && x[0][0] + x[1][0] === N && x[0][1] === N && x[1][1] === N;
const only = (k) => (x) => x && x[k][0] === N && x[1 - k][0] === 0;
await start(servers[0]);
await start(servers[1]);
await until("the two share the groups", share);
await all("with two", 0);

// one that is there
let said = await command("--failover");
if (said.code !== 1 || !/each group has a server that leads it/.test(said.text)) bad(`--failover, though all is well: ${JSON.stringify(said)}`);
said = await command(`--failover=${names[0]}`);
if (said.code !== 0 || !/leads nothing now, until it is started again. Nothing is lost/.test(said.text)) bad(`--failover of one that is there: ${JSON.stringify(said)}`);
await until("the other leads all", only(1));
await all("after that, at the one that leads", 1);
await all("after that, at the other", 0);
await sleep(1500);
if (!only(1)(await has())) bad(`the one that is to rest leads again: ${(await command("--servers")).text}`);
await servers[0].stop();
await start(servers[0]);
await until("the two share the groups again", share);

// one that is lost
await servers[0].stop("SIGKILL");
await sleep(2500);
const n = await orders(1);
if (n === symbols.length || n === 0) bad(`${n} of ${symbols.length} orders are taken though one of the two is away`);
said = await command("--failover");
if (said.code !== 1 || !/may have answered what .* doesn't have/.test(said.text)) bad(`--failover of one that is away: ${JSON.stringify(said)}`);
said = await command("--failover", "--accept-loss");
if (said.code !== 0 || !/leads now/.test(said.text)) bad(`--failover --accept-loss: ${JSON.stringify(said)}`);
await until("the one that is left leads all", (x) => x && x[1][0] === N);
await all("by the one that is left", 1);
await start(servers[0]);
await until("the two share the groups at the end", share, 60000);
await all("at the end", 0);

for (const [i, symbol] of symbols.entries()) for (const s of servers) {
  const n = (await s.book(symbol)).length;
  if (n < taken[i] || n > taken[i] + unsure) bad(`${n} orders for ${symbol} at ${s.name}, not ${taken[i]}`);
}
for (let k = 1; k <= N; k++) for (const s of ["s1", "s2"]) if (existsSync(`${dir}/${s}.journal.group${k}.unconfirmed`)) bad(`${s} has events of group ${k} that weren't confirmed, though none were lost`);
if (!failed) console.log(`groups_failover: ok (${taken.reduce((x, y) => x + y, 0)} orders)`);
process.exit(failed ? 1 : 0);
