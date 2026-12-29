// node tests/wasm_of.mjs <file.ray> [compiler options]: the Wasm that
// host/run.mjs (--compile) caches for the file, compiled with those
// options. A test of what the run time does with a program the type
// checker rejects runs that (run.mjs runs a .ray program with reactive
// variables only if it type checks; a .wasm file is run as it is).
// (--forms=DIR is the templates' --form=FILE each, as run.mjs compiles it)
import { formOptions } from "../host/check.mjs";
import { cachePath } from "../host/wasmcache.mjs";
console.log(cachePath(process.argv[2], process.argv.slice(3).flatMap((a) => (a.startsWith("--forms=") ? formOptions(a.slice("--forms=".length)) : [a]))));
