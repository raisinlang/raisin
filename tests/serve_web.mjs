// serve_web.mjs — test of bin/raisin serve's web platform as a browser runs
// it (host/serve_web.mjs, NOTES.md "Serving in a browser"), in Node: the
// requests tests/serve.sh makes of examples/spa/, answered by serve.ray
// compiled to Wasm, with the program compiled and run by the compiler's
// Wasm, and printed as tests/serve.sh prints curl's answers, which must be
// tests/serve/spa.out exactly (but the Set-Cookie values; a restart is a
// new WebServer on the same store).
//
// Also serve/host.ray's json, which must print as starlark-go's does
// (tests/serve/host_json.ray and .out).
//
//   node tests/serve_web.mjs        (prints "serve web: ok (N requests)")
import { readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebServer } from "../host/serve_web.mjs";
import { loadModule, runModule } from "../host/wasmhost.mjs";
import { compileBase, compileServe, compileStar, defaultCompiler, TOOL_FLAGS } from "../tools/wasmcache.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const U = "http://localhost:18473";

const files = new Map();
function add(dir, at) {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) {
      if (n !== "__wasmcache__") add(p, `${at}/${n}`);
    } else if (!n.endsWith(".serve.ray") && !n.endsWith(".ray_it")) files.set(`${at}/${n}`, readFileSync(p));
  }
}
add(join(ROOT, "examples/spa"), "/app/spa");
for (const f of ["admin.css", "admin.js"]) files.set(`/raisin/serve/${f}`, readFileSync(join(ROOT, "serve", f)));

const serve = loadModule(compileServe());
const compiler = loadModule(defaultCompiler());
const base = loadModule(compileBase());
const checker = loadModule(compileStar(join(ROOT, "typecheck/main.ray"), TOOL_FLAGS));
const store = new Map();
const now = () => Date.parse("2026-12-10T20:00:00Z");
let log = "";
const server = () => {
  const s = new WebServer({ serve, compiler, base, checker, files, store, now, log: (t) => (log += t) });
  s.start({ program: "/app/spa/spa.ray", journal: "/data/spa.journal" });
  return s;
};
let s = server();

const STATUS = { 200: "OK", 303: "See Other", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 409: "Conflict", 422: "Unprocessable Entity" };
const out = [];
let count = 0;
// req(args): as tests/serve.sh's req, its arguments as curl's (-e, -d, -H,
// and -b/-c naming a jar)
function req(...args) {
  out.push(`== ${args.join(" ")}`);
  count++;
  let referer = "", data = null, origin = "", jar = null, url = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "-e") referer = args[++i];
    else if (args[i] === "-d") data = args[++i];
    else if (args[i] === "-H") origin = args[++i].replace(/^Origin: /, "");
    else if (args[i] === "-b" || args[i] === "-c") jar = args[++i];
    else url = args[i];
  }
  const u = new URL(url);
  const form = {};
  if (data !== null) for (const [k, v] of new URLSearchParams(data)) (form[k] ??= []).push(v);
  const res = s.handle({
    method: data === null ? "GET" : "POST", path: u.pathname, query: Object.fromEntries(u.searchParams), referer, origin,
    host: u.host, form,
  }, { jar });
  out.push(`HTTP/1.1 ${res.status} ${STATUS[res.status]}`);
  const headers = Object.entries(res.headers).filter(([k]) => k !== "Content-Type").map(([k, v]) => [k, v]);
  for (const c of res.cookies) headers.push(["Set-Cookie", c.replace(/^([a-z]*=)[^;]*/, "$1...")]);
  headers.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [k, v] of headers) out.push(`${k}: ${v}`);
  out.push("", new TextDecoder().decode(res.body));
  return res;
}
const book = (contact, day, at) =>
  req("-e", `${U}/pick_pay`, "-d", `day=${day}&at=${at}&prep=bath&contact=${contact}&textconfirm=&payment=online&notes=`, `${U}/appointment_request?next=/scheduled`);
const a = ["-b", "out/serve_spa_a.jar", "-c", "out/serve_spa_a.jar"];

