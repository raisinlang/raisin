// The page itself (web/build.mjs's site) in Chromium, with fake_github.mjs
// for GitHub: signing in, saving, going on elsewhere, someone else's file.
//   node web/github/test/browser_test.mjs [site] [screenshots' directory]
// Needs Playwright (test.sh doesn't run it: it takes about 25 s).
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
  ...Object.fromEntries(["lib/prelude.ray", "lib/builtins.ray", "lib/runtime.ray", "lib/math.ray", "README.md", "SPECIFICATION.md", "examples/spa/index.html", "examples/spa/pick_time.html", "examples/spa/spa.ray", "examples/spa/header.html"]
    .map((p) => [p, readFileSync(new URL(`../../../${p}`, import.meta.url), "utf8")])),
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
  assert.deepEqual(await ann.$$eval("#github-dialog a", (links) => links.map((a) => a.href.replace(/.*\/settings/, "/settings"))),
    ["/settings/tokens/new?scopes=public_repo&description=raisin+REPL"]);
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
  await enter(bob, "take price: 10", "take qty: 3", "total: price * qty", "total", "qty: 5");
  await save(bob);
  await shot(bob, "pull-request");
  const [p] = hub.pulls.filter((p) => p.user === "bob");
  assert.equal(p.head.repo, "bob/raisin");
  assert.notEqual(p.head.ref, "repl/bob/merged");
  assert.equal(hub.text("bob/raisin", p.head.ref, `${p.head.ref.replace("/bob", "")}.ray`),
    hub.text(repo, "main", "repl/merged.ray") + "take price: 10\ntake qty: 3\ntotal: price * qty\nprint(total)\n#>>> qty: 5\n");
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

// ---- control-click: definitions, links; what is changed there

// Control-click the text `find` in an element: on the middle of it (the
// last such text, of an element's lines).
async function follow(page, selector, find) {
  const at = await page.evaluate(([selector, find]) => {
    const e = document.querySelector(selector);
    if (e.matches("input, textarea")) {
      // (its lines don't wrap, and its font is monospace)
      const i = e.value.lastIndexOf(find) + find.length / 2, before = e.value.slice(0, i).split("\n");
      const s = getComputedStyle(e), r = e.getBoundingClientRect(), c = document.createElement("canvas").getContext("2d");
      c.font = s.font;
      const lh = e.matches("textarea") ? parseFloat(s.lineHeight) : r.height;
      if (e.id === "viewer-text") e.scrollTop = (before.length - 5) * lh;
      return [r.left + parseFloat(s.paddingLeft) + c.measureText(before.at(-1)).width, r.top + parseFloat(s.paddingTop) + (before.length - 0.5) * lh - e.scrollTop];
    }
    const walk = document.createTreeWalker(e, NodeFilter.SHOW_TEXT);
    let found = null;
    for (let t = walk.nextNode(); t; t = walk.nextNode()) if (t.data.includes(find)) found = t;
    const r = document.createRange(), i = found.data.lastIndexOf(find);
    r.setStart(found, i);
    r.setEnd(found, i + find.length);
    const b = r.getBoundingClientRect();
    return [b.left + b.width / 2, b.top + b.height / 2];
  }, [selector, find]);
  await page.keyboard.down("Control");
  await page.mouse.click(...at);
  await page.keyboard.up("Control");
}
// Wait until the file at path is shown, with the line that has the cursor
// (and is in view) matching.
const shows = (page, path, line) => page.waitForFunction(([path, line]) => {
  const a = document.getElementById("viewer-text");
  // (a path just typed isn't the file's shown yet: then the text has the focus)
  if (document.getElementById("viewer").hidden || document.activeElement !== a || document.getElementById("viewer-path").value !== path) return false;
  const n = a.value.slice(0, a.selectionStart).split("\n").length, y = (n - 1) * 20 - a.scrollTop;
  return new RegExp(line).test(a.value.split("\n")[n - 1]) && y >= -6 && y < a.clientHeight;
}, [path, line]);

