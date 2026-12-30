// Test of several copies of a server (EXTENSIONS.md, "Backups"):
//
//   node tests/copies.mjs [PART [OPTION...]]
//
// (PART: ledger, caller, keeper, checks, cut, pages, rollback or
// upgrade; OPTION: raisinserve's, for ledger and pages)
//
// Three servers (--join) have copies of tests/copies/ledger.ray, which numbers orders: one
// leads, one runs the program too, and one only keeps the journal. They get orders
// from clients (host/serve/copiesclient) while one after another is killed,
// stopped, or held for longer than the others wait: every order that was
// answered must be there, once, and the copies' journals must be the same.
// One that lost its files, one that was away for long, and one whose journal was
// changed get the others' journal.
// Then three copies of tests/grpc/caller.ray, whose leader is killed while a
// call to another server waits: the next one is told that it failed. Then the same
// program again, whose copies get what they lack from the one that only keeps the journal. Then copies
// that compare their states after every order, and start again. Then copies
// whose leader is cut off from the others (RAISINSERVE_CUT) again and again. Then copies
// that are asked for pages, while a form is posted
// and they are killed, held and stopped: no page may lack what was posted before
// it was asked for. Last, a
// program that is rolled back while clients place orders; and one that is upgraded, also while a copy is away or killed.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
process.chdir(root);
const dir = `out/copies${process.argv[2] ? "-" + process.argv[2] : ""}`;
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const base = Number(process.env.COPIES_PORT ?? 18640);
// how long to wait for what must happen, in ms: long, as a busy machine takes
// its time, and only a failure waits so long
const patience = Number(process.env.COPIES_PATIENCE ?? 180000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const bad = (text) => {
  console.log(`copies: FAIL: ${text}`);
  failed = true;
};
const same = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) bad(`${what}: got ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};
for (const cmd of ["copiesclient", "healthclient"]) {
  execFileSync("go", ["build", "-o", join(root, "out", cmd), `./serve/${cmd}`], { cwd: "host", stdio: "inherit" });
}

// raisinserve, or "bin/raisin serve", which has no copies that only keep the journal, and no list of servers but the log's
const [command, ...first_] = (process.env.RAISINSERVE ?? "bin/raisinserve").split(" ");
const zig = first_.length > 0;
const only = process.argv[2]; // (a part's name)
const options = process.argv.slice(3); // (raisinserve's, for ledger)
const running = new Set();
["SIGINT", "SIGTERM"].forEach((s) => process.on(s, () => process.exit(1)));
process.on("exit", () => running.forEach((p) => p.kill("SIGKILL")));

class Copies {
  constructor(name, at, args) {
    Object.assign(this, { name, args, http: [1, 2, 3].map((i) => at + i), grpc: [4, 5, 6].map((i) => at + i), peers: [7, 8, 9].map((i) => at + i), procs: [], cluster: `${dir}/${name}.cluster` });
  }
  journal(i) {
    return `${dir}/${this.name}${i}.journal`;
  }
  log(i) {
    return readFileSync(`${dir}/${this.name}${i}.log`, "utf8");
  }
  start(i, extra = [], env = {}) {
    const log = openSync(`${dir}/${this.name}${i}.log`, "a");
    const p = spawn(command, [...first_,
      `--addr=localhost:${this.http[i]}`, "--descriptor_set=examples/grpc/shop.binpb", `--journal=${this.journal(i)}`,
      `--join=localhost:${this.peers[0]}`, `--address=localhost:${this.peers[i]}`, `--cluster=${this.cluster}`,
      ...extra, ...this.args(this, i),
    ], { stdio: ["ignore", log, log], env: { ...process.env, ...env } });
    // (this.args ends with the program)
    p.from = this.log(i).length; // (what it says is after that)
    running.add(p);
    p.ended = new Promise((r) => p.on("exit", (code, signal) => (running.delete(p), r(code ?? signal))));
    this.procs[i] = p;
  }
  // starts the first, and then the others, which join it
  async begin(extra = [], env = () => ({})) {
    this.start(0, extra, env(0));
    await this.up([0]);
    for (const i of [1, 2]) {
      this.start(i, extra, env(i));
      await this.up([i]);
    }
    await until(() => this.places()?.settled, `${this.name}: three copies`);
    return this.leader();
  }
  // where the servers' list says that the copies are: the one that is to lead, the
  // one that backs it up, and the one that only keeps the journal
  places() {
    if (zig) {
      const { stdout } = spawnSync(command, [...first_, "--servers", `--cluster=${this.cluster}`, "x.ray"], { encoding: "utf8" });
      const at = [...stdout.matchAll(/^\S+:(\d+)  (leads|backs up)$/gm)].map((m) => [this.peers.indexOf(Number(m[1])), m[2]]);
      if (at.length !== 3 || !at.some((x) => x[1] === "leads")) return null;
      const [backup, keeper] = at.filter((x) => x[1] !== "leads").map((x) => x[0]);
      return { settled: true, first: at.find((x) => x[1] === "leads")[0], backup, keeper };
    }
    const all = [0, 1, 2].map((i) => {
      try {
        return JSON.parse(readFileSync(`${this.journal(i)}.cluster/state.json`, "utf8"));
      } catch {
        return { version: 0 };
      }
    });
    const { groups } = all.reduce((a, b) => (b.version > a.version ? b : a));
    if (groups?.[0].copies.length !== 3) return null;
    const at = groups[0].copies.map((c) => this.peers.indexOf(Number(c.server.split(":")[1])));
    return { settled: groups[0].settled, first: at[0], backup: at[1], keeper: at[2] };
  }
  // waits until the one leads that is to
  async ordered() {
    const { first } = this.places();
    await until(() => this.leads() === first, `${this.name}: ${first} leads`);
    return this.places();
  }
  // a signal for all processes of server i, as if it were for the machine
  signal(i, signal) {
    const of = new Map();
    for (const l of execFileSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" }).trim().split("\n")) {
      const [pid, parent] = l.trim().split(/\s+/).map(Number);
      of.set(parent, [...(of.get(parent) ?? []), pid]);
    }
    const all = [this.procs[i].pid];
    for (const pid of all) all.push(...(of.get(pid) ?? []));
    // (all are held first: one that finds another gone would stop as it is told to)
    for (const s of signal === "SIGKILL" ? ["SIGSTOP", signal] : [signal]) {
      for (const pid of all) {
        try {
          process.kill(pid, s);
        } catch {} // (it has ended)
      }
    }
  }
  async stop(i, signal = "SIGKILL") {
    if (signal === "SIGKILL") this.signal(i, signal);
    else this.procs[i].kill(signal);
    return this.procs[i].ended;
  }
  // what the page of copy i says: its status and text
  async page(i) {
    try {
      const r = await fetch(`http://localhost:${this.http[i]}/`, { signal: AbortSignal.timeout(30000) });
      // (RAISINSERVE_TELLS_COPY: which copy answered it)
      const by = this.peers.indexOf(Number(r.headers.get("answered-by")?.split(":")[1]));
      return { status: r.status, text: await r.text(), by };
    } catch {
      return { status: 0, text: "", by: -1 };
    }
  }
  // the copy that says that it leads, but for not (an index), or -1
  leads(not = -1) {
    return [0, 1, 2].findIndex((i) => {
      const p = this.procs[i];
      if (i === not || !p || p.exitCode !== null || p.signalCode !== null) return false;
      return this.log(i).slice(p.from).match(/copies: \S+ (leads|doesn't lead any more)\n/g)?.at(-1).endsWith(" leads\n");
    });
  }
  // ... once there is one
  async leader(not = -1) {
    for (let k = 0; k < 4000; k++) { // (the first start may compile the compiler and the server)
      const i = this.leads(not);
      if (i >= 0) return i;
      await sleep(50);
    }
    bad(`${this.name}: no copy leads`);
    [0, 1, 2].forEach((i) => console.log(this.log(i).split("\n").slice(-8).map((l) => `    ${i}: ${l}`).join("\n")));
    process.exit(1);
  }
  // runs raisinserve beside copy i, for a rollback or an upgrade
  ask(i, ...options) {
    return new Promise((done) => {
      const p = spawn(command, [...first_, `--journal=${this.journal(i)}`, ...options], { stdio: ["ignore", "pipe", "pipe"] });
      let text = "";
      p.stdout.on("data", (d) => (text += d));
      p.stderr.on("data", (d) => (text += d));
      p.on("exit", (status) => done({ status, text }));
    });
  }
  // waits until the servers `of`, which were started, take part
  async up(of = [0, 1, 2]) {
    for (const i of of) await until(() => this.log(i).slice(this.procs[i].from).includes("http://"), `${this.name}: the start of ${i}`);
    return this.leader();
  }
  // waits until each copy, all started, takes part, and has the same journal
  // as the others
  async settled() {
    await this.up();
    if (zig) await until(() => this.places(), `${this.name}: three copies with a vote`);
    let texts;
    for (const end = Date.now() + patience; Date.now() < end; ) {
      texts = [0, 1, 2].map((i) => readFileSync(this.journal(i), "utf8"));
      if (texts[0] === texts[1] && texts[1] === texts[2]) return texts[0];
      await sleep(100);
    }
    bad(`${this.name}: the journals differ: ${texts.map((t) => t.length)} bytes`);
    return texts[0];
  }
}

const health = (port, ...service) => execFileSync("out/healthclient", [`localhost:${port}`, ...service], { encoding: "utf8" }).trim();
const client = (copies, prefix, workers, seconds, to = [0, 1, 2], ...wait) => new Promise((done) => {
  const p = spawn("out/copiesclient", [to.map((i) => `localhost:${copies.grpc[i]}`).join(","), prefix, `${workers}`, `${seconds}`, ...wait.map(String)], { stdio: ["ignore", "pipe", "pipe"] });
  running.add(p);
  let out = "", err = "";
  p.stdout.on("data", (d) => (out += d));
  p.stderr.on("data", (d) => (err += d));
  p.on("exit", (code) => {
    running.delete(p);
    if (code !== 0) bad(`the client: ${err}`);
    done({ answers: out.split("\n").slice(0, -1), said: err.trim() });
  });
});
const numbers = (answers) => answers.map((l) => Number(l.slice(l.lastIndexOf(" ") + 1)));

const until = async (what, name) => {
  for (const end = Date.now() + patience; Date.now() < end; ) {
    if (what()) return;
    await sleep(100);
  }
  bad(`${name}: it didn't happen in ${patience / 1000} s`);
};
const lines = (c, i) => readFileSync(c.journal(i), "utf8").split("\n").length - 1;
// how many of the lines are in what copy i's log begins after
const snapshot = (c, i) => {
  if (zig) return Number(readFileSync(`${c.journal(i)}.copies/log`, "utf8").split(" ")[2]);
  const at = `${c.journal(i)}.copies/snapshots`;
  return Math.max(0, ...readdirSync(at).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(`${at}/${f}`, "utf8")).lines));
};

