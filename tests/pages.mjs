// Test of a server with pages and gRPC (EXTENSIONS.md, "Pages beside gRPC"):
// the program's variables are observed for the pages only while they are asked
// for, and an order is answered before the server has taken in what it did. The
// exchange takes orders, more than IDLE of them (serve/serve.ray) with no page
// between; its pages must say each time what those of a server started from
// the journal say, and the client that asks for reports get each.
//   node tests/pages.mjs [orders]
import { spawn } from "node:child_process";
import http2 from "node:http2";
import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const PORT = Number(process.env.PAGES_PORT ?? 18940);
const ORDERS = Number(process.argv[2] ?? 1100);
const PAGES = ["/api/bids", "/api/asks", "/api/order", "/api/Enter_request", "/api/report", "/admin/order/", "/admin/"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const servers = [];
process.on("exit", () => servers.forEach((p) => p.kill("SIGKILL")));

async function serve(port, journal, ...more) {
  const p = spawn("bin/raisin", ["serve", `--addr=localhost:${port}`, "--now=2026-11-13T12:00:00Z", `--journal=${journal}`,
    "--descriptor_set=examples/exchange/fix.binpb", ...more, "examples/exchange/exchange.ray"], { stdio: ["ignore", "pipe", "pipe"] });
  servers.push(p);
  let log = "";
  for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (log += d));
  for (let i = 0; !log.includes("http://"); i++) {
    if (p.exitCode !== null || i > 1200) throw new Error(`the server did not start:\n${log}`);
    await sleep(100);
  }
  const stop = () => new Promise((r) => (p.on("exit", r), p.kill("SIGTERM")));
  const pages = async () => {
    const out = {};
    for (const u of PAGES) {
      const r = await fetch(`http://localhost:${port}${u}`);
      out[u] = `${r.status} ${await r.text()}`;
    }
    return out;
  };
  return { stop, pages, log: () => log };
}

// protobuf, by hand: field numbers are fix.proto's
const varint = (n) => (n > 127 ? [(n % 128) | 128, ...varint(Math.floor(n / 128))] : [n]);
const text = (f, s) => [...varint(f * 8 + 2), s.length, ...Buffer.from(s)];
const int = (f, n) => [...varint(f * 8), ...varint(n)];
const double = (f, x) => {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(x);
  return [...varint(f * 8 + 1), ...b];
};
function framed(bytes) {
  const h = Buffer.alloc(5);
  h.writeUInt32BE(bytes.length, 1);
  return Buffer.concat([h, Buffer.from(bytes)]);
}
const call = (client, method, bytes) => {
  const r = client.request({ ":method": "POST", ":path": `/fix.Exchange/${method}`, "content-type": "application/grpc", te: "trailers" });
  r.end(framed(bytes));
  return r;
};

rmSync("out/pages", { recursive: true, force: true });
mkdirSync("out/pages", { recursive: true });
const main = await serve(PORT, "out/pages/journal", `--grpc=localhost:${PORT + 1}`);
const client = http2.connect(`http://localhost:${PORT + 1}`);
let n = 0;
const enter = () => new Promise((done, fail) => {
  const i = n++;
  const r = call(client, "Enter", [...text(49, `C${i % 2}`), ...text(11, `K${i}`), ...text(55, `S${i % 5}`), ...int(54, i % 3 ? 1 : 2),
    ...text(60, "20261113-12:00:00"), ...int(38, 10), ...int(40, 2), ...double(44, 10 + ((i * 7) % 11) / 10)]);
  let status = "none";
  for (const e of ["response", "trailers"]) r.on(e, (h) => (status = h["grpc-status"] ?? status));
  r.on("data", () => {});
  r.on("close", () => (status === "0" ? done() : fail(new Error(`order ${i}: status ${status}`))));
});
const failed = [];
let compared = 0;
async function compare(when) {
  const got = await main.pages();
  copyFileSync("out/pages/journal", "out/pages/copy"); // (the journal alone: read again from its start)
  rmSync("out/pages/copy.releases", { recursive: true, force: true });
  const other = await serve(PORT + 2, "out/pages/copy", `--grpc=localhost:${PORT + 3}`);
  const want = await other.pages();
  await other.stop();
  for (const u of PAGES) {
    compared++;
    if (got[u] !== want[u]) failed.push(`${u} after ${when}:\n    got  ${got[u].slice(0, 300)}\n    want ${want[u].slice(0, 300)}`);
  }
}
let reports = 0; // of C0's orders
const stream = call(client, "Reports", text(49, "C0"));
let left = Buffer.alloc(0);
stream.on("data", (d) => {
  left = Buffer.concat([left, d]);
  for (; left.length >= 5 && left.length >= 5 + left.readUInt32BE(1); reports++) left = left.subarray(5 + left.readUInt32BE(1));
});
stream.on("error", () => {});
await new Promise((r) => stream.on("response", r));
for (let i = 0; i < 50; i++) await enter();
await main.pages();
for (let i = 0; i < ORDERS; i++) await enter();
await compare(`${ORDERS} orders with no page between`);
for (let i = 0; i < 20; i++) await enter();
await compare("20 more");
const all = JSON.parse((await main.pages())["/api/order"].slice(4));
// (an order of C0's has a report when it comes, and one for each fill)
const filled = all.filter((o) => o.leaves_qty === 0).length;
await sleep(300);
if (reports < n / 2 || filled === 0) failed.push(`C0 got ${reports} reports of ${n / 2} orders; ${filled} were filled`);
client.destroy();
await main.stop();
if (/Traceback|Error/.test(main.log())) failed.push(`the server's log:\n${main.log().slice(0, 2000)}`);
for (const f of failed) console.log(`pages: MISMATCH: ${f}`);
if (!failed.length) console.log(`pages: ok (${compared} pages, ${n} orders, ${reports} reports)`);
process.exit(failed.length ? 1 : 0);
