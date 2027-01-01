// The pages of the repository's files (web/build.mjs's site) in Chromium,
// with ../../github/test/fake_github.mjs for GitHub.
//   node web/pages/test/browser_test.mjs [site] [screenshots' directory]
// Needs Playwright (test.sh doesn't run it: it takes about 3.5 minutes).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { extname, join } from "node:path";
import { runInNewContext } from "node:vm";
import { FakeGitHub } from "../../github/test/fake_github.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const site = process.argv[2] ?? new URL("../../../out/site", import.meta.url).pathname;
const shots = process.argv[3];

const hashes = JSON.parse(readFileSync(join(site, "files.json"), "utf8"));
const hub = new FakeGitHub(Object.values(hashes)[0].length === 64 ? "sha256" : "sha1");
hub.users.set("T-ann", "ann").set("T-bob", "bob");
const repo = "raisinlang/raisin";
hub.addRepo(repo, ["ann"], Object.fromEntries(Object.keys(hashes).map((p) => [p, readFileSync(join(site, "files", p))])));
const api = await hub.listen();

// The pages find the site's root by where they are.
const script = /<script>([^]*?)<\/script>/.exec(readFileSync(join(site, "404.html"), "utf8"))[1];
const rootAt = (url) => {
  let written = "";
  runInNewContext(script, { document: { write: (text) => (written += text) }, location: new URL(url) });
  return written;
};
assert.equal(rootAt("https://raisinlang.github.io/raisin/tests/cast_test.ray"), '<base href="/raisin/">');
assert.equal(rootAt("http://localhost:8000/tests/cast_test.ray"), '<base href="/">');

// As GitHub Pages serves it: 404.html for what isn't there.
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json" };
const server = createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  if (p.endsWith("/")) p += "index.html";
  if (p === "/github/config.js") return res.writeHead(200, { "Content-Type": "text/javascript" }).end(readFileSync(join(site, p), "utf8").replace("https://api.github.com", api));
  const f = join(site, p);
  if (!existsSync(f) || !extname(f)) return res.writeHead(404, { "Content-Type": "text/html" }).end(readFileSync(join(site, "404.html")));
  res.writeHead(200, { "Content-Type": types[extname(f)] ?? "application/octet-stream" }).end(readFileSync(f));
});
await new Promise((r) => server.listen(0, "localhost", r));
const home = `http://localhost:${server.address().port}/`;

const browser = await chromium.launch();
const pages = [];
process.on("uncaughtExceptionMonitor", () => console.log(last));
let last = "";
setInterval(async () => {
  last = (await Promise.all(pages.map(async (p) => `--- ${p.url()}\n${(await p.innerText("body").catch(() => "")).slice(0, 1500)}`))).join("\n");
}, 1000).unref();
async function visitor() {
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, deviceScaleFactor: 2 });
  const watch = (page) => {
    page.setDefaultTimeout(60000);
    pages.push(page);
    page.on("pageerror", (e) => { console.log("page error:", page.url(), e); process.exitCode = 1; });
    return page;
  };
  return { open: async (path) => { const page = watch(await context.newPage()); await page.goto(home + path); return page; } };
}
const shot = (page, name) => shots && page.screenshot({ path: join(shots, `${name}.png`) });
const signIn = async (page, token) => {
  await page.click("#github-open");
  await page.fill("#github-token", token);
  await Promise.all([page.waitForNavigation(), page.click("#github-dialog form button")]);
  await page.waitForSelector("text=sign out");
};
const saved = (page) => page.waitForFunction(() => document.getElementById("github-status")?.textContent === "saved", null, { timeout: 30000 });
const tested = async (page, state) => {
  await page.waitForSelector(`.tests[data-state="${state}"]`);
  return page.textContent(".tests");
};
const step = (name) => console.log(`  ${name}`);
// the block of code that has text in it
const block = (page, text) => page.locator(".code").filter({ has: page.locator("textarea") }).nth(0).page().evaluateHandle((t) => [...document.querySelectorAll(".code")].find((c) => c.querySelector("textarea").value.includes(t)), text).then((h) => h.asElement());

