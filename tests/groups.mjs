// Test of a server that runs its program once for each group of keys
// (--split; EXTENSIONS.md, "Groups"; host/serve/groups.go):
//
//   node tests/groups.mjs
//
// The exchange (examples/exchange) is given the same orders and cancels, for
// many symbols, whole and split by symbol: each symbol's reports must be the
// same, but for the numbers that count over all of them, and no two orders
// have one number. Then the split one is stopped, and killed, under load:
// every order that was answered is there when it starts again.
import { spawn } from "node:child_process";
import { mkdirSync, openSync, readFileSync, readdirSync, rmSync } from "node:fs";
import http2 from "node:http2";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const dir = "out/groups";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const base = Number(process.env.GROUPS_PORT ?? 18740);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const bad = (text) => {
  if (!failed) console.log(`groups: FAIL: ${text}`);
  failed = true;
};
const same = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) bad(`${what}: got ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};
const running = new Set();
process.on("exit", () => running.forEach((p) => p.kill("SIGKILL")));

// ---- messages: fields as [number, value]: text, an integer, or {double}
const varint = (n) => {
  const out = [];
  for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128);
  return [...out, n];
};
const encode = (fields) => Buffer.from(fields.flatMap(([f, v]) => {
  if (typeof v === "string") return [...varint(f * 8 + 2), ...varint(Buffer.byteLength(v)), ...Buffer.from(v)];
  if (typeof v === "number") return [...varint(f * 8), ...varint(v)];
  const b = Buffer.alloc(8);
  b.writeDoubleLE(v.double);
  return [...varint(f * 8 + 1), ...b];
}));
const decode = (b) => {
  const out = {};
  let i = 0;
  const next = () => {
    let n = 0;
    for (let k = 1; ; k *= 128) {
      n += (b[i] & 127) * k;
      if (b[i++] < 128) return n;
    }
  };
  while (i < b.length) {
    const tag = next();
    const f = tag >> 3;
    if ((tag & 7) === 0) out[f] = next();
    else if ((tag & 7) === 1) (out[f] = b.readDoubleLE(i)), (i += 8);
    else {
      const n = next();
      out[f] = b.subarray(i, (i += n)).toString();
    }
  }
  return out;
};
const enter = (client, name, symbol, side, qty, price) =>
  ["Enter", [[49, client], [11, name], [55, symbol], [54, side], [60, "20261224-12:00:00"], [38, qty], [40, 2], [44, { double: price }]]];
const cancel = (client, name, of, symbol, side) =>
  ["Cancel", [[49, client], [41, of], [11, name], [55, symbol], [54, side], [60, "20261224-12:00:00"]]];

class Server {
  constructor(name, at, ...args) {
    Object.assign(this, { name, web: `http://localhost:${at}`, grpc: `http://localhost:${at + 1}`, journal: `${dir}/${name}.journal`, log: `${dir}/${name}.log` });
    this.args = [`--addr=localhost:${at}`, `--grpc=localhost:${at + 1}`, "--descriptor_set=examples/exchange/fix.binpb", `--journal=${this.journal}`, ...args, "examples/exchange/exchange.ray"];
  }
  // starts it: false if it ends instead
  async start(...more) {
    const log = openSync(this.log, "a");
    const from = readFileSync(this.log, "utf8").length;
    const p = (this.proc = spawn("bin/raisinserve", [...more, ...this.args], { stdio: ["ignore", log, log] }));
    running.add(p);
    this.ended = new Promise((r) => p.on("exit", (code, signal) => (running.delete(p), r(code ?? signal))));
    for (let k = 0; k < 1200; k++) { // (the first start may compile the server)
      if (readFileSync(this.log, "utf8").slice(from).includes(`raisinserve: http://`)) break;
      if (p.exitCode !== null) return false;
      await sleep(100);
    }
    this.session = http2.connect(this.grpc);
    this.session.on("error", () => {});
    return true;
  }
  stop(signal) {
    this.proc.kill(signal);
    return this.ended;
  }
  // sends a request: {code, text}, and each message of the answer to got
  send([method, fields], got = () => {}, taken = () => {}) {
    return new Promise((done) => {
      const body = encode(fields);
      const head = Buffer.alloc(5);
      head.writeUInt32BE(body.length, 1);
      let r;
      try {
        r = this.session.request({ ":method": "POST", ":path": `/fix.Exchange/${method}`, "content-type": "application/grpc", te: "trailers" });
      } catch {
        return done({ code: 14, text: "" });
      }
      let end = {};
      let data = Buffer.alloc(0);
      r.on("response", (h) => ((end = h), taken()));
      r.on("trailers", (h) => (end = h));
      r.on("data", (d) => {
        data = Buffer.concat([data, d]);
        while (data.length >= 5 && data.length >= 5 + data.readUInt32BE(1)) {
          const n = 5 + data.readUInt32BE(1);
          got(decode(data.subarray(5, n)));
          data = data.subarray(n);
        }
      });
      r.on("error", () => {});
      r.on("close", () => done({ code: Number(end["grpc-status"] ?? 14), text: decodeURIComponent(end["grpc-message"] ?? "").replace(/<stdin>:\d+: /g, "") }));
      r.end(Buffer.concat([head, body]));
    });
  }
  // the orders of a symbol in the book, as the page shows them
  async book(symbol) {
    const page = await (await fetch(`${this.web}/?symbol=${encodeURIComponent(symbol)}`)).text();
    return [...page.matchAll(/<tr><td>(.*?)<\/td><td>(.*?)<\/td><td>(.*?)<\/td><\/tr>/g)].map((m) => m.slice(1).join(" "));
  }
}

