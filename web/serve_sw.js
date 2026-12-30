// serve_sw.js — bin/raisin serve's web sites, served by the browser itself
// (NOTES.md, "Serving in a browser"): a module service worker whose scope
// is serve/ (registered by serve/<name>/index.html, web/serve_start.html),
// answering every request under serve/<name>/ with host/serve_web.mjs's
// WebServer: serve/serve.ray compiled to Wasm (serve.wasm), running
// examples/<name>/ (its files under apps/<name>/, listed in
// apps/<name>.json) compiled by compiler.wasm, checked by typecheck.wasm.
//
// The site's data (the program's state, the admin's history, the
// session's cookies and their key, and the program's Wasm) is kept in
// IndexedDB, database "raisin-serve", a key "<name>:<key>" each (service
// workers have no localStorage), so it outlasts the page and the worker:
// the browser stops an idle worker, and the next request starts the site
// again from what was kept. GET serve/<name>/.reset forgets it.
//
// One request at a time, per site, as bin/raisin serve takes them.
import { WebServer, rebase } from "./host/serve_web.mjs";
import { against } from "./host/wasmhost.mjs";

const ROOT = new URL("./", self.location.href); // the site's root (the REPL's)
const SCOPE = new URL("serve/", ROOT).pathname;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));

// ---- the store: IndexedDB, read whole when a site starts

