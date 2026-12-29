// node tools/exchange_times.mjs [--book=N] [--orders=N] [--gap=MS] [--optimize] [--journal=none]
//
// Where the time of an order of examples/exchange goes, served by
// bin/raisinserve over gRPC as a client sees it: for orders that rest in the
// book and orders that trade, the median of each part of the way, in ms.
//
// It builds bin/raisinserve and bin/timingclient (Go, with host/go.mod),
// serves examples/exchange/exchange.ray with a journal in a directory of its
// own (--journal=none: without one), and has bin/timingclient place --book
// orders (default 500) that stay in the book, then --orders (default 2,000)
// trades to warm up, as many rests and as many trades again, one at a time
// (host/serve/timingclient). raisinserve notes the times of each request's
// parts (RAISINSERVE_TIMES: host/serve/times.go), and the client its own.
// --gap=MS: so many ms between a timed order's answer and the next one, so
// that each comes to a server that is done with the one before (default 0:
// one right after another). --optimize: the program is compiled with the
// type checker's hints, as raisinserve's --optimize has it.
//
// The parts, of each request:
//   gRPC              the client's time less raisinserve's handler: the
//                     client library, the connection, grpc-go's server
//   raisinserve       its handler but for its wait and its call of node:
//                     receiving and decoding the request, sending the
//                     answer (host/serve/grpc.go)
//   waiting           for its turn: for the call of the order before,
//                     which may go on once that is answered (with the
//                     reports that the stream sends)
//   pipes to node     that call less node's time in it: the pipes and JSON
//                     between Go and host/serve_node.mjs
//   serve.ray         node's time but the program's and the journal's:
//                     serve/serve.ray and serve/grpc.ray, which turn the
//                     request into the program's input line and its output
//                     into the answer
//   the program       its work on the line (host/called.mjs's converse):
//                     reading it, the update, the change feed it prints
//   the journal       the wait until the line is on disk (its settle)
// Of an order that is answered before its call ends (serve/host.ray's
// answer_early), the call's parts are until then. Each is a median, so they
// needn't add up to the total's.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const USAGE = "usage: node tools/exchange_times.mjs [--book=N] [--orders=N] [--gap=MS] [--optimize] [--journal=none]";
let book = 500, orders = 2000, gap = 0, optimize = false, journal = true;
for (const a of process.argv.slice(2)) {
  if (/^--book=\d+$/.test(a)) book = Number(a.slice("--book=".length));
  else if (/^--orders=[1-9]\d*$/.test(a)) orders = Number(a.slice("--orders=".length));
  else if (/^--gap=\d+(\.\d+)?$/.test(a)) gap = Number(a.slice("--gap=".length));
  else if (a === "--optimize") optimize = true;
  else if (a === "--journal=none") journal = false;
  else {
    console.error(USAGE);
    process.exit(2);
  }
}

const die = (msg) => {
  console.error(`exchange_times: ${msg}`);
  process.exit(1);
};
// (built beside, then put in place: others may be running bin/raisinserve)
for (const [out, pkg] of [["bin/raisinserve", "./serve"], ["bin/timingclient", "./serve/timingclient"]]) {
  const built = join(ROOT, `${out}.${process.pid}`);
  const r = spawnSync("go", ["build", "-o", built, pkg], { cwd: join(ROOT, "host"), encoding: "utf8" });
  if (r.status !== 0) die(`go build ${pkg}: ${r.error?.message ?? r.stderr}`);
  renameSync(built, join(ROOT, out));
}
const port = () => new Promise((ok) => {
  const s = createServer().listen(0, "localhost", () => {
    const { port } = s.address();
    s.close(() => ok(port));
  });
});
const [http, grpc] = [await port(), await port()];
const dir = mkdtempSync(join(tmpdir(), "raisin-times-"));
const times = join(dir, "times.txt");
let log = "";
const server = spawn(join(ROOT, "bin/raisinserve"), [
  `--journal=${journal ? join(dir, "exchange.journal") : "none"}`, `--addr=localhost:${http}`, `--grpc=localhost:${grpc}`,
  "--descriptor_set=examples/exchange/fix.binpb", ...(optimize ? ["--optimize"] : []), "examples/exchange/exchange.ray",
], { cwd: ROOT, env: { ...process.env, RAISINSERVE_TIMES: times }, stdio: ["ignore", "pipe", "pipe"] });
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
console.error(`exchange_times: starting raisinserve${optimize ? " --optimize" : ""}${journal ? "" : " --journal=none"}`);
for (let waited = 0; !log.includes(`grpc://`); waited += 100) {
  if (exited !== null) fail(`raisinserve ended (${exited})`);
  if (waited > 600_000) fail("raisinserve did not start in 10 minutes");
  await new Promise((ok) => setTimeout(ok, 100));
}
console.error(`exchange_times: ${book} orders in the book, then ${orders} each of trades (to warm up), rests and trades`);
const client = spawnSync(join(ROOT, "bin/timingclient"), [`localhost:${grpc}`, String(book), String(orders), String(gap)], { encoding: "utf8", maxBuffer: 1 << 28 });
if (client.status !== 0) fail(`bin/timingclient: ${client.stderr.trim()}`);
server.kill();
await new Promise((ok) => (exited !== null ? ok() : server.on("exit", ok)));

const placed = client.stdout.trim().split("\n").map((l) => l.split(" "));
const noted = readFileSync(times, "utf8").trim().split("\n").map((l) => l.split(" "));
if (noted.length !== placed.length) die(`raisinserve noted ${noted.length} requests, and the client placed ${placed.length}`);
const parts = { rest: [], trade: [] };
placed.forEach(([what, took], i) => {
  if (!parts[what]) return;
  const [, decode, wait, call, after, send, , node, program, disk] = noted[i].map(Number);
  const handler = decode + wait + call + after + send;
  parts[what].push({
    "gRPC": Number(took) - handler,
    "raisinserve": decode + after + send,
    "waiting": wait,
    "pipes to node": call - node,
    "serve.ray": node - program - disk,
    "the program": program,
    "the journal": disk,
    "total": Number(took),
  });
});

const at = (xs, q) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};
const rows = Object.keys(parts.rest[0]);
const cell = (x) => x.toFixed(3).padStart(8);
console.log(`examples/exchange over gRPC${optimize ? ", --optimize" : ""}${journal ? ", with a journal" : ", no journal"}: ${book} in the book, medians of ${orders} orders each${gap ? `, ${gap} ms apart` : ""}, in ms`);
console.log(`${"".padEnd(16)}${"rest".padStart(8)}${"trade".padStart(8)}`);
for (const r of rows) {
  if (r === "the journal" && !journal) continue;
  console.log(`${r.padEnd(16)}${cell(at(parts.rest.map((p) => p[r]), 0.5))}${cell(at(parts.trade.map((p) => p[r]), 0.5))}`);
}
console.log(`${"total, 99%".padEnd(16)}${cell(at(parts.rest.map((p) => p.total), 0.99))}${cell(at(parts.trade.map((p) => p.total), 0.99))}`);
