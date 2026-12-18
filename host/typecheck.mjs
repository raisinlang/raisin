// typecheck.mjs — check the types of Starlark programs (EXTENSIONS.md,
// "Static types").
//
//   node host/typecheck.mjs [--print] [--types-too] [--starlarkcompat] [--host=serve] [--lax_any] [--descriptor_set=FILE] [--forms=DIR] <file.rey>...
//
// For each program: infers its types, checking them against the
// annotations in <file>.reytx if that file exists, and writes the
// inferred types to <file>.reyt (--print: to standard output instead).
// Type errors go to standard error, as "file:line:col: error: message"
// with the source line; nothing is written then. Warnings ("file:line:col:
// warning: message") go with them, or, without errors, to standard
// output (and, as comments, into the types). Exit status: 0 no
// errors, 1 type errors (or a syntax error), 2 usage, 3 internal error.
// --types-too: with type errors, the types inferred are written too,
// after the errors (to standard error).
// --starlarkcompat: check the programs as the compiler's --starlarkcompat
// compiles them, without contagious None (otherwise on).
// --host=serve: the programs are serve/main.rey's (bin/raisinserve's,
// compiled with --test), which has test_catch.
// --descriptor_set=FILE: the binary FileDescriptorSet the programs are
// run with (as for host/run.mjs): the proto module's values are then
// typed from its schema.
// --forms=DIR: the HTML templates the programs are served with
// (bin/raisinserve's --templates; its default is the program's directory):
// a reactive variable that their forms post to is typed from the forms'
// fields (EXTENSIONS.md, "Serving reactive programs"). Given to the
// checker as --form=FILE, one for each .html file of DIR.
//
// The checker itself is a Starlark program, typecheck/main.rey: this
// runs it compiled to Wasm (cached, as host/run.mjs does for any .rey
// program; see wasmcache.mjs). All this file adds is what Starlark can't
// do: a missing .reytx file reads as an empty one, and the checker's
// final fail() becomes the exit status.
import { existsSync, writeSync } from "node:fs";
import { Worker, isMainThread, parentPort } from "node:worker_threads";
import { checker, formOptions, runChecker } from "./check.mjs";
import { CompileError } from "./wasmcache.mjs";

// Write all of data to fd: a pipe that is full makes writeSync fail with
// EAGAIN (many diagnostics, a slow reader), so wait and go on.
function write(fd, data) {
  const buf = Buffer.from(data);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (let off = 0; off < buf.length; ) {
    try {
      off += writeSync(fd, buf, off);
    } catch (e) {
      if (e.code !== "EAGAIN") throw e;
      Atomics.wait(pause, 0, 0, 10);
    }
  }
}

// --lax_any (experimental; EXTENSIONS.md "Static types"): with contagious
// None, an Any is taken as not None unless a None went into it, and a dict
// indexed by strings written out is a record. Far fewer errors in code full
// of syntax trees and JSON (serve/*: about 500 each -> none), but a None
// inside an Any made from values of other types is missed.
// --track_any=loose|strict[-oneway] (experimental, a measurement: NOTES.md):
// --lax_any, with whether each Any the checker makes may be None found
// from what goes into it.
const USAGE = "usage: node host/typecheck.mjs [--print] [--types-too] [--starlarkcompat] [--host=serve] [--descriptor_set=FILE] [--forms=DIR] <file.rey>...\n";

function main() {
  const args = process.argv.slice(2);
  let options = args.filter((a) => a.startsWith("--"));
  const files = args.filter((a) => !a.startsWith("--"));
  if (files.length === 0 || options.some((a) => a !== "--print" && a !== "--types-too" && a !== "--starlarkcompat" && a !== "--lax_any" && a !== "--persist" && !a.startsWith("--persist=") && !a.startsWith("--track_any=") && !a.startsWith("--host=") && !a.startsWith("--descriptor_set=") && !a.startsWith("--forms="))) {
    write(2, USAGE);
    return 2;
  }
  try {
    options = options.flatMap((a) => {
      if (!a.startsWith("--forms=")) return [a];
      return formOptions(a.slice("--forms=".length));
    });
  } catch (e) {
    write(2, `typecheck.mjs: ${e.message}\n`);
    return 2;
  }
  try {
    checker();
  } catch (e) {
    write(2, (e instanceof CompileError ? e.message : `typecheck.mjs: ${e.message}`) + "\n");
    return 3;
  }
  let status = 0;
  for (const file of files) {
    if (!existsSync(file)) {
      write(2, `typecheck.mjs: no such file: ${file}\n`);
      status = Math.max(status, 2);
      continue;
    }
    const res = runChecker(file, options);
    if (res.status === 0) write(1, res.out);
    else write(2, res.text);
    status = Math.max(status, res.status);
  }
  return status;
}

if (isMainThread) {
  const w = new Worker(new URL(import.meta.url), { argv: process.argv.slice(2), resourceLimits: { stackSizeMb: 256 } });
  w.on("message", (code) => (process.exitCode = code));
  w.on("error", (e) => {
    write(2, `${e.stack || e}\n`);
    process.exitCode = 3;
  });
} else {
  parentPort.postMessage(main());
}
