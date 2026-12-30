// The programs that a REPL session in a browser has, for tests of it: those of a site that
// web/build.mjs made, if from is its directory, else compiled here, by the compiler in the file
// from (none: raisin's own).
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { against, loadModule } from "../../host/wasmhost.mjs";
import { compileBase, compileSession, compileStar, defaultCompiler, TOOL_FLAGS } from "../../tools/wasmcache.mjs";

/** {compiler, base, session, checker}: modules, but checker() gives its. */
export function programs(from) {
  if (from && statSync(from).isDirectory()) {
    const base = loadModule(readFileSync(join(from, "base.wasm")));
    const own = (name) => against(loadModule(readFileSync(join(from, `${name}.wasm`))), base);
    return { compiler: own("compiler"), base, session: own("session"), checker: () => own("typecheck") };
  }
  const bytes = from ? readFileSync(from) : null;
  return {
    compiler: loadModule(bytes ?? defaultCompiler()),
    base: loadModule(compileBase(bytes)),
    session: loadModule(compileSession()),
    checker: () => loadModule(compileStar(fileURLToPath(new URL("../../typecheck/main.ray", import.meta.url)), TOOL_FLAGS, bytes)),
  };
}