const symbols = ["ACME", "BOLT", "CORK", "DUNE", "ECHO", "FERN", "GOLD", "HALO", "IRIS", "JADE", "a&b/é"];

// Its reports, by symbol, and what each request was answered.
async function trade(s) {
  const reports = [];
  const streams = [];
  for (const client of ["ANN", "BOB"]) await new Promise((taken) => streams.push(s.send(["Reports", [[49, client]]], (m) => reports.push(m), taken)));
  const answers = [];
  let seed = 7;
  const random = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % 65537 % n;
  const names = [];
  for (let k = 0; k < 150; k++) {
    const symbol = symbols[random(symbols.length)];
    const client = ["ANN", "BOB"][random(2)];
    const old = names[random(names.length + 1)];
    if (old && random(4) === 0) answers.push(await s.send(cancel(client, `C${k}`, old.name, old.symbol, old.side)));
    else {
      const side = 1 + random(2);
      answers.push(await s.send(enter(client, `O${k}`, symbol, side, 1 + random(9), 9 + random(5) / 2)));
      names.push({ name: `O${k}`, symbol, side });
    }
  }
  answers.push(await s.send(enter("ANN", "O0", names[0].symbol, 1, 1, 1))); // (a name used before)
  answers.push(await s.send(enter("ANN", "X", "ACME", 0, 1, 1)));
  const want = () => reports.length;
  for (let last = -1; last !== want(); await sleep(300)) last = want();
  same("reports with a number of their own", new Set(reports.map((r) => r[17])).size, reports.length);
  const bySymbol = {};
  const orders = new Map(); // the order's name, by its number
  for (const { 17: exec, 37: order, ...r } of reports) {
    if (!exec.startsWith(`${r[55]}-`)) bad(`the report ${exec} of ${r[55]}`);
    const name = r[41] ?? r[11];
    if ((orders.get(order) ?? name) !== name) bad(`two orders with the number ${order}: ${name} and ${orders.get(order)}`);
    orders.set(order, name);
    (bySymbol[`${r[55]} ${r[56]}`] ??= []).push(r);
  }
  const books = [];
  for (const symbol of symbols) books.push(await s.book(symbol));
  return { bySymbol: Object.entries(bySymbol).sort(([a], [b]) => (a < b ? -1 : 1)), answers, books, count: reports.length, streams };
}

