// Test of what a server that is split needs not be told (EXTENSIONS.md, "Groups" and
// "Groups on several servers"; host/zig/cluster.zig):
//
//   node tests/groups_file.mjs
//
// The first of two servers makes the file raisin-cluster beside its program. With a copy
// of it, the second joins without an option about that, and `--servers` finds them.
// A server alone has a group for each core.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { availableParallelism } from "node:os";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Server, raisin, serve } from "./groups/exchange.mjs";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const dir = "out/groups_file";
rmSync(dir, { recursive: true, force: true });
const base = Number(process.env.GROUPS_FILE_PORT ?? 18840);
let failed = false;
const bad = (text) => {
  console.log(`groups' file: FAIL: ${text}`);
  failed = true;
};
const same = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) bad(`${what}: got ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};
class Shop extends Server {
  constructor(name, at, ...args) {
    mkdirSync(`${dir}/${name}`, { recursive: true });
    writeFileSync(`${dir}/${name}/shop.ray`, "take an order on held id\n\na position:\n    id symbol: order.symbol\n    qty: order.qty\n");
    writeFileSync(`${dir}/${name}/index.html`, `<i $for="order">$order.symbol</i><form method="post" action="/order"><input name="symbol" required><input name="qty"></form>`);
    super(dir, name, at);
    this.dir = `${dir}/${name}`;
    this.args = [`--addr=localhost:${at}`, ...args, `${this.dir}/shop.ray`];
  }
  async get(path) {
    const r = await fetch(this.web + path);
    return [r.status, await r.text()];
  }
}
const run = (...args) => {
  const { status, stdout, stderr } = spawnSync(raisin, [...serve, ...args], { encoding: "utf8", timeout: 20000 });
  return { status, text: stdout + stderr };
};
const log = (s) => readFileSync(s.log, "utf8").slice(-1000);
const addresses = [`localhost:${base + 10}`, `localhost:${base + 11}`];

// the first: the file, and the journal's name
const a = new Shop("a", base, "--independent-by=symbol", "--groups=2", `--join=${addresses[0]}`);
if (!(await a.start())) {
  bad(`the first doesn't start: ${log(a)}`);
  process.exit(1);
}
const file = `${a.dir}/raisin-cluster`;
const text = readFileSync(file, "utf8");
if (!new RegExp(`^#[^\n]*\njoin = ${addresses[0]}\n\n#[^\n]*\nsecret = [0-9a-f]{64}\n$`).test(text)) bad(`the file: ${text}`);
same("who can read the file", statSync(file).mode & 0o777, 0o600);
same("the journal", existsSync(`${a.dir}/shop.journal.servers.copies`), true);
for (const path of ["/raisin-cluster", "/shop.journal.group1", "/shop.ray"]) same(`GET ${path}`, (await a.get(path))[0], 404);

// a second, without the file, and with a copy of it (on another machine it would find out its address)
const b = new Shop("b", base + 1, `--address=${addresses[1]}`);
const lone = run(...b.args);
if (lone.status !== 1 || !lone.text.includes("--address is for several servers")) bad(`a server without the file: ${lone.status} ${lone.text}`);
writeFileSync(`${b.dir}/raisin-cluster`, `join = ${addresses[0]}\n`);
const without = run(...b.args);
if (without.status !== 1 || !without.text.includes("has no secret")) bad(`a server without the secret: ${without.status} ${without.text}`);
copyFileSync(file, `${b.dir}/raisin-cluster`);
if (!(await b.start())) bad(`the second doesn't start: ${log(b)}`);
let servers;
for (let i = 0; i < 100 && !(/ leads \d /.test(servers?.text.split("\n")[2] ?? "") && !/on the way|behind/.test(servers.text)); i++) {
  servers = run("--servers", `${b.dir}/shop.ray`);
  await new Promise((r) => setTimeout(r, 200));
}
if (servers.status !== 0 || !/^2 servers, --independent-by=symbol, 2 groups, --backups=2 \(1 until there are more servers\)\n(\S+  leads \d .*\n){2}$/.test(servers.text)) bad(`--servers: ${servers.text}`);
const symbols = ["ACME", "BOLT", "CORE", "DYNE", "EDGE"];
for (const [i, symbol] of symbols.entries()) {
  const r = await fetch(`${[a, b][i % 2].web}/order`, { method: "POST", redirect: "manual", body: new URLSearchParams({ symbol, qty: "1" }) });
  if (r.status !== 303) bad(`an order: ${r.status} ${await r.text()}`);
}
for (const s of [a, b]) same("the orders", ((await s.get("/"))[1].match(/<i>\w+/g) ?? []).map((t) => t.slice(3)).sort(), symbols);

// a group's process of the second dies: that server ends, and when it is started again it is
// still the one that leads that group
const children = (pid) => readdirSync("/proc").filter((p) => /^\d+$/.test(p) && existsSync(`/proc/${p}/stat`)).filter((p) => {
  try {
    return readFileSync(`/proc/${p}/stat`, "utf8").split(") ").at(-1).split(" ")[1] === String(pid) && readFileSync(`/proc/${p}/cmdline`, "utf8").includes("--%group=");
  } catch {
    return false; // (it has ended)
  }
});
const groups2 = children(b.proc.pid);
same("the second's groups, one of which it backs up", groups2.length, 2);
process.kill(Number(groups2[0]), "SIGKILL");
same("the exit status when a group has died", await b.ended, 1);
if (log(b).includes("was removed")) bad(`a server whose group died says that it was removed: ${log(b)}`);
same("what it knows of the cluster", existsSync(`${b.dir}/shop.journal.servers.copies`), true);
if (!(await b.start())) bad(`the second doesn't start again: ${log(b)}`);
for (let i = 0; i < 100 && (await b.get("/"))[0] !== 200; i++) await new Promise((r) => setTimeout(r, 200));
same("the orders after that", ((await b.get("/"))[1].match(/<i>\w+/g) ?? []).map((t) => t.slice(3)).sort(), symbols);

// the file isn't used by one that is to be alone, or that only plays
const alone = ["c", "d"].map((name, i) => new Shop(name, base + 2 + i, ...[["--join=none"], ["--mode=play"]][i]));
for (const s of alone) {
  writeFileSync(`${s.dir}/raisin-cluster`, text);
  if (!(await s.start())) bad(`${s.args}: ${log(s)}`);
  else same(`the orders with ${s.args[1]}`, ((await s.get("/"))[1].match(/<i>\w+/g) ?? []).length, 0);
}
writeFileSync(`${alone[0].dir}/raisin-cluster`, "jion = a:1\n");
const typo = run(...alone[0].args.slice(0, 1), alone[0].args.at(-1));
if (typo.status !== 1 || !typo.text.includes("raisin-cluster:1: ")) bad(`a wrong file: ${typo.text}`);
await Promise.all([a, b, ...alone].map((s) => s.stop("SIGTERM")));

// a server alone: a group for each core (with less memory, fewer)
const cores = new Shop("e", base + 4, "--independent-by=symbol", `--journal=${dir}/e/j`);
if (!(await cores.start())) bad(`split without --groups: ${log(cores)}`);
const { groups } = JSON.parse(readFileSync(`${dir}/e/j.groups`, "utf8"));
if (groups < 1 || groups > availableParallelism()) bad(`${groups} groups on ${availableParallelism()} cores`);
await cores.stop("SIGTERM");

if (!failed) console.log(`groups' file: ok (${groups} groups on ${availableParallelism()} cores)`);
process.exit(failed ? 1 : 0);
