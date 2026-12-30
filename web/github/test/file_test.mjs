// The session as a file and back (web/github/file.js, Session.start), with
// the real compiler. node web/github/test/file_test.mjs [compiler.wasm]
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { Session } from "../../../host/repl_core.mjs";
import { compileBase, compileSession, compileStar, defaultCompiler, TOOL_FLAGS } from "../../../tools/wasmcache.mjs";
import { loadModule } from "../../../host/wasmhost.mjs";
import { joinFile, nameOfUrl, newName, splitFile, urlOfName, urlOfPage, pathOfPage } from "../file.js";

const compiler = loadModule(process.argv[2] ? readFileSync(process.argv[2]) : defaultCompiler());
const base = loadModule(compileBase([], process.argv[2] ? readFileSync(process.argv[2]) : null));
const sessionModule = loadModule(compileSession());
const checker = loadModule(compileStar(new URL("../../../typecheck/main.ray", import.meta.url).pathname, TOOL_FLAGS, process.argv[2] ? readFileSync(process.argv[2]) : null));
function session(dialectFlags = []) {
  const files = new Map();
  let printed = "";
  const s = new Session({
    session: sessionModule, compiler, base, dialectFlags, checking: true, checker: () => checker, sessionPath: "session.ray", wasmPath: "session.wasm",
    readFile: (p) => files.get(p) ?? readFileSync(p),
    writeFile: (p, data) => files.set(p, data.slice()),
    out: (t) => (printed += t), err: (t) => (printed += t),
  });
  return { s, printed: () => printed };
}
const type = async (s, text) => { for (const l of text.split("\n")) await s.feed(l); };

// ---- splitting keeps all of a file's text (but blanks at the ends of statements)
const root = new URL("../../../", import.meta.url).pathname;
const some = ["examples", "compiler", "lib", "serve", "tests/runtime", "tests/extensions"].flatMap((d) => readdirSync(root + d).filter((f) => f.endsWith(".ray")).map((f) => `${root}${d}/${f}`));
assert.ok(some.length > 50);
for (const f of some) {
  const text = readFileSync(f, "utf8");
  const { inputs, gaps } = splitFile(text);
  const history = inputs.map((c, i) => ({ ...c, num: i + 1 }));
  const tidy = (t) => t.replace(/[ \t]+\n/g, "\n").trimEnd();
  assert.equal(tidy(joinFile(history, new Map(gaps.map((g, i) => [i + 1, g])))), tidy(text), f);
}

// ---- what is an input
const program = `# about

"""a doc
x = 1  # not a statement
"""
# above f
def f(x):
    # in f
    if x:
        return 1

# still between
    return 2


y = [
1,
]
if y:
    pass
else:
    pass
# before the update
#>>> qty: 5

#>>> order:
#...   n: 1
#...
#...   m: 2
z = 1 + \\
2
# the end
`;
{
  const { inputs, gaps } = splitFile(program);
  assert.deepEqual(inputs.map((c) => [c.src.split("\n")[0], c.update ?? false]), [
    ["# about", false], ["# above f", false], ["y = [", false], ["if y:", false], ["# before the update", false],
    ["qty: 5", true], ["order:", true], ["z = 1 + \\", false], ["# the end", false]]);
  assert.equal(inputs[6].src, "order:\n  n: 1\n\n  m: 2");
  assert.equal(joinFile(inputs.map((c, i) => ({ ...c, num: i + 1 })), new Map(gaps.map((g, i) => [i + 1, g]))).replace("#... \n", "#...\n"), program);
}