const whole = new Server("whole", base);
const split = new Server("split", base + 2, "--split=symbol", "--groups=3");
if (!(await whole.start()) || !(await split.start())) {
  console.log(`groups: a server didn't start: ${readFileSync(split.log, "utf8").slice(-1000)}`);
  process.exit(1);
}
const [a, b] = await Promise.all([trade(whole), trade(split)]);
const unnumbered = ({ code, text }) => [code, text.replace(/id \d+/g, "id")];
for (const [k, answer] of a.answers.entries()) same(`the answer to request ${k}`, unnumbered(b.answers[k]), unnumbered(answer));
for (const [k, reports] of a.bySymbol.entries()) same("a symbol's reports", b.bySymbol[k], reports);
same("symbols", b.bySymbol.length, a.bySymbol.length);
same("each symbol's book", b.books, a.books);
if (a.count < 100 || !a.answers.some((x) => x.code !== 0)) bad(`too few reports, or none refused: ${a.count}`);
const used = [1, 2, 3].map((k) => readFileSync(`${split.journal}.group${k}`, "utf8").split("Enter_request").length - 1);
if (used.some((n) => n === 0)) bad(`a group has no orders: ${used}`);
// what has no symbol
const page = await fetch(`${split.web}/`);
same("a page that names no symbol", [page.status, (await page.text()).trim()], [400, "This server is split by symbol: say which, as in /?symbol=..."]);
await whole.stop("SIGTERM");

// orders until the server is gone: those that were taken
async function load(prefix) {
  const taken = [];
  await Promise.all([...Array(8).keys()].map(async (w) => {
    for (let k = 0; ; k++) {
      const symbol = symbols[(w + k) % symbols.length];
      const { code } = await split.send(enter("CY", `${prefix}-${w}-${k}`, symbol, 1, 1, 1));
      if (code !== 0) return;
      taken.push(symbol);
    }
  }));
  return taken;
}
let all = [];
const there = async (what) => {
  for (const [i, symbol] of symbols.entries()) {
    const n = (await split.book(symbol)).length - b.books[i].length;
    const want = all.filter((s) => s === symbol).length;
    // (one for each client may have been taken, and its answer lost)
    if (n < want || n > want + 16) bad(`${what}: ${n} orders for ${symbol}, not ${want}`);
  }
};
let under = load("s");
await sleep(700);
same("the exit status", await split.stop("SIGTERM"), 0);
same("the streams' ends", (await Promise.all(b.streams)).map((e) => e.code), [14, 14]);
all = await under;
await split.start();
await there("after a stop");
under = load("k");
await sleep(700);
await split.stop("SIGKILL");
all = all.concat(await under);
// (its groups end by themselves, and let go of their journals)
if (!(await split.start())) bad("it doesn't start after a kill");
await there("after a kill");
if (all.length < 50) bad(`too few orders: ${all.length}`);
// a group that ends ends the server, which would lack its symbols
const children = readdirSync("/proc").filter((p) => /^\d+$/.test(p)).filter((p) => {
  try {
    return Number(readFileSync(`/proc/${p}/stat`, "utf8").replace(/^.*\) /, "").split(" ")[1]) === split.proc.pid;
  } catch {
    return false;
  }
});
same("groups", children.length, 3);
process.kill(Number(children[1]), "SIGKILL");
same("the exit status without a group", await split.ended, 1);
// a journal's events stay in the groups that they are in
same("starting with another number of groups", await new Server("split", base + 2, "--split=symbol", "--groups=4").start(), false);
same("starting whole", await new Server("split", base + 2).start(), false);
same("splitting a journal that is whole", await new Server("whole", base, "--split=symbol", "--groups=3").start(), false);
if (!failed) console.log(`groups: ok (${a.count} reports, ${used.join(", ")} orders in the groups; ${all.length} more under load)`);
process.exit(failed ? 1 : 0);
