// The type errors that the browser REPL marks in what is typed
// (session/complete.ray, diagnose, and session/marks.ray, diagnostic_range).
//   node tests/repl/diagnose.mjs [compiler.wasm]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadModule } from "../../host/wasmhost.mjs";
import { compileBase, compileSession, compileStar, defaultCompiler, TOOL_FLAGS } from "../../tools/wasmcache.mjs";
import { Session, sessionText } from "../../host/repl_core.mjs";

const { diagnosticRange } = sessionText(loadModule(compileSession()));
// what a diagnostic at the "^" is about
const range = (line, caret) => line.slice(...diagnosticRange(line, caret.indexOf("^")));
assert.equal(range('total = 1 + "one"',
                   "          ^"), '1 + "one"');
assert.equal(range("    return x.upper() + 1",
                   "                     ^"), "x.upper() + 1");
assert.equal(range('x = [f(a), b[0]] + -g("a)", 2).h + 1',
                   "                 ^"), '[f(a), b[0]] + -g("a)", 2).h');
assert.equal(range("a <= not b.c",
                   "  ^"), "a <= not b.c");
assert.equal(range("box.nme + 1",
                   "   ^"), ".nme");
assert.equal(range('area("box", 2)',
                   "     ^"), '"box"');
assert.equal(range("f(nosuch.x)",
                   "  ^"), "nosuch");
assert.equal(range("f([1, 2], 3)",
                   "  ^"), "[1, 2]");
assert.equal(range("x = 12", "         ^"), "2"); // (past the end: the last character)
assert.deepEqual(diagnosticRange("", 0), [0, 1]);

const files = new Map();
const compilerBytes = process.argv[2] ? readFileSync(process.argv[2]) : null;
const session = new Session({
  session: loadModule(compileSession()),
  compiler: loadModule(compilerBytes ?? defaultCompiler()),
  base: loadModule(compileBase([], compilerBytes)),
  sessionPath: "session.ray",
  wasmPath: "session.wasm",
  readFile: (p) => files.get(p) ?? readFileSync(p),
  writeFile: (p, data) => files.set(p, data),
  out: () => {},
  err: (t) => process.stdout.write(t),
  checker: () => loadModule(compileStar(fileURLToPath(new URL("../../typecheck/main.ray", import.meta.url)), TOOL_FLAGS, compilerBytes)),
});
// the marks of a line typed now: [line of the input, text marked, message]
// (null: it can't tell, the input doesn't parse yet)
const marks = async (line) => (await session.diagnose(line))?.map((m) =>
  [m.line, [...session.status.buffer, line][m.line].slice(m.from, m.to), m.message]) ?? null;
for (const l of ["def area(shape):", "\treturn shape.width * shape.height", "", 'box = struct(width = 2, height = 3, name = "box")']) await session.feed(l);

assert.deepEqual(await marks("area(box) + 1"), []);
assert.deepEqual(await marks('total = 1 + "one"'), [[0, '1 + "one"', "cannot apply + to int and str"]]);
assert.deepEqual(await marks("nosuch"), [[0, "nosuch", "undefined: nosuch"]]);
// the "contagious None" extension's builtin is known
assert.deepEqual(await marks("provenance(box)"), []);
assert.deepEqual(await marks('provenance(box) + 1'), [[0, "provenance(box) + 1", "cannot apply + to list[tuple[str, str, str, int, int]] and int"]]);
// the checker's notes follow its message
assert.deepEqual(await marks("box.nme"), [[0, ".nme", "struct has no field 'nme' (did you mean 'name'?); it has 'width', 'height', 'name'\n" +
  "note: the struct is struct[width: int, height: int, name: str] (a struct made here) (input 2, line 1)"]]);
assert.deepEqual((await marks('area("box")')).map((m) => m[1]), ['"box"']);
// not parsed (yet): can't tell (the page keeps the marks it has);
// commands, nothing typed: no marks
assert.equal(await marks("area("), null);
assert.equal(await marks("1 +"), null);
assert.deepEqual(await marks(".type box.nme"), []);
assert.deepEqual(await marks("  "), []);
// in a block being typed: in its lines, also those entered
await session.feed("def bad(x):");
assert.deepEqual(await marks("\treturn x.upper() + 1"), [[1, "x.upper() + 1", "cannot apply + to str and int"]]);
await session.feed("\ty = x.upper() + 1");
assert.deepEqual(await marks("\treturn area(y)"), [[1, "x.upper() + 1", "cannot apply + to str and int"]]);
// an update block of an implicit relation, typed line by line: one field
// short, it is marked (the program reads the other); complete, it has no
// marks, so the page clears the one on its first line
await session.feed("");
// (a session with reactive variables is type checked as a whole: without
// bad's type error)
await session.feed(".reset");
for (const l of ["take a replace_request", "take an execution_report", "take a new", "take an execution",
  "a replace on new(replace, replace_request) or matching(replace, execution_report):", "\tid clordid: replace_request.clordid",
  "\tquantity: replace_request.quantity", "\tacked: execution_report is not None", "",
  "an order on new(order, new) or matching(order, execution):", "\tid clordid: new.clordid", "\tquantity: new.quantity",
  "\tfilled_quantity: order.filled_quantity + (execution.quantity ?? 0)", ""]) await session.feed(l);
await session.feed("replace_request:");
assert.deepEqual((await marks('\tclordid:"123"')).map((m) => m[1]), ["replace_request"]);
await session.feed('\tclordid:"123"');
assert.equal(await marks("\tquantity:"), null);
assert.deepEqual(await marks("\tquantity:120"), []);
await session.feed("\tquantity:120");
assert.deepEqual(await marks(""), []);
await session.feed("");
// nothing was run or added to the session (but, after the reset, the
// relations and the update)
assert.equal(session.history.length, 7);
// what may not have come for a member, read without a test, is marked
for (const l of ["a seen on from(seen, replace_request) or matching(seen, execution_report):", "\tid clordid: (replace_request ?? execution_report ?? seen).clordid"]) await session.feed(l);
assert.deepEqual((await marks("\tn: replace_request.quantity if execution_report is not None else 0")).map((m) => m.slice(0, 2)), [[2, "replace_request"]]);
assert.deepEqual(await marks("\tn: replace_request.quantity ?? 0"), []);
console.log("ok");
