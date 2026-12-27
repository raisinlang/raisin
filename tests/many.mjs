// Test of a server that gets many gRPC requests at once, which it gives its
// program several in a call (host/serve/grpc.go; or --shards; EXTENSIONS.md, "Several cores"):
//
//   node tests/many.mjs [raisinserve's options: --readers=2 --shards=2]
//
// Many clients at once place orders with tests/many/orders.ray, whose orders
// can run in shards, and with tests/copies/ledger.ray, which can't be split:
// each must get the answer to its own request, or the text of its refusal.
// Pages asked for meanwhile show every order answered before, and forms are
// taken. Then the server is stopped, and killed, under load: every order
// that was answered is there when it starts again.
//
// With --readers=2, the readers answer the pages (host/serve/readers.go): also
// while the server's own process does nothing, and when one of them has died.
import { spawn } from "node:child_process";
import { mkdirSync, openSync, readdirSync, readFileSync, rmSync } from "node:fs";
import http2 from "node:http2";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const options = process.argv.slice(2);
const readers = options.some((o) => o.startsWith("--readers="));
const dir = "out/many";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const base = Number(process.env.MANY_PORT ?? 18700);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const bad = (text) => {
  if (!failed) console.log(`many: FAIL: ${text}`);
  failed = true;
};
const same = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) bad(`${what}: got ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};
const running = new Set();
process.on("exit", () => running.forEach((p) => p.kill("SIGKILL")));

class Server {
  constructor(name, at, program, ...args) {
    Object.assign(this, { name, web: `http://localhost:${at}`, grpc: `http://localhost:${at + 1}`, journal: `${dir}/${name}.journal`, log: `${dir}/${name}.log` });
    this.args = [`--addr=localhost:${at}`, `--grpc=localhost:${at + 1}`, "--descriptor_set=examples/grpc/shop.binpb", `--journal=${this.journal}`, ...options, ...args, program];
  }
  async start() {
    const log = openSync(this.log, "a");
    const p = (this.proc = spawn("bin/raisinserve", this.args, { stdio: ["ignore", log, log] }));
    running.add(p);
    this.ended = new Promise((r) => p.on("exit", (code, signal) => (running.delete(p), r(code ?? signal))));
    for (let k = 0; k < 1200; k++) { // (the first start may compile the server)
      if (await this.page().then((t) => t !== null, () => false)) return;
      if (p.exitCode !== null) break;
      await sleep(100);
    }
    console.log(`many: ${this.name} didn't start: ${readFileSync(this.log, "utf8").slice(-1000)}`);
    process.exit(1);
  }
  stop(signal) {
    this.proc.kill(signal);
    return this.ended;
  }
  async page() {
    const r = await fetch(`${this.web}/`);
    return r.status === 200 ? r.text() : null;
  }
}

// a client's connection: place(customer) is {code, text: the answer's status, or the message}
class Client {
  constructor(url) {
    this.session = http2.connect(url);
    this.session.on("error", () => {});
  }
  place(customer) {
    const name = Buffer.from(customer);
    const body = Buffer.concat([Buffer.from([0, 0, 0, 0, name.length + 2, 10, name.length]), name]);
    return new Promise((done) => {
      const gone = () => done({ code: 14, text: "" });
      let r;
      try {
        r = this.session.request({ ":method": "POST", ":path": "/shop.Shop/Place", "content-type": "application/grpc", te: "trailers" });
      } catch {
        return gone();
      }
      const got = [];
      let end = {};
      r.on("response", (h) => (end = h));
      r.on("trailers", (h) => (end = h));
      r.on("data", (d) => got.push(d));
      r.on("error", () => {});
      r.on("close", () => {
        if (end["grpc-status"] === undefined) return gone();
        const m = Buffer.concat(got).subarray(5);
        let text = decodeURIComponent(end["grpc-message"] ?? "");
        for (let i = 0; i < m.length; ) { // (OrderReply: id, status, total_qty)
          if (m[i] === 18) {
            text = m.subarray(i + 2, i + 2 + m[i + 1]).toString();
            break;
          }
          for (i++; m[i] & 128; i++);
          i++;
        }
        done({ code: Number(end["grpc-status"]), text });
      });
      r.end(body);
    });
  }
}

// n clients place orders until time is up, or the server is gone: the answers
// (enough: how many answers it goes on for, up to 30 s more, on a busy machine)
async function load(server, prefix, n, seconds, each = () => {}, enough = 0) {
  const answers = [];
  const until = Date.now() + seconds * 1000;
  await Promise.all([...Array(n).keys()].map(async (w) => {
    const c = new Client(server.grpc);
    for (let k = 0; Date.now() < until || (answers.length < enough && Date.now() < until + 30000); k++) {
      const customer = `${w % 4 === 3 && k % 5 === 4 ? "bad" : ""}${prefix}-${w}-${k}`;
      const a = await c.place(customer);
      if (a.code === 14) break;
      answers.push({ customer, ...a });
      each(customer, a);
    }
    c.session.close();
  }));
  return answers;
}

const accepted = (answers) => answers.filter((a) => a.code === 0);
const check = (name, answers) => {
  for (const { customer, code, text } of answers) {
    if (customer.startsWith("bad")) same(`${name}: a refusal`, [code, text], [3, `no order for ${customer}`]);
    else if (code !== 0 || !text.startsWith(`${customer} is `)) bad(`${name}: the answer to ${customer}: ${code} ${text}`);
  }
};
const orders = (page) => new Set([...page.matchAll(/<p>([^<]*)/g)].map((m) => m[1]));
const holds = (what, page, answers) => {
  const there = orders(page);
  for (const { text } of accepted(answers)) if (!there.has(text)) return bad(`${what}: an order that was answered is gone: ${text}`);
};

