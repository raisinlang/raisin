// Measures the exchange (examples/exchange) split by symbol on several Linux
// machines, each of which leads some of the symbols (EXTENSIONS.md, "Groups on
// several servers"), next to the same on one, and kills a server under load. Run
// it from a checkout, on a machine that can reach the others with ssh
// (EXTENSIONS.md, "Trying groups on several machines"):
//
//   node tools/groups/trial.mjs setup SSH[=ADDRESS] SSH[=ADDRESS] SSH[=ADDRESS]... [--port=7001] [--dir=raisin-groups-trial]
//   node tools/groups/trial.mjs run [one alone three all join kill] [--groups=N] [--clients=N] [--seconds=N]
//   node tools/groups/trial.mjs stop | remove
//
// SSH is what ssh takes (user@host, or a name in ~/.ssh/config); ADDRESS is
// what the others reach the machine at, if that isn't SSH's host. What it
// makes here is in out/groups-trial; there, everything is in DIR, in the home
// directory. It needs no root.
import { all, delay, ending, fail, inDir, kindIs, load, must, quote, remote, remove, running, setup, sleep, trial } from "../machines.mjs";

const most = 60; // groups
kindIs({ out: "out/groups-trial", script: "tools/groups/trial.mjs", dir: "raisin-groups-trial", most: 30, ports: 2, clients: [["exchangeclient", "./serve/exchangeclient"]], files: ["examples/exchange"] });
const grpc = (m) => `${m.address}:${trial.port}`;
const peer = (m) => `${m.address}:${trial.port + 1}`;
const warm = 3; // seconds before it measures
const symbolsOfGroup = 4;
const memoryOfProgram = 700; // MB, under full load

// ---- what is tried: servers on some of the machines

// Each is { what, machines, groups (0: not split), copies }.
const options = { groups: 0, clients: 0, seconds: 10 };
function setups() {
  const { machines } = trial;
  const three = machines.slice(0, 3);
  // a server runs two programs for each group that it leads: its own, and
  // another's as a backup
  const each = (ms) => options.groups || Math.max(1, Math.min(...ms.map((m) => Math.floor(Math.min(m.cores, (m.memory * 0.8) / memoryOfProgram) / 2))));
  const split = (ms) => ({ machines: ms, groups: Math.min(most, ms.length * each(ms)), copies: true });
  return {
    one: { what: "not split: one leader, and two backups", machines: three, groups: 0, copies: true },
    alone: { what: "one machine alone, split, without backups", machines: machines.slice(0, 1), groups: Math.max(1, Math.min(most, machines[0].cores, Math.floor((machines[0].memory * 0.8) / memoryOfProgram))), copies: false },
    three: { what: "split over three machines", ...split(three) },
    ...(machines.length > 3 ? { all: { what: `split over all ${machines.length} machines`, ...split(machines) } } : {}),
    join: { what: `one machine, which the ${machines.length === 3 ? "two" : machines.length - 1} others join while orders come`, ...split(machines) },
    kill: { what: `split over ${machines.length} machines, one of which has its server killed`, ...split(machines) },
  };
}

// about is what the servers say of themselves: for each machine, the groups that
// it leads, backs up, and keeps the journal of (from 0); null: some are on their way.
async function about({ machines }) {
  const r = await remote(machines[0], `${inDir()}timeout 10 bin/raisinserve --cluster=cluster --servers`);
  if (r.status !== 0 || r.stdout.includes("on the way")) return null;
  const lines = r.stdout.split("\n");
  return machines.map((m) => {
    const said = lines.find((l) => l.startsWith(`${peer(m)}  leads `))?.match(/leads (\S+)  backs up (\S+)  keeps the journal of (\S+)/);
    return (said?.slice(1) ?? ["-", "-", "-"]).map((t) => (t === "-" ? [] : t.split(",").map((k) => k - 1)));
  });
}

// journals is where the events are, one entry for each group: the file, and the
// machines that have a copy of it.
async function journals(s) {
  const { machines, groups, copies } = s;
  if (groups === 0) return [{ file: "trial.journal", at: machines }];
  const at = copies && (await about(s));
  return [...Array(groups).keys()].map((k) => ({ file: `trial.journal.group${k + 1}`, at: copies ? machines.filter((_, i) => at[i].flat().includes(k)) : machines }));
}

// killing kills every process of the server at once, as when its machine fails.
const killing = `for p in /proc/[0-9]*; do case "$(readlink $p/exe 2>/dev/null)" in "$PWD"/bin/raisinserve*) echo \${p#/proc/};; esac; done | xargs -r kill -KILL; rm -f pid`;

