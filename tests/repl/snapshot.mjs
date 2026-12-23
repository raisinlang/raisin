// .snapshot in a REPL session (Session.snapshot in host/repl_core.mjs):
// the updates at the end of the session are replaced by the state they
// leave. The session must then be the same in every way that counts:
// the state of its program (its reactive values, as the program dumps
// them), what later inputs print, what a replay prints (Session.printed),
// and after a restore from its journal (the browser's reload) as well.
// Three sessions are compared, as three ways of getting to the same
// state: the inputs typed with no snapshot, the same restored from its
// journal (a replay of all the updates), and the inputs typed with
// .snapshot here and there, restored from its journal (the snapshots,
// then the updates after them). Each runs both ways: with a live program
// and snapshots taken in a worker thread (as host/repl.mjs does), and
// without (as the browser REPL does: each update replays the session).
//   node tests/repl/snapshot.mjs [compiler.wasm]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MessageChannel, Worker } from "node:worker_threads";
import { loadModule } from "../../host/wasmhost.mjs";
import { defaultCompiler } from "../../host/wasmcache.mjs";
import { checker } from "../../host/check.mjs";
import { runApart, Session } from "../../host/repl_core.mjs";

const compiler = loadModule(process.argv[2] ? readFileSync(process.argv[2]) : defaultCompiler());

// host/repl.mjs's startProgram and runDetached
function startProgram(bytes, queue) {
  const { port1, port2 } = new MessageChannel();
  const sab = new SharedArrayBuffer(4);
  const worker = new Worker(new URL("../../host/repl_worker.mjs", import.meta.url), {
    workerData: { bytes, queue, flag: sab, port: port2 },
    transferList: [port2],
    resourceLimits: { stackSizeMb: 256 },
  });
  let out = [], err = "", settle = null;
  const next = () => new Promise((resolve) => {
    settle = (r) => {
      const res = { ...r, stdout: Buffer.concat(out).toString(), err };
      out = [];
      err = "";
      resolve(res);
    };
  });
  worker.on("message", (m) => {
    if (m.out) out.push(Buffer.from(m.out));
    else if (m.err !== undefined) err += m.err;
    else settle(m.idle ? { idle: true } : { status: m.status });
  });
  const flag = new Int32Array(sab);
  return {
    pending: next(),
    send(line) {
      const p = next();
      port1.postMessage(line);
      Atomics.store(flag, 0, 1);
      Atomics.notify(flag, 0);
      return p;
    },
    terminate: () => worker.terminate(),
  };
}
const runDetached = (bytes, queue) => new Promise((resolve) => {
  const worker = new Worker(new URL("../../host/repl_apart.mjs", import.meta.url), { workerData: { bytes, queue }, resourceLimits: { stackSizeMb: 256 } });
  worker.on("message", resolve);
  worker.on("error", (e) => resolve({ status: 3, stdout: "", err: `${e.stack || e}\n` }));
});

function newSession(live) {
  const files = new Map();
  const s = new Session({
    compiler,
    sessionPath: "snapshot_session.ray",
    wasmPath: "snapshot_session.wasm",
    dialectFlags: [],
    checker, // (a session with reactive variables is always type checked)
    readFile: (p) => files.get(p) ?? readFileSync(p),
    writeFile: (p, data) => files.set(p, data),
    out: (t) => (s.shown += t),
    err: (t) => (s.shown += t),
    ...(live ? { startProgram, runDetached } : {}),
  });
  s.shown = "";
  return s;
}

// The state of a session's program: its dump (compiler/ext/reactive.ray,
// "snapshots"), from a replay of the session.
function state(s) {
  const queue = [];
  let lines = 0;
  for (const c of s.history) {
    if (c.update) queue.push({ src: c.src, after: lines });
    else if (c.snapshot) queue.push({ src: "\0restore " + c.snapshot, after: lines });
    else lines += c.code.split("\n").length;
  }
  queue.push({ src: "\0dump", after: Infinity });
  const r = runApart(s.compile(s.history).bytes, queue, (p) => readFileSync(p));
  assert.equal(r.status, 0, r.err);
  return r.stdout.slice(r.stdout.lastIndexOf("\0snapshot "));
}

// what each input prints (as typed in a terminal)
async function feed(s, lines) {
  const shown = [];
  for (const l of lines) {
    s.shown = "";
    if (l === ".snapshot") await s.snapshot(); // (else the next input could come first)
    else await s.feed(l);
    shown.push(s.shown);
  }
  return shown;
}

const INPUTS = [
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
  "r : 1",
  "inv : {1: 10, 2: 5, 5: 2}[r] ?? None",
  "r : 0",
  "r : 2",
  "r : 0",
  ".snapshot",
  "provenance(inv)",
  "q : 1",
  "q : 2",
  ".snapshot",
  "order",
  "b",
];
const PROBE = ["a", "b", "c", "order", "request", "provenance(inv)", "a : 6", "r : 5", "provenance(inv)", "r : 0", "b", "request : struct(id = 4, name = \"qux\", qty = 1)", "order"];

