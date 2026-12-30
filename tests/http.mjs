// The HTTP that `raisin serve` speaks (host/zig/web.zig): requests that are
// split, chained or malformed, a disk that is nearly full, and how it ends. With RAISINSERVE=bin/raisinserve
// the same is asked of the Go server, but for what "own" says.
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";

const [command, ...first] = (process.env.RAISINSERVE ?? "bin/raisin serve").split(" ");
const own = !command.endsWith("raisinserve"); // (Go's server words some refusals otherwise)
const dir = "out/http";
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(`${dir}/n.ray`, `take an add_in\n\ngive an added:\n    id id: add_in.id\n    text: add_in.text\n`);
fs.writeFileSync(`${dir}/index.html`, `<p $for="added">$added.text;</p><form method="post" action="/add_in"><input name="text"></form>`);
fs.writeFileSync(`${dir}/a b.txt`, "file\n");
const port = Number(process.env.HTTP_PORT ?? 18560);
let failed = 0;
const is = (what, got, want) => {
  if (want instanceof RegExp ? want.test(got) : got === want) return;
  failed++;
  console.log(`http: ${what}: got ${JSON.stringify(got)}, want ${want instanceof RegExp ? want : JSON.stringify(want)}`);
};
const sleep = (ms) => new Promise((f) => setTimeout(f, ms));

let server, log;
const start = async (addr = `localhost:${port}`) => {
  log = "";
  server = spawn(command, [...first, `--addr=${addr}`, `${dir}/n.ray`], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, RAISINSERVE_ROOM: `${dir}/room`, RAISINSERVE_ROOM_EVERY: "100ms" } });
  server.stdout.on("data", (d) => (log += d));
  server.stderr.on("data", (d) => (log += d));
  server.ended = new Promise((f) => server.on("exit", (code, signal) => f(code ?? signal)));
  for (let i = 0; i < 300; i++) {
    if (/^HTTP/.test(await raw("GET / HTTP/1.0\r\n\r\n", addr).catch(() => ""))) return;
    if (server.exitCode !== null) break;
    await sleep(100);
  }
  throw Error("no server: " + log);
};
// What is answered to pieces, sent one after the other, until the server closes
// (or, with wait, until that long has passed).
const raw = (pieces, addr = `localhost:${port}`, wait = 0) =>
  new Promise((done, fail) => {
    const s = addr.startsWith("unix:") ? net.connect(addr.slice(5)) : net.connect(port, "localhost");
    let out = "";
    s.on("data", (d) => (out += d.toString("latin1")));
    s.on("close", () => done(out));
    s.on("error", (e) => (out ? done(out) : fail(e)));
    s.on("connect", async () => {
      for (const p of [pieces].flat()) {
        s.write(p);
        await sleep(20);
      }
      if (wait) setTimeout(() => s.destroy(), wait);
    });
  });
const statuses = (text) => [...text.matchAll(/HTTP\/1\.[01] (\d+)/g)].map((m) => m[1]).join(" ");
const H = "Host: localhost\r\n";
const END = `${H}Connection: close\r\n\r\n`;
const post = (more, body, path = "/add_in") => `POST ${path} HTTP/1.1\r\n${H}Origin: http://localhost:${port}\r\nHost2: x\r\nContent-Type: application/x-www-form-urlencoded\r\nConnection: close\r\n${more}\r\n${body}`.replace("Host: localhost\r\n", `Host: localhost:${port}\r\n`);
const texts = async () => (await raw(`GET /api/added HTTP/1.1\r\n${END}`)).match(/"text":"[^"]*"/g)?.map((x) => x.slice(8, -1)).join(" ") ?? "";

await start();
const page = await raw(`GET / HTTP/1.1\r\n${END}`);
is("a page", page, /^HTTP\/1\.1 200 OK\r\n[^]*Content-Type: text\/html[^]*<form/i);
is("a page's length", String(page.split("\r\n\r\n")[1].length), page.match(/content-length: (\d+)/i)?.[1]);
is("in pieces", statuses(await raw(["GE", "T / HT", "TP/1.1\r", "\nHost: localhost\r\nConnec", "tion: close\r\n\r", "\n"])), "200");
is("several at once", statuses(await raw(`GET / HTTP/1.1\r\n${H}\r\nGET /nothing HTTP/1.1\r\n${H}\r\nGET / HTTP/1.1\r\n${END}`)), "200 404 200");
is("HTTP/1.0 ends", statuses(await raw("GET / HTTP/1.0\r\n\r\n")), "200");
const head = await raw(`HEAD / HTTP/1.1\r\n${END}`);
is("HEAD", head, /^HTTP\/1\.1 200 OK\r\n[^]*\r\n\r\n$/);
is("a file's name", await raw(`GET /a%20b.txt HTTP/1.1\r\n${END}`), /^HTTP\/1\.1 200 [^]*file\n$/);
is("above the directory", statuses(await raw(`GET /../n.ray HTTP/1.1\r\n${END}`)), /^(30\d|40\d)$/);
is("above it, escaped", statuses(await raw(`GET /%2e%2e/%2e%2e/README.md HTTP/1.1\r\n${END}`)), /^(30\d|40\d)$/);
is("the program itself", statuses(await raw(`GET /n.ray HTTP/1.1\r\n${END}`)), "404");
is("a NUL in the path", statuses(await raw(`GET /a%00b HTTP/1.1\r\n${END}`)), /^40\d$/);

