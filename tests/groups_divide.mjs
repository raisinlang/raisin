// Test of groups that are divided while they take events (raisin serve --divide=K;
// EXTENSIONS.md, "Dividing a group"; host/zig/divide.zig):
//
//   node tests/groups_divide.mjs [exchange [POINT,...]|orders|timed]
//
// exchange: three servers with two groups, which are divided again and again while orders come: each
// time the server is killed that gets to one point of it, and started again. No order that was
// answered is lost, none is in two groups, and then the exchange is as one whole server.
// orders: with a related key (examples/oms), whose prices go to both halves, and --spread.
// timed: a program whose rows end at a time of their own.
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Server, enter, symbols, trade, raisin, serve } from "./groups/exchange.mjs";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const top = "out/groups_divide";
rmSync(process.argv[2] ? `${top}/${process.argv[2]}` : top, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); // (one that ran just before may still be ending)
const base = Number(process.env.GROUPS_DIVIDE_PORT ?? 19300);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const began = Date.now();
const step = (text) => process.env.GROUPS_DIVIDE_STEPS && console.log(`${((Date.now() - began) / 1000).toFixed(1)} s: ${text}`);
let failed = false;
const bad = (text) => {
  console.log(`groups_divide: FAIL: ${text}`);
  failed = true;
};
const same = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) bad(`${what}: got ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};

class Cluster {
  // n servers of the program `of` (a Server's), the first with these options, in dir
  constructor(dir, at, n, of, ...options) {
    mkdirSync(dir, { recursive: true });
    this.dir = dir;
    this.file = `${dir}/at`; // (divide.zig's at)
    this.names = [...Array(n).keys()].map((i) => `localhost:${at + 50 + i}`);
    this.servers = this.names.map((name, i) => new Server(dir, `s${i + 1}`, at + 2 * i, { ...of, env: { RAISIN_DIVIDE_AT: this.file } }, "--backups_timeout=1s",
      `--address=${name}`, `--join=${this.names[0]}`, `--cluster=${dir}/cluster`, ...(i === 0 ? options : [])));
  }
  log(i) {
    return readFileSync(this.servers[i].log, "utf8");
  }
  async start(...at) {
    // (together: once all were stopped, one alone waits for the others)
    await Promise.all(at.map(async (i) => {
      if (await this.servers[i].start()) return;
      bad(`server ${i + 1} doesn't start: ${this.log(i).slice(-1500)}`);
      process.exit(1);
    }));
  }
  command(...args) {
    return new Promise((done) => execFile(raisin, [...serve, `--join=${this.names}`, `--cluster=${this.dir}/cluster`, ...args], (err, out, said) => done({ code: err?.code ?? 0, text: out + said })));
  }
  async until(what, test, ms = 60000) {
    for (const end = Date.now() + ms; !(await test()); await sleep(200)) if (Date.now() > end) {
      bad(`${what}: not after ${ms / 1000} s: ${(await this.command("--servers")).text}\n${this.servers.map((_, i) => this.log(i).slice(-1500)).join("\n----\n")}`);
      process.exit(1);
    }
  }
  settled() {
    return this.until("all groups have their copies", async () => {
      const { code, text } = await this.command("--servers");
      return code === 0 && (this.names.length === 1 || !/until there are/.test(text)) && !/on the way|away|no server leads|being divided/.test(text) && text.split("\n").filter((l) => l.startsWith("localhost")).length === this.names.length;
    });
  }
  // until the lead of each group stays where it is (one that was away takes it back)
  async still() {
    const leads = async () => (await this.command("--servers")).text.replace(/  (backs up|keeps).*/g, "");
    for (let was = await leads(), since = Date.now(); Date.now() - since < 8000; await sleep(500)) {
      const now = await leads();
      if (now !== was) (was = now), (since = Date.now());
    }
  }
  // kills all processes of server i, as if its machine had stopped
  async kill(i) {
    const of = new Map();
    for (const l of execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" }).trim().split("\n")) {
      const [pid, parent] = l.trim().split(/\s+/).map(Number);
      of.set(parent, [...(of.get(parent) ?? []), pid]);
    }
    const all = [this.servers[i].proc.pid];
    for (const pid of all) all.push(...(of.get(pid) ?? []));
    for (const s of ["SIGSTOP", "SIGKILL"]) for (const pid of all) {
      try {
        process.kill(pid, s);
      } catch {} // (it has ended)
    }
    await this.servers[i].ended;
  }
  // divides group k, while the server that gets to `point` is killed, and started again
  async divide(k, point) {
    if (point) writeFileSync(this.file, point);
    rmSync(`${this.file}.now`, { force: true });
    const said = this.command(`--divide=${k}`);
    let killed = null;
    if (point) {
      await this.until(`${point}: a server gets there`, () => existsSync(`${this.file}.now`));
      await sleep(50);
      killed = this.names.indexOf(readFileSync(`${this.file}.now`, "utf8"));
      await this.kill(killed);
      step(`${point}: server ${killed + 1} is killed`);
      await sleep(3000);
      await this.start(killed);
    }
    const { code, text } = await said;
    // (the server that kept the list may have been the one that was killed)
    if (code !== 0 && !(point && /nobody says|away/.test(text))) bad(`--divide=${k}${point ? `, ${point}` : ""}: ${text}`);
    await this.settled();
    step(`group ${k} is divided${point ? ` (${point})` : ""}`);
    return text;
  }
}