async function ledger() {
  const c = new Copies("ledger", base, (c, i) => [`--grpc=localhost:${c.grpc[i]}`, "--backups_log=200", "--backups_check=100", ...options, "tests/copies/ledger.ray"]);
  // waits until copy i, which lost its files, is one of the copies again
  const joined = async (i) => {
    const name = `localhost:${c.peers[i]} has caught up`;
    const before = [0, 1, 2].map((j) => c.procs[j].from);
    await until(() => [0, 1, 2].some((j) => j !== i && c.log(j).slice(before[j]).includes(name)), "joining");
    await c.settled();
  };
  const first = await c.begin();
  const { backup, keeper } = await c.ordered();
  const others = [backup, keeper];
  const pages = await Promise.all([first, ...others].map((i) => c.page(i)));
  same("the pages", [pages[0].status, pages[1], pages[2]], [200, pages[0], pages[0]]);
  // (the admins' prompt, answered by the one that leads, from its journal)
  const asked = await fetch(`http://localhost:${c.http[others[0]]}/admin/ask`, { method: "POST", body: new URLSearchParams({ question: '"one" + " question"' }) });
  same("a question at the prompt", (await asked.text()).includes("one question</pre>"), true);
  same("a component asked on its page", (await c.page(others[0])).text.includes("<p>next: 1</p>"), true);
  same("the leader's health", [health(c.grpc[first]), health(c.grpc[first], "shop.Shop"), health(c.grpc[first], "raisin.leader")], ["SERVING", "SERVING", "SERVING"]);
  same("another's", [health(c.grpc[others[0]]), health(c.grpc[others[0]], "raisin.leader")], ["SERVING", "NOT_SERVING"]);

  // whoever hasn't the servers' secret learns nothing
  const got = await new Promise((done) => {
    const s = tls.connect({ port: c.peers[first], host: "localhost", rejectUnauthorized: false });
    let text = "";
    s.on("secureConnect", () => s.write('H{"base":""}\n'));
    s.on("data", (d) => (text += d));
    s.on("error", () => done(text));
    s.on("close", () => done(text));
  });
  same("what a stranger is told", got, "");
  writeFileSync(`${dir}/other.cluster`, readFileSync(c.cluster, "utf8").replace(/^secret = .*$/m, `secret = ${"ab".repeat(32)}`));
  const other = await c.ask(first, `--cluster=${dir}/other.cluster`, "--servers");
  if (other.status !== 1 || !other.text.includes("has another secret")) bad(`what one with another secret is told: ${other.status} ${other.text}`);

  const load = client(c, "a", 4, 14);
  let at = first;
  await sleep(1000);
  await c.stop(at); // the leader, killed
  await c.leader(at);
  c.start(at);
  at = await c.up();
  await sleep(1000);
  c.signal(at, "SIGSTOP"); // the leader, held while another takes over
  const next = await c.leader(at);
  await sleep(500);
  c.signal(at, "SIGCONT");
  await sleep(1500);
  const follower = [0, 1, 2].find((i) => i !== next);
  await c.stop(follower); // another
  await sleep(500);
  c.start(follower);
  at = await c.up();
  await sleep(1000);
  same("the exit status of a leader that is stopped", await c.stop(at, "SIGTERM"), 0);
  await c.leader(at);
  c.start(at);
  const { answers, said } = await load;
  const ns = numbers(answers);
  same("the orders' numbers", [new Set(ns).size, Math.max(...ns)], [answers.length, answers.length]);
  await c.leader();
  const journal = await c.settled();
  for (const l of answers) if (!journal.includes(`"${l.split(":")[0]}"`)) bad(`an order that was answered is gone: ${l}`);

  // all stop at once, and start again; an order sent again gets its answer
  same("the exit statuses", await Promise.all([0, 1, 2].map((i) => c.stop(i, "SIGTERM"))), [0, 0, 0]);
  [0, 1, 2].forEach((i) => c.start(i));
  await c.up();
  const again = await client(c, "a", 1, 0.05);
  for (const l of again.answers) if (!answers.includes(l)) bad(`an order sent again: ${l}`);
  const more = numbers((await client(c, "b", 1, 0.05)).answers);
  same("the next order's number", more[0], answers.length + 1);

  // the one that leads is stopped, as for a new version: clients of the
  // others notice nothing but a pause
  at = await c.leader();
  const patient = client(c, "c", 3, 3, [0, 1, 2].filter((i) => i !== at));
  await sleep(1000);
  await c.stop(at, "SIGTERM");
  const seen = await patient;
  if (!seen.said.includes(" 0 sent again")) bad(`clients of the others when the leader is stopped: ${seen.said}`);
  c.start(at);
  await c.settled();

  // two of three gone: nothing is taken
  at = await c.leader();
  const [x, y] = [0, 1, 2].filter((i) => i !== at);
  await Promise.all([c.stop(x), c.stop(y)]);
  await sleep(3500);
  same("the health when two are gone", health(c.grpc[at]), "NOT_SERVING");
  same("a page when two are gone", (await c.page(at)).status, 503);
  // one that lost its files gets the others'
  rmSync(`${c.journal(x)}.copies`, { recursive: true });
  rmSync(c.journal(x));
  c.start(x);
  c.start(y);
  await c.leader();
  await joined(x);
  // ... and counts as one of the three: with it, another may fail
  await c.stop(at);
  await c.leader(at);
  let had = (await client(c, "d", 1, 0.5)).answers;

  // one that was away while the others dropped what it missed from their logs
  const start = Date.now();
  for (let k = 0; k < 20 && lines(c, x) < lines(c, at) + 450; k++) had = had.concat((await client(c, `e${k}`, 4, 1)).answers);
  const behind = () => [x, y].some((i) => snapshot(c, i) < lines(c, at) + 210);
  while (behind() && Date.now() < start + patience) await sleep(100);
  if (behind()) bad(`the logs weren't shortened in ${Date.now() - start} ms`);
  c.start(at);
  await until(() => c.log(at).slice(c.procs[at].from).includes("was away for long"), "one that was away for long");
  had = had.concat((await client(c, "f", 1, 0.5)).answers);
  const all = await c.settled();
  for (const l of had) if (!all.includes(`"${l.split(":")[0]}"`)) bad(`an order that was answered is gone: ${l}`);

  // one whose journal isn't what was agreed on is found out, and stops
  const { first: lead, backup: odd } = await c.ordered();
  await c.stop(odd, "SIGTERM");
  writeFileSync(c.journal(odd), readFileSync(c.journal(odd), "utf8").replace(/customer = "a-2-1"/, 'customer = "a-2-0"'));
  c.start(odd);
  await until(() => c.log(odd).slice(c.procs[odd].from).includes("http://"), "its start");
  await sleep(500);
  // (the copies compare after every 100 lines: --backups_check)
  let status = null;
  c.procs[odd].ended.then((s) => (status = s));
  const from = Date.now();
  for (let k = 0; status === null && Date.now() < from + patience; k++) await client(c, `g${k}`, 4, 1, [lead]);
  same("the exit status of one that differs", status, 1);
  if (!c.log(odd).includes("isn't that of the copy that leads")) bad(`what one that differs says: ${c.log(odd).slice(-1000)}`);
  rmSync(`${c.journal(odd)}.copies`, { recursive: true });
  c.start(odd); // (its journal is put aside)
  await joined(odd);
  await c.settled();
  same("the exit statuses at the end", await Promise.all([0, 1, 2].map((i) => c.stop(i, "SIGTERM"))), [0, 0, 0]);
  return `${said}; ${seen.said} at a planned stop`;
}

