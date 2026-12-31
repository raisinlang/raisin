// Test of moving work to the servers that have room (EXTENSIONS.md, "Moving work by
// itself"; load/balance.ray, host/zig/balance.zig): four servers of which the first says that it has more cores
// (RAISIN_CORES), and three days of made-up measurements beside their journals.
//
//   node tests/balance.mjs [groups|whole]
//
// With groups, the first gets more of them. --load says the next change, and --balance=now makes it,
// while orders go on; --load remembers it. A server whose memory is low (RAISIN_ROOM) runs
// one program less, and one whose disk is low gives a group away and deletes what is left
// of it. With --balance=off nothing moves. Then a program without groups: another server leads it, as the first is
// busy with other things, and one whose disk is low gives its copy to the server that had none.
import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Server, enter, symbols, raisin, serve } from "./groups/exchange.mjs";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const top = "out/balance";
const base = Number(process.env.BALANCE_PORT ?? 19300);
let failed = false;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GB = 10 * Math.round(2 ** 30 / 10); // (so that a tenth is whole)
const hour = 3600;
const now = Math.floor(Date.now() / 1000 / hour) * hour;
const minutes = (v) => new Array(60).fill(v);
const began = Date.now();
const step = (text) => process.env.BALANCE_STEPS && console.log(`${((Date.now() - began) / 1000).toFixed(1)} s: ${text}`);

