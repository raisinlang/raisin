// Test of groups on several servers (--split with --copies; EXTENSIONS.md,
// "Groups on several servers"; host/serve/servers.go):
//
//   node tests/groups_servers.mjs
//
// Four servers, on this machine, have the exchange in four groups, each with
// three copies, of which the last only keeps the journal: so each server runs the
// program of two groups. Requests go to all four in
// turn: every symbol's reports are the same as of one whole server. Then one
// server is stopped, and one killed, under load: the others go on, and have
// every order that was answered. When they are back, each leads its group again.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Server, enter, symbols, trade } from "./groups/exchange.mjs";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const dir = "out/groups_servers";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const base = Number(process.env.GROUPS_SERVERS_PORT ?? 18760);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const bad = (text) => {
  if (!failed) console.log(`groups on several servers: FAIL: ${text}`);
  failed = true;
};
const same = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) bad(`${what}: got ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};
writeFileSync(`${dir}/secret`, "5e".repeat(32));

const N = 4;
const names = [...Array(N).keys()].map((i) => `localhost:${base + 20 + i * 10}`);
const options = (i, groups = N) => ["--split=symbol", `--groups=${groups}`, `--secret=${dir}/secret`, `--copies=${names}`, `--copy=${names[i]}`];
const servers = names.map((_, i) => new Server(dir, `s${i + 1}`, base + 2 + 2 * i, ...options(i)));
// a client that uses each server in turn (a stream: the last)
let turn = 0;
const next = () => servers[turn++ % N];
const cluster = {
  send: (request, ...more) => (more.length > 0 ? servers[N - 1] : next()).send(request, ...more),
  book: (symbol) => next().book(symbol),
};
const log = (s) => readFileSync(s.log, "utf8");
const until = async (what, test, ms = 30000) => {
  for (const end = Date.now() + ms; !(await test()); await sleep(100)) if (Date.now() > end) return bad(`${what}: not after ${ms / 1000} s`);
};
// does server i lead group i + 1, which it is to?
const leads = (i) => log(servers[i]).split("\n").filter((l) => l.startsWith(`group ${i + 1}: raisinserve: copies: localhost:${base + 20 + i * 10 + i + 1} `)).at(-1)?.endsWith(" leads") ?? false;

const whole = new Server(dir, "whole", base);
if ((await Promise.all([whole, ...servers].map((s) => s.start()))).includes(false)) {
  console.log(`groups on several servers: one didn't start: ${servers.map((s) => log(s).slice(-600)).join("\n")}`);
  process.exit(1);
}
await until("each server leads its group", () => servers.every((_, i) => leads(i)));

const a = await trade(whole, { bad, same });
const b = await trade(cluster, { bad, same });
const unnumbered = ({ code, text }) => [code, text.replace(/id \d+/g, "id")];
for (const [k, answer] of a.answers.entries()) same(`the answer to request ${k}`, unnumbered(b.answers[k]), unnumbered(answer));
for (const [k, reports] of a.bySymbol.entries()) same("a symbol's reports", b.bySymbol[k], reports);
same("symbols", b.bySymbol.length, a.bySymbol.length);
same("each symbol's book", b.books, a.books);
await whole.stop("SIGKILL");

// orders to the servers at, until stop(): what each was answered
function load(prefix, at) {
  const taken = [];
  const refused = [];
  let on = true;
  let last = 0; // when an order was refused last
  const done = Promise.all([...Array(6).keys()].map(async (w) => {
    for (let k = 0; on; k++) {
      const symbol = symbols[(w + k) % symbols.length];
      const { code, text } = await servers[at[(w + k) % at.length]].send(enter("CY", `${prefix}-${w}-${k}`, symbol, 1, 1, 1));
      if (code === 0) taken.push(symbol);
      else {
        refused.push(`${code} ${text}`);
        last = Date.now();
        await sleep(20);
      }
    }
  }));
  return { taken, refused, last: () => last, stop: () => ((on = false), done) };
}
const all = [];
let lost = 0; // (orders that may have been taken, though the client wasn't told)
const there = async (what, at) => {
  for (const [i, symbol] of symbols.entries()) {
    const want = all.filter((s) => s === symbol).length;
    for (const k of at) {
      const n = (await servers[k].book(symbol)).length - b.books[i].length;
      if (n < want || n > want + lost) bad(`${what}: ${n} orders for ${symbol} at server ${k + 1}, not ${want}`);
    }
  }
};

