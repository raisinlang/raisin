# Zig and Raisin alone on the server

**Status: being built. The command line works in Zig (step 1 below); native programs and the other steps are to come.** Today a server is a Go program
(`bin/raisinserve`) with a Node process, and the command line is Node. Both are to become one
program written in Zig, `raisin`, which runs Raisin programs in V8, or has
one built in as native code. What was measured is in [NOTES.md](../NOTES.md), "Native
programs through Zig" and "V8 in a Zig program".

```mermaid
flowchart TB
    p["a program's WebAssembly<br>(from Raisin's compiler)"]
    p --> v["V8<br>(while developing)"]
    p -- "translated to Zig" --> n["native code, and Whippet<br>for its garbage<br>(released programs)"]
    v <--> h["the host functions, journal,<br>pages, gRPC: Zig and Raisin"]
    n <--> h
```

## What stays, and what goes

- **The compiler and its WebAssembly stay.** Browsers run it, V8 runs it, and native
  code is translated from it. There is one compiler, and one runtime (lib/runtime.ray).
- **V8 stays, for programs that aren't built yet.** A native build takes minutes, and
  V8 runs a program at once. Neither replaces the other.
- **Go and Node go.** JavaScript stays only where it runs in a browser (web/,
  host/wasmhost.mjs, host/serve_web.mjs).
- **starlark-go stays for now**: it compiles the compiler the first time, and tests are
  compared with it.

## One host for both engines

What a program asks of its host (host functions: write, read a file, format a
float, where an error happened) is written once, in Zig, for any engine (host/zig/host.zig). An engine only
gives the program's memory, where its functions on the stack are, and a way to call a function.
So the journal, pages and gRPC don't know if a program is native.

- **V8** is linked as a C++ library. The one used is what Deno publishes for its Rust bindings: built,
  for Linux and macOS, with C functions in front of V8's own. It is downloaded once, and checked against a
  hash kept in the repository (host/zig/build.sh). The program becomes 48 MB, and runs a small program that is compiled in 10 ms (`node host/run.mjs`: 100).
- **Programs run in a thread of their own** with a stack of 512 MB. A server's
  `serve.ray` and its program share a thread and call each other, as in [calls.md](calls.md).

## In which order

Each step is tested by the scripts that test Node and Go now, run with the
Zig program instead. What it can't do yet, it says; Node and Go stay until it can do all.

1. **The command line** (done): `bin/raisin [options] prog.ray` compiles, checks and runs a program, with
   standard input and `--changes`, with node host/run.mjs's options, output and tracebacks. It refuses
   the options of a journal and of releases, and a program that has a PROGRAM.release beside it. The REPL
   and the type checker's own command stay with Node until the journal is done. tests/zig.sh runs the tests of programs with it.
2. **The journal**, with snapshots, saved states, releases, upgrades and rollback. The decisions are
   in Raisin already ([journal.md](journal.md)); what moves is host/diskfiles.mjs, and the
   rest of host/*.mjs.
3. **Pages**: HTTP and server-sent events, around the same `serve.ray`.
4. **gRPC**: HTTP/2, through nghttp2, a C library, since Zig's own library has HTTP/1 only.
5. **Clusters**: agreeing on events (Raft), groups, moving work. This is most of the Go code, 14,000
   lines, and the hardest to test, so it comes last. Go's Raft library has no equal in Zig: the
   choice then is a C library, or our own in Raisin, which would fit how the journal is written and tested.

## Native programs

`raisin build prog.ray` makes one file: the program, the host and its collector, without V8.

- **The translator** is written in Raisin, beside the encoder that it takes the place
  of, and gets the same instructions. It gives Zig source.
- **The collector is Whippet**, a C library: it collects new objects by themselves, and needs to be
  told of references stored in old ones, which the translator knows. Its pauses are 1 ms
  usually, but up to 50 ms where 40,000 orders are kept, when it moves
  objects together. V8's are 6.5 there. That is the main thing to improve: such a collection could be
  made while a server has nothing to do.
- **Where an error happened**: each call that may fail gets a line of its own in the Zig source, so
  the line numbers that Zig puts in a program say, for each return address on the stack, which call
  it is. Nothing is spent while there is no error. Not tried yet.
- **Too deep recursion**: a page after the stack that can't be used, and a signal handler that turns the
  fault into the same error as in V8.
- **Building time**: 2 minutes for the exchange, on one core. Splitting the source into several parts
  would use all cores.

## Guesses that can be changed

- V8 from Deno's builds, not built by us, which takes long and much disk space.
- nghttp2 for gRPC, not HTTP/2 of our own.
- A cluster's Raft last, and Go kept for clusters until then.
- Whippet, though its pauses are longer than V8's for programs that keep much.