// ---- a session typed, saved and started again is the same session
{
  const { s, printed } = session();
  await type(s, `xs = [1]
xs.append(2)
xs.append(3)
xs
def total(p, q):
    return p * q

take price: 10
take qty: 3
total_: total(price, qty)
print(total_)
qty: 5
price: 7
print(xs, total_)`);
  assert.equal(s.history.length, 12, printed());
  const text = joinFile(s.history);
  assert.equal(text, `xs = [1]
_1 = xs.append(2) ?? 0
_2 = xs.append(3) ?? 0
print(xs)

def total(p, q):
    return p * q

take price: 10
take qty: 3
total_: total(price, qty)
print(total_)
#>>> qty: 5
#>>> price: 7
print(xs, total_)
`);
  const again = session().s;
  const r = await again.start(splitFile(text).inputs);
  assert.ok(r.ok, r.error);
  assert.match(r.transcript.at(-1).out, /^\[1, 2, 3\] 35\n$/);
  assert.equal(joinFile(again.history), text);
  // and goes on as one
  await type(again, "qty: 6\ntotal_");
  assert.match(joinFile(again.history), /#>>> qty: 6\nprint\(total_\)\n$/);
  assert.match(again.status.printed, /42\n$/);
  // an edit in the middle keeps the rest
  assert.ok((await again.edit(5, "def total(p, q):\n    return p * q + 1")).ok);
  assert.equal(joinFile(again.history).split("\n").filter((l) => l.includes("+ 1")).length, 1);
}

// ---- the _N of a change to a collection is one the file doesn't have
{
  const { s } = session();
  assert.ok((await s.start(splitFile("xs = [1]\n_7 = xs.append(2) ?? 0\n").inputs)).ok);
  await type(s, "xs.append(3) # three\nxs");
  const text = joinFile(s.history);
  assert.match(text, /\n_8 = \(xs\.append\(3\) # three\n\) \?\? 0\n/);
  const r = await session().s.start(splitFile(text).inputs);
  assert.equal(r.transcript.at(-1).out, "[1, 2, 3]\n");
}

// ---- a snapshot
{
  const { s } = session();
  await type(s, "take n\nn: 1\nm: n + 1\nn: 2\nn: 3");
  await s.snapshot();
  const text = joinFile(s.history);
  assert.match(text, /^#>>> \.snapshot \{/m);
  const again = session().s;
  assert.ok((await again.start(splitFile(text).inputs)).ok);
  await type(again, "print(m)");
  assert.match(again.status.printed, /4\n$/);
}

// ---- a file that doesn't run leaves the session empty
{
  const { s } = session();
  const r = await s.start(splitFile("x = 1\ny = nope\n").inputs);
  assert.equal(r.ok, false);
  assert.match(r.error, /<input 2>.*nope/);
  assert.equal(s.history.length, 0);
  assert.equal((await s.start([{ src: "not one", update: true }])).ok, false);
  assert.deepEqual(await s.start([]), { ok: true, transcript: [] });
}

// ---- which file
const name = newName();
assert.match(name, /^[a-z2-9]{10}$/);
assert.notEqual(newName(), name);
assert.equal(nameOfUrl(urlOfName("https://h/p/?z=1#q", name)), name);
assert.equal(urlOfName("https://h/p/?z=1#q", null), "https://h/p/");
assert.equal(nameOfUrl("https://h/p/"), null);
assert.equal(nameOfUrl("https://h/p/?file=../x"), null);
// ... and whose page
const top = "https://h/raisin/";
for (const [path, url] of [["README.md", "README.md"], ["tests/a b#.ray", "tests/a%20b%23.ray"], ["host/changes.mjs", "404.html?path=host%2Fchanges.mjs"], ["", ""]]) {
  if (path) assert.equal(urlOfPage(top, path), top + url);
  assert.equal(pathOfPage(top, urlOfPage(top, path, name, "L3")), path);
  assert.equal(nameOfUrl(urlOfPage(top, path, name, "L3")), name);
}
assert.equal(pathOfPage(top, `${top}404.html?path=ON.md`), "ON.md");
// a pull request's files: ?pull=N, the name pull-N
assert.equal(nameOfUrl("https://h/p/?pull=236"), "pull-236");
assert.equal(nameOfUrl("https://h/p/?pull=0"), null);
assert.equal(nameOfUrl("https://h/p/?pull=2x&file=abc"), null);
assert.equal(urlOfPage(top, "NOTES.md", "pull-236", "x"), `${top}NOTES.md?pull=236#x`);
assert.equal(urlOfPage(top, "host/changes.mjs", "pull-7"), `${top}404.html?pull=7&path=host%2Fchanges.mjs`);
assert.equal(urlOfName("https://h/p/?pull=7", "pull-7"), "https://h/p/?pull=7");
assert.equal(pathOfPage(top, `${top}tests/`), "tests");
console.log("github files: ok");
