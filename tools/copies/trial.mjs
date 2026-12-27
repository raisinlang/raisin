// Tries a server on three Linux machines (EXTENSIONS.md, "Several copies"), which
// are stopped, killed, frozen and cut off from each other
// while clients place orders. Run it from a checkout, on a machine that can
// reach the three with ssh (EXTENSIONS.md, "Trying copies on three machines"):
//
//   node tools/copies/trial.mjs setup SSH[=ADDRESS] SSH[=ADDRESS] SSH[=ADDRESS] [--port=7001] [--dir=raisin-trial]
//   node tools/copies/trial.mjs start
//   node tools/copies/trial.mjs run [plain stop kill freeze cut lose]
//   node tools/copies/trial.mjs load SECONDS     place orders while you do something to a machine
//   node tools/copies/trial.mjs status | stop | remove
//
// SSH is what ssh takes (user@host, or a name in ~/.ssh/config); ADDRESS is
// what the other two reach the machine at, if that isn't SSH's host. What it
// makes here is in out/trial; there, everything is in DIR, in the home
// directory. It needs no root, but for `cut`, which uses iptables with sudo.
// The program is tests/copies/ledger.ray, which numbers orders.
import { all, delay, ending, fail, freezing, inDir, kindIs, load, must, peer, quote, remote, remove, running, setup, sleep, trial } from "../machines.mjs";

kindIs({ out: "out/trial", script: "tools/copies/trial.mjs", dir: "raisin-trial", most: 3, ports: 3, peers: 0, clients: [["copiesclient", "./serve/copiesclient"]], files: ["examples/grpc", "tests/copies"] });
const grpc = (m) => `${m.address}:${trial.port + 1}`;

// ---- the copies

const startOne = (m) =>
  must(m, "starting it", `${inDir()}if ! { ${running}; }; then
    nohup setsid bin/raisinserve --addr=localhost:${trial.port + 2} --grpc=:${trial.port + 1} --descriptor_set=examples/grpc/shop.binpb --journal=trial.journal \
      --cluster=cluster --address=${peer(m)} \
      tests/copies/ledger.ray > server.log 2>&1 < /dev/null &
    echo $! > pid
  fi`);

// health asks a copy, on its own machine, whether it serves, and whether it leads.
async function health(m) {
  const r = await remote(m, `${inDir()}timeout 5 bin/healthclient ${grpc(m)}; timeout 5 bin/healthclient ${grpc(m)} raisin.leader`);
  const [serves, leads] = r.stdout.trim().split("\n");
  return { serves: serves === "SERVING", leads: leads === "SERVING", said: r.stdout.trim().replace("\n", ", ") || r.stderr.trim() };
}

// placed says whether machine m's server leads as it is to, with the other two as its backups.
async function placed(m) {
  const r = await remote(m, `${inDir()}cat trial.journal.cluster/state.json`);
  if (r.status !== 0) return false;
  const [group] = JSON.parse(r.stdout).groups;
  return group.settled && group.copies.length === 3 && group.copies[0].server === peer(m);
}

// up waits until the copies serve and the one leads that is to (another one does
// for some seconds after that one was away), and returns its index.
async function up(seconds = 300) {
  let states;
  const from = Date.now();
  const tell = async () => {
    for (const [i, m] of trial.machines.entries()) {
      console.error(`${m.ssh}: ${states[i].said}\n${(await remote(m, `${inDir()}tail -n 5 server.log`)).stdout}`);
    }
    console.error(`If they wait for each other, a firewall may keep them from ports ${trial.port} and ${trial.port + 1}.`);
  };
  for (let told = false; Date.now() < from + seconds * 1000; await sleep(500)) {
    states = await all(health);
    const at = states.findIndex((s) => s.leads);
    if (states.every((s) => s.serves) && states.filter((s) => s.leads).length === 1 && (await placed(trial.machines[at]))) return at;
    if (!told && Date.now() > from + 60000) {
      told = true;
      console.error("this takes long: here is what the copies say");
      await tell();
    }
  }
  await tell();
  fail(`the copies don't all serve after ${seconds} s`);
}