async function shards() {
  const s = new Server("orders", base, "tests/many/orders.ray");
  await s.start();
  const answered = [];
  let over = false;
  const pages = (async () => {
    for (let k = 0; !over; k++) {
      const before = answered.length;
      const page = await s.page();
      holds("a page meanwhile", page, answered.slice(0, before));
      const note = `note ${k}`;
      await fetch(`${s.web}/note`, { method: "POST", body: new URLSearchParams({ note }), redirect: "manual" });
      if (!(await s.page()).includes(`<h1>${note}</h1>`)) bad(`the page after a form: no ${note}`);
      await sleep(40);
    }
  })();
  const first = await load(s, "a", 16, 4, (customer, a) => answered.push({ customer, ...a }), 150);
  over = true;
  await pages;
  check("orders", first);
  const ids = accepted(first).map((a) => a.text.split(" is ")[1]);
  same("orders with a number of their own", new Set(ids).size, ids.length);
  if (ids.length < 100 || ids.length === first.length) bad(`too few orders, or none refused: ${ids.length} of ${first.length}`);
  same("the orders there are", orders(await s.page()).size, ids.length);

  // stopped under load: those that were taken are answered
  let under = load(s, "b", 16, 30);
  await sleep(700);
  same("the exit status", await s.stop("SIGTERM"), 0);
  let all = first.concat(await under);
  await s.start();
  holds("after a stop", await s.page(), all);
  // killed under load
  under = load(s, "c", 16, 30);
  await sleep(700);
  await s.stop("SIGKILL");
  all = all.concat(await under);
  check("orders before the end", all);
  await s.start();
  holds("after a kill", await s.page(), all);
  const last = accepted(await load(s, "d", 4, 0.3));
  const before = new Set(accepted(all).map((a) => a.text.split(" is ")[1]));
  for (const a of last) if (before.has(a.text.split(" is ")[1])) bad(`an order with another's number: ${a.text}`);
  same("the exit status at the end", await s.stop("SIGTERM"), 0);
  return all.length;
}

async function whole() {
  const s = new Server("ledger", base + 2, "tests/copies/ledger.ray");
  await s.start();
  if (options.some((o) => o.startsWith("--shards=")) && !readFileSync(s.log, "utf8").includes("run as one")) bad("ledger.ray can be split");
  const got = (await load(s, "a", 16, 2)).filter((a) => !a.customer.startsWith("bad"));
  const all = await load(s, "b", 1, 0.1);
  for (const a of got.concat(all)) if (a.code !== 0) bad(`ledger: ${a.customer}: ${a.code} ${a.text}`);
  const c = new Client(s.grpc);
  // sent again: the first answer, though others came since
  const again = await Promise.all(got.slice(0, 20).map((a) => c.place(a.customer)));
  same("orders sent again", again.map((a) => a.text), got.slice(0, 20).map((a) => a.text));
  // twice at once
  const twice = await Promise.all([0, 0, 0, 0].map(() => c.place("twice")));
  same("an order sent four times at once", new Set(twice.map((a) => a.text)).size, 1);
  c.session.close();
  const count = Number((await s.page()).match(/\d+/)[0]);
  const lines = new Set([...readFileSync(s.journal, "utf8").matchAll(/customer = ("[^"]*")/g)].map((m) => m[1]));
  same("the count", count, lines.size);
  await s.stop("SIGTERM");
  await s.start();
  same("the count after a restart", Number((await s.page()).match(/\d+/)[0]), count);
  await s.stop("SIGTERM");
  return count;
}

// The readers' part: which process answers a page.
async function reading() {
  const s = new Server("reading", base + 4, "tests/copies/ledger.ray");
  await s.start();
  const c = new Client(s.grpc);
  const place = async (customer) => same(`the order of ${customer}`, (await c.place(customer)).code, 0);
  // (/api asks no component, which would wait for the server's own process)
  const page = () => fetch(`${s.web}/api/count`).then(async (r) => (await r.text()).trim());
  const count = async (what, n) => same(what, Number((await Promise.race([page(), sleep(5000)]) ?? "none").match(/\d+/)?.[0]), n);
  // its processes that run serve.ray: its own is the first
  const procs = readdirSync("/proc").filter((p) => /^\d+$/.test(p)).map(Number).sort((a, b) => a - b).filter((p) => {
    try {
      return Number(readFileSync(`/proc/${p}/stat`, "utf8").replace(/^.*\) /, "").split(" ")[1]) === s.proc.pid &&
        readFileSync(`/proc/${p}/cmdline`, "utf8").includes("serve_node");
    } catch {
      return false; // (it has ended)
    }
  });
  same("processes", procs.length, 3);
  await place("one");
  await count("orders on a page", 1);
  await place("two");
  // (until the readers have started, the server's own answers)
  for (let left = 30, all = []; all.length < 4 || all.some((n) => n !== "2"); left--) {
    if (left === 0) return bad(`the readers' answers: ${all}`);
    process.kill(procs[0], "SIGSTOP");
    all = await Promise.all([0, 1, 2, 3].map(() => Promise.race([page(), sleep(1000)])));
    process.kill(procs[0], "SIGCONT");
    await sleep(200);
  }
  for (const [i, p] of procs.slice(1).entries()) {
    process.kill(p, "SIGKILL");
    await place(`after ${i}`);
    for (let k = 0; k < 4; k++) await count(`orders on a page with ${i + 1} dead`, 3 + i);
  }
  c.session.close();
  same("the exit status with no readers", await s.stop("SIGTERM"), 0);
}

const counts = (await Promise.all([shards(), whole(), ...(readers && process.platform === "linux" ? [reading()] : [])])).slice(0, 2);
if (!failed) console.log(`many: ok (${counts.join(" and ")} requests)`);
process.exit(failed ? 1 : 0);
