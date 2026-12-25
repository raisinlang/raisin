// repl.mjs — an interactive Starlark session on top of the compiler.
//
//   node host/repl.mjs [--check | --checkdefs | --nocheck] [--starlarkcompat]
//                       [--globalreassign] [--globalredefine] [--recursion]
//                       [--descriptor_set=FILE] [compiler.wasm]
//                       (default: compiler/main.ray, compiled when needed
//                        by host/wasmcache.mjs, as host/run.mjs does)
//
// --check (the default): each input is type checked before it runs, and
// one with type errors is reported and not run (as after `.check on`);
// --checkdefs: only inputs that define a function (a def) are checked, as
// after `.check defs`: a def's body doesn't
// run when it is entered, so its type errors would otherwise wait for a
// call; --nocheck: inputs are not checked until `.check on`; but for those
// of a session with reactive variables, which always are (as host/run.mjs
// checks a program with reactive variables).
// --starlarkcompat: the "contagious None" extension (EXTENSIONS.md), on
// otherwise, is off in the whole session (which then can't have reactive
// variables), and expression statements with no effect are allowed
// (compiler/main.ray).
// Otherwise the session is compiled in starlark-go's default dialect, as
// files are: no rebinding a top-level name in a later input (but `_`), no
// while loops, no if/for at top level, no recursion; the other flags turn
// on the compiler's options of the same name (--globalredefine:
// --globalreassign, and a function may be defined again too).
// --descriptor_set=FILE:
// the binary FileDescriptorSet whose .proto files proto.file() opens, as
// for host/run.mjs; the type checker then types the proto module's values
// from it too. Any other option prints this text.
//
// How it works: "replay". The session is the list of inputs accepted so far.
// Each new input is appended, the whole session is recompiled (by the
// self-compiled compiler, in this process) and run, and only the output past
// what earlier inputs printed is shown. Starlark is deterministic and
// hermetic, so replaying reproduces exactly the same state; the only
// exceptions are read_file/write_file, which are replayed too.
//
// - An expression with no effect (no call in it, such as `x` or `x + 1`) is
//   taken as `print(x)`, which is what the session then holds (.history
//   shows it): a program can't have it alone. Another bare expression (one
//   with a call) prints its repr (unless it is None) and is saved in `_`,
//   as in Python.
// - An input that fails (compile or runtime error) is not added to the
//   session, so the state stays as it was before it.
// - load() paths are relative to the current directory.
// - Each input replays the whole session, so slow computations entered
//   earlier run again every time (.reset clears them).
// - Blocks (lines ending in ":"), open brackets, open triple-quoted strings
//   and trailing backslashes continue on "..." lines; a block ends with an
//   empty line. In a terminal a "..." line starts with the indentation of
//   the line before it, and one more tab after a line ending in ":"
//   (session/text.ray, next_indent); backspace removes it.
// - Text pasted from a REPL session (lines starting with the ">>> " prompt;
//   in a terminal with bracketed paste) enters the lines typed there,
//   without their ">>> " and "... " prompts, and not what the REPL printed.
// - Reactive variables (compiler/ext/reactive.ray): an input that assigns
//   new values to them (`x : 5`, `x : f(2); y : 2`) is sent to the program
//   as a line of standard input, as host/run.mjs would. It joins the session as
//   an update, which replay delivers at the sync point right after the
//   inputs it followed, so later inputs see the new values.
//   No replay is needed for that, though: the program of a session with
//   reactive variables stays alive at its end, waiting for input, and an
//   update is just given to it, without recompiling (a "live" program). If the update fails, the program is
//   dropped, and the next input replays the session. Whenever a reactive
//   variable computed from others is recomputed (to a new value), it is
//   printed as "name = value". An expression that reads reactive variables
//   is evaluated once, like any other.
// - Types (typecheck/, EXTENSIONS.md "Static types"): `.type expr` prints
//   the type of an expression or name without evaluating it, `.types` the
//   types of everything defined, and while checking is on (--check, the
//   default, or `.check on`) an input with type errors is reported and not
//   run. The checker (typecheck/main.ray) is compiled when first needed,
//   and cached like any program.
// - .snapshot replaces the updates at the end of the session (back to the
//   last input of code) with the state they leave, so that replays no
//   longer run them (session/session.ray, snapshot).
// - Commands: .help .history .type .types .check .snapshot .reset .quit
//   (or end of input).
//
// The session itself is a raisin program, session/, which host/repl_core.mjs
// runs, in a thread of its own (host/repl_worker.mjs), and in the browser
// REPL (web/repl_worker.js); this file is its terminal.
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { loadModule } from "./wasmhost.mjs";
import { compileSession, defaultCompiler, TOOL_FLAGS } from "./wasmcache.mjs";
import { sessionText } from "./repl_core.mjs";