// begin starts the first, and once it serves the others, which join it.
async function begin() {
  const [first, ...others] = trial.machines;
  await startOne(first);
  const end = Date.now() + 600000;
  while (!(await health(first)).serves) {
    const ended = (await remote(first, `${inDir()}${running}`)).status !== 0;
    if (ended || Date.now() > end) fail(`${first.ssh} ${ended ? "has ended" : "doesn't serve after 10 minutes"}:\n${(await remote(first, `${inDir()}tail -n 5 server.log`)).stdout}`);
    await sleep(500);
  }
  await Promise.all(others.map(startOne));
}

// ---- the trial

const began = Date.now().toString(36);
let orders = 0;
let wrong = 0;
const bad = (text) => {
  wrong++;
  console.log(`  WRONG: ${text}`);
};

// place has clients on machine m place orders for some seconds, at every copy.
async function place(m, seconds, { workers = 4, wait = 1 } = {}) {
  const prefix = `${began}-${orders++}`;
  const r = await remote(m, `${inDir()}bin/copiesclient ${trial.machines.map(grpc)} ${prefix} ${workers} ${seconds} ${wait}`, { seconds: seconds + 60 });
  if (r.status !== 0) bad(`the clients: ${r.stderr.trim() || `status ${r.status}`}`);
  return { answers: r.stdout.split("\n").slice(0, -1), said: r.stderr.trim() };
}

// check compares the copies' journals, once they are the same, with all that
// was answered.
const answered = new Map(); // customer: number
async function check(answers) {
  for (const l of answers) {
    const [customer, status] = l.split(": ");
    answered.set(customer, Number(status.slice(status.lastIndexOf(" ") + 1)));
  }
  let journals;
  for (const end = Date.now() + 120000; Date.now() < end; await sleep(500)) {
    const sums = await all((m) => remote(m, `${inDir()}sha256sum < trial.journal`));
    if (sums.every((s) => s.status === 0 && s.stdout === sums[0].stdout)) {
      journals = sums;
      break;
    }
  }
  if (!journals) return bad("the copies' journals aren't the same after 2 minutes");
  const lines = (await must(trial.machines[0], "its journal", `${inDir()}cat trial.journal`)).split("\n");
  const taken = new Map();
  for (const l of lines) {
    const customer = l.match(/customer = "([^"]*)"/)?.[1];
    if (customer) taken.set(customer, (taken.get(customer) ?? 0) + 1);
  }
  const lost = [...answered.keys()].filter((c) => !taken.has(c));
  if (lost.length) bad(`${lost.length} orders that were answered are gone: ${lost.slice(0, 5)}`);
  if (new Set(answered.values()).size !== answered.size) bad("two orders have the same number");
}

const pause = 1500; // (the clients are at work by then)
// Each step gets the one that leads (l) and another (o), whose machine the
// clients run on; what it returns is said.
const steps = {
  plain: { what: "nothing happens, and one client places orders", seconds: 5, workers: 1, async do() {} },
  stop: {
    what: "the leader is stopped, as for a new version",
    async do(l) {
      await must(l, "stopping it", `${inDir()}${ending("TERM")}`);
      await startOne(l);
    },
  },
  kill: {
    what: "the leader is killed",
    async do(l) {
      await must(l, "killing it", `${inDir()}${ending("KILL")}`);
      await sleep(3000);
      await startOne(l);
    },
  },
  freeze: {
    what: "the leader is frozen for 5 s, and goes on",
    async do(l) {
      await must(l, "freezing it", `${inDir()}${freezing(5)}`);
    },
  },
  cut: {
    what: "the leader's machine is cut off from the other two for 8 s",
    async do(l) {
      const others = trial.machines.filter((m) => m !== l);
      // (it is undone there, whatever becomes of this machine or the connection)
      const root = `
        a=$(for h in ${others.map((m) => m.address).join(" ")}; do getent ahostsv4 $h | awk 'NR == 1 { print $1 }'; done)
        [ $(echo $a | wc -w) = 2 ] || exit 3
        iptables -N RAISIN_TRIAL 2>/dev/null || iptables -F RAISIN_TRIAL || exit 4
        undo() { iptables -D INPUT -j RAISIN_TRIAL; iptables -D OUTPUT -j RAISIN_TRIAL; iptables -F RAISIN_TRIAL; iptables -X RAISIN_TRIAL; }
        trap "" HUP
        for h in $a; do iptables -A RAISIN_TRIAL -s $h -j DROP; iptables -A RAISIN_TRIAL -d $h -j DROP; done
        iptables -I INPUT -j RAISIN_TRIAL; iptables -I OUTPUT -j RAISIN_TRIAL
        sleep 8; undo 2>/dev/null`;
      const cut = must(l, "cutting it off", `if [ $(id -u) = 0 ]; then sh -c ${quote(root)}; else sudo -n sh -c ${quote(root)}; fi`);
      await sleep(4000);
      const alone = await remote(l, `${inDir()}timeout 2 bin/copiesclient ${grpc(l)} ${began}-alone 1 1 1`);
      if (alone.stdout) bad(`the one that is cut off answered: ${alone.stdout.trim()}`);
      await cut;
    },
  },
  lose: {
    what: "another copy loses its files, and gets the others'",
    async do(l, o) {
      const m = trial.machines.find((m) => m !== l && m !== o);
      await must(m, "ending it", `${inDir()}${ending("KILL")}; rm -rf trial.journal trial.journal.*`);
      await startOne(m);
    },
  },
};