const startOne = (m, { machines, groups, copies }) =>
  must(m, "starting it", `${inDir()}if ! { ${running}; }; then
    nohup setsid bin/raisinserve --addr=none --grpc=:${trial.port} --descriptor_set=examples/exchange/fix.binpb --journal=trial.journal \
      ${groups > 0 ? `--split=symbol --groups=${groups}` : ""} \
      ${!copies ? "" : groups > 0 ? `--cluster=cluster --address=${peer(m)}`
        : `--copies=${machines.map(peer)} --copy=${peer(m)} --copies_cert=copy.pem --copies_key=copy.key --copies_ca=ca.pem --secret=secret`} \
      examples/exchange/exchange.ray > server.log 2>&1 < /dev/null &
    echo $! > pid
  fi`);

// missing says what a server doesn't do yet, or "": it serves.
const ended = "ended";
async function missing(m) {
  const r = await remote(m, `${inDir()}if ! { ${running}; }; then echo ${ended}; exit; fi; timeout 5 bin/healthclient ${grpc(m)}`);
  const health = r.stdout.trim();
  return health === "SERVING" ? "" : health || r.stderr.trim() || "no answer";
}

// shared says whether each server of s leads as many groups as the others.
async function shared(s) {
  if (!s.copies || s.groups === 0) return true;
  const leads = (await about(s))?.map((of) => of[0].length);
  return leads !== undefined && leads.reduce((a, b) => a + b) === s.groups && Math.max(...leads) - Math.min(...leads) <= 1;
}

async function up(s, seconds = 300) {
  let states;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await sleep(500)) {
    states = await Promise.all(s.machines.map(missing));
    if (states.every((x) => x === "") && (await shared(s))) return;
    if (states.includes(ended)) break;
  }
  for (const [i, m] of s.machines.entries()) {
    console.error(`${m.ssh}: ${states[i]}\n${(await remote(m, `${inDir()}tail -n 8 server.log`)).stdout}`);
  }
  if (states.includes(ended)) fail("a server has ended");
  console.error(`If they wait for each other, a firewall may keep them from ports ${trial.port} and ${trial.port + 1}.`);
  fail(`the servers aren't ready after ${seconds} s`);
}

const down = (signal = "TERM") => all((m) => must(m, "stopping it", `${inDir()}${ending(signal)}; ${killing}`));
// clear ends what runs, and deletes its events.
async function clear() {
  await down("KILL");
  await all((m) => must(m, "clearing its files", `${inDir()}rm -rf trial.journal trial.journal.*; echo ${"5e".repeat(32)} > secret; printf 'join = %s\\nsecret = %s\\n' ${peer(trial.machines[0])} ${"5e".repeat(32)} > cluster`));
}
// begin starts the servers of s, with no events yet.
async function begin(s, seconds) {
  await clear();
  await Promise.all(s.machines.map((m) => startOne(m, s)));
  await up(s, seconds);
}

// ---- the load

// the groups' symbols: symbol i is of group i % n (as host/serve/groups.go finds it)
function symbolsOf(n) {
  const groups = [...Array(n)].map(() => []);
  for (let i = 0; groups.some((g) => g.length < symbolsOfGroup); i++) {
    let h = 0x811c9dc5;
    for (const c of Buffer.from(`S${i}`)) h = Math.imul(h ^ c, 0x01000193) >>> 0;
    if (groups[h % n].length < symbolsOfGroup) groups[h % n].push(`S${i}`);
  }
  return [...Array(symbolsOfGroup).keys()].flatMap((j) => groups.map((g) => g[j]));
}

const began = Date.now().toString(36);
let wrong = 0;
const bad = (text) => {
  wrong++;
  console.log(`  WRONG: ${text}`);
};
let loads = 0;

// place has clients on the machines `from` place orders at the servers of s, and
// returns the orders: { id, group, at (ms), took (ms), said }.
async function place(s, from, seconds) {
  const n = Math.max(1, s.groups);
  // (each group has as many clients on each machine, so that all are as busy)
  const workers = n * Math.max(1, Math.ceil((options.clients || 8) / from.length));
  const symbols = symbolsOf(n);
  const load = loads++;
  const said = await Promise.all(from.map(async (m, i) => {
    const r = await remote(m, `${inDir()}bin/exchangeclient ${s.machines.map(grpc)} ${began}-${load}-${i} ${workers} ${seconds} 2 ${symbols} ${n}`, { seconds: seconds + 60 });
    if (r.status !== 0) bad(`the clients on ${m.ssh}: ${r.stderr.trim() || `status ${r.status}`}`);
    return r.stdout.split("\n").slice(0, -1);
  }));
  return said.flat().map((l) => {
    const [id, at, took, answer] = l.split(" ");
    return { id, group: Number(id.split("-").at(-2)) % n, at: Number(at), took: Number(took), said: answer };
  });
}