// one stops: the others' clients notice nothing
let under = load("s", [0, 2, 3]);
await sleep(500);
same("the exit status", await servers[1].stop("SIGTERM"), 0);
await sleep(500);
await under.stop();
all.push(...under.taken);
same("orders refused while a server stops", under.refused, []);
await there("after a stop", [0, 2, 3]);
if (!(await servers[1].start())) bad("a server that was stopped doesn't start again");
await until("the server that was stopped leads its group again", () => leads(1));

// one is killed: its groups are led by others soon
under = load("k", [0, 1, 3]);
await sleep(500);
const killed = Date.now();
await servers[2].stop("SIGKILL");
await sleep(4000);
await under.stop();
all.push(...under.taken);
lost += under.refused.length;
const pause = under.refused.length > 0 ? (under.last() - killed) / 1000 : 0;
if (pause > 3) bad(`orders were refused for ${pause} s after a server was killed: ${under.refused.at(-1)}`);
const codes = [...new Set(under.refused.map((r) => r.split(" ")[0]))];
if (codes.some((c) => c !== "14")) bad(`orders refused: ${under.refused.find((r) => !r.startsWith("14"))}`);
await there("after a kill", [0, 1, 3]);
if (!(await servers[2].start())) bad("a server that was killed doesn't start again");
await until("the server that was killed leads its group again", () => leads(2));
await there("when all are back", [0, 1, 2, 3]);
for (let k = 0; k < N; k++) {
  const journals = () => [0, 1, 2].map((i) => readFileSync(`${dir}/s${(k + i) % N + 1}.journal.group${k + 1}`, "utf8"));
  await until(`group ${k + 1}'s copies have the same journal`, () => new Set(journals()).size === 1);
  if (journals()[2] === "") bad(`group ${k + 1} has no events`);
}

// two are gone: the groups that had copies on both (the first and the second)
// take nothing, and the others go on
await Promise.all([servers[1].stop("SIGKILL"), servers[2].stop("SIGKILL")]);
await sleep(3000);
const group = (symbol) => {
  let h = 0x811c9dc5;
  for (const c of Buffer.from(symbol)) h = Math.imul(h ^ c, 0x01000193) >>> 0;
  return h % N;
};
await Promise.all(symbols.flatMap((symbol) => [0, 3].map(async (i) => {
  let code;
  // (a busy machine takes a while to have another lead)
  for (let k = 0; k < 10 && code !== 0; k++) {
    if (k > 0) await sleep(500);
    ({ code } = await servers[i].send(enter("DI", `two-${symbol}-${i}-${k}`, symbol, 1, 1, 1)));
    if (group(symbol) < 2) break;
  }
  same(`an order for ${symbol} at server ${i + 1}, without two servers`, code, group(symbol) < 2 ? 14 : 0);
  const { status } = await fetch(`${servers[i].web}/?symbol=${encodeURIComponent(symbol)}`);
  same(`the page of ${symbol} at server ${i + 1}, without two servers`, status, group(symbol) < 2 ? 503 : 200);
})));
same("groups with orders", new Set(symbols.map(group)).size, N);

// what must be the same for each
await servers[3].stop("SIGTERM");
same("starting with another number of groups", await new Server(dir, "s4", base + 8, ...options(3, 5)).start(), false);
const other = new Server(dir, "other", base + 8, ...options(3, 5));
same("a server with another split", await other.start(), false);
if (!log(other).includes("they must be the same for each server")) bad(`why it ends: ${log(other).slice(-500)}`);
if (all.length < 50) bad(`too few orders: ${all.length}`);
if (!failed) console.log(`groups on several servers: ok (${b.count} reports; ${all.length} orders under load, ${pause.toFixed(1)} s with some refused after a kill)`);
process.exit(failed ? 1 : 0);
