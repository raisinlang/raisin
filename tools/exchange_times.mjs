// node tools/exchange_times.mjs [--book=N] [--orders=N] [--gap=MS] [--journal=none] [--native=PROGRAM]
//
// How long an order of examples/exchange takes over gRPC, as a client sees it: for orders
// that rest in the book and orders that trade, the median, the 99th and the 999th of 1,000, and the longest, in ms.
//
// It serves examples/exchange/exchange.ray with bin/raisin and a journal in a directory of its
// own (--journal=none: without one), and has tools/grpc/timing.mjs place --book
// orders (default 500) that stay in the book, then --orders (default 2,000)
// trades to warm up, as many rests and as many trades again, one at a time.
// --gap=MS: so many ms between a timed order's answer and the next one, so
// that each comes to a server that is done with the one before (default 0:
// one right after another).
// --native=PROGRAM: serves with PROGRAM, built before with
// `bin/raisin build --serve --descriptor_set=examples/exchange/fix.binpb examples/exchange/exchange.ray -o PROGRAM`,
// in place of bin/raisin serve. (RAISIN_GC, RAISIN_GC_IDLE and RAISIN_GC_LOG are passed on: design/native.md)
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const USAGE = "usage: node tools/exchange_times.mjs [--book=N] [--orders=N] [--gap=MS] [--journal=none] [--native=PROGRAM]";
let book = 500, orders = 2000, gap = 0, journal = true, native = null;
for (const a of process.argv.slice(2)) {
  if (/^--book=\d+$/.test(a)) book = Number(a.slice("--book=".length));
  else if (/^--orders=[1-9]\d*$/.test(a)) orders = Number(a.slice("--orders=".length));
  else if (/^--gap=\d+(\.\d+)?$/.test(a)) gap = Number(a.slice("--gap=".length));
  else if (a === "--journal=none") journal = false;
  else if (a.startsWith("--native=") && a.length > "--native=".length) native = a.slice("--native=".length);
  else {
    console.error(USAGE);
    process.exit(2);
  }
}

const die = (msg) => {
  console.error(`exchange_times: ${msg}`);
  process.exit(1);
};
const port = () => new Promise((ok) => {
  const s = createServer().listen(0, "localhost", () => {
    const { port } = s.address();
    s.close(() => ok(port));
  });
});
const [http, grpc] = [await port(), await port()];
const dir = mkdtempSync(join(tmpdir(), "raisin-times-"));
let log = "";
const flags = [`--journal=${journal ? join(dir, "exchange.journal") : "none"}`, `--addr=localhost:${http}`, `--grpc=localhost:${grpc}`];
const server = native
  ? spawn(resolve(native), flags, { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] })
  : spawn(join(ROOT, "bin/raisin"), ["serve", ...flags, "--descriptor_set=examples/exchange/fix.binpb", "examples/exchange/exchange.ray"],
    { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
server.stdout.on("data", (d) => (log += d));
server.stderr.on("data", (d) => (log += d));
let exited = null;
server.on("exit", (code, sig) => (exited = sig ?? code));
const cleanUp = () => {
  if (exited === null) server.kill();
  rmSync(dir, { recursive: true, force: true });
};
process.on("exit", cleanUp);
const fail = (msg) => die(`${msg}\n${log.replace(/^/gm, "    ")}`);

// (the first start compiles the program: it may take a while)
console.error(`exchange_times: starting the server${journal ? "" : " --journal=none"}`);
for (let waited = 0; !log.includes(`grpc://`); waited += 100) {
  if (exited !== null) fail(`the server ended (${exited})`);
  if (waited > 600_000) fail("the server did not start in 10 minutes");
  await new Promise((ok) => setTimeout(ok, 100));
}
console.error(`exchange_times: ${book} orders in the book, then ${orders} each of trades (to warm up), rests and trades`);
const client = spawnSync(process.execPath, [join(ROOT, "tools/grpc/timing.mjs"), `localhost:${grpc}`, String(book), String(orders), String(gap)], { encoding: "utf8", maxBuffer: 1 << 28 });
if (client.status !== 0) fail(`tools/grpc/timing.mjs: ${client.stderr.trim()}`);
server.kill();
await new Promise((ok) => (exited !== null ? ok() : server.on("exit", ok)));

const placed = client.stdout.trim().split("\n").map((l) => l.split(" "));
const took = (what) => placed.filter(([w]) => w === what).map(([, ms]) => Number(ms));
const at = (xs, q) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};
const cell = (x) => x.toFixed(3).padStart(8);
console.log(`examples/exchange${native ? ", native" : ""} over gRPC${journal ? ", with a journal" : ", no journal"}: ${book} in the book, ${orders} orders each${gap ? `, ${gap} ms apart` : ""}, in ms`);
console.log(`${"".padEnd(16)}${"rest".padStart(8)}${"trade".padStart(8)}`);
for (const [name, q] of [["median", 0.5], ["99%", 0.99], ["99.9%", 0.999], ["longest", 1]]) console.log(`${name.padEnd(16)}${cell(at(took("rest"), q))}${cell(at(took("trade"), q))}`);