// check compares the copies of each journal with each other, and with what was answered.
async function check(s, orders) {
  const there = new Map(); // id: how often
  for (const { file, at } of await journals(s)) {
    let sums;
    const end = Date.now() + 120000;
    do {
      if (sums) await sleep(500);
      sums = await Promise.all(at.map((m) => remote(m, `${inDir()}sha256sum < ${file}`)));
    } while (!sums.every((x) => x.status === 0 && x.stdout === sums[0].stdout) && Date.now() < end);
    if (!sums.every((x) => x.status === 0 && x.stdout === sums[0].stdout)) {
      bad(`the copies of ${file} aren't the same after 2 minutes`);
      continue;
    }
    const ids = await must(at.at(-1), "its journal", `${inDir()}grep -o 'cl_ord_id = "[^"]*"' ${file} | cut -d'"' -f2`);
    for (const id of ids.trim().split("\n")) there.set(id, (there.get(id) ?? 0) + 1);
  }
  const taken = orders.filter((o) => o.said === "ok");
  const lost = taken.filter((o) => !there.has(o.id));
  if (lost.length) bad(`${lost.length} orders that were answered are gone: ${lost.slice(0, 5).map((o) => o.id)}`);
  const twice = [...there].filter(([, n]) => n > 1);
  if (twice.length) bad(`${twice.length} orders are there twice: ${twice.slice(0, 5).map(([id]) => id)}`);
  return taken.length;
}

// busy is how much of a machine's processors was in use, from one call to the next.
const ticks = async (m) => (await must(m, "/proc/stat", "head -n 1 /proc/stat")).trim().split(/\s+/).slice(1, 9).map(Number);
const busy = (a, b) => {
  const d = b.map((x, i) => x - a[i]);
  const sum = d.reduce((x, y) => x + y, 0);
  return Math.round(100 * (1 - (d[3] + d[4]) / sum)); // (idle, and waiting for a disk)
};

const part = (sorted, of100) => sorted[Math.floor(((sorted.length - 1) * of100) / 100)] ?? NaN;
const results = [];

async function speed(name, s) {
  console.log(`${name}: ${s.what}${s.groups ? `, in ${s.groups} groups` : ""}`);
  await begin(s);
  // (the clients are on the same machines each time, also on those that serve nothing)
  const from = s.machines.length < 3 ? trial.machines.slice(0, 3) : s.machines;
  const placed = place(s, from, options.seconds + warm);
  await sleep(warm * 1000);
  const before = await Promise.all(s.machines.map(ticks));
  await sleep((options.seconds - 1) * 1000);
  const after = await Promise.all(s.machines.map(ticks));
  const orders = await placed;
  const refused = orders.filter((o) => o.said !== "ok");
  if (refused.length) bad(`${refused.length} orders were refused: ${refused[0].said}`);
  const taken = orders.filter((o) => o.said === "ok" && o.at >= warm * 1000 && o.at < (warm + options.seconds) * 1000);
  const took = taken.map((o) => o.took).sort((a, b) => a - b);
  const r = { name, what: s.what, groups: s.groups, rate: taken.length / options.seconds, half: part(took, 50), most: part(took, 99), busy: before.map((b, i) => busy(b, after[i])) };
  results.push(r);
  console.log(`  ${r.rate.toFixed(0)} orders a second, half of them answered within ${r.half?.toFixed(1)} ms, 99% within ${r.most?.toFixed(1)} ms; processors busy: ${r.busy.map((b) => `${b}%`).join(", ")}`);
  await check(s, orders);
}

// join starts one server, and the others while orders come.
async function join(s) {
  console.log(`join: ${s.what}, in ${s.groups} groups`);
  const one = { ...s, machines: s.machines.slice(0, 1) };
  await begin(one);
  const rate = (orders, from, to) => (orders.filter((o) => o.said === "ok" && o.at >= from * 1000 && o.at < to * 1000).length / (to - from)).toFixed(0);
  const orders = await place(one, s.machines, 5);
  console.log(`  ${rate(orders, 2, 5)} orders a second alone`);
  const start = Date.now();
  let took = 0;
  await Promise.all(s.machines.slice(1).map((m) => startOne(m, s)));
  const joined = up(s).then(() => (took = (Date.now() - start) / 1000));
  while (took === 0) orders.push(...(await place(one, s.machines, 5)));
  await joined;
  const last = await place(s, s.machines, 7);
  orders.push(...last);
  const refused = orders.filter((o) => o.said !== "ok");
  console.log(`  the others had their share of the groups ${took.toFixed(0)} s after they were started; then ${rate(last, 2, 7)} orders a second. ${refused.length} of ${orders.length} orders were refused`);
  await check(s, orders);
}

