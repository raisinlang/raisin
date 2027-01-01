// The process that stays (bin/raisin stay, host/zig/stay.zig) and what is run again as it is saved (bin/raisin watch, host/zig/saves.zig):
//   node tests/watch.mjs [--times]
// What each says after an edit is what a fresh start says. --times: how long after the edit.
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const RAISIN = join(ROOT, "bin/raisin");
const PORT = Number(process.env.WATCH_PORT ?? 18491);
const dir = mkdtempSync(join(tmpdir(), "raisin-watch-test-"));
const cold = { ...process.env, RAISIN_STAY: "" };
const own = { ...process.env };
delete own.RAISIN_STAY;
let failed = 0;
const check = (what, ok, got = "") => {
  if (!ok) failed++;
  console.log(`watch: ${what}: ${ok ? "ok" : `FAILED\n    ${String(got).replaceAll("\n", "\n    ")}`}`);
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(test, seconds = 40) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (await test()) return true;
    await sleep(5);
  }
  return false;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

const childrenOf = (pid) => readdirSync("/proc").filter((p) => /^\d+$/.test(p) && (() => { try { return readFileSync(`/proc/${p}/stat`, "utf8").split(") ")[1].split(" ")[1] === String(pid); } catch { return false; } })());

// ---- the process that stays

async function staying() {
  if (process.platform !== "linux") return;
  const socket = join(dir, "socket");
  const stay = spawn(RAISIN, ["stay", socket], { stdio: "inherit" });
  await until(() => existsSync(socket));
  const env = { ...process.env, RAISIN_STAY: socket, TZ: "Asia/Tokyo" };
  const program = (name, text) => (writeFileSync(join(dir, name), text), name);
  const both = (what, args, input = "") => {
    const run = (e) => { const r = spawnSync(RAISIN, args, { cwd: dir, env: e, input, encoding: "utf8" }); return JSON.stringify([r.status, r.stdout, r.stderr]); };
    const [warm, fresh] = [run(env), run({ ...cold, TZ: "Asia/Tokyo" })];
    check(what, warm === fresh, `${warm}\n${fresh}`);
  };
  both("arguments, the directory and standard input", [program("sum.ray", "take x : 1\ny : x + 1\n"), ], "x : 4\n");
  both("changes", ["--changes", "sum.ray"], "x : 4\nx : 5\n");
  both("the program's arguments", [program("args.ray", 'load("time", "time")\nprint(argv, time.parse_time("2020-01-01T00:00:00Z").in_location("Local"))\n'), "main", "--", "a b", "", "c"]);
  both("a traceback", [program("fails.ray", "def f(x):\n    return [1][x]\nprint('so far')\nf(3)\n")]);
  both("a compile error", [program("broken.ray", "print(\n")]);
  both("a type error", [program("type.ray", 'take x : 1\ny : x + "a"\n')]);
  both("a check", ["check", "--print", "sum.ray"]);
  both("another compiler", [`--compiler=${join(ROOT, "compiler/__wasmcache__/main.recursion.starlarkcompat.wasm")}`, "sum.ray"], "x : 4\n");

  // the copy ends when who asked for it does, and only then
  const asker = spawn(RAISIN, ["--changes", "sum.ray"], { cwd: dir, env, stdio: ["pipe", "pipe", "inherit"] });
  let said = "";
  asker.stdout.on("data", (d) => (said += d));
  await until(() => said.includes("%y = 2"));
  const copies = () => childrenOf(stay.pid);
  const [copy] = copies();
  asker.stdin.write("x : 7\n");
  check("a copy that waits for input", copy !== undefined && (await until(() => said.includes("%y = 8"), 5)), said);
  asker.kill("SIGKILL");
  check("it ends with who asked", await until(() => copies().length === 0, 5));
  const busy = spawn(RAISIN, [program("busy.ray", "for i in range(1 << 40):\n    pass\n")], { cwd: dir, env, stdio: "ignore" });
  const works = await until(() => copies().length === 1, 5);
  await sleep(300);
  busy.kill("SIGKILL");
  check("also if it reads nothing", works && (await until(() => copies().length === 0, 5)));
  stay.kill();
  await until(() => !alive(stay.pid));
  both("without it, though it is named", ["sum.ray"]);
}

// ---- raisin watch

function watch(args, at) {
  const child = spawn(RAISIN, ["watch", ...args], { cwd: at, env: own, stdio: ["ignore", "pipe", "pipe"] });
  const w = { child, text: "" };
  for (const s of [child.stdout, child.stderr]) s.on("data", (d) => (w.text += d));
  w.says = async (what, after, seconds) => {
    const ok = await until(() => w.text.includes(after), seconds);
    check(what, ok, w.text);
    w.text = "";
  };
  w.end = async () => {
    child.kill("SIGINT");
    check("it ends when it is told to", await until(() => child.exitCode !== null || child.signalCode !== null, 10));
  };
  return w;
}
const save = (path, change) => writeFileSync(path, change(readFileSync(path, "utf8")));

