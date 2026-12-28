// typecheck.mjs — check the types of Starlark programs (EXTENSIONS.md,
// "Static types").
//
//   node host/typecheck.mjs [--print] [--types-too] [--starlarkcompat] [--host=serve] [--descriptor_set=FILE] [--forms=DIR]
//                           [--hints=FILE] [--mode=releasable|safe] [--recursion] [--write_release] <file.ray>...
//
// For each program: infers its types, checking them against the
// annotations in <file>.ray_t if that file exists, and writes the
// inferred types to <file>.ray_it (--print: to standard output instead).
// Type errors go to standard error, as "file:line:col: error: message"
// with the source line; nothing is written then. Warnings ("file:line:col:
// warning: message") go with them, or, without errors, to standard
// output (and, as comments, into the types). Exit status: 0 no
// errors, 1 type errors (or a syntax error), 2 usage, 3 internal error.
// --types-too: with type errors, the types inferred are written too,
// after the errors (to standard error).
// --hints=FILE: also write to FILE what the compiler is to know of the types
// of the program's expressions (typecheck/hints.ray), whatever the errors.
// --starlarkcompat: check the programs as the compiler's --starlarkcompat
// compiles them, without contagious None (otherwise on).
// --host=serve: the programs are serve/main.ray's (bin/raisinserve's,
// compiled with --test), which has test_catch.
// --descriptor_set=FILE: the binary FileDescriptorSet the programs are
// run with (as for host/run.mjs): the proto module's values are then
// typed from its schema.
// --forms=DIR: the HTML templates the programs are served with
// (bin/raisinserve's --templates; its default is the program's directory):
// a reactive variable that their forms post to is typed from the forms'
// fields (EXTENSIONS.md, "Serving reactive programs"). Given to the
// checker as --form=FILE, one for each .html file of DIR.
// --mode=releasable, --mode=safe: also, can the program be released after the
// one that FILE.release beside it holds (EXTENSIONS.md, "Checking a release")?
// If not, that is a type error (exit status 1). One without that file can.
// A definition that is gone, with what it held, is a warning.
// --recursion: with --mode, it is to be compiled with --recursion, as the
// server's (bin/raisinserve's): then it can't be released (give the check
// the server's options).
// --write_release: write FILE.release: the program as it is now is released.
//
// The checker itself is a Starlark program, typecheck/main.ray: this
// runs it compiled to Wasm (cached, as host/run.mjs does for any .ray
// program; see wasmcache.mjs). All this file adds is what Starlark can't
// do: a missing .ray_t file reads as an empty one, and the checker's
// final fail() becomes the exit status.
import { existsSync, writeSync } from "node:fs";
import { Worker, isMainThread, parentPort } from "node:worker_threads";
import { checker, formOptions, runChecker } from "./check.mjs";
import { checkRelease, releaseFile, writeReleaseFileOf } from "./releasefile.mjs";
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

const USAGE = "usage: node host/typecheck.mjs [--print] [--types-too] [--starlarkcompat] [--host=serve] [--descriptor_set=FILE] [--forms=DIR] [--hints=FILE] [--mode=releasable|safe] [--recursion] [--write_release] <file.ray>...\n";

function main() {
  const args = process.argv.slice(2);
  const mode = args.findLast((a) => a === "--mode=releasable" || a === "--mode=safe")?.slice("--mode=".length);
  const releasing = args.includes("--write_release");
  const recursion = args.includes("--recursion");
  let options = args.filter((a) => a.startsWith("--") && a !== "--write_release" && a !== "--recursion" && a !== `--mode=${mode}`);
  const files = args.filter((a) => !a.startsWith("--"));
  if (files.length === 0 || options.some((a) => a !== "--print" && !a.startsWith("--hints=") && a !== "--types-too" && a !== "--starlarkcompat" && !a.startsWith("--host=") && !a.startsWith("--descriptor_set=") && !a.startsWith("--forms="))) {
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
    if (res.status !== 0 || !(mode || releasing)) continue;
    const own = options.filter((a) => /^--(starlarkcompat|form=.*|descriptor_set=.*)$/s.test(a));
    try {
      const { errors, warnings } = mode ? checkRelease(file, own, mode, [], recursion) : { errors: null, warnings: "" };
      if (errors) {
        write(2, warnings + errors);
        status = Math.max(status, 1);
      } else {
        write(1, warnings);
        if (releasing) writeReleaseFileOf(file, own);
      }
    } catch (e) {
      write(2, `typecheck.mjs: ${releaseFile(file)}: ${e.message}\n`);
      status = 3;
    }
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