async function step(name) {
  const { what, seconds = 12, workers, do: act } = steps[name];
  console.log(`${name}: ${what}`);
  const at = await up();
  const l = trial.machines[at];
  const o = trial.machines[(at + 1) % 3];
  if (name === "cut") {
    // (ssh would be cut off too, if it came by way of one of the others)
    const can = await remote(l, `[ $(id -u) = 0 ] && command -v iptables >/dev/null || sudo -n iptables -S >/dev/null`);
    if (can.status !== 0) return console.log(`  left out: it needs iptables, and root or sudo without a password, on ${l.ssh}`);
  }
  const clients = place(o, seconds, { workers });
  await sleep(pause);
  await act(l, o);
  const { answers, said } = await clients;
  console.log(`  ${said}`);
  await up();
  await check(answers);
}

async function run(names) {
  for (const n of names) if (!steps[n]) fail(`no step ${n}: ${Object.keys(steps).join(" ")}`);
  const from = await up();
  console.log(`${trial.machines[from].ssh} leads. From it to the others, there and back:`);
  for (const m of trial.machines) {
    if (m === trial.machines[from]) continue;
    console.log(`  ${m.ssh}: ${await delay(trial.machines[from], m)}`);
  }
  for (const n of names.length ? names : Object.keys(steps)) await step(n);
  verdict();
}

async function hold(seconds) {
  if (!(seconds > 0)) fail("load SECONDS");
  const at = await up();
  const o = trial.machines[(at + 1) % 3];
  console.log(`${trial.machines[at].ssh} leads. Clients on ${o.ssh} place orders for ${seconds} s: do what you like to another machine.`);
  const { answers, said } = await place(o, seconds);
  console.log(`  ${said}`);
  console.log("starting the copies that don't run, and comparing them");
  await all(startOne);
  await up();
  await check(answers);
  verdict();
}

function verdict() {
  if (!wrong && !answered.size) fail("no order was placed, so nothing was tried");
  console.log(wrong ? `${wrong} things went wrong: see above` : `ok: the copies have the same journal, and all of the ${answered.size} orders that were answered are in it`);
  process.exit(wrong ? 1 : 0);
}

const [command, ...args] = process.argv.slice(2);
if (command === "setup") {
  await setup(args);
  console.log(`ready. The machines must reach each other at ports ${trial.port} and ${trial.port + 1}. Next: node tools/copies/trial.mjs start`);
} else if (!["start", "run", "load", "status", "stop", "remove"].includes(command)) {
  console.error("usage: node tools/copies/trial.mjs setup SSH[=ADDRESS] SSH[=ADDRESS] SSH[=ADDRESS] | start | run [STEP...] | load SECONDS | status | stop | remove");
  process.exit(2);
} else {
  load();
  if (command === "start") {
    console.log("starting: the first time, each machine compiles the program");
    await begin();
    console.log(`${trial.machines[await up(600)].ssh} leads. Next: node tools/copies/trial.mjs run`);
  } else if (command === "run") await run(args);
  else if (command === "load") await hold(Number(args[0]));
  else if (command === "status") {
    for (const [i, s] of (await all(health)).entries()) console.log(`${trial.machines[i].ssh}: ${s.serves ? "serves" : "doesn't serve"}${s.leads ? ", leads" : ""}`);
  } else {
    await all((m) => must(m, "stopping it", `if cd ${quote(trial.dir)} 2>/dev/null; then ${ending("TERM")}; fi`));
    if (command === "remove") await remove();
    console.log(command === "stop" ? "stopped" : "removed");
  }
}