// ---- bodies
is("a form", statuses(await raw(post("Content-Length: 8\r\n", "text=one"))), "303");
is("a form in pieces", statuses(await raw([post("Content-Length: 8\r\n", "te"), "xt=", "two"])), "303");
is("chunks", statuses(await raw([post("Transfer-Encoding: chunked\r\n", "5;x=y\r\ntext="), "\r\n5\r\nthree\r", "\n0\r\n\r\n"])), "303");
is("a client that waits to go on", statuses(await raw([post("Expect: 100-continue\r\nContent-Length: 9\r\n", ""), "text=four"])), /^100 303$/);
is("what was posted", await texts(), "one two three four");
is("too long", statuses(await raw(post("Content-Length: 2000000\r\n", "text=" + "x".repeat(1999995)))),  own ? "413" : "400");
is("too long, in chunks", statuses(await raw(post("Transfer-Encoding: chunked\r\n", "1e8480\r\ntext=" + "x".repeat(1999995) + "\r\n0\r\n\r\n"))),  own ? "413" : "400");
is("a body cut off", statuses(await raw(post("Content-Length: 50\r\n", "text=cut"), undefined, 200)), "");

// ---- malformed
const bad = {
  "no version": "GET /\r\n\r\n",
  "another version": `GET / HTTP/3.0\r\n${END}`,
  "a method with a space": `G ET / HTTP/1.1\r\n${END}`,
  "no Host": "GET / HTTP/1.1\r\nConnection: close\r\n\r\n",
  "two Hosts": `GET / HTTP/1.1\r\nHost: a\r\n${END}`,
  "a header without a colon": `GET / HTTP/1.1\r\nwhat\r\n${END}`,
  "a space before the colon": `GET / HTTP/1.1\r\nA : b\r\n${END}`,
  "a negative length": post("Content-Length: -1\r\n", "text=bad"),
  "two lengths": post("Content-Length: 8\r\nContent-Length: 9\r\n", "text=bad1"),
  "chunks of an odd size": post("Transfer-Encoding: chunked\r\n", "zz\r\ntext=bad\r\n0\r\n\r\n"),
  "another encoding": post("Transfer-Encoding: gzip\r\n", "text=bad"),
  "a head that is too long": `GET / HTTP/1.1\r\nA: ${"x".repeat(own ? 100000 : 2000000)}\r\n${END}`,
  "a path that isn't UTF-8": own ? `GET /%ff HTTP/1.1\r\n${END}` : "GET /\r\n\r\n",
};
if (own) bad["both a length and chunks"] = post("Content-Length: 8\r\nTransfer-Encoding: chunked\r\n", "8\r\ntext=bad\r\n0\r\n\r\n");
for (const [what, text] of Object.entries(bad)) is(what, statuses(await raw(text)), /^(4\d\d|50[15])$/);
is("noise", statuses(await raw(Buffer.from([22, 3, 1, 2, 0, 1, 0, 1, 252, 3, 3, 10, 13, 10]))), /^(400)?$/);
is("nothing of that was posted", await texts(), "one two three four");
is("many at once", (await Promise.all(Array.from({ length: 200 }, (_, i) => raw(i % 2 ? `GET / HTTP/1.1\r\n${END}` : post("Content-Length: 6\r\n", "text=m"))))).map(statuses).sort().join(" ").replace(/(\d+)( \1)+/g, "$1"), "200 303");

// ---- a disk that is nearly full
const room = (disk) => fs.writeFileSync(`${dir}/room`, JSON.stringify({ disk, disk_total: 100 * 2 ** 30 }));
const said = async (what) => {
  for (let i = 0; !log.includes(what); i++) {
    if (i === 100) return is("what it says", log, what);
    await sleep(50);
  }
};
room(150 * 2 ** 20);
await said("the disk is nearly full (150 MB free): events are refused until there is room again");
const full = await raw(post("Content-Length: 9\r\n", "text=full"));
is("a post to a full disk", full, /^HTTP\/1\.1 503 [^]*Retry-After: 10[^]*the disk is nearly full\n$/);
is("a page of it", statuses(await raw(`GET / HTTP/1.1\r\n${END}`)), "200");
room(2 * 2 ** 30);
await said("there is room on the disk again (2.0 GB free): events are taken");
is("a post again", statuses(await raw(post("Content-Length: 10\r\n", "text=again"))), "303");

// ---- its end
const idle = net.connect(port, "localhost");
idle.on("error", () => {});
await sleep(100);
const slow = raw([post("Content-Length: 9\r\n", "text="), ...Array(15).fill(""), "last"]);
await sleep(150);
server.kill("SIGTERM");
is("a request that is under way at the end", statuses(await slow), "303");
is("stopped", String(await server.ended), "0");
await start();
is("what was posted at the end", (await texts()).split(" ").pop(), "last");
// killed while requests come in: whatever was answered is kept
let answered = 0;
const some = Array.from({ length: 8 }, async (_, i) => {
  for (let n = 0; ; n++) {
    const text = await raw(post(`Content-Length: ${`text=k${i}-${n}`.length}\r\n`, `text=k${i}-${n}`)).catch(() => "");
    if (statuses(text) !== "303") return n;
    answered++;
  }
});
await sleep(700);
server.kill("SIGKILL");
const each = await Promise.all(some);
await server.ended;
await start();
const kept = new Set((await texts()).split(" "));
is("what was answered before it was killed", each.flatMap((n, i) => Array.from({ length: n }, (_, k) => `k${i}-${k}`)).filter((x) => !kept.has(x)).join(" "), "");
if (answered < 20) is("answers before it was killed", String(answered), /../);
server.kill("SIGTERM");
await server.ended;

// ---- a Unix socket
const at = `unix:${dir}/s`;
await start(at);
is("a Unix socket", statuses(await raw(`GET / HTTP/1.1\r\n${END}`, at)), "200");
server.kill("SIGTERM");
is("stopped, on a Unix socket", String(await server.ended), "0");
is("its file", String(fs.existsSync(`${dir}/s`)), "false");
if (!failed) console.log("http: ok");
process.exit(failed ? 1 : 0);