const args = process.argv.slice(2);
const DIALECT_FLAGS = new Set(["--globalreassign", "--globalredefine", "--recursion", "--starlarkcompat"]);
const CHECK_FLAGS = new Set(["--check", "--checkdefs", "--nocheck"]);
const isOption = (a) => a.startsWith("-") && a !== "-";
const known = (a) => DIALECT_FLAGS.has(a) || CHECK_FLAGS.has(a) || a.startsWith("--descriptor_set=");
// an unknown option: the usage, which is the comment at the top of this file
if (args.some((a) => isOption(a) && !known(a))) {
  const src = readFileSync(fileURLToPath(import.meta.url), "utf8");
  const usage = src.match(/^(\/\/.*\n)+/)[0].replace(/^\/\/ ?/gm, "");
  const help = args.some((a) => a === "--help" || a === "-h");
  (help ? process.stdout : process.stderr).write(usage);
  process.exit(help ? 0 : 2);
}
const dialectFlags = args.filter((a) => DIALECT_FLAGS.has(a));
const checkFlag = args.filter((a) => CHECK_FLAGS.has(a)).pop() ?? "--check";
const checking = checkFlag === "--checkdefs" ? "defs" : checkFlag === "--check";
const descriptorSet = args.filter((a) => a.startsWith("--descriptor_set=")).map((a) => a.slice("--descriptor_set=".length)).pop();
const otherArgs = args.filter((a) => !known(a));
if (descriptorSet !== undefined && !existsSync(descriptorSet)) {
  console.error(`repl: ${descriptorSet} not found`);
  process.exit(2);
}
const compilerPath = otherArgs[0] ?? "compiler/main.ray";
if (otherArgs[0] !== undefined && !existsSync(compilerPath)) {
  console.error(`repl: ${compilerPath} not found`);
  process.exit(2);
}
let compiler, sessionModule;
try {
  compiler = loadModule(otherArgs[0] !== undefined ? readFileSync(compilerPath) : defaultCompiler());
  sessionModule = loadModule(compileSession());
} catch (e) {
  console.error(`repl: ${e.message}`);
  process.exit(2);
}
// The session file lives in the current directory, so load("x.ray", ...)
// resolves the way you'd expect; it is removed on exit.
const dir = mkdtempSync(join(tmpdir(), "raisin-repl-"));
const sessionPath = `.raisin-repl-${process.pid}.ray`;
process.on("exit", () => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(sessionPath, { force: true });
});

const interactive = process.stdin.isTTY && process.stdout.isTTY;
const say = (s) => process.stdout.write(s);