let dbOpen = null;
function db() {
  dbOpen ??= new Promise((resolve, reject) => {
    const r = indexedDB.open("raisin-serve", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return dbOpen;
}
const done = (t) => new Promise((resolve, reject) => {
  t.oncomplete = () => resolve();
  t.onerror = t.onabort = () => reject(t.error);
});

/** A Map of the site's keys, kept in IndexedDB as it changes (writes in order). */
async function openStore(name) {
  const d = await db();
  const map = new Map();
  const t = d.transaction("kv", "readonly");
  const range = IDBKeyRange.bound(`${name}:`, `${name}:\uffff`);
  t.objectStore("kv").openCursor(range).onsuccess = (e) => {
    const c = e.target.result;
    if (!c) return;
    map.set(c.key.slice(name.length + 1), c.value);
    c.continue();
  };
  await done(t);
  let writes = Promise.resolve();
  return {
    get: (k) => map.get(k),
    entries: () => map.entries(),
    set(k, v) {
      map.set(k, v);
      writes = writes.then(() => {
        const w = d.transaction("kv", "readwrite");
        if (v === null || v === undefined) w.objectStore("kv").delete(`${name}:${k}`);
        else w.objectStore("kv").put(v, `${name}:${k}`);
        return done(w);
      }).catch((e) => console.error(`raisin serve ${name}: not kept:`, e));
    },
    flush: () => writes,
  };
}

async function forget(name) {
  const d = await db();
  const t = d.transaction("kv", "readwrite");
  t.objectStore("kv").delete(IDBKeyRange.bound(`${name}:`, `${name}:\uffff`));
  await done(t);
}

// ---- the sites

// A file of the site's root. The static host may refuse one for a moment
// (GitHub Pages answers some of a new visitor's many requests with 503), or
// the network may drop it: those are asked for again, a little later each
// time. Any other answer (a 404, say) is the caller's.
const RETRY_MS = [250, 500, 1000, 2000, 4000];
async function get(path) {
  for (let i = 0; ; i++) {
    let r = null, error = null;
    try {
      r = await fetch(new URL(path, ROOT));
    } catch (e) {
      error = e;
    }
    if (r && r.status < 500 && r.status !== 429) return r;
    if (i === RETRY_MS.length) {
      if (r) return r;
      throw new Error(`${path}: ${error.message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS[i] * (1 + Math.random() / 2)));
  }
}

const modules = new Map(); // file -> Promise of a WebAssembly.Module
function module(file) {
  if (!modules.has(file)) {
    const p = get(file).then((r) => {
      if (!r.ok) throw new Error(`${file}: HTTP ${r.status}`);
      return WebAssembly.compileStreaming ? WebAssembly.compileStreaming(r) : r.arrayBuffer().then((b) => WebAssembly.compile(b));
    });
    p.catch(() => modules.delete(file));
    modules.set(file, p);
  }
  return modules.get(file);
}

async function bytes(path) {
  const r = await get(path);
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

const sites = new Map(); // name -> {server: Promise of {server, store}, queue}

async function startSite(name) {
  const res = await get(`apps/${name}.json`);
  if (res.status === 404) throw Object.assign(new Error(`there is no site ${name}`), { status: 404 });
  if (!res.ok) throw new Error(`apps/${name}.json: HTTP ${res.status}`);
  const app = await res.json(); // {program, files: [path under apps/<name>/], serve: [admin files]}
  const [base, serve, compiler, checker, store] = await Promise.all([
    module("base.wasm"), module("serve.wasm"), module("compiler.wasm"), module("typecheck.wasm"), openStore(name),
  ]);
  for (const m of [serve, compiler, checker]) against(m, base);
  const files = new Map();
  await Promise.all([
    ...app.files.map(async (f) => files.set(`/app/${name}/${f}`, await bytes(`apps/${name}/${f}`))),
    ...app.serve.map(async (f) => files.set(`/raisin/serve/${f}`, await bytes(`apps/serve/${f}`))),
  ]);
  const server = new WebServer({ serve, compiler, base, checker, files, store, log: (t) => console.log(`[${name}] ${t.replace(/\n$/, "")}`) });
  server.start({ program: `/app/${name}/${app.program}`, journal: `/data/${name}.journal` });
  return { server, store };
}

function site(name) {
  let s = sites.get(name);
  if (!s) {
    s = { server: startSite(name), queue: Promise.resolve() };
    s.server.catch(() => sites.delete(name)); // (tried again on the next request)
    sites.set(name, s);
  }
  return s;
}

// ---- requests

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith(SCOPE)) return;
  const rest = url.pathname.slice(SCOPE.length);
  const name = rest.split("/")[0];
  if (!/^[a-z][a-z0-9_-]*$/.test(name)) return;
  const base = SCOPE + name;
  if (rest === name) {
    e.respondWith(Response.redirect(url.origin + base + "/" + url.search, 302));
    return;
  }
  e.respondWith(answer(e.request, url, name, base));
});

async function answer(request, url, name, base) {
  const path = url.pathname.slice(base.length);
  if (path === "/.reset" && request.method === "GET") {
    const s = sites.get(name);
    sites.delete(name);
    if (s) await s.queue;
    await forget(name);
    return Response.redirect(url.origin + base + "/", 303);
  }
  // the request, as host/zig/serve.zig gives it to serve.ray
  const query = {};
  for (const [k, v] of url.searchParams) if (!(k in query)) query[k] = v;
  const form = {};
  let json = "";
  const type = request.headers.get("Content-Type") ?? "";
  if (request.method === "POST" || request.method === "PUT") {
    if (type.startsWith("application/json")) json = await request.text();
    else if (type.startsWith("application/x-www-form-urlencoded") || type.startsWith("multipart/form-data")) {
      for (const [k, v] of await request.formData()) if (typeof v === "string") (form[k] ??= []).push(v);
    }
  }
  // (a referer of this site is as the site sees its own pages: without base)
  let referer = request.referrer ?? "";
  if (referer.startsWith(url.origin + base + "/")) referer = url.origin + referer.slice(url.origin.length + base.length);
  else if (referer.startsWith(url.origin)) referer = "";
  const req = {
    method: request.method, path, query, form, json, referer, origin: request.headers.get("Origin") ?? "",
    host: url.host, scheme: url.protocol.slice(0, -1), accept: request.headers.get("Accept") ?? "",
  };
  const s = site(name);
  const run = s.queue.then(async () => {
    let started;
    try {
      started = await s.server;
    } catch (e) {
      return new Response(`raisin: ${name} could not be started:\n\n${e.message}\n`, {
        status: e.status ?? 500, headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
    let res;
    try {
      res = started.server.handle(req);
    } catch (e) {
      // (the server stopped: it starts again from what was kept)
      if (sites.get(name) === s) sites.delete(name);
      return new Response(`raisin: ${name} failed:\n\n${e.message}\n`, { status: 500, headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }
    await started.store.flush(); // (kept before the answer: a reload finds it)
    const headers = new Headers();
    for (const [k, v] of Object.entries(res.headers)) {
      for (const line of v.split("\n")) {
        if (k.toLowerCase() === "location" && line.startsWith("/") && !line.startsWith("//")) headers.append(k, url.origin + base + line);
        else headers.append(k, line);
      }
    }
    let body = res.body;
    const ctype = headers.get("Content-Type") ?? "";
    if (ctype.startsWith("text/html") || ctype.startsWith("text/css")) {
      body = new TextEncoder().encode(rebase(new TextDecoder().decode(body), base));
    }
    const nobody = res.status === 204 || res.status === 304 || (res.status >= 300 && res.status < 400 && body.length === 0);
    return new Response(nobody || request.method === "HEAD" ? null : body, { status: res.status, headers });
  });
  s.queue = run.catch(() => {});
  return run;
}
