# Zig and Raisin alone on the server

**Status: being built. The command line and a server of web pages and gRPC work in Zig, with a journal and releases (steps 1 to 4 below). So do native programs, with a journal and releases but no pages or gRPC yet. Clusters are to come.** Today a server is a Go program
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
- **V8 stays, for programs that aren't built yet.** A native build takes most of
  a minute, and V8 runs a program at once. Neither replaces the other.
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
   standard input and `--changes`, with node host/run.mjs's options, output and tracebacks. The REPL
   and the type checker's own command stay with Node for now. tests/zig.sh runs the tests of programs with it.
2. **The journal**. What is done to its files is decided
   in Raisin already ([journal.md](journal.md)); what moves is what those programs ask of their host
   (host/diskfiles.mjs, host/system.mjs), and what calls them.
   - *Done*: all that node host/run.mjs does: `--journal`, `.snapshot`, `--savestate`, `--mode=play`, releases, upgrades,
     rollback, backups. The files are the same as Node's, so
     either can go on with the other's. host/zig/system.zig runs raisin's own programs (journal/, release/), host/zig/disk.zig
     answers their questions, host/zig/apart.zig runs a program apart, host/zig/journal.zig keeps a program's journal.
     A snapshot, or a saved state, is made in a thread of its own with a V8 of its own.
   - *Done*: the journal in native programs: `--journal`, `.snapshot`, `--savestate`.
   - *Done*: releases of native programs, below.
3. **Pages** (done): `bin/raisin serve [options] prog.ray` is `bin/raisinserve` in one process, without Go or Node: pages,
   forms, the API, the admin's pages, users, alarms, `--rollback` and `--upgrade` while it serves, backups. It has the same options, files and answers, so either
   can take over from the other. What it doesn't have, it refuses: `--readers`, groups and clusters. It doesn't note how busy it is
   (`--load`) either.
   - *HTTP* is our own (host/zig/web.zig), a strict HTTP/1.1 of 400 lines: Zig's own library has no time limits for a slow client, and
     would need as many lines around it. TLS is left to a proxy, as before.
   - *One thread runs Raisin* (host/zig/serve.zig): serve.ray, the program and the journal, which call each other. Each connection has a thread that reads the
     request, hands it to that one, and writes the answer.
   - *The disk syncs while the program works*: each line of the journal is written before the program gets it, and is on the disk before anything leaves: an
     answer, a page, a file (`settle` in host/zig/journal.zig).
   - *A program is replaced while it serves* by another process of `raisin` that prepares the switch (host/zig/live.zig), as with raisinserve. The server and
     the one that asks it talk as raisinserve's do.
4. **gRPC** (done): `bin/raisin serve` is a gRPC server and client like `bin/raisinserve`, with its options, answers, health service and
   record of the calls that were made (`FILE.calls`).
   - *HTTP/2* is nghttp2, a C library (host/zig/h2.zig), since Zig's own library has HTTP/1 only. Its source is downloaded once, and checked
     against a hash (host/zig/build.sh). Each connection has a thread that reads. An answer is sent by the thread that runs the program, at
     once, unless the other side is slow to take it.
   - *Messages* are read and written in Zig (host/zig/proto.zig), straight from and to the text that the program reads and prints. lib/proto.ray does
     the same in Raisin, for programs that call it.
   - *Requests and calls* belong to the thread that runs the program (host/zig/grpc.zig). The other threads only leave it word of what came.
5. **Clusters**: agreeing on events (Raft), groups, moving work. This is most of the Go code, 14,000
   lines, and the hardest to test, so it comes last. Go's Raft library has no equal in Zig: the
   choice then is a C library, or our own in Raisin, which would fit how the journal is written and tested.

## Native programs

`bin/raisin build [options] prog.ray [-o PROGRAM]` checks a program and makes one file of it:
the program, the host and its collector, without V8. That is run as
`PROGRAM [--changes] [--journal=FILE [--savestate] [--releases]] [arguments]`, and gives the
same output, errors and tracebacks as in V8. It has `bin/raisin`'s other options for a journal too: `--rollback`,
`--backup`, `--restore`, `--mode=play`. For now
it is for Linux on x86-64 alone (exceptions and marks, below, are assembly code).