async function kill(s) {
  console.log(`kill: ${s.what}, in ${s.groups} groups`);
  await begin(s);
  const at = 1; // (the second)
  const victim = s.machines[at];
  const others = s.machines.filter((m) => m !== victim);
  const led = (await about(s))[at][0];
  const placed = place(s, others, 15);
  await sleep(5000);
  await must(victim, "killing it", `${inDir()}${killing}`);
  const orders = await placed;
  // how long each group took nothing: between two answers, or until the end
  const longest = (k) => {
    const times = orders.filter((o) => o.group === k && o.said === "ok").map((o) => o.at).sort((a, b) => a - b);
    return Math.max(...[...times, 15000].map((t, i, all) => t - (all[i - 1] ?? 0)));
  };
  const its = [], rest = [];
  for (let k = 0; k < s.groups; k++) (led.includes(k) ? its : rest).push(longest(k));
  const refused = orders.filter((o) => o.said !== "ok").length;
  const say = (ms) => `${(Math.max(...ms) / 1000).toFixed(1)} s`;
  console.log(`  ${victim.ssh}'s server was killed after 5 s. The groups that it led took no order for ${say(its)} at most, the others for ${say(rest)}`);
  console.log(`  ${orders.length - refused} orders were answered, and ${refused} refused, or not answered in 2 s`);
  if (Math.max(...its, ...rest) > 5000) bad("a group took no orders for more than 5 s");
  await startOne(victim, s);
  await up(s);
  const n = await check(s, orders);
  console.log(`  it is back, and leads its groups again. All ${n} orders that were answered were compared with the journals`);
}

async function run(args) {
  const names = [];
  for (const a of args) {
    const [, name, n] = a.match(/^--(groups|clients|seconds)=(\d+)$/) ?? [];
    if (name) options[name] = Number(n);
    else if (a.startsWith("-")) fail(`unknown option ${a}: want --groups=N (for each server to lead), --clients=N (for each group), or --seconds=N`);
    else names.push(a);
  }
  if (options.seconds < 2) fail("--seconds=N: want 2 or more");
  const every = setups();
  for (const n of names) if (!every[n]) fail(`no step ${n}: ${Object.keys(every).join(" ")}`);
  const { machines } = trial;
  for (const m of machines) console.log(`${m.ssh}: ${m.cores} cores, ${(m.memory / 1024).toFixed(0)} GB free${m === machines[0] ? "" : `, ${await delay(machines[0], m)} from the first and back`}`);
  console.log("compiling the program, on each machine");
  for (const groups of [1, 0]) {
    // (by one process, before several want it)
    await clear();
    await all((m) => startOne(m, { machines: [m], groups, copies: false }));
    await Promise.all(machines.map((m) => up({ machines: [m], groups, copies: false }, 600)));
  }
  for (const n of names.length ? names : Object.keys(every)) await (n === "kill" ? kill(every[n]) : n === "join" ? join(every[n]) : speed(n, every[n]));
  await down();
  if (results.length > 1) {
    const first = results[0].rate;
    console.log(`\n| | Groups | Orders a second | Next to the first | Half within | 99% within | Processors busy |\n| --- | --- | --- | --- | --- | --- | --- |`);
    for (const r of results) console.log(`| ${r.what} | ${r.groups || "none"} | ${r.rate.toFixed(0)} | ${(r.rate / first).toFixed(1)} times | ${r.half.toFixed(0)} ms | ${r.most.toFixed(0)} ms | ${Math.round(r.busy.reduce((a, b) => a + b, 0) / r.busy.length)}% |`);
    console.log("");
  }
  console.log(wrong ? `${wrong} things went wrong: see above` : "ok: every order that was answered is in the journals, once, and the copies are the same");
  process.exit(wrong ? 1 : 0);
}

const [command, ...args] = process.argv.slice(2);
if (command === "setup") {
  await setup(args);
  console.log(`ready. The machines must reach each other at ports ${trial.port} and ${trial.port + 1}. Next: node tools/groups/trial.mjs run`);
} else if (command === "run") {
  load();
  await run(args);
} else if (command === "stop" || command === "remove") {
  load();
  await all((m) => must(m, "stopping it", `if cd ${quote(trial.dir)} 2>/dev/null; then ${ending("TERM")}; fi`));
  if (command === "remove") await remove();
  console.log(command === "stop" ? "stopped" : "removed");
} else {
  console.error("usage: node tools/groups/trial.mjs setup SSH[=ADDRESS] SSH[=ADDRESS] SSH[=ADDRESS]... | run [STEP...] [--groups=N] [--clients=N] [--seconds=N] | stop | remove");
  process.exit(2);
}