async function programs() {
  const at = join(dir, "programs");
  mkdirSync(at);
  writeFileSync(join(at, "main.ray"), 'load("part.ray", "part")\nprint("main 1", part())\n');
  writeFileSync(join(at, "part.ray"), "def part():\n    return 'part 1'\n");
  const w = watch(["main.ray"], at);
  await w.says("a program", "main 1 part 1\nraisin watch: done");
  save(join(at, "main.ray"), (t) => t.replace("main 1", "main 2"));
  await w.says("it is saved", "main 2 part 1\nraisin watch: done");
  await sleep(4000); // (from here on, by the one that stays, warm)
  const began = performance.now();
  save(join(at, "part.ray"), (t) => t.replace("part 1", "part 2"));
  await w.says("what it loads is saved", "main 2 part 2\nraisin watch: done");
  if (process.argv.includes("--times")) console.log(`watch: a program: ${Math.round(performance.now() - began)} ms after it was saved`);
  save(join(at, "part.ray"), (t) => t + "x = (\n");
  await w.says("a mistake", "part.ray:4:1: ");
  save(join(at, "part.ray"), (t) => t.replace("x = (\n", ""));
  await w.says("it is mended", "main 2 part 2\nraisin watch: done");
  await w.end();
}

async function server(journal) {
  const at = join(dir, `server${journal}`);
  mkdirSync(at);
  for (const f of ["order.ray", "index.html", "new.html", "edit.html"]) copyFileSync(join(ROOT, "examples/order", f), join(at, f));
  const url = `http://localhost:${PORT}`;
  const page = async () => { try { return await (await fetch(url)).text(); } catch { return ""; } };
  const w = watch(["serve", `--addr=localhost:${PORT}`, ...(journal ? [] : ["--journal=none"]), "order.ray"], at);
  const name = journal ? "a server" : "a server without a journal";
  check(name, await until(async () => (await page()).includes("Orders")), w.text);
  const order = (symbol) => fetch(`${url}/order_request`, { method: "POST", body: new URLSearchParams({ symbol, qty: "3", price: "1.5" }), headers: { origin: url }, redirect: "manual" });
  await order("BEFORE");
  check(`${name}: an event`, (await page()).includes("BEFORE"), await page());
  save(join(at, "index.html"), (t) => t.replace("Orders</h1>", "Saved orders</h1>"));
  check(`${name}: a page is saved`, await until(async () => (await page()).includes("Saved orders")), w.text);
  if (journal) await w.says(`${name}: which is a release too`, "The server goes on");
  else await sleep(1000);
  // (until here it did all itself. What comes now is for the one that stays, once that listens)
  let copy = () => true;
  if (process.platform === "linux") {
    const at = readdirSync(tmpdir()).find((d) => d.startsWith(`raisin-watch-${w.child.pid}-`));
    check(`${name}: the one that stays is warm`, await until(() => existsSync(join(tmpdir(), at, "stay")), 120), w.text);
    const stay = childrenOf(w.child.pid).find((p) => readFileSync(`/proc/${p}/cmdline`, "utf8").includes("\0stay\0"));
    copy = () => childrenOf(stay).length > 0;
  }
  let copied = false;
  const looks = setInterval(() => (copied ||= copy()), 5);
  w.text = "";
  const began = performance.now();
  save(join(at, "order.ray"), (t) => t.replace("symbol: order_request.symbol", 'symbol: order_request.symbol + "!"'));
  if (journal) await w.says(`${name}: the program is saved`, "The server goes on");
  else check(`${name}: the program is saved`, await until(async () => w.text.includes("raisin: http://") && (await page()) !== ""), w.text);
  if (process.argv.includes("--times")) console.log(`watch: ${name}: it runs the program ${Math.round(performance.now() - began)} ms after it was saved`);
  clearInterval(looks);
  check(`${name}: by a copy of the one that stays`, copied);
  await order("AFTER");
  check(`${name}: it runs what was saved${journal ? ", with its state" : ""}`, (await page()).includes("AFTER!") && (await page()).includes("BEFORE") === !!journal, await page());
  w.text = "";
  save(join(at, "order.ray"), (t) => t + '\nbad : 1 + "a"\n');
  await w.says(`${name}: a type error`, "goes on as before");
  check(`${name}: it goes on`, (await page()).includes("Saved orders"));
  save(join(at, "order.ray"), (t) => t.replace('\nbad : 1 + "a"\n', ""));
  await order("LAST");
  check(`${name}: and still`, (await page()).includes("LAST!"));
  await w.end();
  check(`${name}: it has ended`, (await page()) === "");
}

try {
  await staying();
  await programs();
  await server("yes");
  await server("");
} finally {
  if (!failed) rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `watch: ${failed} FAILED (${dir})` : "watch: ok");
process.exit(failed ? 1 : 0);