// ---- signed out: Markdown, its code, its tests, links
async function testMarkdown() {
  const page = await (await visitor()).open("ON.md");
  assert.match(await tested(page, "pass"), /\d+ programs, \d+ events/);
  assert.equal(await page.textContent("article h1"), "Which events update what: on");
  const first = await block(page, "an order on new(newordersingle)");
  const events = await block(page, "> newordersingle : struct(clordid=\"A\", qty=10)");
  assert.match(await events.textContent(), /✓ 2 events as shown/);
  await shot(page, "guide");
  // run, and go on at the prompt
  await (await first.$(".run")).click();
  const input = await first.waitForSelector(".line input");
  await input.fill("newordersingle: struct(id=1, clordid=\"A\", qty=10, status=\"new\")");
  await input.press("Enter");
  await input.fill("order");
  await input.press("Enter");
  await page.waitForFunction((e) => /qty = 10, status = "new"/.test(e.textContent), await first.$(".out"));
  await shot(page, "run");
  step("a guide's examples: checked, run, gone on with");
  // changed: checked again
  const ta = await first.$("textarea");
  await ta.fill((await ta.inputValue()).replace('"new"', '"fresh"'));
  assert.match(await tested(page, "fail"), /with the changes to ON\.md/);
  assert.match(await events.textContent(), /✗[^]*- %order \+ struct\(clordid = "A", id = 1, qty = 10, status = "new"\)[^]*\+ %order \+ struct\(clordid = "A", id = 1, qty = 10, status = "fresh"\)/);
  assert.match(await page.textContent("#file-status"), /changed, in this browser only/);
  await shot(page, "guide-fails");
  await page.reload();
  await tested(page, "fail");
  await page.click("#file-bar >> text=revert");
  await tested(page, "pass");
  assert.equal(await page.textContent("#changed"), "");
  step("... changed, and changed back");
  // its links, and GitHub's of a file here
  const href = (text) => page.$eval(`article a:has-text("${text}")`, (a) => a.href);
  assert.equal(await href("tests/guide.mjs"), `${home}tests/guide.mjs`);
  await page.goto(`${home}README.md`);
  await page.waitForSelector('article a:has-text("comparison to Sodium")');
  assert.equal(await href("comparison to Sodium"), `${home}tests/frp/ANALYSIS.md`);
  assert.equal(await page.$eval("article a:has-text('Starlark')", (a) => a.target), "_blank");
  await page.click("article a:has-text('SPECIFICATION')");
  await page.waitForSelector("article");
  assert.equal(page.url(), `${home}SPECIFICATION.md`);
  await page.click("#file-bar >> text=source");
  await page.waitForSelector("#viewer-text");
  await page.goto(`${home}nothing/here.md`);
  await page.waitForSelector("text=There is no file nothing/here.md");
  step("links");
  assert.deepEqual(hub.requests.filter((r) => /contents|trees/.test(r) && !/nothing/.test(r)), []); // (all from the site)
}

