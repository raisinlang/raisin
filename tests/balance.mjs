// Test of moving work to the servers that have room (EXTENSIONS.md, "Moving work by
// itself"; host/serve/balance.go): four servers of which the first says that it has more cores
// (RAISINSERVE_CORES), and three days of made-up measurements beside their journals.
//
//   node tests/balance.mjs
//
// The first gets more of the groups. --load says the next change, and --balance=now makes it,
// while orders go on; --load remembers it. A server whose memory is low (RAISINSERVE_ROOM) runs
// one program less, and one whose disk is low gives a group away and deletes what is left
// of it. With --balance=off nothing moves.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Server, enter, symbols } from "./groups/exchange.mjs";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const dir = "out/balance";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const base = Number(process.env.BALANCE_PORT ?? 19300);
let failed = false;
const bad = (text) => {
  console.log(`balance: FAIL: ${text}`);
  failed = true;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GB = 10 * Math.round(2 ** 30 / 10); // (so that a tenth is whole)
const cores = [8, 2, 2, 2];
const names = cores.map((_, i) => `localhost:${base + 10 + i}`);
const file = `--cluster=${dir}/raisin-cluster`;
const free = (s, of = {}) => writeFileSync(s.env.RAISINSERVE_ROOM, JSON.stringify({ disk: 12 * GB, disk_total: 100 * GB, memory: 4 * GB, memory_total: 16 * GB, ...of }));
const servers = names.map((address, i) => {
  const env = { RAISINSERVE_CORES: String(cores[i]), RAISINSERVE_ROOM: `${dir}/s${i}.room`, RAISINSERVE_ROOM_EVERY: "300ms" };
  const s = new Server(dir, `s${i}`, base + 2 * i, { env }, ...(i ? [] : ["--independent-by=symbol", "--groups=4"]), `--join=${names[0]}`, `--address=${address}`, file, "--backups_timeout=2s");
  free(s);
  return s;
});
const cli = (...args) => {
  const { status, stdout, stderr } = spawnSync("bin/raisinserve", [...args, file], { encoding: "utf8", timeout: 60000 });
  return { status, text: stdout + stderr };
};
const logs = () => servers.map((s) => `${s.name}: ${readFileSync(s.log, "utf8").slice(-1500)}`).join("\n");
const until = async (what, test, ms = 40000) => {
  for (const end = Date.now() + ms; !(await test()); await sleep(200)) if (Date.now() > end) {
    bad(`${what}: not after ${ms / 1000} s: ${cli("--servers").text}\n${logs()}`);
    process.exit(1);
  }
};
// what each server has: {leads, backs, keeps}, each a list of groups
const has = () => {
  const list = (t) => (t === "-" ? [] : t.split(",").map(Number));
  return [...cli("--servers").text.matchAll(/leads (\S+)  backs up (\S+)  keeps the journal of (\S+)/g)].map((m) => ({ leads: list(m[1]), backs: list(m[2]), keeps: list(m[3]) }));
};
const settled = () => {
  const { text } = cli("--servers");
  const at = has();
  return at.length === 4 && !text.includes("on the way") && at.flatMap((s) => s.leads).length === 4 && at.flatMap((s) => s.backs).length === 4 && at.flatMap((s) => s.keeps).length === 4;
};

for (const s of servers) if (!(await s.start())) {
  bad(`${s.name} doesn't start: ${logs()}`);
  process.exit(1);
}
await until("the groups are shared", settled);
await sleep(2000);
await until("the groups are shared", settled);
let at = has();
const runs = (s) => s.leads.length + s.backs.length;
if (!(runs(at[0]) >= 3 && at.slice(1).every((s) => runs(s) <= 2))) bad(`the first has four times the cores, and: ${JSON.stringify(at)}`);
const count = (s) => runs(s) + s.keeps.length;
const early = cli("--balance=now");
if (early.status !== 0 || !/^nothing is moved: it needs two days of measurements, and has 0 hours/.test(early.text)) bad(`without measurements: ${early.text}`);

// (three days, with an hour each in which two groups that the same small server runs are busy, but not so much that one is divided)
const busy = [1, 2, 3].find((i) => runs(at[i]) === 2);
const groups = [...at[busy].leads, ...at[busy].backs];
const hour = 3600;
const now = Math.floor(Date.now() / 1000 / hour) * hour;
servers.forEach((s, i) => {
  const lines = [];
  for (let h = 72; h > 0; h--) {
    const t = now - h * hour;
    const own = new Array(60).fill(20);
    for (let k = 1; k <= 4; k++) {
      const as = at[i].leads.includes(k) ? "leads" : "backs";
      if (as === "backs" && !at[i].backs.includes(k)) continue;
      const ms = h % 24 === 12 && groups.includes(k) ? 34000 : 600;
      lines.push({ t, group: k, as, events: new Array(60).fill(ms / 10), busy: new Array(60).fill(ms), memory: 200, disk: 1000 });
      for (let m = 0; m < 60; m++) own[m] += ms / 60;
    }
    lines.push({ t, cores: cores[i], own: own.map(Math.round), memory_all: 16000, disk_free: 50000, disk_all: 100000 });
  }
  appendFileSync(`${s.journal}.load`, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
});

// orders all along
let sent = 0;
let refused = [];
let going = true;
const trading = (async () => {
  for (; going; await sleep(20)) {
    const r = await servers[sent % 4].send(enter("CY", `o${++sent}`, symbols[sent % 10], 1, 1, 1));
    if (r.code !== 0) refused.push(r);
  }
})();

const next = cli("--load").text;
const [, said] = next.match(/^next change: (group \d+: .*), so that localhost:\d+ is \d+% busy in bursts, not \d+% \(at about \d\d:\d\d\)$/m) ?? [];
if (!said) bad(`--load doesn't say the next change: ${next}`);
const made = cli("--balance=now");
if (made.status !== 0 || !made.text.startsWith(said)) bad(`--balance=now says ${made.text}, and --load ${said}`);
await until("the change is made", () => settled() && JSON.stringify(has()) !== JSON.stringify(at));
const after = has();
if (runs(after[busy]) !== 1) bad(`${said}: ${JSON.stringify(at)} is ${JSON.stringify(after)}`);
if (!cli("--load").text.includes(said) || !/changes of the last week:/.test(cli("--load").text)) bad(`--load has forgotten: ${cli("--load").text}`);

// low memory: a server other than the first runs one program less
const tight = [1, 2, 3].find((i) => runs(after[i]) > 0);
free(servers[tight], { memory: 2.3 * GB });
await until("a program leaves the server whose memory is low", () => settled() && runs(has()[tight]) === runs(after[tight]) - 1);
free(servers[tight]);

// low disk: it gives a group away, and deletes what it had of it
at = has();
const full = [1, 2, 3].find((i) => i !== tight && count(at[i]) > 0);
free(servers[full], { disk: 9.5 * GB });
await until("a group leaves the server whose disk is low", () => settled() && count(has()[full]) === count(at[full]) - 1);
await until("its files are deleted", () => /the disk is low: \S+\.left is deleted/.test(readFileSync(servers[full].log, "utf8")) && !readdirSync(dir).some((f) => f.startsWith(`s${full}.journal`) && f.endsWith(".left")));
free(servers[full]);

going = false;
await trading;
const other = refused.filter((r) => r.code !== 14);
if (sent < 100 || other.length > 0 || refused.length > sent / 50) bad(`${refused.length} of ${sent} orders refused: ${JSON.stringify(refused.slice(0, 5))}`);

// off
await servers[3].stop("SIGTERM");
if (!(await servers[3].start("--balance=off"))) bad("the last doesn't start with --balance=off");
await until("it is off", () => cli("--load").text.includes("next change: none (--balance=off)"));
const off = cli("--balance=now");
if (off.status === 0 || !off.text.includes("the servers have --balance=off")) bad(`--balance=now, off: ${off.text}`);

for (const s of servers) await s.stop("SIGTERM");
if (failed) process.exit(1);
console.log("balance: ok");
process.exit(0);
