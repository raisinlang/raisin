// node tests/wasm_of.mjs <file.ray> [compiler options]: the Wasm that
// bin/raisin runs for the file, compiled with those options. A test of what the run time does with a program the type
// checker rejects runs that (raisin runs a .ray program with reactive
// variables only if it type checks; a .wasm file is run as it is). It is compiled
// here, if it isn't yet.
// (--forms=DIR is the templates' --form=FILE each, as bin/raisin compiles it)
import { readFileSync, writeFileSync } from "node:fs";
import { formOptions } from "./check.mjs";
import { cachePath, compileStar } from "../tools/wasmcache.mjs";
const [file, ...options] = process.argv.slice(2);
const compiler = options.find((a) => a.startsWith("--compiler="));
const flags = options.filter((a) => a !== compiler).flatMap((a) => (a.startsWith("--forms=") ? formOptions(a.slice("--forms=".length)) : [a]));
const path = cachePath(file, flags).replace(/wasm$/, "joined.wasm");
writeFileSync(path, compileStar(file, flags, compiler ? readFileSync(compiler.slice("--compiler=".length)) : null));
console.log(path);
