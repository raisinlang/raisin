// Test of groups on several servers, which join and leave (--independent-by with
// --join; EXTENSIONS.md, "Groups on several servers"; host/zig/fronts.zig):
//
//   node tests/groups_servers.mjs
//
// One server, on this machine, has the exchange in four groups. Three more join
// it while orders come, and take over their share of the groups; then
// requests go to all four in turn: every symbol's reports are the same as of
// one whole server. Then, still under load, one is stopped, one is killed, the
// first is removed, one that is away is removed, one comes back
// without its files, and the first joins again. No order that was answered is lost, and
// none is refused, but for a moment after the kill.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Server, enter, symbols, trade, raisin, serve } from "./groups/exchange.mjs";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const dir = "out/groups_servers";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const base = Number(process.env.GROUPS_SERVERS_PORT ?? 18760);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const bad = (text) => {
  if (!failed || process.env.GROUPS_SERVERS_STEPS) console.log(`groups on several servers: FAIL: ${text}`);
  failed = true;
};
const same = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) bad(`${what}: got ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};
const began = Date.now();
const step = (text) => process.env.GROUPS_SERVERS_STEPS && console.log(`${((Date.now() - began) / 1000).toFixed(1)} s: ${text}`);

const N = 4; // servers, and groups
const names = [...Array(N).keys()].map((i) => `localhost:${base + 20 + i}`);
// (the first is where the others join; it makes the file that all of them use,
// which has another name as they have one program: tests/groups_file.mjs is about the usual one. The
// timeout is longer than it would be, as programs start here on the same few cores
// as those that lead)
const options = (i) => ["--backups_timeout=1s", ...(i === 0 ? [`--join=${names[0]}`] : []), `--address=${names[i]}`, `--cluster=${dir}/cluster`];
const servers = names.map((_, i) => new Server(dir, `s${i + 1}`, base + 2 + 2 * i, ...(i < 2 ? ["--independent-by=symbol"] : []), ...(i === 0 ? [`--groups=${N}`] : []), ...options(i)));
const log = (s) => readFileSync(s.log, "utf8");
const until = async (what, test, ms = 40000) => {
  for (const end = Date.now() + ms; !(await test()); await sleep(200)) if (Date.now() > end) {
    bad(`${what}: not after ${ms / 1000} s: ${JSON.stringify(await about())}`);
    process.exit(1);
  }
};
// `raisin serve --servers` or --remove: {code, text}
const command = (...args) => new Promise((done) => execFile(raisin, [...serve, `--join=${names}`, `--cluster=${dir}/cluster`, ...args], (err, out, said) => done({ code: err?.code ?? 0, text: out + said })));
// the groups that each server leads, backs up and keeps the journal of; `moving` too
const about = async () => {
  const { text } = await command("--servers");
  const out = { moving: text.includes("on the way") };
  for (const [, name, leads, backs, keeps, how] of text.matchAll(/^(\S+)  leads (\S+)  backs up (\S+)(?:  keeps the journal of (\S+))?(.*)$/gm)) {
    out[names.indexOf(name)] = { of: [leads, backs, keeps ?? "-"].map((t) => (t === "-" ? [] : t.split(",").map(Number))), how: how.trim() };
  }
  return out;
};
// have the groups been spread over the servers at (`many` copies each)?
const spread = async (at, many) => {
  const { moving, ...now } = await about();
  if (moving || JSON.stringify(Object.keys(now)) !== JSON.stringify(at.map(String).sort())) return false;
  const sizes = [0, 1, 2].map((r) => Object.values(now).map((s) => s.of[r].length));
  const sum = (a) => a.reduce((x, y) => x + y, 0);
  if (sum(sizes[0]) !== N || sum(sizes.flat()) !== N * many) return false;
  // (as placing.ray does: those that lead, those that run the program, the keepers)
  const run = sizes[0].map((n, i) => n + sizes[1][i]);
  return [sizes[0], run, sizes[2]].every((n) => Math.max(...n) - Math.min(...n) <= 1);
};

const whole = new Server(dir, "whole", base);
if ((await Promise.all([whole, servers[0]].map((s) => s.start()))).includes(false)) {
  console.log(`groups on several servers: one didn't start: ${log(servers[0]).slice(-600)}`);
  process.exit(1);
}
step("the first is there");

