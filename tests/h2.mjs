// The gRPC that `raisin serve` speaks (host/zig/h2.zig, with nghttp2): messages that are split, broken, too large
// or absent, garbled HTTP/2, and that nothing stays open. With RAISINSERVE=bin/raisinserve
// the same is asked of the Go server, but for the files that are open.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http2 from "node:http2";
import net from "node:net";

const [command, ...first] = (process.env.RAISINSERVE ?? "bin/raisin serve").split(" ");
const own = !command.endsWith("raisinserve");
const port = Number(process.env.H2_PORT ?? 18590);
const sleep = (ms) => new Promise((f) => setTimeout(f, ms));
let failed = 0;
const is = (what, got, want) => {
  if (got === want) return;
  failed++;
  console.log(`h2: ${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
};

let log = "";
const server = spawn(command, [...first, "--journal=none", "--addr=none", `--grpc=localhost:${port}`, "--descriptor_set=examples/grpc/shop.binpb", "examples/grpc/prices.ray"], { stdio: ["ignore", "pipe", "pipe"] });
for (const s of [server.stdout, server.stderr]) s.on("data", (d) => (log += d));
let ended = null;
const over = new Promise((f) => server.on("exit", (code, signal) => f((ended = code ?? signal))));
process.on("exit", () => ended === null && server.kill("SIGKILL"));
for (let k = 0; !log.includes("grpc://"); k++) { // (the first start may compile the server)
  if (ended !== null || k > 1200) {
    console.log(`h2: the server didn't start: ${log}`);
    process.exit(1);
  }
  await sleep(100);
}

const message = (bytes, { flag = 0, length = bytes.length } = {}) => {
  const head = Buffer.alloc(5);
  head[0] = flag;
  head.writeUInt32BE(length, 1);
  return Buffer.concat([head, Buffer.from(bytes)]);
};
const APPLE = [10, 5, ...Buffer.from("apple")];
const HALF = message([10, 5, ...Buffer.from("apple"), 17, 0, 0, 0, 0, 0, 0, 0xe0, 0x3f]).toString("hex");
const session = http2.connect(`http://localhost:${port}`);
session.on("error", () => {});
// what is answered: grpc-status, or HTTP's; and the messages
const ask = (parts, { path = "/shop.Prices/Quote", headers = {}, on = session } = {}) => new Promise((done) => {
  const r = on.request({ ":method": "POST", ":path": path, "content-type": "application/grpc", te: "trailers", ...headers });
  let status = "none", data = Buffer.alloc(0);
  r.on("response", (h) => (status = h["grpc-status"] ?? (h[":status"] === 200 ? "none" : `http ${h[":status"]}`)));
  r.on("trailers", (h) => (status = h["grpc-status"] ?? status));
  r.on("data", (d) => (data = Buffer.concat([data, d])));
  r.on("error", () => {});
  // (Go's server writes a message's fields in any order)
  r.on("close", () => done(`${status} ${data.toString("hex")}`.trim().replace(/^(0 0{8}10)(11.{16})(0a.*)$/, "$1$3$2")));
  (async () => {
    for (const p of parts) {
      r.write(p);
      if (parts.length > 1) await sleep(5);
    }
    r.end();
  })();
});
const good = () => ask([message(APPLE)]);

is("a request", await good(), `0 ${HALF}`);
is("byte by byte", await ask([...message(APPLE)].map((b) => Buffer.from([b]))), `0 ${HALF}`);
is("not a message", await ask([message([255, 255, 255])]), "3");
is("not UTF-8", await ask([message([10, 1, 255])]), "3");
is("no message", await ask([]), own ? "13" : "2");
is("half a message", await ask([message(APPLE).subarray(0, 8)]), "13");
is("compressed", await ask([message(APPLE, { flag: 1 })]), own ? "12" : "13");
is("too large", await ask([message(APPLE, { length: 5 << 20 })]), "8");
is("4 MB", (await ask([message([10, 0x80, 0x80, 0xc0, 0x01, ...Buffer.alloc(3 << 20, 97)])])).slice(0, 2), "0 ");
is("no such method", await ask([message(APPLE)], { path: "/shop.Prices/No" }), "12");
is("no such service", await ask([message(APPLE)], { path: "/x" }), "12");
is("not gRPC", await ask([message(APPLE)], { headers: { "content-type": "text/plain" } }), own ? "http 415" : "3");
is("no time", await ask([message(APPLE)], { headers: { "grpc-timeout": "1n" } }), "4");
is("health", await ask([message([])], { path: "/grpc.health.v1.Health/Check" }), `0 ${message([8, 1]).toString("hex")}`);
is("health of what isn't there", await ask([message([10, 1, 120])], { path: "/grpc.health.v1.Health/Check" }), "5");

// many at once on a connection
is("500 at once", (await Promise.all(Array.from({ length: 500 }, good))).filter((x) => x !== `0 ${HALF}`).length, 0);

// clients that leave, in the middle of what is garbled
const files = () => (own && fs.existsSync("/proc/self/fd") ? fs.readdirSync(`/proc/${server.pid}/fd`).length : 0);
const before = files();
let seed = 5;
const random = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % 65537 % n;
const frame = (type, flags, stream, body) => {
  const h = Buffer.alloc(9);
  h.writeUIntBE(body.length, 0, 3);
  h[3] = type;
  h[4] = flags;
  h.writeUInt32BE(stream, 5);
  return Buffer.concat([h, body]);
};
const text = (s) => Buffer.concat([Buffer.from([s.length]), Buffer.from(s)]);
const head = Buffer.concat([[":method", "POST"], [":scheme", "http"], [":path", "/shop.Prices/Quote"], [":authority", "x"], ["content-type", "application/grpc"], ["te", "trailers"]]
  .flatMap(([k, v]) => [Buffer.from([0]), text(k), text(v)]));
const garbled = () => new Promise((done) => {
  const parts = [Buffer.from("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"), frame(4, 0, 0, Buffer.alloc(0))];
  for (let k = 0; k < 4; k++) {
    const s = 2 * k + 1;
    const what = random(4);
    if (what === 0) parts.push(frame(random(12), random(256), [0, s, 2][random(3)], Buffer.from(Array.from({ length: random(60) }, () => random(256)))));
    else if (what === 1) parts.push(frame(1, 4, s, head), frame(3, 0, s, Buffer.from([0, 0, 0, 8])));
    else parts.push(frame(1, 4, s, head), frame(0, 1, s, message(APPLE)));
  }
  const all = Buffer.concat(parts);
  if (random(2)) all[random(all.length)] ^= 1 << random(8);
  const c = net.connect(port, "localhost", () => c.write(all, () => setTimeout(() => c.destroy(), random(4))));
  c.on("error", () => {});
  c.on("data", () => {});
  c.on("close", done);
});
for (let k = 0; k < 100; k++) await Promise.all(Array.from({ length: 20 }, garbled));
is("after what is garbled", await good(), `0 ${HALF}`);
for (let k = 0; k < 50 && files() > before; k++) await sleep(100);
is("files left open", Math.max(files() - before, 0), 0);

// a request that is under way when the server is told to end is answered
const last = ask([message(APPLE).subarray(0, 6), message(APPLE).subarray(6)]);
await sleep(1);
server.kill("SIGTERM");
is("while it ends", await last, `0 ${HALF}`);
session.close();
is("the end", await Promise.race([over, sleep(10000).then(() => "not in 10 s")]), 0);
if (failed) process.exit(1);
console.log("h2: ok");
process.exit(0);
