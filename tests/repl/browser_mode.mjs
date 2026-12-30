// The REPL session as the browser runs it (web/repl_worker.js): files in
// memory (reading falls back to the disk, for load()). Feeds standard input to
// it and prints the transcript (stdout and stderr together), which must
// equal bin/raisin repl's (tests/repl/session.out). Then the session, saved
// (journal()) and restored into a new one, as the page does on a reload,
// must be the same: if not, that is printed too.
//   node tests/repl/browser_mode.mjs [compiler.wasm] < tests/repl/session.in
import { readFileSync } from "node:fs";
import { loadModule } from "../../host/wasmhost.mjs";
import { fileURLToPath } from "node:url";
import { compileBase, compileSession, compileStar, defaultCompiler, TOOL_FLAGS } from "../../tools/wasmcache.mjs";
import { Session } from "../../host/repl_core.mjs";

const files = new Map();
const compiler = loadModule(process.argv[2] ? readFileSync(process.argv[2]) : defaultCompiler());
const options = {
  session: loadModule(compileSession()),
  compiler,
  base: loadModule(compileBase([], process.argv[2] ? readFileSync(process.argv[2]) : null)),
  checking: true, // (as web/repl_worker.js starts it)
  sessionPath: "session.ray",
  wasmPath: "session.wasm",
  readFile: (p) => files.get(p) ?? readFileSync(p),
  writeFile: (p, data) => files.set(p, data),
  out: (t) => process.stdout.write(t),
  err: (t) => process.stdout.write(t),
  checker: () => loadModule(compileStar(fileURLToPath(new URL("../../typecheck/main.ray", import.meta.url)), TOOL_FLAGS,
    process.argv[2] ? readFileSync(process.argv[2]) : null)),
};
// (the first inputs without the base, as in a page that has just been opened)
const session = new Session({ ...options, base: null });
const lines = readFileSync(0, "utf8").replace(/\n$/, "").split("\n");
for (const [i, line] of lines.entries()) {
  if (i === 20) session.useBase(options.base);
  if ((await session.feed(line)) === "quit") break;
}
await session.finish();

const restored = new Session({ ...options, out: () => {}, err: () => {} });
const j = JSON.parse(JSON.stringify(session.journal()));
const error = await restored.restore(j);
if (error || restored.status.printed !== session.status.printed || restored.status.inputNum !== session.status.inputNum ||
    JSON.stringify(restored.history) !== JSON.stringify(session.history)) {
  process.stdout.write(`restore: different session${error ? `: ${error}` : ""}\n`);
}