// ---- tests, with the pull request's changes
async function testTests() {
  const ann = await visitor();
  const page = await ann.open("tests/cast_test.ray");
  assert.match(await tested(page, "pass"), /cast_test: ok/);
  // the tests in it, and the one that the cursor is in
  assert.match(await page.textContent(".tests"), /6 tests in it: ✓ 6 pass/);
  const here = () => page.$$eval(".cases [aria-current] a", (all) => all.map((a) => a.textContent));
  assert.deepEqual(await here(), []);
  await page.evaluate(() => {
    const area = document.getElementById("viewer-text"), at = area.value.indexOf("as_struct(struct(");
    area.setSelectionRange(at, at);
  });
  await page.waitForSelector(".cases [aria-current]");
  assert.deepEqual(await here(), ["struct"]);
  await page.click(".cases >> text=dict");
  await page.waitForFunction(() => document.querySelector(".cases [aria-current] a").textContent === "dict");
  assert.equal(await page.$eval("#viewer-text", (a) => a.value.slice(a.selectionStart).split("\n")[0]), 'check_eq("dict", as_dict({"k": 1}), {"k": 1})');
  await page.press("#viewer-text", "ArrowDown");
  await page.waitForFunction(() => document.querySelector(".cases [aria-current] a").textContent === "tuple");
  step("the tests in a file, by the cursor");
  await page.click("#side .runner .run");
  await page.waitForFunction(() => /cast_test: ok/.test(document.querySelector("#side .out").textContent));
  await shot(page, "unit-test");
  await signIn(page, "T-ann");
  await tested(page, "pass");
  assert.equal(hub.pulls.length, 0); // (nothing to save)
  await page.goto(`${home}tests/extensions/cast_err.ray`);
  await tested(page, "pass");
  assert.equal(await page.$eval(".tests a", (a) => a.textContent), "tests/extensions/cast_err.out");
  step("a test passes");

  // a change to raisin itself, in another tab, is what the test runs with
  // (a tab opened by itself isn't signed in: the other one saves it)
  const prelude = await ann.open(`lib/prelude.ray${new URL(page.url()).search}`);
  await prelude.waitForSelector("#viewer-text");
  await prelude.waitForFunction(() => document.getElementById("viewer-text").value.includes("cast: got"));
  await prelude.fill("#viewer-text", (await prelude.inputValue("#viewer-text")).replace("cast: got", "cast: found"));
  const said = await tested(page, "fail");
  assert.match(said, /with the changes to lib\/prelude\.ray; raisin itself was compiled with that to lib\/prelude\.ray/);
  assert.match(said, /- .*cast: got[^]*\+ .*cast: found/);
  await shot(page, "test-fails");
  await saved(page);
  await saved(prelude);
  const [pull] = hub.pulls;
  assert.match(pull.title, /^Edit lib\/prelude\.ray in the web REPL$/);
  assert.match(hub.text(repo, pull.head.ref, "lib/prelude.ray"), /cast: found/);
  await page.waitForFunction(() => /pull request #1/.test(document.getElementById("github").textContent));
  step("a builtin changed in another tab: in a pull request, and the test fails");
  // so what is expected is changed too
  await page.click("text=expect this instead");
  await tested(page, "pass");
  await page.click("text=save now");
  await saved(page);
  assert.equal(hub.pulls.length, 1);
  const err = readFileSync(join(site, "files/tests/extensions/cast_err.err"), "utf8");
  assert.equal(hub.text(repo, pull.head.ref, "tests/extensions/cast_err.err"), err.replaceAll("cast: got", "cast: found"));
  step("... and passes, with another output expected");

  // another browser: the same, from the pull request's branch
  const eve = await (await visitor()).open(`tests/extensions/cast_err.ray?file=${new URL(page.url()).searchParams.get("file")}`);
  assert.match(await tested(eve, "pass"), /with this branch's files; raisin itself was compiled/);
  await eve.goto(`${home}tests/extensions/cast_err.ray`);
  assert.doesNotMatch(await tested(eve, "pass"), /with/);
  step("someone else sees the pull request's");

  // a directory
  await page.goto(`${home}tests/compile_errors`);
  const count = Object.keys(hashes).filter((p) => /^tests\/compile_errors\/[^/]+\.ray$/.test(p)).length;
  await page.click(`text=Run the ${count} tests here`);
  await page.waitForSelector(`.tests >> text=${count} pass`);
  await shot(page, "directory");
  await page.click(".files a:has-text('float.ray')");
  await page.waitForSelector("#viewer-text");
  step("a directory's tests");
}

// ---- a program's file changed, and back as it was
async function testRevert() {
  for (const token of [null, "T-ann"]) {
    const who = await visitor();
    const page = await who.open("tests/cast_test.ray");
    await tested(page, "pass");
    if (token) await signIn(page, token);
    const area = "#viewer-text", old = await page.inputValue(area), broken = old.replace("as_float(2), 2)", "as_float(2), 3)");
    const reads = (p, text) => p.waitForFunction((t) => document.getElementById("viewer-text")?.value === t, text);
    const other = await who.open(`tests/cast_test.ray${new URL(page.url()).search}`);
    await reads(other, old);
    // reverted, also after a reload, and in another tab
    await page.fill(area, broken);
    await tested(page, "fail");
    await reads(other, broken);
    await page.reload();
    await reads(page, broken);
    await page.click("#viewer >> text=revert");
    await reads(page, old);
    await reads(other, old);
    await tested(page, "pass");
    assert.equal(await page.isVisible("#viewer >> text=revert"), false);
    // a change to the file as it was before main's
    if (!token) {
      await page.fill(area, broken);
      await tested(page, "fail");
      await page.evaluate(() => {
        const key = Object.keys(localStorage).find((k) => k.endsWith("github-edits")), all = JSON.parse(localStorage[key]);
        for (const f of Object.values(all)) f.saved = `# older\n${f.saved}`;
        localStorage[key] = JSON.stringify(all);
      });
      await page.reload();
      await reads(page, broken);
      await page.click("#viewer >> text=revert");
      await reads(page, old);
      assert.equal(await page.isVisible("#viewer >> text=revert"), false);
    }
    // typed back
    await page.fill(area, broken);
    await tested(page, "fail");
    await page.fill(area, old);
    await tested(page, "pass");
    assert.doesNotMatch(await page.textContent("#viewer-status"), /not kept|null/);
    await page.reload();
    await tested(page, "pass");
    await reads(page, old);
    step(`a test's file changed and reverted, signed ${token ? "in" : "out"}`);
    if (!token) continue;
    // once saved
    await page.fill(area, broken);
    await page.click("text=save now");
    await saved(page);
    await page.click("#viewer >> text=revert");
    await reads(page, old);
    await tested(page, "pass");
    await page.click("text=save now");
    await saved(page);
    assert.equal(hub.text(repo, hub.pulls.at(-1).head.ref, "tests/cast_test.ray"), old);
    step("... and once saved in a pull request");
  }
}

// ---- code changed in Markdown, in a pull request; what a page may not do
async function testChange() {
  const bob = await visitor();
  const page = await bob.open("design/previous.md");
  await signIn(page, "T-bob");
  const before = hub.text(repo, "main", "design/previous.md");
  await page.waitForSelector(".code textarea");
  const areas = await page.$$(".code textarea");
  const last = areas.at(-1), old = await last.inputValue();
  await areas[0].fill(`# two\n# lines\n${await areas[0].inputValue()}`);
  await last.fill(`${old}\n# more`);
  await page.click("text=save now");
  await saved(page);
  const p = hub.pulls.find((p) => p.user === "bob"), after = hub.text("bob/raisin", p.head.ref, "design/previous.md");
  assert.equal(after.split("\n").length, before.split("\n").length + 3);
  assert.equal(after.replace(/^ *# (two|lines|more)\n/gm, ""), before);
  step("Markdown's code changed, in a pull request from a fork");

  hub.put("bob/raisin", p.head.ref, "ON.md", "# Hi\n\n<img src=x onerror=\"window.bad = 1\"><script>window.bad = 1</script>[x](javascript:window.bad=1)\n\n- item\n\n      x = 1\n      print(x + 1)\n\n> ```\n> print(3)\n> ```\n", "evil");
  const eve = await (await visitor()).open(`ON.md?file=${p.head.ref.split("/").at(-1)}`);
  await eve.waitForSelector("article h1#hi");
  assert.equal(await eve.$eval("article", (a) => a.querySelectorAll("script, [onerror], [href^=javascript]").length), 0);
  assert.equal(await eve.evaluate(() => window.bad), undefined);
  // (code in a list and in a quote)
  assert.deepEqual(await eve.$$eval(".code textarea", (all) => all.map((t) => [t.value, t.readOnly])), [["x = 1\nprint(x + 1)", false], ["print(3)", false]]);
  await eve.click(".code .run");
  await eve.waitForFunction(() => document.querySelector(".code .out").textContent === "2\n");
  // completion, and an error's line
  await eve.fill(".code textarea", "xs = [1]\nys = 'a'.uppe");
  await eve.press(".code textarea", "Tab");
  await eve.waitForFunction(() => /upper/.test(document.querySelector(".code textarea").value));
  await eve.fill(".code textarea", "x = 1\n\ny = nope\n");
  await eve.press(".code textarea", "Control+Enter");
  await eve.waitForFunction(() => /line 3:5: undefined: nope/.test(document.querySelector(".code .out").textContent));
  step("someone's Markdown: no scripts; code run, completed, an error");

  // code that is empty, or ends in a blank line: changed in its place
  const blank = (...codes) => `# Blank\n\n\`\`\`raisin\n${codes[0]}\`\`\`\n\n\`\`\`raisin\n${codes[1]}\`\`\`\n\n- item\n\n  \`\`\`\n${codes[2]}  \`\`\`\n\n> ~~~\n${codes[3]}> ~~~\n`;
  hub.put("bob/raisin", p.head.ref, "ON.md", blank("x = 1\n\n", "", "", ">\n"), "blank");
  const fay = await (await visitor()).open(`ON.md?file=${p.head.ref.split("/").at(-1)}`);
  await fay.waitForSelector("article h1#blank");
  const boxes = () => fay.$$eval(".code textarea", (all) => all.map((t) => [t.value, t.readOnly]));
  assert.deepEqual(await boxes(), [["x = 1\n", false], ["", false], ["", false], ["", false]]);
  for (const [i, code] of ["x = 2\n", "y = 1\nprint(y)", "z = 1", "w = 1"].entries()) await fay.locator(".code textarea").nth(i).fill(code);
  const source = async () => {
    await fay.click("#file-bar >> text=source");
    const text = await fay.inputValue("#viewer-text");
    await fay.click("#file-bar >> text=rendered");
    return text;
  };
  assert.equal(await source(), blank("x = 2\n\n", "y = 1\nprint(y)\n", "  z = 1\n", "> w = 1\n"));
  await fay.locator(".code textarea").nth(1).fill("");
  assert.equal(await source(), blank("x = 2\n\n", "", "  z = 1\n", "> w = 1\n"));
  assert.deepEqual(await boxes(), [["x = 2\n", false], ["", false], ["z = 1", false], ["w = 1", false]]);
  step("empty code, and code that ends in a blank line, changed");
}

for (const t of [testMarkdown, testTests, testRevert, testChange]) if (!process.env.ONLY || t.name.includes(process.env.ONLY)) await t();
await browser.close();
server.close();
hub.stop();
console.log("pages: ok");
