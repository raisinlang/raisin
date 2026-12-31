// Test of a server split by two independent keys (--independent-by=order_id,account;
// EXTENSIONS.md, "Groups"; host/zig/keys.zig): tests/groups/positions, whose orders are
// taken by their own groups, and the positions of their accounts by the
// accounts'. A key is added to a server, and to a cluster, that have events; what
// would have events go elsewhere than before is refused.
//
//   node tests/groups_keys.mjs
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Server, raisin, serve } from "./groups/exchange.mjs";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const dir = "out/groups_keys";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const base = Number(process.env.GROUPS_KEYS_PORT ?? 19040);
let failed = false;
const bad = (text) => {
  console.log(`groups_keys: FAIL: ${text}`);
  failed = true;
};
const same = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) bad(`${what}: got ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};
const at = "tests/groups/positions";
const program = { program: `${at}/positions.ray`, descriptor: `${at}/positions.binpb`, service: "positions.Positions" };
const make = (name, port, ...args) => new Server(dir, name, port, program, `--grpc_target=localhost:${port + 1}`, ...args);
const start = async (s) => {
  if (await s.start()) return;
  console.log(`groups_keys: ${s.name} didn't start: ${readFileSync(s.log, "utf8").slice(-1500)}`);
  process.exit(1);
};
const code = async (s, ...request) => (await s.send(request, () => {})).code;
const get = async (s, path) => {
  const r = await fetch(s.web + path);
  const text = await r.text();
  return [r.status, r.status === 200 ? [...text.matchAll(/<(?:li|p)>(.*?)<\/(?:li|p)>/g)].map((m) => m[1]).sort() : text.trim()];
};
const note = async (s, fields) => (await fetch(`${s.web}/note`, { method: "POST", redirect: "manual", body: new URLSearchParams(fields) })).status;
const price = (symbol) => ["Price", [[1, symbol], [2, { double: 10 }]]];
const place = (id, account) => ["Place", [[1, id], [2, "ACME"], [3, account]]];
const fill = (id, qty) => ["Fill", [[1, id], [2, "ACME"], [3, qty]]];
const accounts = ["ann", "bob", "cat", "dan", "eve"];
const trade = async (s, name) => {
  for (let k = 0; k < 10; k++) same(`order ${name}${k}`, await code(s, ...place(`${name}${k}`, accounts[k % 5])), 0);
  same("fills", await Promise.all([...Array(40).keys()].map((k) => code(s, ...fill(`${name}${k % 10}`, 1 + (k % 5))))), Array(40).fill(0));
};
const positions = (page) => page[1].filter((l) => l.startsWith("position "));
// (an account's position follows its orders' fills)
const until = async (what, s, want) => {
  let got;
  for (let k = 0; k < 100; k++) {
    got = positions(await get(s, "/"));
    if (JSON.stringify(got) === JSON.stringify(want)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  same(what, got, want);
};
const once = accounts.map((a, k) => `position ${a}: ${8 * (k + 1)}`);
const twice = accounts.map((a, k) => `position ${a}: ${16 * (k + 1)}`);

const whole = make("whole", base);
const one = (...keys) => make("one", base + 2, ...keys, "--groups=3");
const two = make("two", base + 4, "--independent-by=order_id,account,notes_of.acct", "--related-by=symbol", "--groups=3");
const spread = make("spread", base + 6, "--independent-by=order_id,account", "--related-by=symbol", "--spread=1,ACME=2", "--groups=3");
const before = one("--independent-by=order_id", "--related-by=symbol");
await start(whole); // (alone: it compiles the program)
await Promise.all([two, spread, before].map(start));

// ---- two keys from the start
for (const s of [whole, two, spread]) {
  same(`${s.name}: a price`, await code(s, ...price("ACME")), 0);
  await trade(s, "A");
  await until(`${s.name}: positions`, s, once);
  same(`${s.name}: an account's page`, await get(s, "/account?account=bob"), [200, ["bob has 16"]]);
  same(`${s.name}: a form that names the account`, await note(s, { account: "bob", text: "hello" }), 303);
}
same("the page, by two keys", await get(two, "/"), await get(whole, "/"));
same("the page, with --spread", await get(spread, "/"), await get(whole, "/"));
same("a component that calls the account something else", await get(two, "/notes?account=bob"), [200, ["bob: hello"]]);
const [status, text] = await get(spread, "/notes?account=bob");
if (status !== 400 || !text.includes("notes_of can be asked for one order_id or account only")) bad(`a component without a key: ${status} ${text}`);
if ([1, 2, 3].filter((k) => readFileSync(`${two.journal}.group${k}`, "utf8").includes("Book_request")).length < 2) bad("one group has all positions");
await Promise.all([whole, two, spread].map((s) => s.stop("SIGTERM")));
const check = (keys) => {
  const { status, stdout, stderr } = spawnSync(raisin, [...serve, `--independent-by=check:${keys}`, "--related-by=symbol", "--groups=3", `--journal=${whole.journal}`, `--descriptor_set=${program.descriptor}`, program.program], { encoding: "utf8" });
  return [status, stdout + stderr];
};
const good = check("order_id,account");
if (good[0] !== 0 || !good[1].includes("values of order_id or account") || !good[1].includes("The rest is the same.")) bad(`--independent-by=check: ${good}`);
const wrong = check("order_id,Fill.symbol,account");
if (wrong[0] !== 1) bad(`--independent-by=check, with fills by their symbol: ${wrong}`);

// ---- a key that is added to a server
same("a price", await code(before, ...price("ACME")), 0);
await trade(before, "A");
same("positions without their key", positions(await get(before, "/")), []);
same("Book without its key", await code(before, "Book", [[1, "ann"], [2, "r"], [3, 1]]), 12);
same("an account's page without its key", (await get(before, "/account?account=bob"))[0], 400);
same("a form without its key", await note(before, { account: "bob", text: "hello" }), 400);
await before.stop("SIGTERM");
const refused = async (what, why, ...keys) => {
  const s = one(...keys);
  if (await s.start()) bad(`${what} is taken`), await s.stop("SIGTERM");
  else if (!readFileSync(s.log, "utf8").trimEnd().split("\n").at(-1).includes(why)) bad(`${what}: ${readFileSync(s.log, "utf8").slice(-600)}`);
};
await refused("another first key", "keys can only be added", "--independent-by=account,order_id", "--related-by=symbol");
await refused("another related key", "the related key can't be changed", "--independent-by=order_id", "--related-by=account");
await refused("--spread", "--spread can't be changed", "--independent-by=order_id", "--related-by=symbol", "--spread=2");
await refused("prices by another key", "Price goes to the groups of its symbol", "--independent-by=order_id,account,Price.symbol", "--related-by=symbol");
await refused("a name of nothing", "nothing is no method, form or component", "--independent-by=order_id,account,nothing.x", "--related-by=symbol");
same("the keys after that", JSON.parse(readFileSync(`${before.journal}.groups`, "utf8")).split, "order_id,related=symbol");
writeFileSync(`${before.journal}.groups`, `{"split":"order_id,affinity=symbol","groups":3}\n`); // (as it was written until December 2026)
const after = one("--independent-by=order_id,account", "--related-by=symbol");
await start(after);
await trade(after, "B");
await until("positions, once they have a key", after, once); // (of the fills since)
same("an account's page, once it has a key", await get(after, "/account?account=bob"), [200, ["bob has 16"]]);
same("orders of before", (await get(after, "/"))[1].filter((l) => l.startsWith("order A")).length, 10);
await after.stop("SIGTERM");
const again = one("--independent-by=order_id,account", "--related-by=symbol");
await start(again);
same("an account's page, after a restart", await get(again, "/account?account=bob"), [200, ["bob has 16"]]);
await again.stop("SIGTERM");
await refused("the keys of before", "keys can only be added", "--independent-by=order_id", "--related-by=symbol");

// ---- a key that is added to a cluster, by starting one of its servers with it
const names = [0, 1].map((i) => `localhost:${base + 20 + i}`);
const member = (i, ...keys) => make(`s${i + 1}`, base + 8 + 2 * i, `--join=${names[0]}`, `--address=${names[i]}`, `--cluster=${dir}/cluster`, ...keys);
const [s1, s2] = [member(0, "--independent-by=order_id", "--related-by=symbol", "--groups=2"), member(1)];
await start(s1);
await start(s2);
await trade(s2, "A");
await s1.stop("SIGTERM");
const more = member(0, "--independent-by=order_id,account", "--related-by=symbol");
await start(more);
const taken = async () => {
  for (let k = 0; k < 100; k++) {
    if ((await get(s2, "/account?account=bob"))[0] === 200) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
};
if (!(await taken())) bad(`the other server doesn't take in the key: ${readFileSync(s2.log, "utf8").slice(-600)}`);
await trade(s2, "B");
await until("positions, in the cluster, once they have a key", more, once);
await trade(more, "C");
await until("positions, by way of either server", s2, twice);
const servers = spawnSync(raisin, [...serve, "--servers", `--cluster=${dir}/cluster`, `--join=${names[0]}`, program.program], { encoding: "utf8" });
if (!servers.stdout.startsWith("2 servers, --independent-by=order_id,account --related-by=symbol, 2 groups, --backups=2 (1 until there are more servers)\n")) bad(`--servers: ${servers.stdout}${servers.stderr}`);
await Promise.all([more, s2].map((s) => s.stop("SIGTERM")));

if (!failed) console.log("groups_keys: ok (orders and accounts, each by a key of its own; a key added to a server, and to a cluster of two)");
process.exit(failed ? 1 : 0);