async function caller() {
  // (its answers wait for a form)
  const [http, grpc] = [base + 20, base + 21];
  const log = openSync(`${dir}/server.log`, "a");
  const server = spawn(command, [...first_, `--addr=localhost:${http}`, "--journal=none", "--descriptor_set=examples/grpc/shop.binpb", `--grpc=localhost:${grpc}`, "tests/grpc_once/once.ray"], { stdio: ["ignore", log, log] });
  running.add(server);
  const c = new Copies("caller", base + 10, () => [`--grpc_target=localhost:${grpc}`, "--grpc_timeout=20s", "tests/grpc/caller.ray"]);
  // the first has a journal from when it was alone
  writeFileSync(c.journal(0), 'order : struct(customer = "old", sku = "pear", id = 1)\n');
  await c.begin();
  const post = (port, path, form) => fetch(`http://localhost:${port}/${path}`, { method: "POST", body: new URLSearchParams(form), redirect: "manual" });
  const lines = async (port, n) => {
    for (const end = Date.now() + patience; ; ) {
      const text = await (await fetch(`http://localhost:${port}/`)).text();
      const got = [...text.matchAll(/<p>.*?Place (\d+)[^:]*: ([^:,]*)/g)].map((m) => `${m[1]} ${m[2]}`).sort();
      if (got.length >= n || Date.now() > end) return got;
      await sleep(100);
    }
  };
  // waits until the server has customer's request
  const came = async (customer) => {
    for (const end = Date.now() + patience; Date.now() < end && !(await (await fetch(`http://localhost:${http}/`)).text()).includes(customer); ) await sleep(50);
  };
  let { first: at, backup } = await c.ordered();
  await post(c.http[at], "order", { customer: "ann", sku: "pear" });
  await came("ann");
  await post(http, "release", { Place_request_id: "1" });
  same("a call", await lines(c.http[at], 1), ["2 ann"]);
  await post(c.http[backup], "order", { customer: "bob", sku: "pear" });
  await came("bob");
  await c.stop(at);
  const next = await c.leader(at);
  same("a call whose copy was killed", await lines(c.http[next], 2), ["2 ann", "3 UNAVAILABLE"]);
  c.start(at);
  await post(c.http[next], "order", { customer: "cy", sku: "pear" });
  await came("cy");
  await post(http, "release", { Place_request_id: "3" });
  same("the next call", await lines(c.http[next], 3), ["2 ann", "3 UNAVAILABLE", "4 cy"]);
  await c.settled();
  await c.stop(next, "SIGTERM");
  same("after another change", await lines(c.http[await c.leader(next)], 3), ["2 ann", "3 UNAVAILABLE", "4 cy"]);
  server.kill();
}