req(`${U}/`);
req(`${U}/pick_time?slots.first=on&slots.prep=bath&slots.day=Monday&contact=212-555-1234`);
book("212-555-1234", "Monday", "06:10");
book("917-555-0000", "Monday", "06:10");
book("212-555-1234", "Monday", "06:20");
book("917-555-0000", "Monday", "06:10");
req(`${U}/pick_time?slots.prep=bath&slots.day=Monday&contact=646-555-0000`);
book("646-555-0000", "Monday", "06:20");
book("646-555-0000", "Someday", "06:20");
req(`${U}/attendant`);
req("-e", `${U}/admin/day_config`, "-d", "date=2026-12-14&opening=19:00&closing=&first_come_first_served=", `${U}/day_config`);
req(...a, "-e", `${U}/signup`, "-H", `Origin: ${U}`, "-d", "name=admin&password=secret123", `${U}/user?next=/attendant`);
req(...a, `${U}/attendant`);
req(...a, `${U}/admin/appointment_request/new`);
req(...a, "-e", `${U}/admin/day_config`, "-H", `Origin: ${U}`, "-d", "date=2026-12-14&opening=19:00&closing=&first_come_first_served=", `${U}/day_config`);
req(`${U}/pick_time?slots.prep=bath&slots.day=Monday&contact=646-555-0000`);
// a restart: the data is back from the store (the snapshot)
s = server();
out.push("== after a restart");
const before = out.length;
const r = req(`${U}/pick_time?slots.prep=bath&slots.day=Monday&contact=646-555-0000`);
out.length = before;
out.push(`== ${U}/pick_time?slots.prep=bath&slots.day=Monday&contact=646-555-0000 -o /dev/null -w %{http_code}`, "", `${r.status}`, "", "");

// components (EXTENSIONS.md, "Asking a component"), asked by a page and by /api
files.set("/app/q/q.ray", Buffer.from(`take an i
an n:
    v: i.v
def positive(v):
    if v < 0:
        fail("too small")
    return v
give def least(v = 0):
    return:
        rows: [m for m in n if m.v >= v]
        of: len(n)
        ok: positive(v)
`));
files.set("/app/q/index.html", Buffer.from(`<form method="post" action="/i"><input name="v" type="number" required></form>
$for least(query.v).rows
$least.rows.v
$endfor
$for least(query.v)
of $least.of
$endfor
`));
const q = new WebServer({ serve, compiler, base, checker, files, store: new Map(), now, log: (t) => (log += t) });
q.start({ program: "/app/q/q.ray", journal: "/data/q.journal" });
const ask = (path, query = {}, form = null) => {
  const res = q.handle({ method: form ? "POST" : "GET", path, query, referer: `${U}/`, origin: "", host: "localhost:18473", form: form ?? {} }, { jar: null });
  return `${res.status} ${new TextDecoder().decode(res.body).replace(/<form.*\n/, "").trim()}`;
};
for (const v of ["3", "5", "8"]) ask("/i", {}, { v: [v] });
const asked = [ask("/", { v: "5" }), ask("/", { v: "-1" }), ask("/api/least", { v: "6" }), ask("/api/least", { w: "1" }), ask("/", { v: "8" })];
const wanted = ["200 5\n8\nof 3", "400 too small", '200 {"of":3,"ok":6,"rows":[{"id":3,"v":8}]}', '400 {"error":"least has no parameter w"}', "200 8\nof 3"];
if (JSON.stringify(asked) !== JSON.stringify(wanted)) {
  console.log(`serve web: asked: MISMATCH: got ${JSON.stringify(asked)}, want ${JSON.stringify(wanted)}`);
  if (log) console.log(log);
  process.exitCode = 1;
}

// serve/host.ray's json, as starlark-go's
let json = "";
const jstatus = runModule(loadModule(compileStar(join(ROOT, "tests/serve/host_json.ray"), ["--recursion"])), {
  stdout: (b) => (json += new TextDecoder().decode(b)),
  stderr: (t) => (json += t),
});
if (jstatus !== 0 || json !== readFileSync(join(ROOT, "tests/serve/host_json.out"), "utf8")) {
  console.log(`serve web: serve/host.ray's json: MISMATCH (tests/serve/host_json.out vs):\n${json}`);
  process.exitCode = 1;
}

const got = out.join("\n");
const want = readFileSync(join(ROOT, "tests/serve/spa.out"), "utf8");
if (got === want) {
  if (!process.exitCode) console.log(`serve web: ok (${count} requests)`);
} else {
  mkdirSync(join(ROOT, "out"), { recursive: true });
  writeFileSync(join(ROOT, "out/serve_web.got"), got);
  console.log("serve web: MISMATCH (tests/serve/spa.out vs out/serve_web.got)");
  if (log) console.log(log);
  process.exitCode = 1;
}
