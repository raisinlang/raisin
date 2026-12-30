// serve_crawl.mjs — every page the server makes for each example program,
// and every form on them, as a visitor (and an admin) would reach them:
// serve.ray's code paths that tests/serve.sh's requests don't take, run
// to see that none fails. Each program is served as a browser serves it
// (host/serve_web.mjs, as tests/serve_web.mjs does), from / and /admin:
// each link of a page is followed (once for each path and set of query
// names: ?sort=-price, but not each value), and each form is posted twice,
// filled in (from its fields' types, values and options) and with its
// visible fields empty, then once for each other named submit button and
// each other option of a select. All this twice: the second time, the
// pages have the members the first time's posts made.
// A failure is an exception out of serve.ray (it failed: its message and
// traceback), a 5xx answer, or a page that shows a traceback.
//
//   node tests/serve_crawl.mjs [-v]   (prints "serve crawl: ok (N requests)";
//                                      -v: each request)
//   --serve=FILE  serve the Wasm of FILE (a copy of serve/main.ray) instead
//   --stop        stop at the first failure (tests/mutate_serve.mjs)
import { loadModule } from "../host/wasmhost.mjs";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebServer } from "../host/serve_web.mjs";
import { compileBase, compileServe, compileStar, defaultCompiler, SYSTEM_FLAGS, TOOL_FLAGS } from "../tools/wasmcache.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const verbose = process.argv.includes("-v");
const stop = process.argv.includes("--stop");
const serveArg = process.argv.find((a) => a.startsWith("--serve="));
// the programs, and who to sign up as first, where /admin is for admins
const PROGRAMS = [
  { dir: "examples/order", program: "order.ray" },
  { dir: "examples/payment", program: "payment.ray" },
  { dir: "examples/tasks", program: "tasks.ray", admin: "alice" },
  { dir: "examples/spa", program: "spa.ray", admin: "admin" },
  { dir: "tests/serve/admin", program: "shop.ray" },
  { dir: "tests/serve/forms", program: "forms.ray" },
  { dir: "tests/serve/txn", program: "shop.ray" },
];
const MAX = 600; // requests for one program
const HOST = "localhost:8080";
const U = `http://${HOST}`;

const serve = loadModule(serveArg ? compileStar(resolve(serveArg.slice("--serve=".length)), SYSTEM_FLAGS) : compileServe());
const compiler = loadModule(defaultCompiler());
const base = loadModule(compileBase());
const checker = loadModule(compileStar(join(ROOT, "typecheck/main.ray"), TOOL_FLAGS));

function filesOf(dir, at) {
  const files = new Map();
  const add = (d, a) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) {
        if (n !== "__wasmcache__") add(p, `${a}/${n}`);
      } else if (!n.endsWith(".serve.ray") && !n.endsWith(".ray_it")) files.set(`${a}/${n}`, readFileSync(p));
    }
  };
  add(join(ROOT, dir), at);
  for (const f of ["admin.css", "admin.js"]) files.set(`/raisin/serve/${f}`, readFileSync(join(ROOT, "serve", f)));
  return files;
}