// orders to the servers at, until stop(): those that were answered are in all
const all = []; // [symbol, name]
let lost = 0; // (orders that may have been taken, though the client wasn't told)
let loads = 0;
function load(at) {
  const refused = [];
  const id = ++loads;
  let on = true;
  let taken = 0;
  let last = 0; // when an order was refused last
  const to = { at };
  const done = Promise.all([...Array(4).keys()].map(async (w) => {
    for (let k = 0; on; k++) {
      const symbol = symbols[(w + k) % symbols.length];
      const s = servers[to.at[(w + k) % to.at.length]];
      const sent = Date.now();
      const { code, text } = await s.send(enter("CY", `${id}-${w}-${k}`, symbol, 1, 1, 1));
      if (code === 0) taken++, all.push(symbol);
      else {
        refused.push(`${code} ${text} (${s.name}, ${((Date.now() - began) / 1000).toFixed(1)} s, after ${Date.now() - sent} ms)`);
        last = Date.now();
        lost++;
        await sleep(20);
      }
      await sleep(5);
    }
  }));
  return { to, refused, last: () => last, taken: () => taken, stop: () => ((on = false), done) };
}
let books = symbols.map(() => []);
const there = async (what, at) => {
  for (const [i, symbol] of symbols.entries()) {
    const want = all.filter((s) => s === symbol).length;
    for (const k of at) {
      const n = (await servers[k].book(symbol)).length - books[i].length;
      if (n < want || n > want + lost) bad(`${what}: ${n} orders for ${symbol} at server ${k + 1}, not ${want}`);
    }
  }
};

// three join, one after another, while the first takes orders
let under = load([0]);
if (!(await servers[1].start())) bad(`the second server doesn't start: ${log(servers[1]).slice(-600)}`);
under.to.at = [0, 1];
await until("two servers share the groups", () => spread([0, 1], 2));
step("two");
if ((await Promise.all([servers[2].start(), servers[3].start()])).includes(false)) bad(`the third or the fourth doesn't start: ${log(servers[2]).slice(-600)}`);
under.to.at = [0, 1, 2, 3];
await until("four servers share the groups", () => spread([0, 1, 2, 3], 3), 60000);
await under.stop();
step("four");
same("orders refused while servers join", under.refused, []);
await there("after they joined", [0, 1, 2, 3]);
if (all.length < 100) bad(`too few orders while servers join: ${all.length}`);

// four are as one (the orders above are of a client of their own, and too cheap to trade)
let turn = 0;
const next = () => servers[turn++ % N];
const cluster = {
  send: (request, ...more) => (more.length > 0 ? servers[N - 1] : next()).send(request, ...more),
  book: async (symbol) => (await next().book(symbol)).filter((row) => !/^1 1(\.0)? CY|CY/.test(row)),
};
const a = await trade(whole, { bad, same });
const b = await trade(cluster, { bad, same });
const unnumbered = ({ code, text }) => [code, text.replace(/id \d+/g, "id")];
for (const [k, answer] of a.answers.entries()) same(`the answer to request ${k}`, unnumbered(b.answers[k]), unnumbered(answer));
for (const [k, reports] of a.bySymbol.entries()) same("a symbol's reports", b.bySymbol[k], reports);
same("symbols", b.bySymbol.length, a.bySymbol.length);
await whole.stop("SIGKILL");
for (const [i, symbol] of symbols.entries()) books[i] = (await servers[0].book(symbol)).slice(all.filter((s) => s === symbol).length);
step("traded");

// one stops: the others' clients notice nothing
under = load([0, 2, 3]);
await sleep(300);
same("the exit status", await servers[1].stop("SIGTERM"), 0);
await sleep(500);
await under.stop();
same("orders refused while a server stops", under.refused, []);
if (!(await servers[1].start())) bad("a server that was stopped doesn't start again");
await until("the server that was stopped leads again", () => spread([0, 1, 2, 3], 3));
step("stopped, and back");

// one is killed: its groups are led by others soon
under = load([0, 1, 3]);
await sleep(300);
const killed = Date.now();
await servers[2].stop("SIGKILL");
await sleep(5000);
await under.stop();
const pause = under.refused.length > 0 ? (under.last() - killed) / 1000 : 0;
if (pause > 4.5) bad(`orders were refused for ${pause} s after a server was killed: ${under.refused.at(-1)}`);
if (under.refused.some((r) => !r.startsWith("14"))) bad(`orders refused: ${under.refused.find((r) => !r.startsWith("14"))}`);
await there("after a kill", [0, 1, 3]);
same("what is said of the killed server", (await about())[2]?.how.replace(/ since [\d:]+( UTC)?/, ""), "away, others get what it has 5m after");
step("killed");

