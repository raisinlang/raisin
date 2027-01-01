// The shapes that a web REPL's session gives to draw (session/drawing.ray), and their
// type check (typecheck/gives.ray, _check_shape). web/github/test/browser_test.mjs has
// them drawn.
//   node tests/repl/drawing.mjs [compiler.wasm, or a site's directory]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Session } from "../../host/repl_core.mjs";
import { programs } from "./programs.mjs";

const modules = programs(process.argv[2]);
let said = "";
function start(web = true, dialectFlags = []) {
  const files = new Map();
  return new Session({
    ...modules, checking: true, web, dialectFlags, sessionPath: "session.ray", wasmPath: "session.wasm",
    readFile: (p) => files.get(p) ?? readFileSync(p), writeFile: (p, data) => files.set(p, data),
    out: (t) => (said += t), err: (t) => (said += t),
  });
}
const type = (s, text) => {
  said = "";
  for (const l of text.split("\n")) s.feed(l);
  return said;
};
const svg = (...shapes) => `<svg xmlns="http://www.w3.org/2000/svg">${shapes.join("")}</svg>`;
const CIRCLE = 'give a circle:\n    r: 45\n    cx: 50\n    cy: 50\n    fill: "red"\n';
const RED = '<circle cx="50" cy="50" r="45" fill="red"/>';

const s = start();
assert.equal(s.drawing(), "");
assert.equal(type(s, CIRCLE), "");
assert.equal(s.drawing(), svg(RED));
assert.match(type(s, "dir()"), /^\["circle", "circle_error"\]/);

// a lone one is there at once, and changes; a relation has a shape for each member
type(s, "take size: 3\ngive rect:\n    width: size * 2\n    height: 3\n    stroke_width: 1.5\n");
assert.equal(s.drawing(), svg(RED, '<rect width="6" height="3" stroke-width="1.5"/>'));
type(s, "size: 4");
assert.equal(s.drawing(), svg(RED, '<rect width="8" height="3" stroke-width="1.5"/>'));
type(s, 'take a spot\ngive an ellipse:\n    id spot_id: spot.id\n    rx: spot.r\n    ry: 2\n    fill: spot.color\n');
type(s, 'spot: struct(id = 1, r = 5, color = "blue")');
type(s, 'spot: struct(id = 2, r = 6, color = "\\"<&")');
type(s, 'spot: struct(id = 1, r = 7, color = "blue")');
assert.match(s.drawing(), /<rect [^>]*\/><ellipse rx="6" ry="2" fill="&quot;&lt;&amp;"\/><ellipse rx="7" ry="2" fill="blue"\/><\/svg>$/);

