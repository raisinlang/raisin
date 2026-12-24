// Tries three copies of a server (EXTENSIONS.md, "Several copies") on three
// Linux machines, which are stopped, killed, frozen and cut off from each other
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
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, openSync, closeSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
process.chdir(root);
const out = "out/trial";
const nodeMajor = 22; // (the least that Raisin takes)
const marker = ".raisin-trial"; // (in DIR: `remove` deletes no other directory)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fail = (text) => {
  console.error(`trial: ${text}`);
  process.exit(1);
};
const quote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

// ---- the machines

let trial; // out/trial/trial.json: { dir, port, machines: [{ ssh, address }] }

// remote runs a shell script on a machine, and returns its status and output.
// Its input is a file's, if one is named.
function remote(m, script, { input, seconds = 60 } = {}) {
  const fd = input ? openSync(input) : null;
  return new Promise((done) => {
    const p = spawn("ssh", ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=3", m.ssh, script], { stdio: [fd ?? "ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.setEncoding("utf8").on("data", (d) => (stdout += d));
    p.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
    const timer = setTimeout(() => p.kill(), seconds * 1000);
    p.on("error", (e) => (stderr += e.message));
    p.on("close", (status) => {
      clearTimeout(timer);
      if (fd !== null) closeSync(fd);
      done({ status: status ?? -1, stdout, stderr });
    });
  });
}
// must is remote for what has to work.
async function must(m, what, script, options) {
  const r = await remote(m, script, options);
  if (r.status !== 0) fail(`${m.ssh}: ${what}: ${(r.stderr || r.stdout).trim() || `status ${r.status}`}`);
  return r.stdout;
}
const all = (f) => Promise.all(trial.machines.map(f));
// inDir begins a script that runs in DIR, with the node that setup brought, if any
const inDir = () => `cd ${quote(trial.dir)} && PATH="$PWD/node/bin:$PATH" && `;
const peer = (m) => `${m.address}:${trial.port}`;
const grpc = (m) => `${m.address}:${trial.port + 1}`;

function load() {
  try {
    trial = JSON.parse(readFileSync(`${out}/trial.json`, "utf8"));
  } catch {
    fail("no machines yet: node tools/copies/trial.mjs setup SSH SSH SSH");
  }
}

// ---- setup

async function setup(args) {
  trial = { dir: "raisin-trial", port: 7001, machines: [] };
  for (const a of args) {
    if (a.startsWith("--port=")) trial.port = Number(a.slice(7));
    else if (a.startsWith("--dir=")) trial.dir = a.slice(6);
    else if (a.startsWith("-")) fail(`unknown option ${a}`);
    else {
      const [ssh, address] = a.split("=");
      trial.machines.push({ ssh, address: address ?? ssh.slice(ssh.lastIndexOf("@") + 1) });
    }
  }
  if (trial.machines.length !== 3) fail("setup takes three machines: SSH[=ADDRESS]");
  if (!(trial.port > 0 && trial.port < 65534)) fail("--port=N: the first of three ports");
  if (!/^[\w.-]+$/.test(trial.dir) || /^\.+$/.test(trial.dir)) fail("--dir=NAME: a name, in the home directory");
  if (new Set(trial.machines.map((m) => m.address)).size !== 3) fail("each machine needs an address of its own");
  for (const m of trial.machines) if (!/^[A-Za-z0-9.-]+$/.test(m.address)) fail(`${m.address}: want a host name or an IPv4 address`);

  await all(async (m) => {
    const said = await must(m, "ssh", `uname -sm; node --version 2>/dev/null || echo none; if [ -e ${quote(trial.dir)} ] && [ ! -e ${quote(`${trial.dir}/${marker}`)} ]; then echo taken; fi`);
    const [system, node, taken] = said.trim().split("\n");
    if (taken) fail(`${m.ssh}: ~/${trial.dir} is there already, and isn't a trial's: give another --dir=NAME`);
    m.arch = { "Linux x86_64": "amd64", "Linux aarch64": "arm64" }[system];
    if (!m.arch) fail(`${m.ssh}: it runs ${system}; want Linux on x86_64 or aarch64`);
    m.node = Number(node.match(/^v(\d+)/)?.[1] ?? 0) >= nodeMajor;
  });
  // (one that runs would keep its files)
  await all((m) => remote(m, `cd ${quote(trial.dir)} 2>/dev/null && ${ending("KILL")}`));
  mkdirSync(out, { recursive: true });

  console.log("building the server");
  for (const arch of new Set(trial.machines.map((m) => m.arch))) {
    for (const [name, from] of [["raisinhost", "."], ["raisinserve", "./serve"], ["copiesclient", "./serve/copiesclient"], ["healthclient", "./serve/healthclient"]]) {
      execFileSync("go", ["build", "-o", join(root, out, arch, "bin", name), from], { cwd: "host", stdio: "inherit", env: { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: arch } });
    }
  }
  const tar = (...args) => execFileSync("tar", args, { stdio: "inherit", env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const files = execFileSync("git", ["ls-files", "compiler", "host", "lib", "partition", "serve", "template", "typecheck", "examples/grpc", "tests/copies"], { encoding: "utf8" });
  writeFileSync(`${out}/files`, files);
  tar("-czf", `${out}/raisin.tgz`, "-T", `${out}/files`);
  for (const arch of new Set(trial.machines.filter((m) => !m.node).map((m) => m.arch))) await fetchNode(arch);
  certificates();

  console.log("copying it to the machines");
  await all(async (m, i) => {
    const dir = quote(trial.dir);
    await must(m, "making its directory", `rm -rf ${dir} && mkdir -m 700 ${dir} && touch ${dir}/${marker}`);
    await must(m, "copying Raisin", `tar -xzf - -C ${dir}`, { input: `${out}/raisin.tgz`, seconds: 600 });
    tar("-czf", `${out}/${i}.tgz`, "-C", `${out}/${m.arch}`, "bin", "-C", join(root, out, `keys${i}`), "copy.pem", "copy.key", "ca.pem");
    await must(m, "copying the server", `tar -xzf - -C ${dir}`, { input: `${out}/${i}.tgz`, seconds: 600 });
    if (!m.node) await must(m, "copying Node", `mkdir ${dir}/node && tar -xzf - -C ${dir}/node --strip-components=1`, { input: `${out}/node-${m.arch}.tgz`, seconds: 600 });
  });
  writeFileSync(`${out}/trial.json`, JSON.stringify(trial, null, 2) + "\n");
  console.log(`ready. The machines must reach each other at ports ${trial.port} and ${trial.port + 1}. Next: node tools/copies/trial.mjs start`);
}

// fetchNode gets Node for machines that have none, or an old one.
async function fetchNode(arch) {
  const from = `https://nodejs.org/dist/latest-v${nodeMajor}.x`;
  const get = async (name) => {
    const r = await fetch(`${from}/${name}`).catch((e) => fail(`${from}/${name}: ${e.cause?.message ?? e.message}`));
    if (!r.ok) fail(`${from}/${name}: ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  };
  const sums = (await get("SHASUMS256.txt")).toString();
  const [, sum, name] = sums.match(new RegExp(`^(\\w+)  (node-\\S+-linux-${arch === "amd64" ? "x64" : arch}\\.tar\\.gz)$`, "m")) ?? fail(`${from}: no Node for ${arch}`);
  console.log(`getting ${name}`);
  const data = await get(name);
  if (createHash("sha256").update(data).digest("hex") !== sum) fail(`${name} isn't what its checksum says`);
  writeFileSync(`${out}/node-${arch}.tgz`, data);
}

// certificates makes an authority for this trial, and a certificate for each
// machine.
function certificates() {
  const ssl = (...args) => execFileSync("openssl", args, { cwd: out, stdio: ["ignore", "ignore", "pipe"] });
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-sha256"];
  ssl("req", "-x509", ...key, "-days", "30", "-keyout", "ca.key", "-out", "ca.pem", "-subj", "/CN=raisin trial");
  trial.machines.forEach((m, i) => {
    mkdirSync(`${out}/keys${i}`, { recursive: true });
    ssl("req", "-new", ...key, "-keyout", `keys${i}/copy.key`, "-out", `keys${i}/copy.csr`, "-subj", "/CN=copy");
    writeFileSync(`${out}/keys${i}/ext`, `subjectAltName=${isIP(m.address) ? "IP" : "DNS"}:${m.address}\nbasicConstraints=critical,CA:FALSE\n`);
    ssl("x509", "-req", "-days", "30", "-in", `keys${i}/copy.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-set_serial", `${Date.now()}${i}`, "-extfile", `keys${i}/ext`, "-out", `keys${i}/copy.pem`);
    writeFileSync(`${out}/keys${i}/ca.pem`, readFileSync(`${out}/ca.pem`));
  });
}

// ---- the copies

// ending ends the copy, if it runs, and waits for it. (/proc/PID/exe: the
// number may be another program's after a restart of the machine.)
const ending = (signal) =>
  `p=$(cat pid 2>/dev/null); case "$(readlink /proc/$p/exe 2>/dev/null)" in "$PWD"/bin/raisinserve*) kill -${signal} $p; while kill -0 $p 2>/dev/null; do sleep 0.05; done;; esac; rm -f pid`;
const running = `p=$(cat pid 2>/dev/null); case "$(readlink /proc/$p/exe 2>/dev/null)" in "$PWD"/bin/raisinserve*) true;; *) false;; esac`;

const startOne = (m) =>
  must(m, "starting it", `${inDir()}if ! { ${running}; }; then
    nohup setsid bin/raisinserve --addr=localhost:${trial.port + 2} --grpc=:${trial.port + 1} --descriptor_set=examples/grpc/shop.binpb --journal=trial.journal \
      --copies=${trial.machines.map(peer)} --copy=${peer(m)} --copies_cert=copy.pem --copies_key=copy.key --copies_ca=ca.pem \
      tests/copies/ledger.ray > server.log 2>&1 < /dev/null &
    echo $! > pid
  fi`);

// health asks a copy, on its own machine, whether it serves, and whether it leads.
async function health(m) {
  const r = await remote(m, `${inDir()}timeout 5 bin/healthclient ${grpc(m)}; timeout 5 bin/healthclient ${grpc(m)} raisin.leader`);
  const [serves, leads] = r.stdout.trim().split("\n");
  return { serves: serves === "SERVING", leads: leads === "SERVING", said: r.stdout.trim().replace("\n", ", ") || r.stderr.trim() };
}

// up waits until the copies serve and one leads, and returns that one's index.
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
    if (states.every((s) => s.serves) && states.filter((s) => s.leads).length === 1) return states.findIndex((s) => s.leads);
    if (!told && Date.now() > from + 60000) {
      told = true;
      console.error("this takes long: here is what the copies say");
      await tell();
    }
  }
  await tell();
  fail(`the copies don't all serve after ${seconds} s`);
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
      await must(l, "freezing it", `${inDir()}p=$(cat pid) && kill -STOP $p && sleep 5; kill -CONT $p`);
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
  const now = await up();
  if (name !== "plain" && name !== "lose") console.log(`  led by ${l.ssh}, then ${trial.machines[now].ssh}`);
  await check(answers);
}

async function run(names) {
  for (const n of names) if (!steps[n]) fail(`no step ${n}: ${Object.keys(steps).join(" ")}`);
  const from = await up();
  console.log(`${trial.machines[from].ssh} leads. From it to the others, there and back:`);
  for (const m of trial.machines) {
    if (m === trial.machines[from]) continue;
    const r = await remote(trial.machines[from], `ping -c 10 -i 0.2 -q ${m.address}`);
    console.log(`  ${m.ssh}: ${r.stdout.match(/= [\d.]+\/([\d.]+)\//)?.[1] ?? "(no ping)"} ms`);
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
if (command === "setup") await setup(args);
else if (!["start", "run", "load", "status", "stop", "remove"].includes(command)) {
  console.error("usage: node tools/copies/trial.mjs setup SSH[=ADDRESS] SSH[=ADDRESS] SSH[=ADDRESS] | start | run [STEP...] | load SECONDS | status | stop | remove");
  process.exit(2);
} else {
  load();
  if (command === "start") {
    await all(startOne);
    console.log("starting: the first time, each machine compiles the program");
    console.log(`${trial.machines[await up(600)].ssh} leads. Next: node tools/copies/trial.mjs run`);
  } else if (command === "run") await run(args);
  else if (command === "load") await hold(Number(args[0]));
  else if (command === "status") {
    for (const [i, s] of (await all(health)).entries()) console.log(`${trial.machines[i].ssh}: ${s.serves ? "serves" : "doesn't serve"}${s.leads ? ", leads" : ""}`);
  } else {
    await all((m) => must(m, "stopping it", `if cd ${quote(trial.dir)} 2>/dev/null; then ${ending("TERM")}; fi`));
    if (command === "remove") {
      await all((m) => must(m, "removing it", `if [ -e ${quote(`${trial.dir}/${marker}`)} ]; then rm -rf ${quote(trial.dir)}; fi`));
      rmSync(out, { recursive: true });
    }
    console.log(command === "stop" ? "stopped" : "removed");
  }
}
