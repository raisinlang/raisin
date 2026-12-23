// The page itself (web/build.mjs's site) in Chromium, with fake_github.mjs
// for GitHub: signing in, saving, going on elsewhere, someone else's file.
//   node web/github/test/browser_test.mjs [site] [screenshots' directory]
// Needs Playwright (test.sh doesn't run it).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { extname, join } from "node:path";
import { FakeGitHub } from "./fake_github.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const site = process.argv[2] ?? new URL("../../../out/site", import.meta.url).pathname;
const shots = process.argv[3];

const hub = new FakeGitHub();
hub.users.set("T-ann", "ann").set("T-bob", "bob");
const repo = "raisinlang/raisin";
hub.addRepo(repo, ["ann"], {
  "lib/util.ray": "load(\"deep/more.ray\", \"two\")\ndef twice(x):\n    return x * two\n",
  "lib/deep/more.ray": "two = 2\n",
  "repl/merged.ray": "# My program.\n\nload(\"../lib/util.ray\", \"twice\")\n\n\ndef f(x):\n    # doubles\n    return twice(x)\n\nprint(f(21))\n",
  "repl/bad.ray": "x = 1\ny = nope\n",
  "repl/redef.ray": "x = 1\nx = 2\nprint(x)\n",
});
const api = await hub.listen();

const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json" };
const server = createServer((req, res) => {
  let p = new URL(req.url, "http://x").pathname;
  if (p.endsWith("/")) p += "index.html";
  if (p === "/github/config.js") {
    const real = readFileSync(join(site, p), "utf8");
    return res.writeHead(200, { "Content-Type": "text/javascript" }).end(real.replace("https://api.github.com", api));
  }
  const f = join(site, p);
  if (!existsSync(f)) return res.writeHead(404).end();
  res.writeHead(200, { "Content-Type": types[extname(f)] ?? "application/octet-stream" }).end(readFileSync(f));
});
await new Promise((r) => server.listen(0, "localhost", r));
const home = `http://localhost:${server.address().port}/`;

const browser = await chromium.launch();
const pages = [];
// (what the pages showed, if the test fails)
process.on("uncaughtExceptionMonitor", () => console.log(last));
let last = "";
setInterval(async () => {
  last = (await Promise.all(pages.map(async (p) => `--- ${p.url()}\n${await p.innerText("body").catch(() => "")}`))).join("\n");
}, 1000).unref();
async function visitor() {
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  pages.push(page);
  page.on("pageerror", (e) => { console.log("page error:", e); process.exitCode = 1; });
  await page.goto(home);
  await ready(page);
  return page;
}
const ready = (page) => page.waitForFunction(() => !document.getElementById("input").disabled, null, { timeout: 60000 });
const enter = async (page, ...lines) => {
  for (const l of lines) { await page.fill("#input", l); await page.press("#input", "Enter"); }
  await page.waitForFunction(() => document.getElementById("status").textContent === "");
};
const screen = (page) => page.textContent("#out");
const saved = (page) => page.waitForFunction(() => document.getElementById("github-status")?.textContent === "saved", null, { timeout: 30000 });
const save = async (page) => { await page.click("text=save now"); await saved(page); };
const shot = (page, name) => shots && page.screenshot({ path: join(shots, `${name}.png`) });
const signIn = async (page, token) => {
  await page.click("#github-open");
  await page.fill("#github-token", token);
  await Promise.all([page.waitForNavigation(), page.click("#github-dialog form button")]);
  await page.waitForSelector("text=sign out");
};
const nameOf = (page) => new URL(page.url()).searchParams.get("file");
const mine = (who, page) => hub.text(who === "ann" ? repo : `${who}/raisin`, `repl/${who}/${nameOf(page)}`, `repl/${nameOf(page)}.ray`);
const step = (name) => console.log(`  ${name}`);