// The third copy only keeps the journal. The second, away while the others go
// on for long, and back when the first is gone, gets all from it.
async function keeper() {
  const [http, grpc] = [base + 80, base + 81];
  const log = openSync(`${dir}/keeper-server.log`, "a");
  const server = spawn(command, [...first_, `--addr=localhost:${http}`, "--journal=none", "--descriptor_set=examples/grpc/shop.binpb", `--grpc=localhost:${grpc}`, "tests/grpc_once/once.ray"], { stdio: ["ignore", log, log] });
  running.add(server);
  const c = new Copies("keeper", base + 70, (c) => [`--grpc_target=localhost:${grpc}`, "--grpc_timeout=60s", "--backups_log=5", "tests/grpc/caller.ray"]);
  const post = (port, path, form) => fetch(`http://localhost:${port}/${path}`, { method: "POST", body: new URLSearchParams(form), redirect: "manual" });
  const requests = async () => (await (await fetch(`http://localhost:${http}/`)).text()).match(/<p>/g)?.length ?? 0;
  const replies = (text) => [...text.matchAll(/<p>.*?Place (\d+)[^:]*: ([^:,]*)/g)].map((m) => `${m[1]} ${m[2]}`);
  const want = [];
  const says = async (what, i) => {
    let got;
    for (const end = Date.now() + patience; Date.now() < end; await sleep(100)) if ((got = replies((await c.page(i)).text)).length >= want.length) break;
    same(`keeper: ${what}`, got.sort(), [...want].sort());
  };
  let n = 0;
  // an order at copy i, whose call is answered, or waits
  const order = async (i, answered = true) => {
    const customer = `c${++n}x`;
    same("keeper: the status of a post", (await post(c.http[i], "order", { customer, sku: "pear" })).status, 303);
    for (const end = Date.now() + patience; Date.now() < end && !(await (await fetch(`http://localhost:${http}/`)).text()).includes(customer); ) await sleep(50);
    if (answered) {
      await post(http, "release", { Place_request_id: `${n}` });
      want.push(`${n} ${customer}`);
      await says("a reply", i);
    }
  };
  // what is beside copy i's journal: its release, what that sent, and its calls that are over
  const beside = (i) => {
    const at = c.journal(i);
    const release = readFileSync(`${at}.releases/current`, "utf8").trim();
    const records = (f) => [...new Set(readFileSync(f, "utf8").trim().split("\n"))];
    const calls = records(`${at}.calls`).map((l) => JSON.parse(l));
    return [release, JSON.parse(readFileSync(`${at}.releases/${release}/release.json`, "utf8")).id, records(`${at}.releases/${release}/sent`).sort(),
      [...new Set(calls.map((r) => r.known ?? r.done).filter((k) => k))].sort()];
  };
  const like = async (what, i) => {
    for (const end = Date.now() + 10000; JSON.stringify(beside(i)) !== JSON.stringify(beside(2)) && Date.now() < end; ) await sleep(100);
    same(`keeper: what is beside the journal, ${what}`, beside(2), beside(i));
    if (beside(2)[2].length === 0 || beside(2)[3].length === 0) bad("keeper: nothing is beside its journal");
  };

  await c.begin();
  same("keeper: the copies' places", await c.ordered(), { settled: true, first: 0, backup: 1, keeper: 2 });
  await order(0);
  await order(1);
  await c.settled();
  await c.stop(1);
  for (let k = 0; k < 12; k++) await order(0);
  await like("next to the first", 0);
  // (until the log no longer has what the second missed: only the journal does)
  await until(() => snapshot(c, 0) > 20 && snapshot(c, 2) > 20, "keeper: the log is cut");
  await order(0, false);
  want.push(`${n} UNAVAILABLE`);
  const made = await requests();
  await c.stop(0);
  await sleep(1000);
  c.start(1);
  same("keeper: which leads", await c.leader(), 1);
  if (!c.log(1).includes("it goes on from another's journal")) bad("keeper: the second wasn't sent the journal");
  if (!c.log(2).includes("it gives them those")) bad("keeper: it had nothing to give");
  await says("after the others changed places", 1);
  same("keeper: requests made again", await requests(), made);
  await order(1);
  await like("next to the second", 1);

  // the first is back, and the third loses its files
  c.start(0);
  await c.ordered();
  same("keeper: which leads, when the first is back", c.leads(), 0);
  await c.settled();
  await c.stop(2);
  await order(0);
  for (const f of readdirSync(dir)) if (f.startsWith("keeper2.journal")) rmSync(join(dir, f), { recursive: true });
  c.start(2);
  await until(() => c.log(0).slice(c.procs[0].from).includes(`localhost:${c.peers[2]} has caught up`), "keeper: joining");
  await order(0);
  await c.settled();
  await like("after it lost its own", 0);
  // it alone has the last events, and no program: another gets them all the same
  await c.stop(1, "SIGTERM");
  await order(0);
  await c.stop(0);
  c.start(1);
  same("keeper: which leads, when it had more", await c.leader(), 1);
  await says("when it had more", 1);
  same("keeper: the exit statuses", await Promise.all([1, 2].map((i) => c.stop(i, "SIGTERM"))), [0, 0]);

  // with nothing but its files, a server that runs alone has all
  for (const f of readdirSync(dir)) {
    const ext = f.startsWith("keeper2.journal") && f.slice("keeper2.journal".length);
    if (typeof ext === "string" && ![".copies", ".cluster", ".lock"].some((e) => ext.startsWith(e))) cpSync(join(dir, f), join(dir, `keeper3.journal${ext}`), { recursive: true });
  }
  const alone = spawn(command, [...first_, `--addr=localhost:${c.http[2]}`, "--descriptor_set=examples/grpc/shop.binpb", `--journal=${dir}/keeper3.journal`, `--grpc_target=localhost:${grpc}`, "tests/grpc/caller.ray"], { stdio: ["ignore", log, log] });
  running.add(alone);
  await says("a server with its files", 2);
  same("keeper: requests made by that one", await requests(), made + 4);
  alone.kill();
  server.kill();
}

// The copies compare their states after every order, and one after another
// starts again: what a program says as it starts is no difference.
async function checks() {
  const c = new Copies("checks", base + 50, (c, i) => [`--grpc=localhost:${c.grpc[i]}`, "--backups_check=1", "tests/copies/ledger.ray"]);
  await c.begin();
  await client(c, "a", 1, 0.3);
  await c.settled();
  for (const i of [0, 1, 2]) {
    await c.stop(i, "SIGTERM");
    c.start(i);
    await c.up();
    await client(c, `b${i}`, 1, 0.3);
    await c.settled();
  }
  await sleep(500);
  for (const i of [0, 1, 2]) if (c.log(i).includes("isn't that of the copy that leads")) bad(`checks: ${c.log(i).slice(-1000)}`);
  same("checks: the exit statuses", await Promise.all([0, 1, 2].map((i) => c.stop(i, "SIGTERM"))), [0, 0, 0]);
}

// The leader is cut off from the others at random moments, while clients
// place orders: it may have worked on some that the others then never heard of
// (host/serve/copies.go, mend), or that the next leader has too.
async function cut() {
  const c = new Copies("cut", base + 220, (c, i) => [`--grpc=localhost:${c.grpc[i]}`, "--backups_check=20", ...(zig ? [] : ["--readers=1"]), "tests/copies/ledger.ray"]);
  const file = (i) => `${dir}/cut${i}`;
  await c.begin([], (i) => ({ RAISINSERVE_CUT: file(i) }));
  const load = client(c, "a", 6, 20);
  let done = false;
  load.then(() => (done = true));
  let times = 0;
  while (!done) {
    await sleep(300 + 700 * Math.random());
    const at = await c.leader();
    writeFileSync(file(at), "");
    await c.leader(at);
    await sleep(300 * Math.random());
    rmSync(file(at));
    times++;
    const page = await c.page(at);
    if (page.status !== 200 && page.status !== 503) bad(`cut: a page: ${page.status}`);
  }
  const { answers, said } = await load;
  const ns = numbers(answers);
  same("cut: the orders' numbers", new Set(ns).size, answers.length);
  const journal = await c.settled();
  for (const l of answers) if (journal.split(`"${l.split(":")[0]}"`).length < 2) bad(`cut: an order that was answered is gone: ${l}`);
  const pages = await Promise.all([0, 1, 2].map((i) => c.page(i)));
  same("cut: the copies' pages", new Set(pages.map((p) => p.text)).size, 1);
  const logs = [0, 1, 2].map((i) => c.log(i)).join("");
  if (logs.includes("isn't that of the copy that leads")) bad(`cut: the copies differ: ${logs.slice(-2000)}`);
  const again = logs.split("was started again without that").length - 1;
  if (again === 0) bad(`cut: the leader was never in the middle of an event, in ${times} times`);
  const stop = async () => same("cut: the exit statuses", await Promise.all([0, 1, 2].map((i) => c.stop(i, "SIGTERM"))), [0, 0, 0]);
  await stop();
  // as after a machine went down before the journal was on disk (only the
  // copies' log is synced for each line): it lacks the last lines, or has something else there
  const end = journal.length - 200;
  writeFileSync(c.journal(0), journal.slice(0, end));
  writeFileSync(c.journal(1), journal.slice(0, end) + "\0".repeat(150) + "\n" + "\0".repeat(49));
  [0, 1, 2].forEach((i) => c.start(i));
  if ((await c.settled()).slice(0, journal.length) !== journal) bad("cut: a journal that lost its end has another now");
  await stop();
  return `${answers.length} orders through ${times} cuts, ${again} in the middle of one (${said})`;
}