// saved and opened again, edited, as a file, and after .reset
const again = start();
assert.equal(again.restore(JSON.parse(JSON.stringify(s.journal()))), null);
assert.equal(again.drawing(), s.drawing());
assert.equal(again.edit(1, CIRCLE.replace("red", "green").trimEnd()).ok, true);
assert.equal(again.drawing(), s.drawing().replace('"red"', '"green"'));
const file = start();
assert.equal(file.start([{ src: CIRCLE }]).ok, true);
assert.equal(file.drawing(), svg(RED));
const wrong = start().start([{ src: CIRCLE.replace("fill", "fil") }]);
assert.equal(wrong.ok, false);
assert.match(wrong.error, /<input 1>:5:5: error: circle\.fil isn't drawn/);
type(s, ".reset");
assert.equal(s.drawing(), "");

// several of one kind: `for` over a list of constants
const LIST = 'give a circle for x, color in [\n    (20, "red"),  # (one)\n    (60, "blue"),\n]:\n    cx: x + 1  # its place\n    r: max(5, x // 4)\n    cy: r * 2\n    fill: color\n';
const DOTS = svg('<circle cx="21" cy="10" r="5" fill="red"/>', '<circle cx="61" cy="30" r="15" fill="blue"/>');
const many = start();
assert.equal(type(many, LIST), "");
assert.equal(many.drawing(), DOTS);
assert.match(type(many, "circle"), /^\[struct\(cx = 21, .*struct\(cx = 61, .*\]\n$/);
type(many, "ws = [1, 2, 3]\nhigh = 7\ngive a rect for i, w in enumerate(ws) if w != 2:\n    x: i * 10\n    width: w\n    height: high\n    rx: height\n");
assert.equal(many.drawing(), DOTS.replace("</svg>", '<rect x="0" width="1" height="7" rx="7"/><rect x="20" width="3" height="7" rx="7"/></svg>'));
assert.match(type(many, "1 // 0\n"), /<input 6>:1:/); // (places after it are right)
const manyAgain = start();
assert.equal(manyAgain.restore(JSON.parse(JSON.stringify(many.journal()))), null);
assert.equal(manyAgain.drawing(), many.drawing());
assert.equal(manyAgain.edit(1, LIST.replace("60", "80").trimEnd()).ok, true);
assert.match(manyAgain.drawing(), /cx="81" cy="40" r="20"/);
const manyFile = start();
assert.equal(manyFile.start([{ src: LIST }]).ok, true);
assert.equal(manyFile.drawing(), DOTS);
// (a field's name means the global, if there is one, as in any block)
const C = "give a circle:\n    cx: 1\n    r: cx + 1\n    cy: r * 2";
for (const shape of [C, C.replace(":", " for x in [1]:")]) {
  const s = start();
  assert.equal(s.start([{ src: "r = 7" }, { src: shape }]).ok, true);
  assert.equal(s.drawing(), svg('<circle cx="1" cy="14" r="2"/>'));
}
// (and the variable of the `for`)
const own = start();
assert.equal(own.start([{ src: "give a circle for i, (r, w) in enumerate([(5, 1), (9, 1)]):\n    r: r + i\n    cy: r * 2" }]).ok, true);
assert.equal(own.drawing(), svg('<circle cy="10" r="5"/>', '<circle cy="18" r="10"/>'));
// (a reactive variable named as a field is isn't read by it)
const named = start();
type(named, "r: 3\n" );
type(named, "give a circle for x in [1]:\n    cx: x\n    r: 45\n");
type(named, "give a rect:\n    width: 1\n    height: 2\n");
assert.equal(named.drawing(), svg('<circle cx="1" r="45"/>', '<rect width="1" height="2"/>'));
// (and of events, as ever)
const events = start();
type(events, "take a spot\ngive a circle for x in spot.xs:\n    cx: x\n    r: 1\n");
type(events, "spot: struct(id = 1, xs = [3, 4])");
assert.equal(events.drawing(), svg('<circle cx="3" r="1"/>', '<circle cx="4" r="1"/>'));

// the pointer: clicks and moves are events, kept as inputs
const SPOTS = "give a circle:\n    cx: click.x\n    cy: click.y\n    r: 9\n";
const pointer = start();
type(pointer, "take a click\n");
assert.deepEqual(pointer.events(), []); // (nothing is drawn)
type(pointer, SPOTS);
assert.deepEqual([pointer.events(), pointer.drawing()], [["click"], ""]);
assert.equal(pointer.point("move", 1, 1), false);
type(pointer, "take move : struct(x = 0, y = 0)\ngive rect:\n    x: move.x\n    width: 4\n    height: 4\n");
assert.deepEqual(pointer.events(), ["click", "move"]);
said = "";
assert.equal(pointer.point("click", 20, 30), true);
assert.match(said, /^circle = struct\(cx = 20, cy = 30, /);
said = "";
for (const x of [5, 6, 7]) assert.equal(pointer.point("move", x, 1), true);
assert.equal(pointer.point("click", 40, 30), true);
assert.match(said, /^circle = .*\n$/); // (nothing of the moves)
const CLICKED = svg('<rect x="7" width="4" height="4"/>', '<circle cx="20" cy="30" r="9"/>', '<circle cx="40" cy="30" r="9"/>');
const sorted = (s) => s.replace(/<rect.*?>/, "") + s.match(/<rect.*?>/);
assert.equal(sorted(pointer.drawing()), sorted(CLICKED));
assert.equal(type(pointer, "n = 1\n"), ""); // (replayed: nothing is printed again)
assert.equal(sorted(pointer.drawing()), sorted(CLICKED));
const pointerAgain = start();
assert.equal(pointerAgain.restore(JSON.parse(JSON.stringify(pointer.journal()))), null);
assert.equal(pointerAgain.drawing(), pointer.drawing());

// what doesn't check
const refused = (text, message) => {
  const s = start();
  assert.match(type(s, text), message);
  assert.equal(s.drawing(), "");
};
refused(CIRCLE.replace("fill", "fil"), /<input 1>:5:5: error: circle\.fil isn't drawn: a circle has no such field \(did you mean 'fill'\?\)/);
refused(CIRCLE.replace("45", '"45"'), /circle\.r is str, and a circle's is a number/);
refused(CIRCLE.replace('"red"', "3"), /circle\.fill is int, and a circle's is a str/);
refused(LIST.replace("fill", "fil"), /<input 1>:8:5: error: circle\.fil isn't drawn/);
refused("give a circle:\n    cx: 3\n", /circle leaves out r, without which a circle isn't seen/);
refused("take a click\n" + SPOTS.replace("click.x", "click.xx"), /<input 2>:2:14: error: struct has no field 'xx'; it has 'id', 'x', 'y'/);
// a second one is only for --globalreassign, and is checked by itself
const twice = start();
type(twice, CIRCLE);
assert.match(type(twice, CIRCLE), /<input 2>:1:\d+: .*circle/);
assert.match(type(twice, CIRCLE.replace("fill", "fil")), /<input 3>:5:5: error: circle\.fil isn't drawn/);
assert.equal(twice.drawing(), svg(RED));
const free = start(true, ["--globalreassign"]);
type(free, CIRCLE);
assert.match(type(free, CIRCLE.replace("fill", "fil")), /<input 2>:5:5: error: circle\.fil isn't drawn/);
assert.equal(type(free, 'give a circle:\n    r: 9\n'), "");
assert.equal(free.drawing(), svg('<circle r="9"/>'));
// (a name's other uses)
const other = start();
assert.equal(type(other, 'give path : "a/b"'), "");
assert.equal(other.drawing(), "");
// charts, as Vega-Lite's specifications (session/chart.ray)
const SALES = 'sales = [struct(k = "a", v = 3), struct(k = "b", v = 4.5)]\n';
const CHART = 'give a chart:\n    data: sales\n    mark: "bar"\n    x: "k"\n    y: "sum(v)"\n    color:\n        field: "v:O"\n        bin: True\n    title: "Sales"\n';
const chart = start();
assert.equal(type(chart, SALES) + type(chart, CHART), "");
assert.deepEqual(chart.drawn(), { svg: "", charts: [{
  data: { values: [{ k: "a", v: 3 }, { k: "b", v: 4.5 }] }, mark: { type: "bar", tooltip: true }, title: "Sales", height: 200,
  encoding: { x: { field: "k", type: "nominal" }, y: { aggregate: "sum", field: "v", type: "quantitative" }, color: { field: "v", type: "ordinal", bin: true } },
}] });
type(chart, "take a click\n");
assert.deepEqual(chart.events(), []); // (the pointer is on a drawing only)
const uncharted = (was, is, message) => {
  const s = start();
  assert.match(type(s, SALES + CHART.replace(was, is)), message);
  assert.deepEqual(s.drawn().charts, []);
};
uncharted("title", "titel", /<input 2>:9:5: error: chart\.titel isn't drawn: .*'title'/);
uncharted('"bar"', '"barr"', /:3:5: error: chart\.mark: there is no mark 'barr' \(did you mean 'bar'\?\)/);
uncharted('"k"', '"kk"', /:4:5: error: chart\.x: the data has no field 'kk'.*; it has 'k', 'v'/);
uncharted("sum", "summ", /:5:5: error: chart\.y: there is no aggregate 'summ'/);
uncharted("v:O", "v:Z", /:7:9: error: chart\.color\.field: there is no type 'Z'/);
uncharted("bin", "binn", /:8:9: error: chart\.color\.binn isn't read: .*'bin'/);
uncharted("data: sales", "data: 3", /:2:5: error: chart\.data is int, and a chart's is a list of structs/);
// those of CHARTS.md
for (const [, code] of readFileSync(new URL("../../CHARTS.md", import.meta.url), "utf8").matchAll(/```raisin\n([^]*?)```/g)) {
  const c = start();
  assert.doesNotMatch(type(c, code.replace(/^#>>> /gm, "") + "\n"), /error/i, code);
  if (code.includes("take a click")) c.point("click", 30, 40);
  assert.ok(c.drawn().charts.length > 0 && c.drawn().charts.every((x) => x.data.values.length > 0), code);
}
// completion
assert.deepEqual(start().complete("give a ci").items.map((i) => i.name), ["circle"]);
assert.deepEqual(start().complete("take a cl").items.map((i) => i.name), ["click"]);
// nothing of it in a terminal
const terminal = start(false);
assert.equal(type(terminal, CIRCLE.replace("fill", "fil")), "");
assert.equal(terminal.drawing(), "");
console.log("ok");
