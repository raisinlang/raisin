// Test of servers that join one that was alone (--join; EXTENSIONS.md, "Backups"):
//
//   node tests/join.mjs
//
// A server that was alone goes on as the first of three, on the journal that it
// has. The program has users, a lone variable on its page, and requests that
// name no field. The one that leads is
// killed under load, others take its place, one is removed, and the last one goes on
// alone again. No order that was answered is lost.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const [command, ...first_] = (process.env.RAISIN_SERVE ?? "bin/raisin serve").split(" ");
// each server's program, as its pages are now (tests/native_serve.sh)
const built = () => /native/.test(command) && at.forEach((s) => spawnSync(command, [...first_, s.program], { env: { ...process.env, NATIVE_ONLY: 1 }, stdio: "inherit" }));
process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const dir = "out/join";
rmSync(dir, { recursive: true, force: true });
const base = Number(process.env.JOIN_PORT ?? 18880);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const bad = (text) => {
  console.log(`join: FAIL: ${text}`);
  failed = true;
};
const same = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) bad(`${what}: got ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};
const until = async (what, test) => {
  for (const end = Date.now() + 60000; Date.now() < end; await sleep(100)) if (await test()) return;
  bad(`${what}: not in 60 s`);
};
const running = new Set();
process.on("exit", () => running.forEach((p) => p.kill("SIGKILL")));

const program = `take an order on held id

give an item:
    id id: order.id
    name: order.name

give item_count : len(item)

take a user on held id:
    name: ""
    password: ""

anonymous_posts : ["user", "order"]
`;
const page = `<h1>$item_count</h1><i $for="item">$item.name</i><form method="post" action="/order"><input name="name" required></form>`;

class Server {
  constructor(i) {
    Object.assign(this, { dir: `${dir}/${i}`, web: `http://localhost:${base + i}`, address: `localhost:${base + 10 + i}` });
    this.program = `${this.dir}/shop.ray`;
    this.journal = `${this.dir}/shop.journal`;
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.program, program);
    writeFileSync(`${this.dir}/index.html`, page);
    writeFileSync(`${this.dir}/signup.html`, '<form method="post" action="/user"><input name="name" required><input type="password" name="password" required></form>');
    this.i = i;
  }
  async start(...args) {
    const log = openSync(`${this.dir}/log`, "a");
    const from = this.log().length;
    const p = spawn(command, [...first_, `--addr=localhost:${base + this.i}`, ...args, this.program], { stdio: ["ignore", log, log] });
    running.add(p);
    this.proc = p;
    this.ended = new Promise((r) => p.on("exit", (code, signal) => (running.delete(p), r(code ?? signal))));
    await until(`the start of ${this.i}`, () => p.exitCode !== null || this.log().slice(from).includes("http://"));
    this.said = () => this.log().slice(from);
    return p.exitCode === null;
  }
  log() {
    return readFileSync(`${this.dir}/log`, "utf8");
  }
  stop(signal = "SIGTERM") {
    this.proc.kill(signal);
    return this.ended;
  }
  async order(name) {
    try {
      return (await fetch(`${this.web}/order`, { method: "POST", redirect: "manual", body: new URLSearchParams({ name }), signal: AbortSignal.timeout(20000) })).status;
    } catch {
      return 0;
    }
  }
  // the page: how many orders it says, and their names
  async page() {
    try {
      const r = await fetch(this.web, { signal: AbortSignal.timeout(20000) });
      const text = await r.text();
      return { status: r.status, count: Number(text.match(/<h1>(\d+)/)?.[1]), names: [...text.matchAll(/<i>([^<]*)/g)].map((m) => m[1]) };
    } catch {
      return { status: 0, names: [] };
    }
  }
}
const run = (...args) => {
  const { status, stdout, stderr } = spawnSync(command, [...first_, ...args], { encoding: "utf8", timeout: 60000 });
  return { status, text: stdout + stderr };
};

const all = [0, 1, 2, 3].map((i) => new Server(i));
const [a, b, c, d] = all;
const names = []; // the orders that were answered
const orders = async (s, ...more) => {
  for (const name of more) {
    same(`the order ${name} at ${s.i}`, await s.order(name), 303);
    names.push(name);
  }
};
const have = async (what, ...servers) => {
  for (const s of servers) {
    const got = await s.page();
    same(`${what}: the orders at ${s.i}`, [got.status, got.count, names.filter((n) => !got.names.includes(n))], [200, got.names.length, []]);
  }
};
const release = (s) => readFileSync(`${s.journal}.releases/current`, "utf8").trim();

// alone, then the first of several
await a.start();
await orders(a, "one", "two");
same("the status of one that stops", await a.stop(), 0);
if (!(await a.start(`--join=${a.address}`))) {
  bad(`the first: ${a.log()}`);
  process.exit(1);
}
await have("the first of several", a);
await orders(a, "three");
same("the release that it runs", release(a), "1");
same("what isn't there", [existsSync(`${a.journal}.groups`), existsSync(`${a.journal}.group1`)], [false, false]);

