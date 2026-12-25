// The Linux machines that a trial runs on (tools/copies/trial.mjs,
// tools/groups/trial.mjs): reached with ssh, and given Raisin, which needs
// nothing installed there. What is made here is in kind.out; there, everything
// is in trial.dir, in the home directory.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, openSync, closeSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
process.chdir(root);
const nodeMajor = 22; // (the least that Raisin takes)
const marker = ".raisin-trial"; // (in DIR: `remove` deletes no other directory)
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const fail = (text) => {
  console.error(`trial: ${text}`);
  process.exit(1);
};
export const quote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

// what the trial is: { out, script, dir (the default), most (machines), ports (how many
// from the port on it may use), clients: [[name, directory in host/]], files }
let kind;
export const kindIs = (k) => (kind = k);

// ---- the machines

export let trial; // out/trial.json: { dir, port, machines: [{ ssh, address, arch, cores, memory (MB) }] }

// remote runs a shell script on a machine, and returns its status and output.
// Its input is a file's, if one is named.
export function remote(m, script, { input, seconds = 60 } = {}) {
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
export async function must(m, what, script, options) {
  const r = await remote(m, script, options);
  if (r.status !== 0) fail(`${m.ssh}: ${what}: ${(r.stderr || r.stdout).trim() || `status ${r.status}`}`);
  return r.stdout;
}
export const all = (f) => Promise.all(trial.machines.map(f));
// inDir begins a script that runs in DIR, with the node that setup brought, if any
export const inDir = () => `cd ${quote(trial.dir)} && PATH="$PWD/node/bin:$PATH" && `;

export function load() {
  try {
    trial = JSON.parse(readFileSync(`${kind.out}/trial.json`, "utf8"));
  } catch {
    fail(`no machines yet: node ${kind.script} setup SSH SSH SSH`);
  }
}

// ---- setup

// setup reads the options and the machines, and gives those what they need.
export async function setup(args) {
  const { out } = kind;
  trial = { dir: kind.dir, port: 7001, machines: [] };
  for (const a of args) {
    if (a.startsWith("--port=")) trial.port = Number(a.slice(7));
    else if (a.startsWith("--dir=")) trial.dir = a.slice(6);
    else if (a.startsWith("-")) fail(`unknown option ${a}`);
    else {
      const [ssh, address] = a.split("=");
      trial.machines.push({ ssh, address: address ?? ssh.slice(ssh.lastIndexOf("@") + 1) });
    }
  }
  const n = trial.machines.length;
  if (n < 3 || n > kind.most) fail(`setup takes three machines${kind.most > 3 ? " or more" : ""}: SSH[=ADDRESS]`);
  if (!(trial.port > 0 && trial.port + kind.ports <= 65536)) fail(`--port=N: the first of ${kind.ports} ports`);
  if (!/^[\w.-]+$/.test(trial.dir) || /^\.+$/.test(trial.dir)) fail("--dir=NAME: a name, in the home directory");
  if (new Set(trial.machines.map((m) => m.address)).size !== n) fail("each machine needs an address of its own");
  for (const m of trial.machines) if (!/^[A-Za-z0-9.-]+$/.test(m.address)) fail(`${m.address}: want a host name or an IPv4 address`);

  await all(async (m) => {
    const said = await must(m, "ssh", `uname -sm; nproc; awk '/^MemAvailable/ { print int($2 / 1024) }' /proc/meminfo; node --version 2>/dev/null || echo none; if [ -e ${quote(trial.dir)} ] && [ ! -e ${quote(`${trial.dir}/${marker}`)} ]; then echo taken; fi`);
    const [system, cores, memory, node, taken] = said.trim().split("\n");
    if (taken) fail(`${m.ssh}: ~/${trial.dir} is there already, and isn't a trial's: give another --dir=NAME`);
    m.arch = { "Linux x86_64": "amd64", "Linux aarch64": "arm64" }[system];
    if (!m.arch) fail(`${m.ssh}: it runs ${system}; want Linux on x86_64 or aarch64`);
    Object.assign(m, { cores: Number(cores), memory: Number(memory), node: Number(node.match(/^v(\d+)/)?.[1] ?? 0) >= nodeMajor });
  });
  // (one that runs would keep its files)
  await all((m) => remote(m, `cd ${quote(trial.dir)} 2>/dev/null && ${ending("KILL")}`));
  mkdirSync(out, { recursive: true });

  console.log("building the server");
  for (const arch of new Set(trial.machines.map((m) => m.arch))) {
    for (const [name, from] of [["raisinhost", "."], ["raisinserve", "./serve"], ["healthclient", "./serve/healthclient"], ...kind.clients]) {
      execFileSync("go", ["build", "-o", join(root, out, arch, "bin", name), from], { cwd: "host", stdio: "inherit", env: { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: arch } });
    }
  }
  const tar = (...args) => execFileSync("tar", args, { stdio: "inherit", env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const files = execFileSync("git", ["ls-files", "compiler", "host", "lib", "partition", "serve", "template", "typecheck", ...kind.files], { encoding: "utf8" });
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
  writeFileSync(`${kind.out}/node-${arch}.tgz`, data);
}

// certificates makes an authority for this trial, and a certificate for each
// machine.
function certificates() {
  const ssl = (...args) => execFileSync("openssl", args, { cwd: kind.out, stdio: ["ignore", "ignore", "pipe"] });
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-sha256"];
  ssl("req", "-x509", ...key, "-days", "30", "-keyout", "ca.key", "-out", "ca.pem", "-subj", "/CN=raisin trial");
  trial.machines.forEach((m, i) => {
    mkdirSync(`${kind.out}/keys${i}`, { recursive: true });
    ssl("req", "-new", ...key, "-keyout", `keys${i}/copy.key`, "-out", `keys${i}/copy.csr`, "-subj", "/CN=copy");
    writeFileSync(`${kind.out}/keys${i}/ext`, `subjectAltName=${isIP(m.address) ? "IP" : "DNS"}:${m.address}\nbasicConstraints=critical,CA:FALSE\n`);
    ssl("x509", "-req", "-days", "30", "-in", `keys${i}/copy.csr`, "-CA", "ca.pem", "-CAkey", "ca.key", "-set_serial", `${Date.now()}${i}`, "-extfile", `keys${i}/ext`, "-out", `keys${i}/copy.pem`);
    writeFileSync(`${kind.out}/keys${i}/ca.pem`, readFileSync(`${kind.out}/ca.pem`));
  });
}

// ---- the servers

// ending ends the server, if it runs, and waits for it. (/proc/PID/exe: the
// number may be another program's after a restart of the machine.)
export const ending = (signal) =>
  `p=$(cat pid 2>/dev/null); case "$(readlink /proc/$p/exe 2>/dev/null)" in "$PWD"/bin/raisinserve*) kill -${signal} $p; while kill -0 $p 2>/dev/null; do sleep 0.05; done;; esac; rm -f pid`;
export const running = `p=$(cat pid 2>/dev/null); case "$(readlink /proc/$p/exe 2>/dev/null)" in "$PWD"/bin/raisinserve*) true;; *) false;; esac`;

// remove deletes what setup made, there and here.
export async function remove() {
  await all((m) => must(m, "removing it", `if [ -e ${quote(`${trial.dir}/${marker}`)} ]; then rm -rf ${quote(trial.dir)}; fi`));
  rmSync(kind.out, { recursive: true });
}

// delay is how long a ping from one machine to another takes, there and back.
export async function delay(from, to) {
  const r = await remote(from, `ping -c 10 -i 0.2 -q ${to.address}`);
  return `${r.stdout.match(/= [\d.]+\/([\d.]+)\//)?.[1] ?? "(no ping)"} ms`;
}