// requests to the cluster, until stop(): make(n) gives one, and what it is noted as
function load(cluster, workers, make) {
  let on = true;
  let n = 0;
  const out = { taken: [], refused: [], slowest: 0 };
  const done = Promise.all([...Array(workers).keys()].map(async (w) => {
    while (on) {
      const at = cluster.servers[(n + w) % cluster.servers.length];
      const [request, note] = make(++n);
      if (at.proc.exitCode !== null || at.proc.signalCode !== null) {
        await sleep(5);
        continue;
      }
      const sent = Date.now();
      const { code, text } = await at.send(request);
      out.slowest = Math.max(out.slowest, Date.now() - sent);
      if (code === 0) out.taken.push([...note, `sent at ${((sent - began) / 1000).toFixed(2)} s to ${at.name}, answered after ${Date.now() - sent} ms`]);
      else out.refused.push([note, `${code} ${text}`]), await sleep(20);
      await sleep(5);
    }
  }));
  out.stop = () => ((on = false), done);
  return out;
}

const tests = {
  async exchange() {
    const c = new Cluster(`${top}/exchange`, base, 3, {}, "--independent-by=symbol", "--groups=2");
    const whole = new Server(c.dir, "whole", base + 10);
    if (!(await whole.start())) bad("the whole server doesn't start");
    await c.start(0);
    await c.start(1, 2);
    await c.settled();
    step("three servers");
    same("a group that isn't there", (await c.command("--divide=3")).text, "raisin: there is no group 3: the servers have 2\n");

    const under = load(c, 4, (n) => [enter("CY", `N${n}`, symbols[n % symbols.length], 1, 1, 1), [symbols[n % symbols.length], `N${n}`]]);
    await sleep(1500);
    // (a stream of what all groups have ends, as one that answers it is another from then on)
    const reports = c.servers[1].send(["Reports", [[49, "ANN"]]]);
    await c.divide(1);
    same("orders refused while a group is divided", under.refused, []);
    if (under.slowest > 2000) bad(`an order took ${under.slowest} ms while a group is divided`);
    same("a stream ends when a group is divided", (await reports).code, 14);
    const check = async (what) => {
      for (const symbol of symbols) {
        const want = under.taken.filter(([s]) => s === symbol).length;
        const most = want + under.refused.filter(([[s]]) => s === symbol).length;
        for (const s of c.servers) {
          const got = (await s.book(symbol)).length;
          if (got < want) {
            const has = readdirSync(c.dir).filter((f) => /^s1\.journal\.group\d+$/.test(f)).map((f) => readFileSync(`${c.dir}/${f}`, "utf8")).join("");
            bad(`${what}: ${under.taken.filter(([b, name]) => b === symbol && !has.includes(`"${name}"`)).map(([, name, at]) => `${name} (${at})`)} lost`);
          }
          if (got < want || got > most) bad(`${what}: ${got} orders for ${symbol} at ${s.name}, not ${want} (or ${most})`);
        }
      }
    };
    let k = 2;
    for (const point of (process.argv[3] ?? "follows,going,divided,told,agreed").split(",").filter((p) => p)) await c.divide(k++, point);
    await under.stop();
    if (under.refused.some(([, why]) => !why.startsWith("14"))) bad(`orders refused: ${under.refused.find(([, why]) => !why.startsWith("14"))[1]}`);
    await check("after a kill at each point");
    step(`${under.taken.length} orders, ${under.refused.length} refused`);

    await c.still();
    const had = await Promise.all(symbols.map((s) => c.servers[0].book(s)));
    let turn = 0;
    const next = () => c.servers[turn++ % 3];
    const all = {
      send: (request, ...more) => (more.length > 0 ? c.servers[2] : next()).send(request, ...more),
      book: async (symbol) => (await next().book(symbol)).slice(had[symbols.indexOf(symbol)].length),
    };
    const a = await trade(whole, { bad, same });
    const b = await trade(all, { bad, same });
    const unnumbered = ({ code, text }) => [code, text.replace(/id \d+/g, "id")];
    for (const [k, answer] of a.answers.entries()) same(`the answer to request ${k}`, unnumbered(b.answers[k]), unnumbered(answer));
    for (const [k, reports] of a.bySymbol.entries()) same("a symbol's reports", b.bySymbol[k], reports);
    step("traded");
    // each group's copies are the same, and all of them go on after a start
    const books = async (s) => await Promise.all(symbols.map(async (symbol) => (await s.book(symbol)).join("\n")));
    const before = await books(c.servers[0]);
    for (const i of [0, 1, 2]) same("the exit status", await c.servers[i].stop("SIGTERM"), 0);
    await c.start(0, 1, 2);
    await c.settled();
    for (const s of c.servers) same(`the books at ${s.name} after all are started again`, await books(s), before);
  },
  // orders and their fills, and prices, which only name the symbol: while a group is divided, and then what it has of
  // one symbol (--spread=1: one group has the prices of each)
  async orders() {
    const oms = { program: "examples/oms/oms.ray", descriptor: "examples/oms/oms.binpb", service: "oms.Oms" };
    const c = new Cluster(`${top}/orders`, base + 100, 1, oms, "--independent-by=order_id", "--related-by=symbol", "--spread=1", "--groups=2");
    await c.start(0);
    const s = c.servers[0];
    let on = true;
    let orders = 0;
    let fills = 0;
    const refused = [];
    const prices = []; // [symbol, bid]
    const names = ["ACME", "BOLT", "CORK"];
    const send = async (...request) => {
      let got = null;
      const { code, text } = await s.send(request, (m) => (got = m));
      if (code !== 0) refused.push(`${request[0]}: ${code} ${text}`);
      await sleep(3);
      return got;
    };
    const price = async () => {
      const n = prices.length + 1;
      prices.push([names[n % 3], n]);
      await send("Price", [[1, names[n % 3]], [2, { double: n }], [3, { double: n + 1 }]]);
    };
    for (const _ of names) await price(); // (an order needs one)
    const under = Promise.all([
      ...[0, 1, 2, 3].map(async (w) => {
        for (let k = 0; on; k++) {
          const id = `${w}-${k}`;
          const symbol = names[k % 3];
          await send("Place", [[1, id], [2, symbol], [3, 1], [4, 10], [5, { double: 1 }], [6, "house"]]);
          orders++;
          for (let n = 1; n <= 3; n++, fills++) {
            const ack = await send("Fill", [[1, id], [2, 2], [3, { double: 5 }], [4, symbol]]);
            if (ack && ack[2] !== 2 * n) bad(`order ${id} (${symbol}) has ${ack[2]} filled after ${n} fills of 2`);
          }
        }
      }),
      ...[0, 1].map(async () => {
        while (on) await price();
      }),
    ]);
    const bids = (k) => [...readFileSync(`${s.journal}.group${k}`, "utf8").matchAll(/Price_request : struct\(symbol = "([A-Z]+)", bid = ([0-9.]+)/g)].map((m) => [m[1], Number(m[2])]);
    await sleep(1500);
    const of = 1 + [1, 2].findIndex((k) => bids(k).some(([b]) => b === "ACME"));
    same("a group that isn't there", (await c.command("--divide=9,ACME")).text, "raisin: there is no group 9: the servers have 2\n");
    await c.divide(of);
    await sleep(1000);
    const said = await c.command(`--divide=${of},ACME`);
    if (said.code !== 0) bad(`--divide=${of},ACME: ${said.text}`);
    await sleep(1500);
    on = false;
    await under;
    same("requests refused while groups are divided", refused.slice(0, 3), []);
    for (const symbol of names) {
      const want = prices.filter(([b]) => b === symbol).map(([, n]) => n);
      const has = [1, 2, 3, 4].map((k) => bids(k).filter(([b]) => b === symbol).map(([, n]) => n));
      const at = [1, 2, 3, 4].filter((k) => want.slice(-5).every((n) => has[k - 1].includes(n))); // (group 4 has older ones of others')
      if (at.length === 0) bad(`no group has the prices of ${symbol}`);
      if (symbol === "ACME") same("the groups with ACME's prices", at, [of, 3, 4]);
      for (const k of at) same(`the prices of ${symbol} that group ${k} has`, [...has[k - 1]].sort((a, b) => a - b), want);
      if (at.includes(4) && symbol === "ACME") same("their order in both halves", has[3].slice(-50), has[of - 1].slice(-50));
    }
    step(`${orders} orders, ${fills} fills, ${prices.length} prices`);
  },
  // forms (not gRPC), and rows that end at a time of their own: each once, though their group was divided meanwhile
  async timed() {
    const dir = `${top}/timed`;
    mkdirSync(`${dir}/deals`, { recursive: true });
    writeFileSync(`${dir}/deals/deals.ray`, `time : 0.0
take an offer on held id:
    name: ""
    seconds: 0

def due(deals, now):
    return [d.name for d in deals if d.open and d.ends <= now]

an end for d in due([d for d in previous(deal)], time):
    id name: d
    at: time

give a deal on new(offer) or matching(end):
    id name: deal.name ?? offer.name
    ends: deal.ends ?? (time + offer.seconds)
    open: end is None
    late: end.at - deal.ends if end is not None else 0.0

alarm : min([d.ends for d in deal if d.open] or [1e10])
`);
    const form = `<form method="post" action="/offer"><input name="name" required><input name="seconds" type="number" required></form>`;
    writeFileSync(`${dir}/deals/index.html`, `<p $for="deal">$deal.name $deal.open $deal.late</p>${form}`);
    const c = new Cluster(dir, base + 200, 1, {}, "--independent-by=name", "--groups=1");
    c.servers[0].args = [...c.servers[0].args.filter((a) => /^--(addr|journal|backups_timeout|address|join|cluster|independent-by|groups)=/.test(a)), `${dir}/deals/deals.ray`];
    await c.start(0);
    const s = c.servers[0];
    let n = 0;
    let on = true;
    const under = Promise.all([0, 1, 2].map(async () => {
      while (on) {
        const r = await fetch(`${s.web}/offer`, { method: "POST", redirect: "manual", body: new URLSearchParams({ name: `D${++n}`, seconds: String(1 + (n % 9)) }) });
        if (r.status !== 303) bad(`an offer: ${r.status} ${await r.text()}`);
        await sleep(10);
      }
    }));
    const rows = async () => [...(await (await fetch(`${s.web}/`)).text()).matchAll(/<p>(\S+) (\S+) (\S+)<\/p>/g)].map((m) => m.slice(1));
    await sleep(1500);
    // (the job does it, as the group was busy for three days, going by what is noted)
    const hour = Math.floor(Date.now() / 3600e3) * 3600;
    const busy = [...Array(72).keys()].flatMap((h) => {
      const mins = (n) => Array(60).fill(n);
      return [{ t: hour - 3600 * (h + 1), group: 1, role: "leads", events: mins(100), busy: mins(48000) }, { t: hour - 3600 * (h + 1), cores: 4, own: mins(900) }];
    });
    appendFileSync(`${s.journal}.load`, busy.map((n) => JSON.stringify(n) + "\n").join(""));
    const what = "group 1 is divided, as it is 80% busy in bursts: group 2 gets half of it";
    const next = (await c.command("--load")).text;
    if (!next.includes(`next change: ${what} (at about `)) bad(`--load says: ${next}`);
    same("--balance=now", await c.command("--balance=now"), { code: 0, text: `${what}\n` });
    await c.until("the job's division", async () => (await c.command("--servers")).text.includes("group 2 has half of what was group 1's\n"), 20000);
    const did = (await c.command("--load")).text;
    if (!did.includes(`${what}\n`) || !did.includes("next change: none: ")) bad(`--load says then: ${did}`);
    const now = await rows();
    same("no deal is in two groups", new Set(now.map(([name]) => name)).size, now.length);
    await c.divide(1);
    await sleep(500);
    on = false;
    await under;
    await sleep(500);
    await s.stop("SIGTERM"); // (an alarm that is due meanwhile fires late)
    await c.start(0);
    await c.until("each deal has ended", async () => (await rows()).every(([, open]) => /false/i.test(open)), 20000);
    const all = await rows();
    same("deals", all.map(([name]) => name).sort(), [...Array(n).keys()].map((k) => `D${k + 1}`).sort());
    step(`${n} deals, the last to end was ${Math.max(...all.map(([, , late]) => Number(late)))} s late`);
  },
};
for (const name of process.argv[2] ? [process.argv[2]] : Object.keys(tests)) {
  await tests[name]();
  step(`${name}: done`);
}
if (!failed) console.log("groups_divide: ok");
process.exit(failed ? 1 : 0);