// others, one of which has events of its own: those are put aside
writeFileSync(b.journal, 'order : struct(name = "other", id = 1)\n');
for (const s of [b, c]) {
  writeFileSync(`${s.dir}/raisin-cluster`, readFileSync(`${a.dir}/raisin-cluster`));
  if (!(await s.start(`--address=${s.address}`))) bad(`server ${s.i}: ${s.log()}`);
}
same("the events that one had", readFileSync(`${b.journal}.left/shop.journal`, "utf8").includes('"other"'), true);
const about = () => run("--servers", b.program).text;
await until("three copies", () => about().startsWith("3 servers, --backups=2\n") && ["leads", "backs up", "keeps the journal"].every((what) => about().includes(`  ${what}\n`)));
await have("three", a, b, c);
await orders(b, "four");
await orders(c, "five");
await have("three, after more", a, b, c);
same("the admin's pages", (await fetch(`${c.web}/admin/`, { redirect: "manual" })).status < 500, true);
same("what a group answers to its server only", (await fetch(`${a.web}/%25group/config`, { method: "POST" })).status, 404);
const does = (what) => all.find((s) => new RegExp(`^${s.address}  ${what}`, "m").test(about()));

// the one that leads is killed, under load
let on = true, k = 0;
const at = all.slice(0, 3);
const load = Promise.all([0, 1, 2].map(async (w) => {
  while (on) {
    const name = `load${++k}`;
    if ((await at[(w + k) % 3].order(name)) === 303) names.push(name);
    else await sleep(20);
  }
}));
await sleep(1000);
const first = does("leads");
await first.stop("SIGKILL");
await sleep(3000);
await first.start(`--address=${first.address}`);
await sleep(1500);
on = false;
await load;
await until("three again", () => !about().includes("away") && !!does("leads") && !!does("backs up$") && !!does("keeps the journal"));
await have("after a kill", ...at);
if (names.length < 50) bad(`only ${names.length} orders`);

// an upgrade and a rollback, asked beside one that doesn't lead
const back = does("backs up$"), other = at.find((s) => s !== back && s !== does("leads"));
{
for (const s of at) writeFileSync(`${s.dir}/index.html`, page.replace("<h1>", "<b>new</b><h1>"));
built();
const up = run(...["--upgrade", back.program]);
if (up.status !== 0) bad(`the upgrade: ${up.status} ${up.text}`);
// (a native server closes its connections as it goes over, which can be a moment after the one that leads)
const isNew = (s, tries = 20) => fetch(s.web).then((r) => r.text()).then((t) => t.includes("<b>new</b>"), async (e) => {
  if (!/native/.test(command) || tries === 0) throw e;
  await sleep(100);
  return isNew(s, tries - 1);
});
same("the new version's pages", await Promise.all(at.map((s) => isNew(s))), [true, true, true]);
await orders(back, "upgraded");
const no = run("--upgrade", other.program);
if (!no.text.includes("Nothing was changed")) bad(`an upgrade that changes nothing: ${no.status} ${no.text}`);
const check = run("--rollback=check", other.program);
if (check.status !== 0) bad(`the check: ${check.status} ${check.text}`);
const undone = run("--rollback", other.program);
if (undone.status !== 0) bad(`the rollback: ${undone.status} ${undone.text}`);
same("the old version's pages", await Promise.all(at.map((s) => isNew(s))), [false, false, false]);
await have("after a rollback", ...at);
}
for (const s of at) writeFileSync(`${s.dir}/index.html`, page);
built();

// a fourth has no copy, until another is removed
writeFileSync(`${d.dir}/raisin-cluster`, readFileSync(`${a.dir}/raisin-cluster`));
await d.start(`--address=${d.address}`);
if (!about().includes(`${d.address}  has no copy`)) bad(`the fourth: ${about()}`);
await have("the fourth", d);
await orders(d, "six");
const gone = does("leads");
const removed = run(`--remove=${gone.address}`, d.program);
same("--remove", [removed.status, /^\S+ is removed: .* go on$/m.test(removed.text)], [0, true]);
same("the status of the one removed", await gone.ended, 0);
const rest = all.filter((s) => s !== gone);
await orders(rest[0], "seven");
await have("after one was removed", ...rest);
same("the statuses at the end", await Promise.all(rest.map((s) => s.stop())), [0, 0, 0]);

// one of them alone again
const last = rest.find((s) => existsSync(`${s.journal}.copies`));
const refused = run("--join=none", `--addr=localhost:${base + 9}`, last.program);
if (refused.status !== 1 || !refused.text.includes("To go on with this one alone")) bad(`one of several, alone: ${refused.status} ${refused.text}`);
rmSync(`${last.journal}.cluster`, { recursive: true, force: true });
rmSync(`${last.dir}/raisin-cluster`);
const anew = run(`--join=${last.address}`, `--addr=localhost:${base + 9}`, last.program);
if (anew.status !== 1 || !anew.text.includes("was one of several copies")) bad(`one of several, as the first of others: ${anew.status} ${anew.text}`);
rmSync(`${last.journal}.copies`, { recursive: true });
rmSync(`${last.journal}.cluster`, { recursive: true, force: true });
if (!(await last.start("--join=none"))) bad(`alone again: ${last.log()}`);
await have("alone again", last);
await last.stop();

if (!failed) console.log(`join: ok (${names.length} orders)`);
process.exit(failed ? 1 : 0);
