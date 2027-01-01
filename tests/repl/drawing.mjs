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

// what doesn't check
const refused = (text, message) => {
  const s = start();
  assert.match(type(s, text), message);
  assert.equal(s.drawing(), "");
};
refused(CIRCLE.replace("fill", "fil"), /<input 1>:5:5: error: circle\.fil isn't drawn: a circle has no such field \(did you mean 'fill'\?\)/);
refused(CIRCLE.replace("45", '"45"'), /circle\.r is str, and a circle's is a number/);
refused(CIRCLE.replace('"red"', "3"), /circle\.fill is int, and a circle's is a str/);
refused("give a circle:\n    cx: 3\n", /circle leaves out r, without which a circle isn't seen/);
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
// completion
assert.deepEqual(start().complete("give a ci").items.map((i) => i.name), ["circle"]);
// nothing of it in a terminal
const terminal = start(false);
assert.equal(type(terminal, CIRCLE.replace("fill", "fil")), "");
assert.equal(terminal.drawing(), "");
console.log("ok");