// it comes back without its files, and gets them from the others
for (const f of readdirSync(dir)) if (f.startsWith("s3.journal")) rmSync(`${dir}/${f}`, { recursive: true });
if (!(await servers[2].start())) bad(`a server that lost its files doesn't start again: ${log(servers[2]).slice(-600)}`);
await until("the server that lost its files leads again", () => spread([0, 1, 2, 3], 3));
await there("when all are back", [0, 1, 2, 3]);
const journals = (k) => [1, 2, 3, 4].map((i) => `${dir}/s${i}.journal.group${k}`).filter(existsSync).map((f) => readFileSync(f, "utf8"));
for (let k = 1; k <= N; k++) {
  await until(`group ${k}'s copies have the same journal`, () => journals(k).length === 3 && new Set(journals(k)).size === 1);
  if (journals(k)[0] === "") bad(`group ${k} has no events`);
}
step("back without its files");

// what is refused
const refuses = async (what, args, why) => {
  const s = new Server(dir, "other", base + 12, ...args);
  same(`${what} starts`, await s.start(), false);
  if (!log(s).slice(-400).includes(why)) bad(`${what}: ${log(s).slice(-400)}`);
};
writeFileSync(`${dir}/cluster2`, `join = ${names[0]}\nsecret = ${"5e".repeat(32)}\n`);
const fifth = `--address=localhost:${base + 25}`;
await Promise.all([
  refuses("a server with another number of groups", ["--independent-by=symbol", "--groups=5", fifth, `--cluster=${dir}/cluster`], "that can't be changed"),
  command("--remove=localhost:1").then(({ code, text }) => (same("removing one that isn't there", code, 1), text.includes("the servers are") || bad(text))),
]);
await refuses("a server with another secret", ["--independent-by=symbol", fifth, `--cluster=${dir}/cluster2`], "another secret");
await refuses("a server without the secret", ["--independent-by=symbol", `--join=${names[0]}`, fifth, `--cluster=${dir}/cluster3`], "has no secret: copy the file from a server that is there");

// the first is removed: it ends, and the others have all
under = load([1, 2, 3]);
let said = await command(`--remove=${names[0]}`);
same("removing a server", said.code, 0);
same("the exit status of a server that was removed", await servers[0].ended, 0);
await until("three servers have the groups", () => spread([1, 2, 3], 3));
await under.stop();
same("orders refused while a server is removed", under.refused, []);
await there("without the first", [1, 2, 3]);
step("the first is removed");

// one that is away is removed: two are left, each of which backs up the other's groups
await servers[1].stop("SIGKILL");
await sleep(1500);
same("removing a server that is away", (await command(`--remove=${names[1]}`)).code, 0);
await until("two servers have the groups", () => spread([2, 3], 2));
await there("with two", [2, 3]);
step("one that is away is removed");

// a server that is away and leads groups with one backup can't be removed: the backup
// is to lead first. (If that one kept the list of the servers, there is nobody to ask.)
await servers[3].stop("SIGKILL");
await sleep(2500);
said = await command(`--remove=${names[3]}`);
if (said.code !== 1 || !/have the backup lead first|are away/.test(said.text)) bad(`removing one that leads and is away: ${JSON.stringify(said)}`);
if (!(await servers[3].start())) bad(`the last one doesn't start again: ${log(servers[3]).slice(-600)}`);

// the first joins again, with the same command as at first
under = load([2, 3]);
if (!(await servers[0].start())) bad(`the first doesn't join again: ${log(servers[0]).slice(-600)}`);
// (its copies run all the events so far, which are more the faster the servers are)
await until("three servers share the groups again", () => spread([0, 2, 3], 3), 90000);
await under.stop();
same("orders refused while the first joins again", under.refused, []);
await there("at the end", [0, 2, 3]);
step("the first is back");

if (!failed) console.log(`groups on several servers: ok (${b.count} reports; ${all.length} orders under load, ${pause.toFixed(1)} s with some refused after a kill)`);
process.exit(failed ? 1 : 0);