async function testFollow() {
  const cat = await visitor(); // (signed out)
  await enter(cat, "def add(a, b):", "    return a + b", "", "xs = zip([1], [add(1, 2)])", "print(xs, len(xs))");
  await follow(cat, "#out", "zip");
  await shows(cat, "lib/prelude.ray", "^def zip\\(");
  await shot(cat, "prelude");
  assert.equal(await cat.evaluate(() => getSelection().toString() || document.getElementById("viewer-text").value.slice(...["selectionStart", "selectionEnd"].map((k) => document.getElementById("viewer-text")[k]))), "zip");
  await follow(cat, "#out", "len");
  await shows(cat, "lib/runtime.ray", '"rt_len"');
  await cat.click("text=←");
  await cat.waitForFunction(() => document.getElementById("viewer-path").value === "lib/prelude.ray");
  await cat.press("#viewer-text", "Escape");
  assert.equal(await cat.isVisible("#viewer"), false);
  // one of the session's
  await follow(cat, "#out", "add(1");
  await cat.waitForFunction(() => getSelection().toString() === "add");
  await cat.fill("#input", "math.sqrt(xs)");
  await follow(cat, "#input", "sqrt");
  await shows(cat, "lib/math.ray", "_mod_math__sqrt");
  await cat.fill("#input", "");
  assert.equal(await cat.isVisible(".editor"), false); // (a click with control opens no input)
  // in the file itself, and links
  await follow(cat, "#viewer-text", "_mt_unary(");
  await shows(cat, "lib/math.ray", "def _mt_unary");
  await cat.fill("#viewer-path", "README.md");
  await cat.press("#viewer-path", "Enter");
  await shows(cat, "README.md", "");
  await follow(cat, "#viewer-text", "](SPECIFICATION.md");
  await shows(cat, "SPECIFICATION.md", "");
  await cat.fill("#viewer-path", "examples/spa/index.html");
  await cat.press("#viewer-path", "Enter");
  await shows(cat, "examples/spa/index.html", "");
  await follow(cat, "#viewer-text", "/pick_time");
  await shows(cat, "examples/spa/pick_time.html", "");
  step("control-click, in the session and in files");

  // changed while signed out, then in a pull request
  await cat.fill("#viewer-path", "lib/prelude.ray");
  await cat.press("#viewer-path", "Enter");
  await shows(cat, "lib/prelude.ray", "");
  const prelude = hub.text(repo, "main", "lib/prelude.ray");
  await cat.evaluate(() => document.getElementById("viewer-text").setSelectionRange(0, 0));
  await cat.focus("#viewer-text");
  await cat.keyboard.type("# mine");
  assert.match(await cat.textContent("#viewer-status"), /sign in/);
  assert.match(await cat.textContent("#github-status"), /lib\/prelude\.ray changed/);
  hub.users.set("T-cat", "cat");
  await signIn(cat, "T-cat");
  await ready(cat);
  await saved(cat);
  const [p] = hub.pulls.filter((p) => p.user === "cat");
  const there = (path) => hub.text("cat/raisin", p.head.ref, path);
  assert.equal(there("lib/prelude.ray"), "# mine" + prelude);
  assert.match(mine("cat", cat), /def add/);
  assert.equal(hub.text(repo, "main", "lib/prelude.ray"), prelude);
  await cat.reload();
  await ready(cat);
  await follow(cat, "#out", "zip");
  await shows(cat, "lib/prelude.ray", "^def zip\\(");
  assert.match(await cat.inputValue("#viewer-text"), /^# mine/);
  assert.match(await cat.textContent("#viewer-status"), /in pull request #/);
  await shot(cat, "prelude-changed");
  await cat.click("text=revert");
  await save(cat);
  assert.equal(there("lib/prelude.ray"), prelude);
  assert.equal(hub.pulls.filter((p) => p.user === "cat").length, 1);
  step("a file changed, in the pull request");

  // the session reads what is changed
  const dan = await visitor();
  await dan.goto(`${home}?file=merged`);
  await ready(dan);
  await follow(dan, "#out", "twice(x)");
  await shows(dan, "lib/util.ray", "def twice");
  await dan.fill("#viewer-text", 'load("deep/more.ray", "two")\ndef twice(x):\n    return x * two + 100\n');
  await enter(dan, "twice(1)");
  assert.match(await screen(dan), /\n102\n$/);
  await shot(dan, "session-reads-it");
  step("... and read by the session");
}

// ---- the reset button: .reset and a clear screen, also in a block and
// while an input runs; .reset leaves the screen
async function testReset() {
  const eve = await visitor();
  const reset = async () => {
    await eve.click("#reset");
    await eve.waitForFunction(() => document.getElementById("out").textContent === "");
    await ready(eve);
    assert.equal(await eve.textContent("#prompt"), ">>> ");
    assert.equal(await eve.inputValue("#input"), "");
    await enter(eve, "a");
    assert.match(await screen(eve), /^>>> a\n[^]*undefined/);
  };
  await enter(eve, "a = 5", ".reset");
  assert.match(await screen(eve), />>> a = 5\n>>> \.reset\nsession cleared\n$/);
  await enter(eve, "a = 5");
  await reset();
  await enter(eve, "a = 5", "def f():");
  assert.equal(await eve.textContent("#prompt"), "... ");
  await reset();
  await enter(eve, "a = 5");
  await eve.fill("#input", "[x for x in range(1000000000) if x < 0]");
  await eve.press("#input", "Enter");
  await eve.waitForFunction(() => document.getElementById("status").textContent === "running…");
  await reset();
  await enter(eve, ".reset");
  await eve.click("#reset");
  await eve.waitForFunction(() => document.getElementById("out").textContent === "");
  await eve.reload();
  await ready(eve);
  assert.doesNotMatch(await screen(eve), /restored/);
  await shot(eve, "reset");
  await eve.click("text=reactive variables");
  await eve.waitForFunction(() => /total = 35\n$/.test(document.getElementById("out").textContent));
  assert.equal(await eve.$$eval("#out .err", (es) => es.length), 0);
  step("the reset button");

  // a shape, drawn by ThorVG (web/drawing.js): its color in the middle, none in the corner
  await reset();
  await eve.click("text=a drawing");
  await eve.waitForSelector(".drawing canvas");
  const [size, middle, corner] = await eve.$eval(".drawing canvas", (c) => {
    const at = (x) => [...c.getContext("2d").getImageData(x * c.width / c.clientWidth, x * c.height / c.clientHeight, 1, 1).data];
    return [c.style.width, at(50), at(3)];
  });
  assert.deepEqual([size, middle, corner], ["100px", [255, 0, 0, 255], [0, 0, 0, 0]]);
  await shot(eve, "drawing");
  await reset();
  await eve.waitForFunction(() => document.querySelector(".drawing").hidden);
  for (const l of ["take a click", "give a circle:", "    cx: click.x", "    cy: click.y", "    r: 10", "",
    "take move : struct(x = 0, y = 0)", "give rect:", "    x: move.x", "    y: move.y", "    width: 20", "    height: 20", '    fill: "red"', ""]) {
    await eve.fill("#input", l);
    await eve.press("#input", "Enter");
  }
  const color = (x, y) => eve.$eval(".drawing canvas", (c, [x, y]) => {
    const k = c.width / parseFloat(c.style.width);
    return [...c.getContext("2d").getImageData(x * k, y * k, 1, 1).data].join();
  }, [x, y]);
  const until = async (x, y, want) => {
    for (let i = 0; i < 100 && (await color(x, y)) !== want; i++) await eve.waitForTimeout(50);
    assert.equal(await color(x, y), want);
  };
  await until(5, 5, "255,0,0,255");
  const canvas = eve.locator(".drawing canvas"), BLACK = "0,0,0,255";
  await canvas.click({ position: { x: 100, y: 60 } });
  await canvas.click({ position: { x: 200, y: 60 } });
  for (let x = 200; x <= 300; x += 5) await canvas.hover({ position: { x, y: 200 } });
  await until(310, 210, "255,0,0,255");
  await until(93, 60, BLACK);
  await until(193, 60, BLACK);
  await eve.waitForTimeout(500); // (the moves are saved)
  await eve.reload();
  await eve.waitForSelector(".drawing canvas");
  await until(310, 210, "255,0,0,255");
  await until(193, 60, BLACK);
  await shot(eve, "pointer");
  await reset();
  await eve.waitForFunction(() => document.querySelector(".drawing").hidden);
  step("a drawing");

  // charts (web/charts.js): by Vega, again as events come; a large one's data by VegaFusion
  await enter(eve, "take a sale", "a row:", "    k: sale.k", "    v: sale.v", "",
    "give chart:", "    data: [struct(k = r.k, v = r.v) for r in row]", '    mark: "bar"', '    x: "k"', '    y: "sum(v)"', "",
    'sale: struct(k = "north", v = 3)', 'sale: struct(k = "south", v = 5)', 'sale: struct(k = "north", v = 4)');
  await eve.waitForFunction(() => {
    const axes = [...document.querySelectorAll('.charts > [data-by="vega"] [aria-label*="-axis"]')].map((e) => e.getAttribute("aria-label"));
    return axes.length === 2 && /2 values: north, south$/.test(axes[0]) && /'Sum of v' for a linear scale with values from 0 to 7$/.test(axes[1]);
  }, null, { timeout: 30000 });
  await shot(eve, "charts");
  const fusion = () => eve.evaluate(() => performance.getEntriesByType("resource").some((e) => e.name.includes("/vegafusion/")));
  if (await fusion()) throw new Error("a small chart loads VegaFusion");
  await reset();
  await enter(eve, 'large = [struct(k = "k" + str(i % 3), v = 1) for i in range(100000)]',
    "give a chart:", "    data: large", '    mark: "bar"', '    x: "k"', '    y: "sum(v)"', "");
  await eve.waitForFunction(() => /3 values: k0, k1, k2$/.test(document.querySelector('.charts > [data-by="vegafusion"] [aria-label*="-axis"]')?.getAttribute("aria-label")), null, { timeout: 30000 });
  await reset();
  await eve.waitForFunction(() => document.querySelector(".charts").hidden);
  step("charts");
}

await Promise.all([testAnn(), testBob(), testLink(), testFollow(), testReset()]);
await browser.close();
server.close();
hub.stop();
console.log("github page: ok");