// Each copy answers pages (EXTENSIONS.md, "Backups"): an answer
// says which did (RAISINSERVE_TELLS_COPY), and the template which release's it is.
async function pages() {
  const at = (i) => `${dir}/pages${i}`;
  const template = (i, says) => writeFileSync(`${at(i)}/index.html`, `<i>${says}</i><p>$note</p><b $for="noted(1)">$noted.text</b><form method="post" action="/note"><input name="note"></form>`);
  for (const i of [0, 1, 2]) {
    mkdirSync(at(i));
    writeFileSync(`${at(i)}/p.ray`, 'give take note : "0"\n\ngive def noted(times = 1):\n    return:\n        text: note * times\n');
    template(i, "first");
  }
  const c = new Copies("pages", base + 60, (c, i) => ["--backups_log=200", ...options, `${at(i)}/p.ray`]);
  const post = async (i, note) => {
    try {
      const r = await fetch(`http://localhost:${c.http[i]}/note`, { method: "POST", body: new URLSearchParams({ note }), redirect: "manual", signal: AbortSignal.timeout(30000) });
      return r.status === 303;
    } catch {
      return false;
    }
  };
  const read = async (i) => {
    const { status, text, by } = await c.page(i);
    if (status === 200 && text.match(/<p>(.*)<\/p>/)[1] !== text.match(/<b>(.*)<\/b>/)[1]) bad(`pages: a component asked on a page says another moment: ${text}`);
    return status !== 200 ? null : { by, says: text.match(/<i>(.*)<\/i>/)[1], note: Number(text.match(/<p>(.*)<\/p>/)[1]) };
  };
  const tells = { RAISINSERVE_TELLS_COPY: "1" };
  await c.begin([], () => tells);
  let { first: lead, backup, keeper } = await c.ordered();
  let note = 0;
  // on a quiet server
  const slow = [];
  for (let k = 0; k < 30; k++) {
    const i = [backup, keeper][k % 2];
    if (!(await post(k % 3, ++note))) bad("pages: a post was refused");
    const from = performance.now();
    same("pages: right after a post", await read(i), { by: i === keeper && !zig ? lead : i, says: "first", note });
    slow.push(performance.now() - from);
    await sleep(k % 5 * 30);
  }
  slow.sort((x, y) => x - y);
  // the admin's pages are of the copy that leads
  same("pages: the admin's", (await fetch(`http://localhost:${c.http[backup]}/admin/`)).status, 200);

  // while copies come and go
  let done = false, posted = note, wrong = 0;
  const seen = [0, 0, 0]; // the pages that each copy answered itself
  const asked = [0, 0, 0]; // the pages that each was asked for, and answered (itself or not)
  const writer = async () => {
    for (let k = 0; !done; k++) {
      const n = ++note;
      if (await post(k % 3, n)) posted = n;
      if (k % 20 === 0) await sleep(100);
    }
  };
  const reader = async (i) => {
    while (!done) {
      const least = posted;
      const got = await read(i);
      if (got === null) await sleep(20);
      else if (got.note < least && ++wrong < 5) bad(`pages: copy ${i} (${got.by} answered) showed ${got.note} after ${least} was posted`);
      else {
        asked[i]++;
        if (got.by === i) seen[i]++;
      }
    }
  };
  const work = [writer(), ...[0, 1, 2, 0, 1, 2].map(reader)];
  await sleep(1500);
  lead = await c.leader();
  c.signal(lead, "SIGSTOP");
  await c.leader(lead);
  await sleep(500);
  c.signal(lead, "SIGCONT");
  await sleep(1500);
  lead = await c.leader();
  await c.stop(lead);
  await c.leader(lead);
  await sleep(1000);
  c.start(lead, [], tells);
  await c.up();
  await sleep(1000);
  // one that is started with other pages goes on with those that the others have
  ({ first: lead } = await c.ordered());
  await c.stop(backup, "SIGTERM");
  template(backup, "new");
  c.start(backup, [], tells);
  await c.up();
  const newer = backup;
  done = true;
  await Promise.all(work);
  // Each copy that runs the program answered pages itself, while the others
  // came and went (how many depends on the machine: a busy one makes a
  // backup pass more of them on, those it waits for over 250 ms)
  if (seen.some((n, i) => i !== keeper && n === 0)) {
    bad(`pages: of the pages asked of each copy (${asked}), it answered ${seen} itself (copy ${keeper} only keeps the journal)`);
    [0, 1, 2].forEach((i) => console.log(c.log(i).split("\n").slice(-8).map((l) => `    ${i}: ${l}`).join("\n")));
  }
  const { by, says } = await read(newer) ?? {};
  same("pages: with other pages", { by, says }, { by: newer, says: "first" });
  await c.settled();

  // two of three gone: the one that is left can't know what was posted
  await Promise.all([0, 1, 2].filter((i) => i !== newer).map((i) => c.stop(i)));
  same("pages: with two gone", (await c.page(newer)).status, 503);
  same("pages: the exit status", await c.stop(newer, "SIGTERM"), 0);
  return `${seen.reduce((x, y) => x + y)} pages, one after a post in ${slow[15].toFixed(1)} ms`;
}

