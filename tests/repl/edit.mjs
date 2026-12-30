// Editing an earlier input of a REPL session (edit in
// session/session.ray, what the browser REPL does when an input is clicked
// or .edit N is typed): the input is replaced, the session replayed, and
// the transcript says what each input prints now. An edit that makes the
// session fail is refused, leaving it as it was.
//   node tests/repl/edit.mjs [compiler.wasm]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadModule } from "../../host/wasmhost.mjs";
import { compileBase, compileSession, defaultCompiler } from "../../host/wasmcache.mjs";
import { checker } from "../../host/check.mjs";
import { Session } from "../../host/repl_core.mjs";

const files = new Map();
let shown = "";
const options = {
  session: loadModule(compileSession()),
  compiler: loadModule(process.argv[2] ? readFileSync(process.argv[2]) : defaultCompiler()),
  base: loadModule(compileBase([], process.argv[2] ? readFileSync(process.argv[2]) : null)),
  sessionPath: "session.ray",
  wasmPath: "session.wasm",
  checker, // (a session with reactive variables is always type checked)
  readFile: (p) => files.get(p) ?? readFileSync(p),
  writeFile: (p, data) => files.set(p, data),
  out: (t) => (shown += t),
  err: (t) => (shown += t),
};
const session = new Session(options);
const feed = async (...lines) => {
  for (const l of lines) await session.feed(l);
};
const outs = (t) => t.map((x) => x.out);

await feed("def f(x):", "    return x * 2", "");
await feed("f(3)");
await feed("y = f(10)");
await feed("y");
assert.equal(shown, "6\n20\n");
assert.deepEqual(session.history.map((c) => c.num), [1, 2, 3, 4]);

// change the function: what uses it changes too
let r = await session.edit(1, "def f(x):\n    return x * 3\n");
assert.ok(r.ok, r.error);
assert.deepEqual(r.transcript.map((t) => [t.num, t.src]),
  [[1, "def f(x):\n    return x * 3"], [2, "print(f(3))"], [3, "y = f(10)"], [4, "print(y)"]]);
assert.deepEqual(outs(r.transcript), ["", "9\n", "", "30\n"]);
assert.equal(session.status.printed, "9\n30\n");
assert.equal(session.source(1), "def f(x):\n    return x * 3");

// an expression
r = await session.edit(2, "f(4) + 1");
assert.ok(r.ok, r.error);
assert.deepEqual(outs(r.transcript), ["", "13\n", "", "30\n"]);

// an error in the input edited: refused, nothing changes
r = await session.edit(1, "def f(x):\n    return x +");
assert.ok(!r.ok);
assert.match(r.error, /<input 1>:/);
r = await session.edit(2, "f(1, 2)");
assert.ok(!r.ok);
assert.match(r.error, /<input 2>:1:/);
assert.equal(session.source(1), "def f(x):\n    return x * 3");
assert.equal(session.status.printed, "13\n30\n");

// an edit that an input after it no longer runs with: refused, and the
// error is that input's
r = await session.edit(1, "def g(x):\n    return x");
assert.ok(!r.ok);
assert.match(r.error, /<input 2>:1:7: undefined: f/);
assert.equal(session.history.length, 4);

// with .check defs (as the browser REPL starts), a function edited to
// have a type error in its body is refused with the type checker's
// message, as it would be typed; other inputs run unchecked
session.checking = "defs";
r = await session.edit(1, 'def f(x):\n    return len(x) + "s"');
assert.ok(!r.ok);
assert.match(r.error, /<input 1>:2:19: error: cannot apply \+ to int and str/);
r = await session.edit(2, "f(5) + 1");
assert.ok(r.ok, r.error);
assert.deepEqual(outs(r.transcript), ["", "16\n", "", "30\n"]);
session.checking = false;

// removing an input (it becomes nothing)
r = await session.edit(2, "  # gone\n");
assert.ok(r.ok, r.error);
assert.deepEqual(r.transcript.map((t) => t.num), [1, 3, 4]);
assert.deepEqual(outs(r.transcript), ["", "", "30\n"]);
r = await session.edit(2, "1");
assert.ok(!r.ok);
assert.match(r.error, /no input 2/);

// the session goes on after an edit, with numbers after the last
shown = "";
await feed("y + 1");
assert.equal(shown, "31\n");
assert.deepEqual(session.history.map((c) => c.num), [1, 3, 4, 5]);

// and is restored as it is now
const restored = new Session({ ...options, out: () => {}, err: () => {} });
assert.equal(await restored.restore(JSON.parse(JSON.stringify(session.journal()))), null);
assert.equal(restored.status.printed, session.status.printed);

// reactive variables: an update is an input too, and prints what it
// recomputes; changing a definition changes what the updates print
await feed(".reset");
shown = "";
await feed("take a", "a : 1", "b : a + 10", "a : 5", "b");
assert.equal(shown, "b = 15\n15\n");
r = await session.edit(3, "b : a + 100");
assert.ok(r.ok, r.error);
assert.deepEqual(r.transcript.map((t) => [t.src, t.out]),
  [["take a", ""], ["a : 1", ""], ["b : a + 100", ""], ["a : 5", "b = 105\n"], ["print(b)", "105\n"]]);
r = await session.edit(4, "a : 7");
assert.ok(r.ok, r.error);
assert.deepEqual(outs(r.transcript), ["", "", "", "b = 107\n", "107\n"]);

// an input that was refused, fixed, goes in its place: after the inputs
// typed before it (Session.insert); a number the session has, or hasn't
// given out, gets a new one, at the end
await feed(".reset");
session.checking = "defs";
await feed("n = 2");
shown = "";
await feed("def g(x):", '    return len(x) + "s"', "");
assert.match(shown, /<input 2>:2:19: error: cannot apply \+ to int and str/);
await feed("m = n * 3");
assert.deepEqual(session.history.map((c) => c.num), [1, 3]);
r = await session.insert(2, 'def g(x):\n    return len(x) + 1\n');
assert.ok(r.ok, r.error);
assert.equal(r.num, 2);
assert.deepEqual(r.transcript.map((t) => t.num), [1, 2, 3]);
assert.deepEqual(outs(r.transcript), ["", "", ""]);
r = await session.insert(2, 'def g(x):\n    return len(x) + "s"');
assert.ok(!r.ok);
assert.match(r.error, /cannot apply \+ to int and str/);
assert.deepEqual(session.history.map((c) => c.num), [1, 2, 3]);
r = await session.insert(2, "print(g([1]) + m)");
assert.ok(r.ok, r.error);
assert.ok(r.num > 3);
assert.deepEqual(outs(r.transcript), ["", "", "", "8\n"]);
r = await session.insert(1, "  # nothing");
assert.ok(!r.ok);
session.checking = false;

// with a reactive variable, `_` may hold a None, but not an error's
await feed(".reset");
await feed("xs = []");
await feed("n : 1");
await feed("xs.append(3)");
shown = "";
await feed("xs");
assert.equal(shown, "[3]\n");
const at = session.history.length;
await feed('{}.get("a") ?? None');
assert.equal(session.history.length, at + 1);
shown = "";
await feed('{}["a"]');
assert.match(shown, /key "a" not in dict/);
assert.equal(session.history.length, at + 1);
r = await session.edit(session.history[at].num, '{}["a"]');
assert.ok(!r.ok);
assert.match(r.error, /key "a" not in dict/);

// an unfinished input is in the way
await feed("def h():");
r = await session.edit(1, "a : 2");
assert.ok(!r.ok);
await feed("    return 1", "");

console.log("ok");
