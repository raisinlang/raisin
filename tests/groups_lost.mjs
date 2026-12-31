// Test of a server that stays away (--replace-after; EXTENSIONS.md, "Groups on several
// servers"; cluster/placing.ray): four servers have the order management system (examples/oms) in
// two groups. One that leads is killed with all its processes and stays away, so the others get what
// it had, and then one more can be killed. Both come back, and get their share. The
// same with --backups=1, where --failover --accept-loss has a backup lead, which then gets
// another backup. No order that was answered is lost. Then four servers without groups: the one that has no copy
// gets that of one that stays away, which has none when it is back.
//
//   node tests/groups_lost.mjs
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { execFile } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Server, raisin, serve } from "./groups/exchange.mjs";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const dir = "out/groups_lost";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const base = Number(process.env.GROUPS_LOST_PORT ?? 19200);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const bad = (text) => {
  console.log(`groups_lost: FAIL: ${text}`);
  failed = true;
};
const same = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) bad(`${what}: got ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};
const began = Date.now();
const step = (text) => process.env.GROUPS_LOST_STEPS && console.log(`${((Date.now() - began) / 1000).toFixed(1)} s: ${text}`);

const all = [0, 1, 2, 3];
const names = all.map((i) => `localhost:${base + 20 + i}`);
const oms = { program: "examples/oms/oms.ray", descriptor: "examples/oms/oms.binpb", service: "oms.Oms" };
const servers = names.map((name, i) => new Server(dir, `s${i + 1}`, base + 2 * i, oms, "--backups_timeout=500ms", `--address=${name}`, `--join=${names[0]}`,
  `--cluster=${dir}/cluster`, ...(i === 0 ? ["--independent-by=order_id", "--related-by=symbol", "--groups=2", "--replace-after=8s"] : [])));
const log = (s) => readFileSync(s.log, "utf8");
const start = async (...at) => {
  for (const s of at) if (!(await s.start())) {
    bad(`${s.name} doesn't start: ${log(s).slice(-800)}`);
    process.exit(1);
  }
};
// kills a server with its groups' processes, as a power cut does
const kill = async (s) => {
  const parents = readdirSync("/proc").filter((d) => /^\d+$/.test(d)).flatMap((p) => {
    try {
      const t = readFileSync(`/proc/${p}/stat`, "utf8");
      return [[Number(p), Number(t.slice(t.lastIndexOf(")") + 2).split(" ")[1])]];
    } catch {
      return [];
    }
  });
  const tree = [s.proc.pid];
  for (const p of tree) tree.push(...parents.filter(([, of]) => of === p).map(([c]) => c));
  for (const p of tree) try { process.kill(p, "SIGKILL"); } catch {}
  await s.ended;
};
const command = (...args) => new Promise((done) => execFile(raisin, [...serve, `--join=${names}`, `--cluster=${dir}/cluster`, ...args], (err, out, said) => done({ code: err?.code ?? 0, text: out + said })));
const about = async () => (await command("--servers")).text;
const until = async (what, test, ms = 60000) => {
  for (const end = Date.now() + ms; !(await test()); await sleep(200)) if (Date.now() > end) {
    bad(`${what}: not after ${ms / 1000} s: ${await about()}`);
    process.exit(1);
  }
};
const has = (text, i, what) => (text.match(new RegExp(`^${names[i]} .* ${what} (\\d\\S*)`, "m"))?.[1] ?? "").split(",").filter((k) => k !== "");
const leads = (text, i) => has(text, i, "leads");
// each group has as many copies, at these servers, which are there
const settled = (at, backups) => async () => {
  const text = await about();
  if (/on the way|nobody leads|no server leads/.test(text) || at.some((i) => !new RegExp(`^${names[i]}  leads \\S+  backs up \\S+(  keeps the journal of \\S+)?$`, "m").test(text))) return false;
  const count = (what) => at.reduce((n, i) => n + has(text, i, what).length, 0);
  return count("leads") === 2 && count("backs up") === 2 && count("keeps the journal of") === 2 * (backups - 1);
};