const unescape = (s) =>
  s.replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const attrs = (tag) => {
  const out = {};
  for (const m of tag.matchAll(/([a-zA-Z_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    out[m[1].toLowerCase()] = unescape(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return out;
};

// the links and forms of page html
function scan(html) {
  const links = [...html.matchAll(/<a\s[^>]*href\s*=\s*"([^"]*)"/gi)].map((m) => unescape(m[1]));
  const forms = [];
  for (const m of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
    const a = attrs(m[1]);
    const fields = []; // {name, kind, value, options, checked}
    const buttons = [];
    const body = m[2];
    for (const f of body.matchAll(/<(input|select|textarea|button)\b([^>]*)>/gi)) {
      const tag = f[1].toLowerCase();
      const fa = attrs(f[2]);
      if (!fa.name) continue;
      if (tag !== "input") {
        const end = body.toLowerCase().indexOf(`</${tag}>`, f.index);
        f[3] = body.slice(f.index + f[0].length, end < 0 ? body.length : end);
      }
      if (tag === "button" || (tag === "input" && (fa.type === "submit" || fa.type === "image"))) {
        buttons.push({ name: fa.name, value: fa.value ?? "" });
      } else if (tag === "select") {
        const options = [...(f[3] ?? "").matchAll(/<option\b([^>]*)>([^<]*)/gi)].map((o) => attrs(o[1]).value ?? unescape(o[2]).trim());
        fields.push({ name: fa.name, kind: "select", options });
      } else if (tag === "textarea") {
        fields.push({ name: fa.name, kind: "textarea", value: unescape(f[3] ?? "") });
      } else {
        fields.push({ name: fa.name, kind: (fa.type ?? "text").toLowerCase(), value: fa.value, checked: "checked" in fa });
      }
    }
    forms.push({ method: (a.method ?? "get").toLowerCase(), action: a.action ?? "", fields, buttons });
  }
  return { links, forms };
}

// a form's fields filled in (empty: the visible ones left empty)
function fill(form, empty) {
  const out = [];
  const radios = new Set();
  for (const f of form.fields) {
    if (f.kind === "hidden") out.push([f.name, f.value ?? ""]);
    else if (f.kind === "radio") {
      if (!radios.has(f.name) && !empty) out.push([f.name, f.value ?? "on"]);
      radios.add(f.name);
    } else if (f.kind === "checkbox") {
      if (!empty) out.push([f.name, f.value ?? "on"]);
    } else if (empty) out.push([f.name, ""]);
    else if (f.kind === "select") out.push([f.name, f.options.find((o) => o !== "") ?? f.options[0] ?? ""]);
    else if (f.value) out.push([f.name, f.value]);
    else {
      const v = { number: "3", range: "3", date: "2026-12-20", "datetime-local": "2026-12-20T10:00", time: "10:00",
        email: "crawl@example.com", password: "crawlsecret", url: "https://example.com/", tel: "555 0100" }[f.kind];
      out.push([f.name, v ?? "crawl " + f.name]);
    }
  }
  return out;
}

const STATIC = /\.(css|js|png|jpg|svg|ico|woff2?)$/;

function crawl({ dir, program, admin }) {
  const files = filesOf(dir, "/app");
  let log = "";
  const s = new WebServer({ serve, compiler, base, checker, files, store: new Map(), now: () => Date.parse("2026-12-10T20:00:00Z"), log: (t) => (log += t) });
  s.start({ program: `/app/${program}`, journal: "/data/crawl.journal" });
  const failures = [];
  let count = 0;
  const seen = new Set();
  const queue = [];
  const posted = new Set();

  function send(method, url, form = [], referer = `${U}/`) {
    count++;
    const u = new URL(url, referer);
    const what = `${method} ${u.pathname}${u.search}${form.length ? " " + new URLSearchParams(form) : ""}`;
    const body = {};
    for (const [k, v] of form) (body[k] ??= []).push(v);
    log = "";
    let res;
    try {
      res = s.handle({ method, path: u.pathname, query: Object.fromEntries(u.searchParams), referer, origin: U, host: HOST, form: body });
    } catch (e) {
      failures.push(`${what}: serve.ray failed: ${e.message}`);
      return null;
    }
    const html = new TextDecoder().decode(res.body);
    if (verbose) console.log(`  ${res.status} ${what}`);
    if (res.status >= 500) failures.push(`${what}: ${res.status}\n${html.slice(0, 400)}`);
    else if (/Traceback|the condition is None/.test(html)) failures.push(`${what}: ${res.status}, the page shows a failure:\n${html.slice(0, 600)}`);
    const loc = res.headers.Location;
    if (loc) visit(new URL(loc, u).href);
    if ((res.headers["Content-Type"] ?? "").startsWith("text/html")) learn(html, u.href);
    return res;
  }

  function visit(href) {
    const u = new URL(href);
    if (u.host !== HOST || STATIC.test(u.pathname) || u.pathname === "/logout") return;
    const key = u.pathname + "?" + [...new Set(u.searchParams.keys())].sort().join("&");
    if (seen.has(key)) return;
    seen.add(key);
    queue.push(() => send("GET", u.href));
  }

  function learn(html, page) {
    const { links, forms } = scan(html);
    for (const l of links) if (!l.startsWith("#") && !l.startsWith("mailto:")) visit(new URL(l, page).href);
    for (const f of forms) {
      const action = new URL(f.action || page, page);
      if (action.host !== HOST || action.pathname === "/logout") continue;
      const key = `${f.method} ${action.pathname} ${f.fields.map((x) => x.name).join(",")} ${f.buttons.map((b) => b.name + "=" + b.value).join(",")}`;
      if (posted.has(key)) continue;
      posted.add(key);
      if (f.method === "get") {
        for (const empty of [false, true]) {
          const a = new URL(action);
          for (const [k, v] of fill(f, empty)) a.searchParams.append(k, v);
          queue.push(() => send("GET", a.href, [], page));
        }
        continue;
      }
      const first = f.buttons.slice(0, 1);
      for (const empty of [false, true]) {
        queue.push(() => send("POST", action.href, [...fill(f, empty), ...first.map((b) => [b.name, b.value])], page));
      }
      for (const b of f.buttons.slice(1)) queue.push(() => send("POST", action.href, [...fill(f, false), [b.name, b.value]], page));
      // each other option of a select (an action: export, delete), the rest
      // filled in
      for (const sel of f.fields.filter((x) => x.kind === "select")) {
        for (const o of sel.options.filter((o) => o !== "").slice(1, 6)) {
          const values = fill(f, false).map(([k, v]) => [k, k === sel.name ? o : v]);
          queue.push(() => send("POST", action.href, [...values, ...first.map((b) => [b.name, b.value])], page));
        }
      }
    }
  }

  if (admin) send("POST", "/user?next=/", [["name", admin], ["password", "crawlsecret"]], `${U}/signup`);
  // twice: the second time, the pages have what the first time's posts made
  // (members to show, edit and delete)
  let i = 0;
  for (const round of [1, 2]) {
    seen.clear();
    visit(`${U}/`);
    visit(`${U}/admin`);
    for (; i < queue.length && count < MAX && !(stop && failures.length); i++) queue[i]();
    if (round === 1) posted.clear();
  }
  return { count, failures };
}

let total = 0;
let failed = 0;
for (const p of PROGRAMS) {
  const { count, failures } = crawl(p);
  total += count;
  if (verbose || failures.length) console.log(`${p.dir}/${p.program}: ${count} requests, ${failures.length} failures`);
  for (const f of failures.slice(0, 10)) console.log("  " + f.replace(/\n/g, "\n    "));
  failed += failures.length;
  if (stop && failed) break;
}
if (failed) {
  console.log(`serve crawl: FAILED (${failed} failures in ${total} requests)`);
  process.exit(1);
}
console.log(`serve crawl: ok (${total} requests)`);