// ---- ann, who may write to the repository
async function testAnn() {
  const ann = await visitor();
  await enter(ann, "a = 5", "a + 1");
  await ann.click("#github-open");
  await shot(ann, "sign-in");
  await ann.fill("#github-token", "wrong");
  // (no password field, so no saved passwords offered; still not shown)
  assert.deepEqual(await ann.$eval("#github-token", (e) => [e.type, getComputedStyle(e).webkitTextSecurity]), ["text", "disc"]);
  await shot(ann, "token");
  await ann.click("#github-dialog form button");
  await ann.waitForFunction(() => /doesn't know/.test(document.getElementById("github-error").textContent));
  await ann.click("[aria-label=Close]");
  await signIn(ann, "T-ann");
  await ready(ann);
  assert.equal(await ann.evaluate(() => JSON.stringify([localStorage, sessionStorage]).includes("T-ann")), false);
  assert.match(await screen(ann), /print\(a \+ 1\)\n6\n/);
  await saved(ann); // (by itself)
  assert.match(nameOf(ann), /^[a-z2-9]{10}$/);
  assert.equal(mine("ann", ann), "a = 5\nprint(a + 1)\n");
  step("signed in, and the session is in a pull request");

  await enter(ann, "def g(x):", "    return x + a", "", "g(1)");
  await ann.fill("#input", "");
  await enter(ann, ".edit 1");
  await ann.fill(".editor textarea", "a = 7");
  await ann.click(".editor .run");
  await ann.waitForFunction(() => /\n8\n[^]*\n8\n/.test(document.getElementById("out").textContent));
  await shot(ann, "editing");
  await save(ann);
  const text = "a = 7\nprint(a + 1)\n\ndef g(x):\n    return x + a\n\nprint(g(1))\n";
  assert.equal(mine("ann", ann), text);
  assert.equal(hub.pulls.filter((p) => p.user === "ann").length, 1);
  step("edited, in the same one");

  const url = ann.url();
  await enter(ann, "z = 9");
  await ann.goto("about:blank"); // (gone before it was saved: sent as the page goes)
  await new Promise((r) => setTimeout(r, 500));
  await ann.goto(home); // (without the file's name: the last one)
  await ready(ann);
  assert.equal(ann.url(), url);
  await saved(ann);
  assert.equal(mine("ann", ann), text + "z = 9\n");
  step("saved as the page went, and gone on with");

  // in another browser
  const other = await visitor();
  await signIn(other, "T-ann");
  await ready(other);
  await other.goto(url);
  await ready(other);
  assert.match(await screen(other), /z = 9/);
  await enter(other, "z + 1");
  await save(other);
  assert.equal(mine("ann", ann), text + "z = 9\nprint(z + 1)\n");
  assert.equal(hub.pulls.filter((p) => p.user === "ann").length, 1);
  // ... so the first one's is old
  await enter(ann, "zz = 10");
  await ann.click("text=save now");
  await ann.waitForSelector("text=use GitHub's");
  await shot(ann, "conflict");
  await Promise.all([ann.waitForNavigation(), ann.click("text=use GitHub's")]);
  await ready(ann);
  assert.match(await screen(ann), /print\(z \+ 1\)\n10\n/);
  assert.doesNotMatch(await screen(ann), /zz/);
  step("gone on with in another browser; a conflict");

  await enter(ann, ".reset");
  assert.match(await ann.textContent("#github-status"), /empty/);
  await enter(ann, "x = 1");
  await save(ann);
  assert.equal(mine("ann", ann), "x = 1\n");
  hub.close(hub.pulls.find((p) => p.user === "ann").number, true);
  await enter(ann, "y = 2");
  await ann.click("text=save now");
  await ann.waitForSelector("text=the pull request was merged");
  await shot(ann, "merged");
  await ann.click("text=go on in a new one");
  await save(ann);
  const p = hub.pulls.filter((p) => p.user === "ann");
  assert.equal(p.length, 2);
  assert.equal(hub.text(repo, p[1].head.ref, `${p[1].head.ref.replace("/ann", "")}.ray`), "x = 1\ny = 2\n");
  await Promise.all([ann.waitForNavigation(), ann.click("#github >> text=new")]);
  await ready(ann);
  assert.doesNotMatch(await screen(ann), /x = 1/);
  assert.notEqual(ann.url(), url);
  step(".reset, a pull request merged, a new session");
}

// ---- bob, who may not: from a fork; first with someone else's file
async function testBob() {
  const bob = await visitor();
  await signIn(bob, "T-bob");
  await ready(bob);
  await bob.goto(`${home}?file=merged`);
  await ready(bob);
  assert.match(await screen(bob), /load\("\.\.\/lib\/util\.ray", "twice"\)[^]*return twice\(x\)[^]*print\(f\(21\)\)\n42\n/);
  assert.match(await bob.textContent("#github-status"), /changes go in a new pull request/);
  assert.equal(hub.pulls.some((p) => p.user === "bob"), false);
  await enter(bob, "price: 10", "qty: 3", "total: price * qty", "total", "qty: 5");
  await save(bob);
  await shot(bob, "pull-request");
  const [p] = hub.pulls.filter((p) => p.user === "bob");
  assert.equal(p.head.repo, "bob/raisin");
  assert.notEqual(p.head.ref, "repl/bob/merged");
  assert.equal(hub.text("bob/raisin", p.head.ref, `${p.head.ref.replace("/bob", "")}.ray`),
    hub.text(repo, "main", "repl/merged.ray") + "price: 10\nqty: 3\ntotal: price * qty\nprint(total)\n#>>> qty: 5\n");
  step("someone else's file, changed in a pull request from a fork");
}

// ---- signed out: files run, and nothing is saved
async function testLink() {
  const eve = await visitor();
  await eve.goto(`${home}?file=bad`);
  await eve.waitForSelector("#github-text[open] .err");
  await shot(eve, "doesnt-run");
  assert.match(await eve.textContent("#github-text .err"), /line 2:5: undefined: nope/);
  assert.equal(await eve.isDisabled("#input"), true);
  await eve.fill("#github-text textarea", "x = 1\n# fixed\ny = 2\nprint(x + y)\n");
  await eve.click("#github-text .run");
  await eve.waitForFunction(() => /\n3\n/.test(document.getElementById("out").textContent));
  assert.match(await eve.textContent("#github-status"), /sign in to save/);

  await eve.goto(`${home}?file=redef`);
  await eve.waitForSelector("#github-text[open]"); // (x bound twice: needs the option)
  await eve.click("#github-text >> text=Cancel");
  await eve.click("text=allow redefining globals");
  await eve.waitForFunction(() => /print\(x\)\n2\n/.test(document.getElementById("out").textContent));
  await ready(eve);
  await enter(eve, "x + 1");
  await eve.reload();
  await ready(eve);
  assert.match(await screen(eve), /print\(x \+ 1\)\n3\n/);
  assert.equal(hub.text(repo, "main", "repl/redef.ray"), "x = 1\nx = 2\nprint(x)\n");
  step("links opened without signing in");
}

await Promise.all([testAnn(), testBob(), testLink()]);
await browser.close();
server.close();
hub.stop();
console.log("github page: ok");