async function make(what, cores, at, options) {
  const dir = `${top}/${what}`;
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const names = cores.map((_, i) => `localhost:${at + 10 + i}`);
  const file = `--cluster=${dir}/raisin-cluster`;
  const w = { dir, names };
  w.free = (s, of = {}) => writeFileSync(s.env.RAISIN_ROOM, JSON.stringify({ disk: 12 * GB, disk_total: 100 * GB, memory: 4 * GB, memory_total: 16 * GB, ...of }));
  w.servers = names.map((address, i) => {
    const env = { RAISIN_CORES: String(cores[i]), RAISIN_ROOM: `${dir}/s${i}.room`, RAISIN_ROOM_EVERY: "300ms" };
    const s = new Server(dir, `s${i}`, at + 2 * i, { env }, ...(i ? [] : options), `--join=${names[0]}`, `--address=${address}`, file, "--backups_timeout=2s");
    w.free(s);
    return s;
  });
  w.cli = (...args) => new Promise((done) => execFile(raisin, [...serve, ...args, file, "examples/exchange/exchange.ray"], { timeout: 90000 }, (err, out, said) => done({ status: err ? err.code ?? 1 : 0, text: out + said })));
  w.log = (s) => readFileSync(s.log, "utf8");
  w.logs = () => w.servers.map((s) => `${s.name}: ${w.log(s).slice(-1500)}`).join("\n");
  w.bad = (text) => {
    console.log(`balance: FAIL: ${what}: ${text}`);
    failed = true;
  };
  w.until = async (what, test, ms = 60000) => {
    for (const end = Date.now() + ms; !(await test()); await sleep(200)) if (Date.now() > end) {
      w.bad(`${what}: not after ${ms / 1000} s: ${(await w.cli("--servers")).text}\n${w.logs()}`);
      process.exit(1);
    }
    step(what);
  };
  for (const s of w.servers) if (!(await s.start())) {
    w.bad(`${s.name} doesn't start: ${w.logs()}`);
    process.exit(1);
  }
  // orders all along
  w.sent = 0;
  w.refused = [];
  w.trades = () => {
    let going = true;
    const all = (async () => {
      for (; going; await sleep(20)) {
        const r = await w.servers[w.sent % 4].send(enter("CY", `o${++w.sent}`, symbols[w.sent % 10], 1, 1, 1));
        if (r.code !== 0) w.refused.push(r);
        // (one that gives its copy up begins anew, and its clients connect again)
        const s = w.servers[(w.sent - 1) % 4];
        if (s.session.closed || s.session.destroyed) s.connect();
      }
    })();
    return async () => {
      going = false;
      await all;
      const other = w.refused.filter((r) => r.code !== 14);
      if (w.sent < 100 || other.length > 0 || w.refused.length > w.sent / 50) w.bad(`${w.refused.length} of ${w.sent} orders refused: ${JSON.stringify(w.refused.slice(0, 5))}`);
    };
  };
  // three days of measurements: does(i, h): {group: {role, ms}}, other(i): thousandths of a core
  w.measured = (does, other = () => 0) => w.servers.forEach((s, i) => {
    const lines = [];
    for (let h = 72; h > 0; h--) {
      const t = now - h * hour;
      const own = minutes(20);
      for (const [k, { role, ms }] of Object.entries(does(i, h))) {
        lines.push({ t, group: Number(k), role, events: minutes(ms / 10), busy: minutes(ms), memory: 200, disk: 1000 });
        for (let m = 0; m < 60; m++) own[m] += ms / 60;
      }
      lines.push({ t, cores: cores[i], own: own.map(Math.round), other: minutes(other(i)), memory_all: 16000, disk_free: 50000, disk_all: 100000 });
    }
    appendFileSync(`${s.journal}.load`, lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
  });
  // the next change, which --load says and --balance=now makes
  w.change = async (settled, has) => {
    const at = JSON.stringify(await has());
    const next = (await w.cli("--load")).text;
    const [, said] = next.match(/^next change: (.*: .*), so that localhost:\d+ is \d+% busy in bursts, not \d+% \(at about \d\d:\d\d\)$/m) ?? [];
    if (!said) w.bad(`--load doesn't say the next change: ${next}`);
    const made = await w.cli("--balance=now");
    if (made.status !== 0 || !made.text.startsWith(said)) w.bad(`--balance=now says ${made.text}, and --load ${said}`);
    await w.until(`the change is made: ${said}`, async () => (await settled()) && JSON.stringify(await has()) !== at);
    const after = (await w.cli("--load")).text;
    if (!after.includes(said) || !/changes of the last week:/.test(after)) w.bad(`--load has forgotten: ${after}`);
    return said;
  };
  return w;
}

async function groups() {
  const w = await make("groups", [8, 2, 2, 2], base, ["--independent-by=symbol", "--groups=4"]);
  const { servers, cli, bad, until, free } = w;
  // what each server has: {leads, backs, keeps}, each a list of groups
  const has = async () => {
    const list = (t) => (t === undefined || t === "-" ? [] : t.split(",").map(Number));
    return [...(await cli("--servers")).text.matchAll(/^\S+  leads (\S+)  backs up (\S+)(?:  keeps the journal of (\S+))?/gm)].map((m) => ({ leads: list(m[1]), backs: list(m[2]), keeps: list(m[3]) }));
  };
  const settled = async () => {
    const { text } = await cli("--servers");
    const count = (what) => [...text.matchAll(new RegExp(`${what} (\\d\\S*)`, "g"))].flatMap((m) => m[1].split(",")).length;
    return !/on the way|nobody leads/.test(text) && count("leads") === 4 && count("backs up") === 4 && count("keeps the journal of") === 4;
  };
  await until("the groups are shared", settled);
  await sleep(2000);
  await until("the groups are shared", settled);
  let at = await has();
  const runs = (s) => s.leads.length + s.backs.length;
  const count = (s) => runs(s) + s.keeps.length;
  if (!(runs(at[0]) >= 3 && at.slice(1).every((s) => runs(s) <= 2))) bad(`the first has four times the cores, and: ${JSON.stringify(at)}`);
  const early = await cli("--balance=now");
  if (early.status !== 0 || !/^nothing is moved: it needs two days of measurements, and has 0 hours/.test(early.text)) bad(`without measurements: ${early.text}`);

  // (what the servers start themselves each hour)
  const night = await cli("--%balance=night");
  if (night.status !== 3 || night.text !== "") bad(`for the night: ${JSON.stringify(night)}`);

  // (three days, with an hour each in which two groups that the same small server runs are busy)
  const busy = [1, 2, 3].find((i) => runs(at[i]) === 2);
  const those = [...at[busy].leads, ...at[busy].backs];
  w.measured((i, h) => Object.fromEntries([...at[i].leads, ...at[i].backs].map((k) => [k, { role: at[i].leads.includes(k) ? "leads" : "backs", ms: h % 24 === 12 && those.includes(k) ? 34000 : 600 }])));
  const over = w.trades();
  const said = await w.change(settled, has);
  const after = await has();
  if (runs(after[busy]) !== 1) bad(`${said}: ${JSON.stringify(at)} is ${JSON.stringify(after)}`);

  // low memory: a server other than the first runs one program less
  const tight = [1, 2, 3].find((i) => runs(after[i]) > 0);
  free(servers[tight], { memory: 2.3 * GB });
  await until("a program leaves the server whose memory is low", async () => (await settled()) && runs((await has())[tight]) === runs(after[tight]) - 1);
  free(servers[tight]);

  // low disk: it gives a group away, and deletes what it had of it
  at = await has();
  const full = [1, 2, 3].find((i) => i !== tight && count(at[i]) > 0);
  free(servers[full], { disk: 9.5 * GB });
  await until("a group leaves the server whose disk is low", async () => (await settled()) && count((await has())[full]) < count(at[full]));
  await until("its files are deleted", () => /the disk is low: \S+\.left is deleted/.test(w.log(servers[full])) && !readdirSync(w.dir).some((f) => f.startsWith(`s${full}.journal`) && f.endsWith(".left")));
  free(servers[full]);
  await over();

  // off
  await servers[3].stop("SIGTERM");
  if (!(await servers[3].start("--balance=off"))) bad("the last doesn't start with --balance=off");
  await until("it is off", async () => (await cli("--load")).text.includes("next change: none (--balance=off)"));
  const off = await cli("--balance=now");
  if (off.status === 0 || !off.text.includes("the servers have --balance=off")) bad(`--balance=now, off: ${off.text}`);
  await Promise.all(servers.map((s) => s.stop("SIGTERM")));
}

async function whole() {
  const w = await make("whole", [2, 2, 2, 2], base + 20, ["--backups=2"]);
  const { servers, cli, bad, until, free } = w;
  const has = async () => [...(await cli("--servers")).text.matchAll(/^localhost:\d+  (.*)$/gm)].map((m) => m[1]);
  const settled = async () => JSON.stringify((await has()).sort()) === JSON.stringify(["backs up", "has no copy", "keeps the journal", "leads"]);
  await until("three have copies", settled);
  const at = await has();
  const first = at.indexOf("leads");
  w.measured((i, h) => (at[i] === "leads" || at[i] === "backs up" ? { 1: { role: at[i] === "leads" ? "leads" : "backs", ms: h % 24 === 12 ? 30000 : 600 } } : {}), (i) => (i === first ? 1500 : 0));
  const over = w.trades();
  const said = await w.change(settled, has);
  const after = await has();
  if (after[first] === "leads") bad(`${said}: ${at} is ${after}`);
  // the backup's disk is low
  const tight = after.indexOf("backs up");
  const spare = after.indexOf("has no copy");
  free(servers[tight], { disk: 9.5 * GB });
  await until("the copy goes to the server that had none", async () => (await settled()) && (await has())[tight] === "has no copy");
  if ((await has())[spare] === "has no copy") bad(`the disk of ${tight} was low: ${after} is ${await has()}`);
  await until("its files are deleted", () => /the disk is low: \S+\.left is deleted/.test(w.log(servers[tight])));
  await over();
  await Promise.all(servers.map((s) => s.stop("SIGTERM")));
}

const which = process.argv.slice(2);
if (which.length === 0 || which.includes("groups")) await groups();
if (which.length === 0 || which.includes("whole")) await whole();
console.log(failed ? "balance: FAILED" : "balance: ok");
process.exit(failed ? 1 : 0);