// The program is rolled back (EXTENSIONS.md, "Rolling back") while clients
// place orders: every copy goes back to the old release at the same event.
async function rollback(name = "rollback", at = base + 30) {
  const src = `${dir}/${name}`;
  mkdirSync(src);
  const program = `take a Place_request

give an order:
    id Place_request_id: Place_request.id
    customer: Place_request.customer

give a Place_response:
    id Place_request_id: Place_request.id
    status: "%s is 1" % Place_request.customer
    total_qty: 1
    skus: []
`;
  const page = (version) => writeFileSync(`${src}/index.html`, `<h1>${version}</h1><p $for="order">$order.customer</p>`);
  writeFileSync(`${src}/p.ray`, program);
  page("old");
  const c = new Copies(name, at, (c, i) => [`--grpc=localhost:${c.grpc[i]}`, "--backups_log=200", "--backups_check=100", `${src}/p.ray`]);
  const back = (i, ...options) => c.ask(i, ...options);
  const pages = async (what, version, answers) => {
    // (each is asked while it leads, as the others pass it on)
    const { status, text } = await c.page(await c.leader());
    if (status !== 200 || !text.includes(`<h1>${version}</h1>`)) bad(`${name}: ${what}: ${status} ${text.slice(0, 200)}`);
    const there = new Set([...text.matchAll(/<p>([^<]*)/g)].map((m) => m[1]));
    for (const l of answers) if (!there.has(l.split(":")[0])) return bad(`${name}: ${what}: an order that was answered is gone: ${l}`);
  };
  await c.begin();
  let answers = (await client(c, "a", 2, 0.5)).answers;
  // a new version, which one copy is started with: it runs the old one, as
  // the others do, until all are upgraded
  writeFileSync(`${src}/p.ray`, program.replace("Place_request.customer\n", "Place_request.customer\n    version: 2\n"));
  await c.stop(0, "SIGTERM");
  c.start(0);
  await c.up();
  if (!c.log(0).includes("the copies run release 1, not the program given")) bad(`${name}: a copy started with another program: ${c.log(0)}`);
  await pages("before the upgrade", "old", answers);
  page("new");
  const upgraded = await back(0, "--upgrade", `${src}/p.ray`);
  if (upgraded.status !== 0 || !upgraded.text.includes("Upgraded: release 2 takes the place of release 1")) bad(`${name}: the upgrade: ${upgraded.status} ${upgraded.text}`);
  await pages("the new release", "new", answers);
  answers = answers.concat((await client(c, "b", 2, 0.5)).answers);
  await sleep(300);
  // asked of one that doesn't lead, while another is away
  const { first: lead, backup: asked, keeper: away } = await c.ordered();
  const check = await back(asked, "--rollback=check");
  if (check.status !== 0) bad(`${name}: the check: ${check.text}`);
  await c.stop(away);
  // (the program starts again meanwhile, which can take a busy machine long)
  const load = client(c, "c", 3, 6, [asked, lead], 60);
  await sleep(1000);
  const done = await back(asked, "--rollback");
  if (done.status !== 0 || !done.text.includes("The copies of the server go on from there")) bad(`${name}: the rollback: ${done.status} ${done.text}`);
  c.start(away); // (it gets what the others went back to)
  const during = await load;
  answers = answers.concat(during.answers);
  if (!during.said.includes(" 0 sent again")) bad(`${name}: clients during the rollback: ${during.said}`);
  await pages("after the rollback", "old", answers);
  await c.settled();
  const again = await back(asked, "--rollback=accept:0");
  if (again.status !== 1 || !again.text.includes("no problem to accept")) bad(`${name}: what isn't needed: ${again.status} ${again.text}`);
  // the others lead, with the same state
  await c.stop(lead);
  await c.leader(lead);
  await pages("another that leads", "old", answers);
  answers = answers.concat((await client(c, "d", 2, 1, [asked, away])).answers);
  // ... and one that lost its files has the release too
  rmSync(`${c.journal(lead)}.copies`, { recursive: true });
  rmSync(c.journal(lead));
  c.start(lead);
  await until(() => [asked, away].some((i) => c.log(i).includes(`localhost:${c.peers[lead]} has caught up`)), `${name}: joining`);
  await c.settled();
  const other = await c.leader();
  await c.stop(other);
  await c.leader(other);
  await pages("after another change", "old", answers);
  c.start(other);
  await c.settled();
  // all start again
  await Promise.all([0, 1, 2].map((i) => c.stop(i, "SIGTERM")));
  const offline = await back(0, "--rollback");
  if (offline.status !== 1 || !offline.text.includes("start them first")) bad(`${name}: a rollback of one that doesn't run: ${offline.text}`);
  [0, 1, 2].forEach((i) => c.start(i));
  await c.up();
  await pages("after a restart", "old", answers);
  same(`${name}: the exit statuses`, await Promise.all([0, 1, 2].map((i) => c.stop(i, "SIGTERM"))), [0, 0, 0]);
}

// The program is upgraded (EXTENSIONS.md, "Upgrading a server") while clients
// place orders. Each copy has the program in a directory of its own. What an
// order was answered is a fact, its fee, which stays; what follows from it is
// as the new version says, at each copy.
async function upgrade() {
  const at = (i) => `${dir}/upgrade${i}`;
  const write = (i, v, more = "") => {
    mkdirSync(at(i), { recursive: true });
    writeFileSync(`${at(i)}/p.ray`, `take a Place_request

give an order:
    id Place_request_id: Place_request.id
    customer: Place_request.customer
    fee: Place_request.id * ${v}
    after: order.fee * 10 + ${v}
${more}
give a Place_response:
    id Place_request_id: Place_request.id
    status: "%s is %d" % (Place_request.customer, Place_request.id * ${v})
    total_qty: 1
    skus: []
`);
    writeFileSync(`${at(i)}/index.html`, `<h1>${v}</h1><p $for="order">$order.customer $order.fee $order.after</p>`);
  };
  const c = new Copies("upgrade", base + 90, (c, i) => [`--grpc=localhost:${c.grpc[i]}`, "--backups_log=200", "--backups_check=50", `${at(i)}/p.ray`]);
  const up = (i, ...options) => c.ask(i, "--upgrade", ...options, `${at(i)}/p.ray`);
  const all = [0, 1, 2];
  let answers = [];
  // is each copy at version v, with every order as it was answered?
  const like = async (what, v, fee = (n) => n) => {
    for (const i of all) {
      const { status, text } = await c.page(i);
      if (status !== 200 || !text.includes(`<h1>${v}</h1>`)) return bad(`upgrade: ${what}: copy ${i}: ${status} ${text.slice(0, 100)}`);
      const rows = new Map([...text.matchAll(/<p>(\S+) (\d+) (\d+)/g)].map((m) => [m[1], [Number(m[2]), Number(m[3])]]));
      for (const [k, [f, after]] of rows) if (after !== f * 10 + v) return bad(`upgrade: ${what}: copy ${i}: ${k}, whose fee is ${f}: ${after}`);
      for (const l of answers) {
        const got = rows.get(l.split(":")[0])?.[0];
        if (got !== fee(numbers([l])[0])) return bad(`upgrade: ${what}: copy ${i}: ${l}: ${got}`);
      }
    }
    // (the same release, and what it sent)
    same(`upgrade: ${what}: the copies' releases`, new Set(all.map((i) => {
      const n = readFileSync(`${c.journal(i)}.releases/current`, "utf8").trim();
      return `${n} ${JSON.parse(readFileSync(`${c.journal(i)}.releases/${n}/release.json`, "utf8")).id}`;
    })).size, 1);
  };
  all.forEach((i) => write(i, 1));
  await c.begin();
  let { first: lead, backup: asked, keeper: away } = await c.ordered();
  answers = (await client(c, "a", 2, 0.5)).answers;

  // only the machine of one that doesn't lead has the new version
  write(asked, 2);
  const other = await up(asked);
  if (other.status !== 1 || !other.text.includes(`isn't the same on localhost:${c.peers[lead]}, which leads, as on localhost:${c.peers[asked]}`)) bad(`upgrade: with another program where it leads: ${other.status} ${other.text}`);
  // one that can't go on from the state
  all.forEach((i) => write(i, 2, "    note: Place_request.customer\n"));
  for (const i of [asked, lead]) {
    const no = await up(i);
    if (no.status !== 1 || !no.text.includes("order.note")) bad(`upgrade: one that isn't releasable: ${no.status} ${no.text}`);
  }
  // under load, while the third is away
  all.forEach((i) => write(i, 2));
  const check = await up(asked, "--upgrade=check");
  if (check.status !== 0 || !check.text.includes("Nothing was changed")) bad(`upgrade: the check: ${check.status} ${check.text}`);
  await c.stop(away);
  const load = client(c, "b", 3, 6, [asked, lead], 60);
  await sleep(1000);
  const done = await up(asked);
  if (done.status !== 0 || !done.text.includes("order.fee keeps its old values") || !done.text.includes("The copies of the server go on from there")) bad(`upgrade: ${done.status} ${done.text}`);
  c.start(away);
  const during = await load;
  answers = answers.concat(during.answers);
  if (!during.said.includes(" 0 sent again")) bad(`upgrade: clients meanwhile: ${during.said}`);
  await c.settled();
  await like("the new version", 2);

  // one that starts with yet another version runs what the others do
  write(away, 9);
  await c.stop(away, "SIGTERM");
  c.start(away);
  await c.settled();
  await like("one with another program", 2);
  write(away, 2);

  // the one that leads, or another, is killed in the middle: all go over, or none
  let v = 2, went = 0;
  for (const [k, ms] of [100, 1500, 2000, 2300, 2600, 3000].entries()) {
    all.forEach((i) => write(i, v + 1));
    lead = await c.up();
    const next = all.find((i) => i !== lead);
    const victim = k % 3 === 2 ? next : lead;
    const load = client(c, `k${k}x`, 2, 5, all, 60);
    const ended = up(lead);
    await sleep(ms);
    await c.stop(victim);
    await ended;
    await sleep(300);
    c.start(victim);
    answers = answers.concat((await load).answers);
    await c.settled();
    const now = Number((await c.page(lead)).text.match(/<h1>(\d+)/)?.[1]);
    if (now === v + 1) went++;
    else if (now !== v) bad(`upgrade: after a kill: version ${now}, of ${v} and ${v + 1}`);
    if (now === v) {
      const again = await up(await c.leader()); // (nothing is in its way)
      if (again.status !== 0) bad(`upgrade: again, after a kill: ${again.status} ${again.text}`);
    }
    v++;
    await like(`after a kill (${ms} ms)`, v);
  }

  // one that lost its files, and --replay, which works the fees out again
  const lost = all.find((i) => i !== lead);
  await c.stop(lost);
  for (const f of readdirSync(dir)) if (f.startsWith(`upgrade${lost}.journal`)) rmSync(join(dir, f), { recursive: true });
  c.start(lost);
  await until(() => all.some((i) => i !== lost && c.log(i).includes(`localhost:${c.peers[lost]} has caught up`)), "upgrade: joining");
  await c.settled();
  await like("one that lost its files", v);
  for (const i of all) if (c.log(i).includes("isn't that of the copy that leads")) bad(`upgrade: the copies differ: ${c.log(i).slice(-1000)}`);
  same("upgrade: the exit statuses", await Promise.all(all.map((i) => c.stop(i, "SIGTERM"))), [0, 0, 0]);
  return `${answers.length} orders through ${v - 1} upgrades, ${went} of which survived a kill`;
}