for (const live of [true, false]) {
  const mode = live ? "live" : "replayed";
  // 1: typed, no snapshots
  const plain = newSession(live);
  const plainShown = await feed(plain, INPUTS.filter((l) => l !== ".snapshot"));
  // 2: the same, restored from its journal (all its updates replayed)
  const replayed = newSession(live);
  assert.equal(await replayed.restore(JSON.parse(JSON.stringify(plain.journal()))), null, mode);
  // 3: typed with snapshots, then restored from its journal
  const snap = newSession(live);
  const snapShown = await feed(snap, INPUTS);
  assert.deepEqual(snapShown.filter((_, i) => INPUTS[i] !== ".snapshot"), plainShown, `${mode}: what inputs print`);
  // (the first line of each: the state follows, as checked below)
  assert.deepEqual(snapShown.filter((_, i) => INPUTS[i] === ".snapshot").map((t) => t.split("\n")[0].replace(/:$/, "") + "\n"), [
    "snapshot: 2 updates replaced by the state after them\n",
    "nothing to snapshot: no updates since the last input of code or snapshot\n",
    "snapshot: 1 update replaced by the state after it\n",
    "snapshot: 3 updates replaced by the state after them\n",
    "snapshot: 3 updates replaced by the state after them\n",
    "snapshot: 1 update replaced by the state after it\n",
  ], mode);
  // the state it leaves, printed
  assert.equal(snapShown.filter((_, i) => INPUTS[i] === ".snapshot")[2], [
    "snapshot: 1 update replaced by the state after it:",
    '  request = [struct(id = 1, name = "foo", qty = 2)]',
    "  a = 5", "  b = 15", "  c = 30",
    '  order = [struct(id = 1, product = "foo", request_id = 1, size = 2)]',
    "",
  ].join("\n"), mode);
  assert.deepEqual(snap.history.map((c) => (c.snapshot ? `snapshot ${c.lines}` : c.update ? "update" : "code")),
    ["code", "code", "snapshot 2", "update", "code", "update", "code", "snapshot 3", "update",
      "code", "code", "snapshot 3", "code", "code", "snapshot 1", "code", "code"], mode);
  // what a replay prints: without what the updates replaced printed
  const replay = await snap.run(snap.history);
  replay.prog?.terminate();
  assert.ok(replay.ok, replay.error);
  assert.equal(snap.printed, replay.stdout, `${mode}: printed`);
  const restored = newSession(live);
  assert.equal(await restored.restore(JSON.parse(JSON.stringify(snap.journal()))), null, mode);
  assert.equal(restored.printed, snap.printed, mode);

  // the same state, and the same from here on
  const want = state(plain);
  for (const [name, s] of [["replayed", replayed], ["snapshot", snap], ["restored", restored]]) {
    assert.equal(state(s), want, `${mode}: ${name}'s state`);
  }
  const probe = await feed(plain, PROBE);
  for (const [name, s] of [["replayed", replayed], ["snapshot", snap], ["restored", restored]]) {
    assert.deepEqual(await feed(s, PROBE), probe, `${mode}: ${name}: what the probe prints`);
    assert.equal(state(s), state(plain), `${mode}: ${name}'s state after the probe`);
  }

  // an input before a snapshot can't be edited; one after it can
  const r = await snap.edit(1, "a : 7");
  assert.ok(!r.ok);
  assert.match(r.error, /before one, which holds the state it left/);
  const last = snap.history.findLast((c) => !c.update && !c.snapshot);
  assert.ok((await snap.edit(last.num, "b + 1")).ok);
  // .history shows a snapshot as such
  snap.shown = "";
  snap.command(".history");
  assert.match(snap.shown, /^# <input 4> snapshot: the state after 2 updates \(\.snapshot\)$/m);
  for (const s of [plain, replayed, snap, restored]) s.dropLive();

  // what is typed while a snapshot is taken runs meanwhile, and the
  // snapshot then takes the place of the updates before it
  const busy = newSession(live), calm = newSession(live);
  const lines = ["a : 1", "b : a + 10", "a : 2", "a : 3"];
  await feed(busy, lines);
  await busy.feed(".snapshot");
  if (live) assert.ok(busy.history.filter((c) => c.update).length === 2, "the snapshot is taken in the background");
  await busy.feed("a : 4");
  await busy.feed("c : b * 2");
  await busy.feed("a : 5");
  await busy.snapshots;
  await feed(calm, [...lines, "a : 4", "c : b * 2", "a : 5"]);
  assert.deepEqual(busy.history.map((c) => (c.snapshot ? `snapshot ${c.lines}` : c.update ? "update" : "code")),
    ["code", "code", "snapshot 2", "update", "code", "update"], mode);
  const again = await busy.run(busy.history);
  again.prog?.terminate();
  assert.equal(busy.printed, again.stdout, `${mode}: printed, with input meanwhile`);
  assert.equal(state(busy), state(calm), `${mode}: state, with input meanwhile`);
  busy.dropLive();
  calm.dropLive();
  console.log(`repl snapshot (${mode}): ok`);
}