let next = 0;
const answered = new Set();
const order = async (s) => {
  const id = `A${++next}`;
  const { code, text } = await s.send(["Place", [[1, id], [2, "ACME"], [3, 1], [4, 5], [5, { double: 10 }], [6, "desk"]]], () => {});
  if (code === 0) answered.add(id);
  return { code, text };
};
// (some for each group, as an order's group is its hash)
const orders = async (s) => {
  for (let k = 0; k < 12; k++) {
    const { code, text } = await order(s);
    if (code !== 0) bad(`an order at ${s.name} is refused: ${code} ${text}`);
  }
};
const load = (at) => {
  let on = true, refused = 0;
  const done = Promise.all([0, 1, 2].map(async (w) => {
    while (on) {
      const r = await order(servers[at[w % at.length]]);
      if (r.code !== 0) refused++, await sleep(50);
      await sleep(5);
    }
  }));
  return { refused: () => refused, stop: () => ((on = false), done) };
};
// the groups' journals are the same at the servers `at`, and have each order that was answered
const journal = (i, k) => `${dir}/s${i + 1}.journal.group${k}`;
const ids = (text) => [...text.matchAll(/Place_request : struct\(order_id = "(A\d+)"/g)].map((m) => m[1]);
const check = async (what, at) => {
  const text = await about();
  const of = (k) => at.filter((i) => [...leads(text, i), ...has(text, i, "backs up"), ...has(text, i, "keeps the journal of")].includes(String(k))).map((i) => readFileSync(journal(i, k), "utf8"));
  await until(`${what}: the journals are the same`, () => [1, 2].every((k) => new Set(of(k)).size === 1));
  const had = [1, 2].flatMap((k) => ids(of(k)[0]));
  if (new Set(had).size !== had.length) bad(`${what}: an order is there twice`);
  const lost = [...answered].filter((id) => !had.includes(id));
  if (lost.length > 0) bad(`${what}: ${lost.length} orders that were answered are lost: ${lost.slice(0, 5)}`);
};

await start(servers[0]);
same("a price", (await servers[0].send(["Price", [[1, "ACME"], [2, { double: 9.9 }], [3, { double: 10.1 }]]], () => {})).code, 0);
await orders(servers[0]);
await start(servers[1], servers[2], servers[3]);
await until("four servers have two backups of each group", settled(all, 2));
await orders(servers[3]);
await check("four servers", all);
step("four");
for (const backups of [2, 1]) {
  // one that leads is killed, under load
  let text = await about();
  const gone = all.findLast((i) => leads(text, i).length > 0);
  const left = all.filter((i) => i !== gone);
  const under = load(left);
  await sleep(300);
  await kill(servers[gone]);
  await sleep(4000);
  if (backups === 1) {
    const said = await command("--failover", "--accept-loss");
    if (said.code !== 0) bad(`--failover --accept-loss: ${said.text}`);
  }
  text = await about();
  // (another server may keep the list by now, and not know since when; on a busy machine the 8 s may be over)
  if (!/ {2}away.*(, others get what it has 8s after|\n[^]*on the way to other servers)/.test(text)) bad(`--servers doesn't say what happens: ${text}`);
  await until(`--backups=${backups}: the others have what server ${gone + 1} had`, settled(left, backups));
  await under.stop();
  await check(`--backups=${backups}, without server ${gone + 1}`, left);
  step(`${gone + 1} is replaced, ${under.refused()} orders refused`);
  const back = [gone];
  if (backups === 2) {
    // so another can fail
    text = await about();
    const then = left.findLast((i) => leads(text, i).length > 0);
    const rest = left.filter((i) => i !== then);
    await kill(servers[then]);
    await until("the others lead", async () => {
      const now = await about();
      return rest.reduce((n, i) => n + leads(now, i).length, 0) === 2;
    }, 20000);
    await orders(servers[rest[0]]);
    await check(`without servers ${gone + 1} and ${then + 1}`, rest);
    back.push(then);
    step(`${then + 1} is gone too`);
  }
  await start(...back.map((i) => servers[i]));
  // (2 groups: 6 copies, or 4, so each of the four has one)
  await until("they are back, and have their share", async () => (await settled(all, backups)()) && !/leads -  backs up -( |$)(?!.*keeps)/m.test(await about()));
  await check(`--backups=${backups}: they are back`, all);
  await orders(servers[gone]);
  for (const i of back) for (const k of [1, 2]) if (existsSync(`${journal(i, k)}.unconfirmed`)) {
    const only = ids(readFileSync(`${journal(i, k)}.unconfirmed`, "utf8")).filter((id) => answered.has(id));
    if (only.length > 0) bad(`orders that were answered are unconfirmed: ${only.slice(0, 5)}`);
  }
  step("back");
  if (backups === 2) {
    await servers[0].stop("SIGTERM");
    servers[0].args.unshift("--backups=1");
    await start(servers[0]);
    await until("--backups=1", settled(all, 1));
    await orders(servers[3]);
    await check("--backups=1", all);
    step("one backup");
  }
}
for (const s of servers) await kill(s);

// without groups
const at = all.map((i) => `localhost:${base + 40 + i}`);
const whole = at.map((name, i) => new Server(dir, `w${i + 1}`, base + 30 + 2 * i, oms, "--backups_timeout=500ms", `--address=${name}`, `--join=${at[0]}`,
  `--cluster=${dir}/whole`, ...(i === 0 ? ["--replace-after=4s"] : [])));
const roles = async () => {
  const { text } = await new Promise((done) => execFile(raisin, [...serve, `--join=${at}`, `--cluster=${dir}/whole`, "--servers"], (err, out, said) => done({ text: out + said })));
  return at.map((name) => text.match(new RegExp(`^${name}  (.*)$`, "m"))?.[1] ?? "?");
};
const wholeUntil = async (what, test) => {
  for (const end = Date.now() + 40000; !test(await roles()); await sleep(200)) if (Date.now() > end) {
    bad(`${what}: not after 40 s: ${await roles()}`);
    process.exit(1);
  }
};
await start(...whole);
const has_copy = (r) => ["leads", "backs up", "keeps the journal"].includes(r);
const full = (now) => ["leads", "backs up", "keeps the journal"].every((r) => now.includes(r));
same("a price without groups", (await whole[3].send(["Price", [[1, "ACME"], [2, { double: 9.9 }], [3, { double: 10.1 }]]], () => {})).code, 0);
await wholeUntil("four servers have two backups", (now) => full(now));
for (let k = 0; k < 2; k++) {
  const was = await roles();
  const gone = was.indexOf(k === 0 ? "backs up" : "leads");
  const spare = was.findIndex((r) => !has_copy(r));
  await kill(whole[gone]);
  await wholeUntil(`without a server that ${was[gone]}, the spare one has a copy`, (now) => has_copy(now[spare]));
  // (back before it is replaced, it would keep its copy)
  await wholeUntil("two of those that are there back up", (now) => full(now) && now[gone].startsWith("has no copy"));
  for (const i of all.filter((i) => i !== gone)) {
    const { code, text } = await order(whole[i]);
    if (code !== 0) bad(`an order at w${i + 1} is refused: ${code} ${text}`);
  }
  await start(whole[gone]);
  await wholeUntil("it is the spare one", (now) => !has_copy(now[gone]) && !/away|\?/.test(now[gone]));
  const { code, text } = await order(whole[gone]);
  if (code !== 0) bad(`an order at the spare one is refused: ${code} ${text} (${await roles()})`);
  step(`one that ${was[gone]} is replaced`);
}
for (const s of whole) await kill(s);
if (!failed) console.log(`groups_lost: ok (${answered.size} orders)`);
process.exit(failed ? 1 : 0);
