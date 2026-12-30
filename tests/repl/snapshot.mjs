// .snapshot in a REPL session (snapshot in session/session.ray):
// the updates at the end of the session are replaced by the state they
// leave. The session must then be the same in every way that counts:
// the state of its program (its reactive values, as the program dumps
// them), what later inputs print, what a replay prints (Session.status.printed),
// and after a restore from its journal (the browser's reload) as well.
// Three sessions are compared, as three ways of getting to the same
// state: the inputs typed with no snapshot, the same restored from its
// journal (a replay of all the updates), and the inputs typed with
// .snapshot here and there, restored from its journal (the snapshots,
// then the updates after them).
//   node tests/repl/snapshot.mjs [compiler.wasm]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadModule } from "../../host/wasmhost.mjs";
import { compileBase, compileSession, defaultCompiler } from "../../host/wasmcache.mjs";
import { checker } from "../../host/check.mjs";
import { Session } from "../../host/repl_core.mjs";

const compiler = loadModule(process.argv[2] ? readFileSync(process.argv[2]) : defaultCompiler());

function newSession() {
  const files = new Map();
  const s = new Session({
  session: loadModule(compileSession()),
    compiler,
    base: loadModule(compileBase([], process.argv[2] ? readFileSync(process.argv[2]) : null)),
    sessionPath: "snapshot_session.ray",
    wasmPath: "snapshot_session.wasm",
    dialectFlags: [],
    checker, // (a session with reactive variables is always type checked)
    readFile: (p) => files.get(p) ?? readFileSync(p),
    writeFile: (p, data) => files.set(p, data),
    out: (t) => (s.shown += t),
    err: (t) => (s.shown += t),
  });
  s.shown = "";
  return s;
}

// The state of a session's program: its dump (compiler/ext/reactive.ray,
// "snapshots"), from a replay of the session.
function state(s) {
  const again = newSession();
  assert.equal(again.restore(JSON.parse(JSON.stringify(s.journal()))), null);
  return again.state();
}

// what each input prints (as typed in a terminal)
function feed(s, lines) {
  const shown = [];
  for (const l of lines) {
    s.shown = "";
    s.feed(l);
    shown.push(s.shown);
  }
  return shown;
}

const INPUTS = [
  "take a",
  "a : 1",
  "b : a + 10",
  "a : 2",
  "a : 3",
  ".snapshot",
  ".snapshot", // nothing new
  "a : 4",
  "c : b * 2", // code: the updates before it stay
  "a : 5",
  // relations
  "take a request",
  "an order:",
  "    id request_id: request.id",
  "    product: request.name",
  "    size: request.qty",
  "",
  "request : struct(id = 1, name = \"foo\", qty = 2)",
  ".snapshot",
  "request : struct(id = 2, name = \"bar\", qty = 3)",
  "request : struct(id = 1, name = \"foo\", qty = 4)",
  ".snapshot",
  "request : struct(id = 3, name = \"baz\", qty = 5)",
  // a None with a provenance
  "take r",
  "r : 1",
  "inv : {1: 10, 2: 5, 5: 2}[r] ?? None",
  "r : 0",
  "r : 2",
  "r : 0",
  ".snapshot",
  "provenance(inv)",
  "take q",
  "q : 1",
  "q : 2",
  ".snapshot",
  "order",
  "b",
];
const PROBE = ["a", "b", "c", "order", "request", "provenance(inv)", "a : 6", "r : 5", "provenance(inv)", "r : 0", "b", "request : struct(id = 4, name = \"qux\", qty = 1)", "order"];

// 1: typed, no snapshots
const plain = newSession();
const plainShown = feed(plain, INPUTS.filter((l) => l !== ".snapshot"));
// 2: the same, restored from its journal (all its updates replayed)
const replayed = newSession();
assert.equal(replayed.restore(JSON.parse(JSON.stringify(plain.journal()))), null);
// 3: typed with snapshots, then restored from its journal
const snap = newSession();
const snapShown = feed(snap, INPUTS);
assert.deepEqual(snapShown.filter((_, i) => INPUTS[i] !== ".snapshot"), plainShown, "what inputs print");
// (the first line of each: the state follows, as checked below)
assert.deepEqual(snapShown.filter((_, i) => INPUTS[i] === ".snapshot").map((t) => t.split("\n")[0].replace(/:$/, "") + "\n"), [
  "snapshot: 2 updates replaced by the state after them\n",
  "nothing to snapshot: no updates since the last input of code or snapshot\n",
  "snapshot: 1 update replaced by the state after it\n",
  "snapshot: 3 updates replaced by the state after them\n",
  "snapshot: 3 updates replaced by the state after them\n",
  "snapshot: 1 update replaced by the state after it\n",
]);
// the state it leaves, printed
assert.equal(snapShown.filter((_, i) => INPUTS[i] === ".snapshot")[2], [
  "snapshot: 1 update replaced by the state after it:",
  '  request = [struct(id = 1, name = "foo", qty = 2)]',
  "  a = 5", "  b = 15", "  c = 30",
  '  order = [struct(id = 1, product = "foo", request_id = 1, size = 2)]',
  "",
].join("\n"));
assert.deepEqual(snap.history.map((c) => (c.snapshot ? `snapshot ${c.lines}` : c.update ? "update" : "code")),
  ["code", "code", "code", "snapshot 2", "update", "code", "update", "code", "code", "snapshot 3", "update",
    "code", "code", "code", "snapshot 3", "code", "code", "code", "snapshot 1", "code", "code"]);
// what a replay prints: without what the updates replaced printed
const restored = newSession();
assert.equal(restored.restore(JSON.parse(JSON.stringify(snap.journal()))), null);
assert.equal(restored.status.printed, snap.status.printed);

// the same state, and the same from here on
const want = state(plain);
for (const [name, s] of [["replayed", replayed], ["snapshot", snap], ["restored", restored]]) {
  assert.equal(state(s), want, `${name}'s state`);
}
const probe = feed(plain, PROBE);
for (const [name, s] of [["replayed", replayed], ["snapshot", snap], ["restored", restored]]) {
  assert.deepEqual(feed(s, PROBE), probe, `${name}: what the probe prints`);
  assert.equal(state(s), state(plain), `${name}'s state after the probe`);
}

// an input before a snapshot can't be edited; one after it can
const r = snap.edit(1, "a : 7");
assert.ok(!r.ok);
assert.match(r.error, /before one, which holds the state it left/);
const last = snap.history.findLast((c) => !c.update && !c.snapshot);
assert.ok((snap.edit(last.num, "b + 1")).ok);
// .history shows a snapshot as such
snap.shown = "";
snap.command(".history");
assert.match(snap.shown, /^# <input 5> snapshot: the state after 2 updates \(\.snapshot\)$/m);
console.log("repl snapshot: ok");
