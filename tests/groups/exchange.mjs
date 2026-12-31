// What tests/groups.mjs and tests/groups_servers.mjs share: servers of the
// exchange (examples/exchange), its messages, and some trading.
import { spawn, spawnSync } from "node:child_process";
import { openSync, readFileSync } from "node:fs";
import http2 from "node:http2";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// what serves: bin/raisin serve, or RAISIN_SERVE (tests/native_serve.sh)
export const [raisin, ...serve] = (process.env.RAISIN_SERVE ?? "bin/raisin serve").split(" ");
export const native = /native/.test(raisin);
// a native server's file is made where the program is written, as the others' are read there
export const built = (file) => native && spawnSync(raisin, [...serve, file], { env: { ...process.env, NATIVE_ONLY: 1 }, stdio: "ignore" });
export const running = new Set();
process.on("exit", () => running.forEach((p) => p.kill("SIGKILL")));

// ---- messages: fields as [number, value]: text, an integer, or {double}
const varint = (n) => {
  const out = [];
  for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128);
  return [...out, n];
};
export const encode = (fields) => Buffer.from(fields.flatMap(([f, v]) => {
  if (typeof v === "string") return [...varint(f * 8 + 2), ...varint(Buffer.byteLength(v)), ...Buffer.from(v)];
  if (typeof v === "number") return [...varint(f * 8), ...varint(v)];
  const b = Buffer.alloc(8);
  b.writeDoubleLE(v.double);
  return [...varint(f * 8 + 1), ...b];
}));
export const decode = (b) => {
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
export const enter = (client, name, symbol, side, qty, price) =>
  ["Enter", [[49, client], [11, name], [55, symbol], [54, side], [60, "20261224-12:00:00"], [38, qty], [40, 2], [44, { double: price }]]];
export const cancel = (client, name, of, symbol, side) =>
  ["Cancel", [[49, client], [41, of], [11, name], [55, symbol], [54, side], [60, "20261224-12:00:00"]]];

// (another program: {program, descriptor, service} before the options)
export class Server {
  constructor(dir, name, at, ...args) {
    const of = typeof args[0] === "object" ? args.shift() : {};
    const { program = "examples/exchange/exchange.ray", descriptor = "examples/exchange/fix.binpb", service = "fix.Exchange", env = {} } = of;
    Object.assign(this, { name, service, env, web: `http://localhost:${at}`, grpc: `http://localhost:${at + 1}`, journal: `${dir}/${name}.journal`, log: `${dir}/${name}.log` });
    this.args = [`--addr=localhost:${at}`, `--grpc=localhost:${at + 1}`, `--descriptor_set=${descriptor}`, `--journal=${this.journal}`, ...args, program];
  }
  // starts it: false if it ends instead
  async start(...more) {
    const log = openSync(this.log, "a");
    const from = readFileSync(this.log, "utf8").length;
    const p = (this.proc = spawn(raisin, [...serve, ...more, ...this.args], { stdio: ["ignore", log, log], env: { ...process.env, ...this.env } }));
    running.add(p);
    this.ended = new Promise((r) => p.on("exit", (code, signal) => (running.delete(p), r(code ?? signal))));
    for (let k = 0; k < 1200; k++) { // (the first start may compile the server)
      if (readFileSync(this.log, "utf8").slice(from).includes(`raisin: http://`)) break;
      if (p.exitCode !== null) return false;
      await sleep(100);
    }
    this.connect();
    return true;
  }
  connect() {
    this.session = http2.connect(this.grpc);
    this.session.on("error", () => {});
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
      // (a server that is given another part closes its connections: a client makes another)
      if (this.session.closed || this.session.destroyed) this.connect();
      let r;
      try {
        r = this.session.request({ ":method": "POST", ":path": `/${this.service}/${method}`, "content-type": "application/grpc", te: "trailers" });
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

export const symbols = ["ACME", "BOLT", "CORK", "DUNE", "ECHO", "FERN", "GOLD", "HALO", "IRIS", "JADE", "a&b/é"];

// Its reports, by symbol, and what each request was answered.
export async function trade(s, { bad, same }) {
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