- **The translator** (lib/zig.ray, run by compiler/native.ray) is written in Raisin, beside the encoder that it takes the place
  of, and gets the same instructions. It gives Zig source.
- **The host** is host/zig/host.zig, as with V8; host/zig/engine_native.zig is what differs. What the program itself calls is in
  host/zig/native/rt.zig: objects, arithmetic, exceptions.
- **Several Raisin programs are in one file**: the one that is built, and the four that keep its journal and its releases
  (journal/main.ray, parts.ray and releases.ray, release/main.ray), if it has reactive variables. They make it about 30 MB larger (the exchange is 37 MB), most of it
  release/main.ray. Each is a *unit*, with names and type
  numbers of its own (host/zig/native/common.zig). They share a thread, a stack and the collector, and call each other through
  the host. A unit that runs twice at once (journal/parts.ray) has its variables swapped.
- **Snapshots and saved states are made by another process of the same file**, where V8 has a thread with a collector of its own. It
  ends with the program that waits for it, so it never changes a journal that another start uses.
- **A release of a native program keeps its file** (`FILE.releases/<n>/program`), in place of its WebAssembly. Where a release is to be run apart, for
  its state at the end, say, that file is started, given what it needs through a pipe, and says what it did
  (host/zig/apart.zig). When a program was rolled back, its start goes on as the release before it.
- **What a program defines is found when it is built**, and is at the end of its file (host/zig/about.zig), as there is no type
  checker where it runs. An upgrade compares that, as it compares the sources of programs that V8 runs. The
  build also checks the program with PROGRAM.release, as a start in V8 does.
- **A journal goes over from V8 to native code** with `bin/raisin --journal=FILE --releases PROGRAM`, which has both, and
  then goes on as PROGRAM. A native program can't do that by itself, since the release before it needs V8. The way back is the same command with prog.ray.
- **The collector is Whippet**, a C library: it collects new objects by themselves, and needs to be
  told of references stored in old ones, which the translator knows. Its source is downloaded once, and checked against a
  hash (host/zig/native/build.sh). Its pauses are 1 ms
  usually, but up to 50 ms where 40,000 orders are kept, when it moves
  objects together. V8's are 6.5 there. That is the main thing to improve: such a collection could be
  made while a server has nothing to do.
- **Where an error happened**: around each call in a function that tracebacks show are two marks, which put no
  instruction in the code, but an entry in a table: this address, and the call's place in the source. An error walks the
  stack by its frame pointers and looks each return address up. Nothing is spent on it while there is no
  error, except that these calls aren't built into their callers (3%).
- **Exceptions** (`try_table`): what is tried becomes a function of its own, called by a few lines of
  assembly code that a throw returns to.
- **Too deep recursion** is found by the runtime, as in V8, at 100,000 calls. If the stack is used up before that, a
  page after it can't be used, and a signal handler turns the fault into the same error as in V8.
- **Building**: the exchange takes 45 seconds on 4 cores. The host, Whippet and the journal's programs are compiled
  once (three minutes) and kept in `~/.cache/raisin`, until their source changes. The source is compiled in as many parts as there are cores:
  each has a share of the large functions, and all small ones that it calls, so that those can be built into their callers.

tests/native.sh builds a few of the other tests' programs, or each Nth of them all, and compares what
they print. tests/native_releases.sh tests what native programs do with releases.

## Guesses that can be changed

- V8 from Deno's builds, not built by us, which takes long and much disk space.
- nghttp2 for gRPC, not HTTP/2 of our own.
- gRPC's messages read and written in Zig, not by lib/proto.ray.
- A cluster's Raft last, and Go kept for clusters until then.
- Whippet, though its pauses are longer than V8's for programs that keep much.
- Native programs for Linux on x86-64 first. Others need their own 30 lines of assembly code, and a computer to test them on.
- A native release keeps the whole program, not its source, which it doesn't need to be compared or run again.
- Whippet's source is downloaded, not kept in this repository.