// what --servers says of each, by its place: "leads", "backs up", ... "(away)"
const does = async (c) => {
  const { text } = await c.ask([0, 1, 2].find((i) => c.procs[i]?.exitCode === null && c.procs[i].signalCode === null), `--cluster=${c.cluster}`, "--servers", "x.ray");
  return c.peers.map((p) => text.match(new RegExp(`^\\S+:${p}  (.*)$`, "m"))?.[1]);
};
const doing = async (what, c, want) => {
  let got;
  for (const end = Date.now() + patience; Date.now() < end; await sleep(100)) if (JSON.stringify((got = await does(c))) === JSON.stringify(want)) return;
  bad(`${what}: the servers are ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};
const failover = (c, i, ...options) => c.ask(i, `--cluster=${c.cluster}`, ...options, "x.ray");
const orders = async (c, prefix, to, seconds = 0.5) => (await client(c, prefix, 2, seconds, to)).answers;
const journals = async (c, what, of, had) => {
  let texts;
  for (const end = Date.now() + patience; Date.now() < end; await sleep(100)) if (new Set((texts = of.map((i) => readFileSync(c.journal(i), "utf8")))).size === 1) break;
  if (new Set(texts).size !== 1) bad(`${what}: the journals differ: ${texts.map((t) => t.length)} bytes`);
  const lost = had.filter((l) => !texts[0].includes(`"${l.split(":")[0]}"`));
  if (lost.length > 0) bad(`${what}: ${lost.length} orders that were answered are gone: ${lost.slice(0, 3)}`);
};

// Two servers: neither can tell whether the other failed, so somebody says which is to lead
async function two() {
  const c = new Copies("two", base + 240, (c, i) => [`--grpc=localhost:${c.grpc[i]}`, "--backups_check=100", "tests/copies/ledger.ray"]);
  for (const i of [0, 1]) {
    c.start(i);
    await c.up([i]);
  }
  await doing("two", c, ["leads", "backs up", undefined]);
  let had = await orders(c, "a", [0, 1]);
  await journals(c, "two", [0, 1], had);
  same("--failover when one leads", (await failover(c, 1, "--failover")).status, 1);
  // the backup fails: the other goes on, after a while
  let load = client(c, "b", 3, 5, [0]);
  await sleep(500);
  await c.stop(1);
  let { answers, said } = await load;
  if (answers.length < 100) bad(`two: only ${answers.length} orders without the backup: ${said}`);
  had = had.concat(answers);
  await doing("without the backup", c, ["leads", "backs up: on the way  (away)", undefined]);
  // then the one that led too, with events that the other hasn't: that one is made to lead
  await c.stop(0);
  c.start(1);
  await until(() => c.log(1).slice(c.procs[1].from).includes("http://"), "two: the start of the backup");
  await sleep(1500);
  same("two: a page while none leads", (await c.page(1)).status, 503);
  const no = await failover(c, 1, "--failover");
  if (no.status !== 1 || !no.text.includes("--accept-loss")) bad(`--failover without the one that led: ${no.status} ${no.text}`);
  const yes = await failover(c, 1, "--failover", "--accept-loss");
  if (yes.status !== 0) bad(`--failover --accept-loss: ${yes.status} ${yes.text}`);
  const has = readFileSync(c.journal(1), "utf8");
  const lost = had.filter((l) => !has.includes(`"${l.split(":")[0]}"`));
  if (lost.length === 0) bad("two: the one that led had nothing that the other hasn't");
  const kept = had.filter((l) => !lost.includes(l)).concat(await orders(c, "c", [1]));
  c.start(0);
  await c.up([0, 1]);
  await doing("both again", c, ["backs up", "leads", undefined]);
  await journals(c, "both again", [0, 1], kept);
  const unconfirmed = readFileSync(`${c.journal(0)}.unconfirmed`, "utf8");
  same("the orders in .unconfirmed", lost.filter((l) => !unconfirmed.includes(`"${l.split(":")[0]}"`)), []);
  had = kept;
  // one hands over, asked or as it is stopped: nobody notices but for a pause
  load = client(c, "d", 3, 4, [0, 1]);
  await sleep(500);
  const over = await failover(c, 0, `--failover=localhost:${c.peers[1]}`);
  if (over.status !== 0 || !over.text.includes("Nothing is lost")) bad(`--failover of one that is there: ${over.status} ${over.text}`);
  ({ answers, said } = await load);
  if (!said.includes(" 0 sent again")) bad(`clients while one hands over: ${said}`);
  had = had.concat(answers);
  await doing("handed over", c, ["leads", "backs up", undefined]);
  load = client(c, "e", 3, 4, [1]);
  await sleep(500);
  same("the exit status of one that leads", await c.stop(0, "SIGTERM"), 0);
  ({ answers, said } = await load);
  if (!said.includes(" 0 sent again")) bad(`clients of the other while the one that leads is stopped: ${said}`);
  had = had.concat(answers);
  c.start(0);
  await doing("both at the end", c, ["backs up", "leads", undefined]);
  await journals(c, "at the end", [0, 1], had);
  same("two: the exit statuses", await Promise.all([0, 1].map((i) => c.stop(i, "SIGTERM"))), [0, 0]);
  return `${had.length} orders, ${lost.length} unconfirmed; ${said}`;
}

// A server that has no backup yet is upgraded, also by a start with another program, and then together with one
async function alone() {
  const src = `${dir}/alone`;
  mkdirSync(src);
  const write = (v) => {
    writeFileSync(`${src}/p.ray`, `take a Place_request

give an order:
    id Place_request_id: Place_request.id
    customer: Place_request.customer
    after: ${v}

give a Place_response:
    id Place_request_id: Place_request.id
    status: "%s is 1" % Place_request.customer
    total_qty: 1
    skus: []
`);
    writeFileSync(`${src}/index.html`, `<h1>${v}</h1><p $for="order">$order.customer $order.after</p>`);
  };
  const c = new Copies("alone", base + 270, (c, i) => [`--grpc=localhost:${c.grpc[i]}`, "--backups_check=50", `${src}/p.ray`]);
  let had = [];
  const like = async (what, v, of) => {
    for (const i of of) {
      const { status, text } = await c.page(i);
      const rows = new Map([...text.matchAll(/<p>(\S+) (\d+)/g)].map((m) => [m[1], Number(m[2])]));
      same(`alone: ${what}: copy ${i}`, [status, text.match(/<h1>(\d+)/)?.[1], had.filter((l) => rows.get(l.split(":")[0]) !== v).slice(0, 3)], [200, `${v}`, []]);
    }
  };
  const more = async (name, of) => (had = had.concat((await client(c, name, 2, 0.5, of)).answers));
  const again = async (signal) => {
    await c.stop(0, signal);
    c.start(0);
    await c.up([0]);
  };
  write(1);
  c.start(0);
  await c.up([0]);
  await more("a", [0]);
  write(2);
  const live = await c.ask(0, "--upgrade", `${src}/p.ray`);
  if (live.status !== 0) bad(`alone: the upgrade: ${live.status} ${live.text}`);
  await like("upgraded", 2, [0]);
  await more("b", [0]);
  await again("SIGKILL");
  await like("killed", 2, [0]);
  await more("c", [0]);
  write(3);
  await again("SIGTERM");
  await like("started with another program", 3, [0]);
  await again("SIGKILL"); // (with nothing new)
  await like("killed again", 3, [0]);
  await more("d", [0]);
  await again("SIGKILL");
  await like("and again", 3, [0]);
  c.start(1);
  await c.up([1]);
  await doing("alone: two", c, ["leads", "backs up", undefined]);
  await like("two", 3, [0, 1]);
  await more("e", [0, 1]);
  write(4);
  const both = await c.ask(1, "--upgrade", `${src}/p.ray`);
  if (both.status !== 0) bad(`alone: the upgrade of two: ${both.status} ${both.text}`);
  await like("two upgraded", 4, [0, 1]);
  await more("f", [1]);
  await c.stop(1);
  await more("g", [0]);
  const back = await c.ask(0, "--rollback");
  if (back.status !== 0) bad(`alone: the rollback: ${back.status} ${back.text}`);
  c.start(1); // (which was away)
  await doing("alone: two again", c, ["leads", "backs up", undefined]);
  await like("rolled back", 3, [0, 1]);
  await more("h", [1, 0]);
  await like("at the end", 3, [0, 1]);
  same("alone: the exit statuses", await Promise.all([0, 1].map((i) => c.stop(i, "SIGTERM"))), [0, 0]);
  if ([0, 1].some((i) => c.log(i).includes("only this server had"))) bad(`alone: events of one copy only: ${c.log(1)}`);
  return `${had.length} orders`;
}

// More servers than are to have a copy: the rest passes on what it is asked
async function spare() {
  const c = new Copies("spare", base + 260, (c, i) => [`--grpc=localhost:${c.grpc[i]}`, "--backups_check=100", "tests/copies/ledger.ray"]);
  c.start(0, ["--backups=1"]);
  await c.up([0]);
  for (const i of [1, 2]) {
    c.start(i);
    await until(() => c.log(i).includes("http://"), `spare: the start of ${i}`);
    await doing(`${i + 1} servers`, c, ["leads", "backs up", i === 1 ? undefined : "has no copy"]);
  }
  let had = await orders(c, "a", [2]);
  const pages = await Promise.all([0, 1, 2].map((i) => c.page(i)));
  same("spare: the pages", [pages[0].status, pages[1], pages[2]].map((x) => x.text ?? x), [200, pages[0].text, pages[0].text]);
  same("spare: the health", [health(c.grpc[2]), health(c.grpc[2], "shop.Shop"), health(c.grpc[2], "raisin.leader")], ["SERVING", "SERVING", "NOT_SERVING"]);
  // a server that is taken out makes room
  const out = await failover(c, 2, `--remove=localhost:${c.peers[1]}`);
  if (out.status !== 0) bad(`--remove: ${out.status} ${out.text}`);
  same("the exit status of one that is removed", await c.procs[1].ended, 0);
  await doing("one was removed", c, ["leads", undefined, "backs up"]);
  had = had.concat(await orders(c, "b", [2]));
  await journals(c, "one was removed", [0, 2], had);
  // none is to have a backup; and all are
  const load = client(c, "c", 3, 6, [0, 2]);
  c.start(1, ["--backups=0"]);
  await doing("--backups=0", c, ["leads", "has no copy", "has no copy"]);
  await until(() => c.log(2).includes("is to have no copy any more"), "one gives its copy up");
  const { answers, said } = await load;
  had = had.concat(answers);
  await until(() => c.log(2).split("http://").length === 3, "it goes on without a copy");
  had = had.concat(await orders(c, "d", [1, 2]));
  await c.stop(1, "SIGTERM");
  c.start(1, ["--backups=2"]);
  await doing("--backups=2", c, ["leads", "backs up", "backs up"]);
  await journals(c, "--backups=2", [0, 1, 2], had);
  await c.stop(0);
  const next = await c.leader(0);
  had = had.concat(await orders(c, "e", [1, 2]));
  c.start(0);
  await c.settled();
  await journals(c, "at the end", [0, 1, 2], had);
  same("spare: the exit statuses", await Promise.all([0, 1, 2].map((i) => c.stop(i, "SIGTERM"))), [0, 0, 0]);
  return `${had.length} orders; ${said}`;
}

const parts = { ledger, caller, ...(zig ? {} : { keeper }), checks, cut, pages, ...(zig ? { two, spare, alone } : {}), upgrade, rollback };
const said = await Promise.all(Object.keys(parts).filter((k) => !only || k === only).map((k) => parts[k]()));
if (!failed) console.log(`copies: ok (${said.filter((s) => s).join("; ")})`);
process.exit(failed ? 1 : 0);