const { pastedInput } = sessionText(sessionModule);
// The session, in a worker thread with a 256 MB stack (deep recursion).
const worker = new Worker(new URL("./repl_worker.mjs", import.meta.url), {
  workerData: {
    session: sessionModule,
    compiler,
    dialectFlags,
    descriptorSet,
    sessionPath,
    wasmPath: join(dir, "session.wasm"),
    checking, // --check (the default), --checkdefs or --nocheck
    // the type checker, compiled by the compiler the REPL uses
    checker: [fileURLToPath(new URL("../typecheck/main.ray", import.meta.url)), TOOL_FLAGS,
      otherArgs[0] !== undefined ? readFileSync(compilerPath) : null],
  },
  resourceLimits: { stackSizeMb: 256 },
});
worker.on("message", (m) => {
  if (m.out !== undefined) say(m.out);
  else if (m.err !== undefined) process.stderr.write(m.err);
  else if (m.held) showHeld(...m.held);
  else answered(m);
});
worker.on("error", (e) => {
  process.stderr.write(`${e.stack || e}\n`);
  process.exit(3);
});

// An input run as other text than was typed (`x` as `print(x)`): shown in
// place of the lines typed, if they are the last on the screen.
function showHeld(typed, held) {
  if (!interactive || waiting !== 1 || paste) return;
  const cols = process.stdout.columns || 80;
  const rows = typed.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil((4 + l.length) / cols)), 0);
  process.stdout.write(`\x1b[${rows}A\r\x1b[J` + held.split("\n").map((l, i) => (i ? "... " : ">>> ") + l + "\n").join(""));
}

// ---- input loop

const rl = createInterface({ input: process.stdin, output: interactive ? process.stdout : undefined, terminal: interactive });
let more = false;
let indent = ""; // of a "..." line
let waiting = 0; // lines entered, not yet run
let paste = null; // during a paste: {before: the line it was pasted into, lines: those entered}
const prompt = () => {
  // (after the last of several lines, as pasted: what they print isn't
  // mixed with prompts)
  if (interactive && waiting === 0 && !paste) {
    rl.setPrompt(more ? "... " : ">>> ");
    rl.prompt(true); // (keeping the cursor, in a line typed or pasted meanwhile)
    // a "..." line starts at the block's indent: typed in, so that
    // backspace removes it (unless something was typed or pasted meanwhile)
    if (more && rl.line === "") rl.write(indent);
  }
};

if (interactive) say(`raisin REPL (${compilerPath}); .help for help\n`);
prompt();
let closed = false;
function enter(line) {
  waiting++;
  worker.postMessage(line);
}
// The session has run a line, or (closed, none waiting) what was left at the end.
function answered(m) {
  if (m.result === "quit") process.exit(0);
  if (closed && waiting === 0) {
    if (interactive) say("\n");
    process.exit(0);
  }
  more = m.result === "more";
  indent = m.indent;
  waiting--;
  if (!closed) prompt();
}
rl.on("line", (line) => (paste ? paste.lines.push(line) : enter(line)));

// Pasted text is taken as a whole (session/text.ray, pasted_input: of
// text copied from a REPL session, the lines typed there, without their
// prompts). The terminal marks it, in "bracketed paste" mode, which
// readline reports as the keys paste-start and paste-end; meanwhile the
// lines entered are held back.
if (interactive) {
  say("\x1b[?2004h");
  process.on("exit", () => say("\x1b[?2004l"));
  process.stdin.on("keypress", (_, key) => {
    if (key?.name === "paste-start") {
      // (pasted in the middle of a line: left as it is)
      if (rl.cursor === rl.line.length) paste = { before: rl.line, lines: [] };
    } else if (key?.name === "paste-end" && paste) {
      const { before, lines } = paste;
      paste = null;
      const shown = rl.line;
      const text = [...lines, shown].join("\n").slice(before.length);
      // (lines pasted have their own indentation: not after the block's)
      const typed = ((lines.length && before.trim() === "" ? "" : before) + pastedInput(text)).split("\n");
      const open = typed.pop();
      if (open !== shown) {
        rl.write(null, { ctrl: true, name: "u" });
        rl.write(open);
      }
      if (typed.length && shown !== "") say("\n"); // what they print: below the text pasted
      for (const line of typed) enter(line);
    }
  });
}
rl.on("close", () => {
  closed = true;
  worker.postMessage(null);
});
