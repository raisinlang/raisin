// The page itself (web/build.mjs's site) in Chromium, with fake_github.mjs
// for GitHub: signing in both ways, opening, editing and creating files.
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
hub.addRepo("ann/r", ["ann"], {
  "README.md": "hi\n",
  "lib/util.ray": "load(\"deep/more.ray\", \"two\")\ndef twice(x):\n    return x * two\n",
  "lib/deep/more.ray": "two = 2\n",
  "app/main.ray": "# My program.\n\nload(\"../lib/util.ray\", \"twice\")\n\n\ndef f(x):\n    # doubles\n    return twice(x)\n\nprint(f(21))\n",
  "bad.ray": "x = 1\ny = nope\n",
  "redef.ray": "x = 1\nx = 2\nprint(x)\n",
});
const api = await hub.listen();

const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json" };
const server = createServer((req, res) => {
  let p = new URL(req.url, "http://x").pathname;
  if (p.endsWith("/")) p += "index.html";
  if (p === "/github/config.js") {
    return res.writeHead(200, { "Content-Type": "text/javascript" })
      .end(`export const config = ${JSON.stringify({ clientId: "cid", relay: `http://${req.headers.host}/relay`, api, web: `http://${req.headers.host}/gh` })};`);
  }
  if (p === "/gh/login/oauth/authorize") { // (the user says yes)
    const q = new URL(req.url, "http://x").searchParams;
    assert.equal(q.get("code_challenge_method"), "S256");
    return res.writeHead(302, { Location: `${q.get("redirect_uri")}?code=C&state=${q.get("state")}` }).end();
  }
  if (p === "/relay") return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ access_token: "T-bob" }));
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
const openFile = async (page, repo, path, how, take = false) => {
  await page.click("#github-open");
  await page.fill("#github-repo", repo);
  if (path) await page.fill("#github-path", path);
  await page.press(path ? "#github-path" : "#github-repo", "Tab");
  await page.waitForFunction((how) => !document.getElementById(`github-${how}`).disabled, how);
  await page.check(`#github-${how}`);
  if (take) await page.check("#github-take");
  await shot(page, `open-${path?.replace(/\W/g, "_") ?? "url"}`);
  await Promise.all([page.waitForNavigation(), page.click("#github-go")]);
  await page.waitForSelector("#github-status");
};
const step = (name) => console.log(`  ${name}`);

