// Test of --backups=N and --failover (EXTENSIONS.md, "Backups" and "Failing
// over by hand"; host/serve/instep.go, failover.go): orders for the order
// management system (examples/oms), in two groups, on servers that are killed with all
// their processes, stopped, and cut off from each other.
//
//   node tests/backups.mjs [two|three|lost]
//
// two: two servers, so one backup. Each is killed in turn, the one that keeps the list of
// the servers too, and the other goes on after --failover --accept-loss.
// three: three servers with --backups=1. One hands over (--failover=HOST:PORT); one is cut off
// from the others and takes no orders then; one goes on without its backup, is killed, and what only it
// had is in .unconfirmed when it is back. Then --backups=0, and 2.
//
// lost (by itself, not with the other two): four servers. One is killed and stays away, and
// the others get what it had (--replace-after); so one more can be killed. They come back, and get
// their share. The same with --backups=1, where --failover --accept-loss has a backup lead, which then gets
// another backup.
//
// Always: no order that was answered is lost, but for those that --accept-loss gave up.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "./groups/exchange.mjs";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const part = process.argv[2];
if (part === undefined) {
  // (both, one after another)
  let code = 0;
  for (const p of ["two", "three"]) code ||= await new Promise((done) => execFile(process.execPath, [fileURLToPath(import.meta.url), p], (err, out) => (process.stdout.write(out), done(err ? 1 : 0))));
  process.exit(code);
}
const dir = `out/backups_${part}`;
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
const base = Number(process.env.BACKUPS_PORT ?? 19200) + { two: 0, three: 50, lost: 100 }[part];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const bad = (text) => {
  console.log(`backups ${part}: FAIL: ${text}`);
  failed = true;
};
const same = (what, got, want) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) bad(`${what}: got ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
};
const began = Date.now();
const step = (text) => process.env.BACKUPS_STEPS && console.log(`${((Date.now() - began) / 1000).toFixed(1)} s: ${text}`);

const N = { two: 2, three: 3, lost: 4 }[part];
const names = [...Array(N).keys()].map((i) => `localhost:${base + 20 + i}`);
const oms = (i) => ({ program: "examples/oms/oms.ray", descriptor: "examples/oms/oms.binpb", service: "oms.Oms", env: { RAISINSERVE_CUT: `${process.cwd()}/${dir}/cut${i + 1}` } });
const servers = names.map((name, i) => new Server(dir, `s${i + 1}`, base + 2 * i, oms(i), "--backups_timeout=500ms", `--address=${name}`, `--join=${names[0]}`,
  `--cluster=${dir}/cluster`, ...(i === 0 ? ["--independent-by=order_id", "--related-by=symbol", "--groups=2", ...{ two: [], three: ["--backups=1"], lost: ["--replace-after=8s"] }[part]] : [])));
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
const command = (...args) => new Promise((done) => execFile("bin/raisinserve", [`--join=${names}`, `--cluster=${dir}/cluster`, ...args], (err, out, said) => done({ code: err?.code ?? 0, text: out + said })));
const until = async (what, test, ms = 40000) => {
  for (const end = Date.now() + ms; !(await test()); await sleep(200)) if (Date.now() > end) {
    bad(`${what}: not after ${ms / 1000} s: ${(await command("--servers")).text}`);
    process.exit(1);
  }
};
const about = async () => (await command("--servers")).text;
const leads = (text, i) => (text.match(new RegExp(`^${names[i]}  leads (\\S+)`, "m"))?.[1] ?? "-").split(",").filter((k) => k !== "-");
// each group has as many copies, all there, and in step
const settled = (at, backups) => async () => {
  const text = await about();
  const all = at.map((i) => text.match(new RegExp(`^${names[i]}  leads (\\S+)  backs up (\\S+)  keeps the journal of (\\S+)$`, "m")));
  if (all.includes(null) || /on the way|behind|no server leads/.test(text)) return false;
  const count = (r) => all.reduce((n, m) => n + (m[r] === "-" ? 0 : m[r].split(",").length), 0);
  return count(1) === 2 && count(2) + count(3) === 2 * backups;
};

const place = (id) => ["Place", [[1, id], [2, "ACME"], [3, 1], [4, 5], [5, { double: 10 }], [6, "desk"]]];
let next = 0;
const answered = new Set();
const order = async (s, ms = 20000) => {
  const id = `A${++next}`;
  const { code, text } = await Promise.race([s.send(place(id), () => {}), sleep(ms).then(() => ({ code: -1, text: "no answer" }))]);
  if (code === 0) answered.add(id);
  return { id, code, text };
};
// orders until each group took one (several, as an order's group is its hash)
const orders = async (s, n = 12) => {
  for (let k = 0; k < n; k++) {
    const { code, text } = await order(s);
    if (code !== 0) bad(`an order at ${s.name} is refused: ${code} ${text}`);
  }
};
const load = (...at) => {
  let on = true;
  const refused = [];
  const done = Promise.all([0, 1, 2, 3].map(async (w) => {
    while (on) {
      const r = await order(servers[at[w % at.length]], 5000);
      if (r.code !== 0) refused.push(`${r.code} ${r.text} (${((Date.now() - began) / 1000).toFixed(1)} s)`), await sleep(50);
      await sleep(5);
    }
  }));
  return { refused, stop: () => ((on = false), done) };
};
const journal = (i, k) => `${dir}/s${i + 1}.journal.group${k}`;
const ids = (text) => [...text.matchAll(/Place_request : struct\(order_id = "(A\d+)"/g)].map((m) => m[1]);
// the groups' journals are the same at the servers `at`, and have each order that was answered
const check = async (what, at) => {
  const of = (k) => at.map((i) => journal(i, k)).filter(existsSync).map((f) => readFileSync(f, "utf8"));
  await until(`${what}: the journals are the same`, () => [1, 2].every((k) => new Set(of(k)).size === 1));
  const had = [1, 2].flatMap((k) => ids(of(k)[0]));
  if (new Set(had).size !== had.length) bad(`${what}: an order is there twice`);
  const lost = [...answered].filter((id) => !had.includes(id));
  if (lost.length > 0) bad(`${what}: ${lost.length} orders that were answered are lost: ${lost.slice(0, 5)}`);
};
const unconfirmed = (i) => [1, 2].flatMap((k) => (existsSync(`${journal(i, k)}.unconfirmed`) ? ids(readFileSync(`${journal(i, k)}.unconfirmed`, "utf8")) : []));

await start(servers[0]);
same("a price", (await servers[0].send(["Price", [[1, "ACME"], [2, { double: 9.9 }], [3, { double: 10.1 }]]], () => {})).code, 0);
await orders(servers[0]);

if (part === "two") {
  await start(servers[1]);
  await until("two servers have a backup of each other's", settled([0, 1], 1));
  await until("each leads a group", async () => {
    const now = await about();
    return [0, 1].every((i) => leads(now, i).length === 1);
  });
  await orders(servers[1]);
  await check("two servers", [0, 1]);
  step("two");

  // one of them is killed, under load
  for (const [gone, left] of [[1, 0], [0, 1]]) {
    let under = load(left);
    await sleep(500);
    await kill(servers[gone]);
    await sleep(4000);
    await under.stop();
    // (what the other leads goes on; what this one led waits)
    let text = await about();
    step(`killed ${gone + 1}: ${text}`);
    let said = await command("--failover");
    same(`--failover without server ${gone + 1}`, said.code, 1);
    if (!/--accept-loss/.test(said.text)) bad(`--failover doesn't say that events may be lost: ${said.text}`);
    said = await command("--failover", "--accept-loss");
    same(`--failover --accept-loss without server ${gone + 1}: ${said.text}`, said.code, 0);
    text = await about();
    same("the groups that the other leads then", leads(text, left), ["1", "2"]);
    await orders(servers[left]);
    if (!/backup is away or behind/.test(text)) bad(`--servers doesn't say that the backup is away: ${text}`);
    step("the other leads");
    await start(servers[gone]);
    await until("the one that was killed is a backup again", settled([0, 1], 1));
    await check(`server ${gone + 1} is back`, [0, 1]);
    const only = unconfirmed(gone).filter((id) => answered.has(id));
    if (only.length > 0) bad(`orders that were answered are unconfirmed: ${only.slice(0, 5)}`);
    step("back");
  }
  // one is stopped: it hands over first
  const under = load(0);
  await sleep(300);
  step("stops one");
  same("the exit status", await servers[1].stop("SIGTERM"), 0);
  step("it stopped");
  await sleep(3000);
  await under.stop();
  same("orders refused while a server stops", under.refused, []);
  await start(servers[1]);
  await until("the one that stopped is a backup again", settled([0, 1], 1));
  await check("after a stop", [0, 1]);
} else if (part === "lost") {
  await start(servers[1], servers[2], servers[3]);
  const all = [0, 1, 2, 3];
  await until("four servers have two backups of each group", settled(all, 2));
  await orders(servers[3]);
  await check("four servers", all);
  step("four");
  for (const backups of [2, 1]) {
    // one that leads is killed, under load
    let text = await about();
    const gone = all.findLast((i) => leads(text, i).length > 0);
    const its = leads(text, gone);
    const left = all.filter((i) => i !== gone);
    let under = load(...left);
    await sleep(300);
    await kill(servers[gone]);
    if (backups === 1) {
      await sleep(4000);
      const said = await command("--failover", "--accept-loss");
      same(`--failover --accept-loss: ${said.text}`, said.code, 0);
    } else {
      await sleep(5000);
      text = await about();
      if (!/another takes its place 8s after/.test(text) && its.length > 0) bad(`--servers doesn't say what happens: ${text}`);
    }
    // (the row of the one that is away doesn't end as the others')
    await until(`--backups=${backups}: the others have what server ${gone + 1} had`, settled(left, backups));
    await under.stop();
    await check(`--backups=${backups}, without server ${gone + 1}`, left);
    step(`${gone + 1} is replaced, ${under.refused.length} refused`);
    const back = [gone];
    if (backups === 2) {
      // so another can fail
      text = await about();
      const next = left.findLast((i) => leads(text, i).length > 0);
      const rest = left.filter((i) => i !== next);
      await kill(servers[next]);
      await until("the others lead", async () => {
        const now = await about();
        return rest.reduce((n, i) => n + leads(now, i).length, 0) === 2;
      }, 20000);
      await orders(servers[rest[0]]);
      await check(`without servers ${gone + 1} and ${next + 1}`, rest);
      back.push(next);
      step(`${next + 1} is gone too`);
    }
    await start(...back.map((i) => servers[i]));
    // (2 groups: 6 copies, or 4, so each of the four has one)
    await until("they are back, and have their share", async () => (await settled(all, backups)()) && !/leads -  backs up -  keeps the journal of -$/m.test(await about()));
    await check(`--backups=${backups}: they are back`, all);
    await orders(servers[gone]);
    for (const k of backups === 1 ? its : []) {
      if (!existsSync(journal(gone, k)) && !existsSync(`${journal(gone, k)}.given-up`)) bad(`what server ${gone + 1} had of group ${k} is gone`);
      if (existsSync(journal(gone, k)) && existsSync(`${journal(gone, k)}.given-up`)) bad(`server ${gone + 1} has group ${k} again, and doesn't say what is unconfirmed`);
    }
    const only = back.flatMap(unconfirmed).filter((id) => answered.has(id));
    if (only.length > 0) bad(`orders that were answered are unconfirmed: ${only.slice(0, 5)}`);
    step("back");
    if (backups === 2) {
      await servers[0].stop("SIGTERM");
      servers[0].args.unshift("--backups=1");
      await start(servers[0]);
      await until("--backups=1", settled(all, 1));
      step("one backup");
    }
  }
} else {
  await start(servers[1], servers[2]);
  await until("three servers have one backup of each group", settled([0, 1, 2], 1));
  await orders(servers[2]);
  await check("three servers", [0, 1, 2]);
  step("three");

  // one hands over, and is started again
  let under = load(0, 1, 2);
  await sleep(300);
  const first = leads(await about(), 0).length > 0 ? 0 : 1;
  let said = await command(`--failover=${names[first]}`);
  same(`--failover of a server that is there: ${said.text}`, said.code, 0);
  await sleep(500);
  await under.stop();
  same("orders refused while a server hands over", under.refused, []);
  let text = await about();
  same("what it leads then", leads(text, first), []);
  if (!/leads nothing until it is started again/.test(text)) bad(`--servers doesn't say that it leads nothing: ${text}`);
  await servers[first].stop("SIGTERM");
  await start(servers[first]);
  await until("it is there again", async () => settled([0, 1, 2], 1)() && !/leads nothing/.test(await about()));
  await check("after a handover", [0, 1, 2]);
  step("handed over");

  // one that leads is cut off from the others: it takes no orders, and its backup leads after --failover
  text = await about();
  const cut = [0, 1, 2].find((i) => leads(text, i).length > 0);
  const rest = [0, 1, 2].filter((i) => i !== cut);
  const its = leads(text, cut);
  writeFileSync(`${dir}/cut${cut + 1}`, "");
  await sleep(4500);
  const taken = (await Promise.all([...Array(12)].map(() => order(servers[cut], 4000)))).filter((r) => r.code === 0);
  same("orders that a server takes that is cut off", taken.length, 0);
  said = await command("--failover");
  same(`--failover of a server that is cut off: ${said.text}`, said.code, 0);
  if (!/It has every answered event/.test(said.text)) bad(`--failover doesn't say that nothing is lost: ${said.text}`);
  step(`cut off ${cut + 1}, which led ${its}: ${said.text}`);
  await orders(servers[rest[0]]);
  rmSync(`${dir}/cut${cut + 1}`);
  await until("the one that was cut off is a backup again", settled([0, 1, 2], 1));
  await check("after a cut", [0, 1, 2]);
  await orders(servers[cut]);
  step("no longer cut off");

  // a server goes on without the backup, is killed, and what only it had is given up
  text = await about();
  const of = leads(text, 0).concat(leads(text, 1), leads(text, 2))[0];
  const leader = [0, 1, 2].find((i) => leads(text, i).includes(of));
  const backup = [0, 1, 2].find((i) => new RegExp(`^${names[i]}  leads \\S+  backs up (\\S*,)?${of}\\b`, "m").test(text));
  const third = [0, 1, 2].find((i) => i !== leader && i !== backup);
  await kill(servers[backup]);
  await sleep(4000);
  const alone = [];
  for (let k = 0; k < 12; k++) alone.push(await order(servers[leader], 3000));
  const only = alone.filter((r) => r.code === 0).map((r) => r.id).filter((id) => ids(readFileSync(journal(leader, of), "utf8")).includes(id));
  if (only.length === 0) bad(`the leader takes no orders without its backup: ${JSON.stringify(alone[0])}`);
  await kill(servers[leader]);
  await start(servers[backup]);
  await until("the group's leader is away", async () => /no server leads/.test(await about()));
  await sleep(2500);
  said = await command("--failover");
  same(`--failover to a backup that is behind: ${said.text}`, said.code, 1);
  if (!/was behind/.test(said.text)) bad(`--failover doesn't say that the backup was behind: ${said.text}`);
  said = await command("--failover", "--accept-loss");
  same(`--failover --accept-loss to a backup that is behind: ${said.text}`, said.code, 0);
  await orders(servers[third]);
  await start(servers[leader]);
  await until("all are there", settled([0, 1, 2], 1));
  same("the orders in .unconfirmed", unconfirmed(leader).filter((id) => answered.has(id)).sort(), only.sort());
  for (const id of only) answered.delete(id);
  await check("after a loss", [0, 1, 2]);
  step("lost some");

  // another number of backups
  for (const n of [0, 2]) {
    await servers[2].stop("SIGTERM");
    servers[2].args.unshift(`--backups=${n}`);
    await start(servers[2]);
    await until(`--backups=${n}`, settled([0, 1, 2], n));
    await check(`--backups=${n}`, [0, 1, 2]);
    await orders(servers[1]);
    servers[2].args.shift();
    step(`${n} backups`);
  }
}
await Promise.all(servers.map((s) => s.stop("SIGTERM")));
if (!failed) console.log(`backups ${part}: ok (${answered.size} orders)`);
process.exit(failed ? 1 : 0);