// ---- ann, with a token: a file edited directly
async function testAnn() {
  const ann = await visitor();
  await enter(ann, "a = 5", "a + 1");
  await ann.click("#github-open");
  await shot(ann, "sign-in");
  await ann.click("summary");
  await ann.fill("#github-token", "wrong");
  await ann.click("#github-dialog form button");
  await ann.waitForFunction(() => /doesn't know/.test(document.getElementById("github-error").textContent));
  await ann.fill("#github-token", "T-ann");
  await ann.click("#github-dialog form button");
  await ann.waitForSelector("#github-repo");
  await ann.click("[aria-label=Close]");
  assert.equal(await ann.evaluate(() => JSON.stringify([localStorage, sessionStorage]).includes("T-ann")), false);
  step("signed in with a token, which isn't in the storage");

  await openFile(ann, `https://github.com/ann/r/blob/main/app/main.ray`, null, "direct");
  await ready(ann);
  assert.match(await screen(ann), /load\("\.\.\/lib\/util\.ray", "twice"\)[^]*return twice\(x\)[^]*print\(f\(21\)\)\n42\n/);
  assert.equal(await ann.textContent("#github-status"), "saved");
  const original = hub.text("ann/r", "main", "app/main.ray");
  step("opened a file whose load()s are in the repository");
  await enter(ann, "f(4)");
  assert.match(await screen(ann), /print\(f\(4\)\)\n8\n/);
  await save(ann);
  assert.equal(hub.text("ann/r", "main", "app/main.ray"), original + "print(f(4))\n");
  await enter(ann, ".edit 2");
  await ann.fill(".editor textarea", "def f(x):\n    # doubles, and one\n    return twice(x) + 1");
  await ann.click(".editor .run");
  await ann.waitForFunction(() => /\n43\n[^]*\n9\n/.test(document.getElementById("out").textContent));
  await shot(ann, "editing");
  await saved(ann); // (by itself, a few seconds later)
  assert.equal(hub.text("ann/r", "main", "app/main.ray"), original.replace("doubles", "doubles, and one").replace("twice(x)\n", "twice(x) + 1\n") + "print(f(4))\n");
  step("edited, and saved by itself");

  await ann.reload();
  await ready(ann);
  assert.match(await screen(ann), /restored/);
  assert.equal(await ann.textContent("#github-status"), "saved");
  await enter(ann, "z = 9");
  await ann.goto("about:blank"); // (gone before it was saved: sent as the page goes)
  await new Promise((r) => setTimeout(r, 500));
  assert.match(hub.text("ann/r", "main", "app/main.ray"), /\nz = 9\n$/);
  await ann.goBack();
  await ready(ann);
  await ann.waitForFunction(() => document.getElementById("github-status").textContent === "saved");
  step("reloaded; saved as the page went");

  // changed on GitHub meanwhile
  hub.put("ann/r", "main", "app/main.ray", "print(\"theirs\")\n", "someone");
  await enter(ann, "zz = 10");
  await ann.click("text=save now");
  await ann.waitForSelector("text=use GitHub's");
  await shot(ann, "conflict");
  await Promise.all([ann.waitForNavigation(), ann.click("text=use GitHub's")]);
  await ann.waitForSelector("#github-status");
  await ready(ann);
  assert.match(await screen(ann), />>> print\("theirs"\)\ntheirs\n/);
  assert.doesNotMatch(await screen(ann), /zz/);
  step("a conflict, and GitHub's file taken");

  // a new dialect runs the file again, and .reset doesn't empty it on GitHub
  await ann.click("text=allow redefining globals");
  await ann.waitForFunction(() => /dialect/.test(document.getElementById("out").textContent) || /theirs\n/.test(document.getElementById("out").textContent));
  await ready(ann);
  await enter(ann, ".reset");
  assert.match(await ann.textContent("#github-status"), /empty/);
  await enter(ann, "x = 1", "x = 2");
  await save(ann);
  assert.equal(hub.text("ann/r", "main", "app/main.ray"), "x = 1\nx = 2\n");
  step("options and .reset");

  // one that doesn't run
  await openFile(ann, "ann/r", "bad.ray", "direct");
  await ann.waitForSelector("#github-text[open] .err");
  await shot(ann, "doesnt-run");
  assert.match(await ann.textContent("#github-text .err"), /line 2:5: undefined: nope/);
  assert.equal(await ann.isDisabled("#input"), true);
  await ann.fill("#github-text textarea", "x = 1\ny = worse\n");
  await ann.click("#github-text .run");
  await ann.waitForSelector("#github-text[open] .err >> text=worse");
  await ann.fill("#github-text textarea", "x = 1\n# fixed\ny = 2\nprint(x + y)\n");
  await ann.click("#github-text .run");
  await ann.waitForFunction(() => /\n3\n/.test(document.getElementById("out").textContent));
  await ready(ann);
  await save(ann);
  assert.equal(hub.text("ann/r", "main", "bad.ray"), "x = 1\n# fixed\ny = 2\nprint(x + y)\n");
  assert.equal(hub.log("ann/r", "main").filter((m) => m.includes("bad.ray")).length, 1);
  step("a file that doesn't run, fixed as text");

  // back to the session without a file, as it was; it becomes a new file
  await Promise.all([ann.waitForNavigation(), ann.click("text=close")]);
  await ready(ann);
  assert.match(await screen(ann), /print\(a \+ 1\)\n6\n/);
  await openFile(ann, "ann/r", "new/scratch.ray", "direct", true);
  await ready(ann);
  await saved(ann);
  assert.equal(hub.text("ann/r", "main", "new/scratch.ray"), "a = 5\nprint(a + 1)\n");
  step("the session without a file kept, then put in a new one");

}

// ---- bob, with "Sign in with GitHub": someone else's file, from a fork
async function testBob() {
  const bob = await visitor();
  await bob.click("#github-open");
  await Promise.all([bob.waitForNavigation(), bob.click("#github-signin")]);
  await ready(bob);
  await bob.waitForSelector("#github >> text=bob");
  assert.equal(new URL(bob.url()).search, "");
  step("signed in with GitHub");
  await bob.click("#github-open");
  await bob.fill("#github-repo", "ann/r");
  await bob.press("#github-repo", "Tab");
  await bob.waitForSelector("text=you can't write");
  assert.equal(await bob.isDisabled("#github-direct"), true);
  await bob.click("[aria-label=Close]");
  await openFile(bob, "ann/r", "order.ray", "pr");
  await ready(bob);
  await enter(bob, "price: 10", "qty: 3", "total: price * qty", "total", "qty: 5");
  await save(bob);
  assert.equal(hub.text("ann/r", "main", "order.ray"), null);
  assert.equal(hub.text("bob/r", "raisin-repl/bob/order.ray", "order.ray"), "price: 10\nqty: 3\ntotal: price * qty\nprint(total)\n#>>> qty: 5\n");
  await bob.waitForSelector("text=pull request #1");
  await shot(bob, "pull-request");
  step("a new file, in a pull request from a fork");
}

// ---- a link, to someone not signed in: it can be run, and isn't saved
async function testLink() {
  const eve = await visitor();
  await eve.goto(`${home}?repo=ann%2Fr&branch=main&file=redef.ray`);
  await eve.waitForSelector("#github-text[open]"); // (x bound twice: needs the option)
  await eve.click("#github-text >> text=Cancel");
  await eve.click("text=allow redefining globals");
  await eve.waitForFunction(() => /print\(x\)\n2\n/.test(document.getElementById("out").textContent));
  await ready(eve);
  await enter(eve, "x + 1");
  assert.match(await eve.textContent("#github-status"), /sign in to save/);
  await eve.reload();
  await ready(eve);
  assert.match(await screen(eve), /print\(x \+ 1\)\n3\n/);
  assert.equal(hub.text("ann/r", "main", "redef.ray"), "x = 1\nx = 2\nprint(x)\n");
  step("a link opened without signing in");
}

await Promise.all([testAnn(), testBob(), testLink()]);
await browser.close();
server.close();
hub.stop();
console.log("github page: ok");
