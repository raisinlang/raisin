# Zig and Raisin alone on the server

**Status: built**, groups too ([clusters.md](clusters.md)). Everything
is one program written in Zig, `raisin`, which runs Raisin programs in V8, or has
one built in as native code. What was measured is in [NOTES.md](../NOTES.md), "Native
programs through Zig", "V8 in a Zig program", "Native servers", "Quick native builds" and "Collections while a native server waits".

```mermaid
flowchart TB
    sources["compiler/*.ray, lib/*.ray"]
    stored["compiler/stored.wasm"]
    compiler["the compiler, as WebAssembly"]
    src["prog.ray"]
    wasm["prog's WebAssembly"]
    zig["prog as Zig"]
    quick["prog as Zig, in the quick form"]
    program["PROGRAM: one native file"]
    qprogram["PROGRAM, built quick"]

    sources --> s1(["stored.wasm, run by V8 in bin/raisin,<br>when they changed"])
    stored --> s1
    s1 --> compiler
    sources -.->|"or, with no V8"| s2(["starlark-go"]) -.-> compiler
    src --> c1(["the compiler, run by V8: bin/raisin,<br>or a browser (the REPL)"]) --> wasm
    compiler --> c1
    src --> c2(["compiler/native.ray: the compiler and its translator<br>(lib/zig.ray), run by V8: bin/raisin build,<br>after typecheck/main.ray checks a reactive program"]) --> zig
    compiler --> c2
    zig --> z1(["Zig with LLVM, optimized<br>(host/zig/native/build.sh)"]) --> program
    src --> c3(["the same in V8 that stays:<br>bin/raisin build --quick"]) --> quick
    compiler --> c3
    quick --> z2(["Zig's own compiler, which stays<br>(Linux on x86-64)"]) --> qprogram

    wasm -.- runsv["runs with: bin/raisin (the host, in Zig, with V8 in it: 48 MB),<br>the base's WebAssembly (lib/base.ray), and raisin's directory,<br>whose own programs (journal/, release/, serve/, cluster/) it compiles when needed"]
    program -.- runsn["runs with: nothing but its file, on Linux on x86-64. It has the host,<br>the base, Whippet for its garbage, those of raisin's own programs that it needs<br>(a server's: serve/, cluster/, and nghttp2), and a server's pages"]
    qprogram -.- runsq["runs with: the same, but its own code isn't optimized: for tests"]
    z1 -.- builds["needs: Zig 0.17.1; Whippet's and nghttp2's source, got once;<br>the base, the host and raisin's own programs, compiled once<br>and kept in ~/.cache/raisin"]
    classDef note fill:none,stroke-dasharray:4 3
    class runsv,runsn,runsq,builds note
```

Boxes are files, rounded boxes what makes the next file from them, and dashed boxes what a file needs to run, or a step to work.

## What stays, and what goes

- **The compiler and its WebAssembly stay.** Browsers run it, V8 runs it, and native
  code is translated from it. There is one compiler, and one runtime (lib/runtime.ray).
- **V8 stays, for programs that aren't built yet.** An optimized native build takes 5 to 10 seconds, and V8 runs a program at once. Quick
  builds (below) can take its place in tests. Raisin's compiler, translator and checker still run in V8: built natively (`bin/raisin build --recursion
  --starlarkcompat compiler/native.ray`, and typecheck/main.ray), they are only about as fast as in V8 that stays (NOTES.md, "Without V8"). serve.ray's making of a
  server's program needs V8 too.
- **Node is gone too.** JavaScript stays where it runs in a browser (web/, host/*.mjs), and scripts that
  test and build the site are still run by Node (tests/, tools/, web/build.mjs).
- **Go is gone.** The compiler is kept compiled (compiler/stored.wasm), as OCaml keeps its own, and compiles itself from there. It is still plain Starlark but for
  what it loads from compiler/host.ray, so that the stock `starlark` command can check that file: `node tools/stored_compiler.mjs --check STARLARK` makes the compiler
  from its sources alone. So V8 isn't needed to start from the sources, only to run the compiler made so, which is WebAssembly.

## One host for both engines

What a program asks of its host (host functions: write, read a file, format a
float, where an error happened) is written once, in Zig, for any engine (host/zig/host.zig). An engine only
gives the program's memory, where its functions on the stack are, and a way to call a function.
So the journal, pages and gRPC don't know if a program is native.

- **V8** is linked as a C++ library. The one used is what Deno publishes for its Rust bindings: built,
  for Linux and macOS, with C functions in front of V8's own. It is downloaded once, and checked against a
  hash kept in the repository (host/zig/build.sh). The program becomes 48 MB, and runs a small program that is compiled in 10 ms (Node took 100).
- **Programs run in a thread of their own** with a stack of 512 MB. A server's
  `serve.ray` and its program share a thread and call each other, as in [calls.md](calls.md).

## The parts

They were built in this order.

1. **The command line**: `raisin [options] prog.ray` compiles, checks and runs a program (host/zig/command.zig says
   what the options do).
2. **The journal**. What is done to its files is decided in Raisin ([journal.md](journal.md)). host/zig/system.zig runs
   raisin's own programs (journal/, release/), host/zig/disk.zig answers their questions, host/zig/apart.zig runs a program apart,
   host/zig/journal.zig keeps a program's journal. A snapshot, or a saved state, is made in a thread of its own with a V8 of its own.
3. **Pages**: `bin/raisin serve [options] prog.ray` is a server in one process: pages,
   forms, the API, the admin's pages, users, alarms, `--rollback` and `--upgrade` while it serves, backups.
   - *HTTP* is our own (host/zig/web.zig), a strict HTTP/1.1 of 400 lines: Zig's own library has no time limits for a slow client, and
     would need as many lines around it. TLS is left to a proxy, as before.
   - *One thread runs Raisin* (host/zig/serve.zig): serve.ray, the program and the journal, which call each other. Each connection has a thread that reads the
     request, hands it to that one, and writes the answer.
   - *The disk syncs while the program works*: each line of the journal is written before the program gets it, and is on the disk before anything leaves: an
     answer, a page, a file (`settle` in host/zig/journal.zig).
   - *A program is replaced while it serves* by another process of `raisin` that prepares the switch (host/zig/live.zig).
4. **gRPC**: `bin/raisin serve` is a gRPC server and client, with health service and
   record of the calls that were made (`FILE.calls`).
   - *HTTP/2* is nghttp2, a C library (host/zig/h2.zig), since Zig's own library has HTTP/1 only. Its source is downloaded once, and checked
     against a hash (host/zig/build.sh). Each connection has a thread that reads. An answer is sent by the thread that runs the program, at
     once, unless the other side is slow to take it.
   - *Messages* are read and written in Zig (host/zig/proto.zig), straight from and to the text that the program reads and prints. lib/proto.ray does
     the same in Raisin, for programs that call it.
   - *Requests and calls* belong to the thread that runs the program (host/zig/grpc.zig). The other threads only leave it word of what came.
5. **Clusters**: agreeing on events (Raft, our own in Raisin), groups, moving work. One group with backups is *done*; the rest is planned in
   [clusters.md](clusters.md).
6. **Without Node**: `raisin repl` (host/zig/repl.zig) and `raisin check` (host/zig/typecheck.zig). The REPL's session is Raisin
   (session/), as in the browser. The terminal's part, editing a line and the inputs before it, is ours (host/zig/terminal.zig):
   Zig's library has none.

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
  (journal/main.ray, parts.ray and releases.ray, release/main.ray), if it has reactive variables. They make it about 21 MB larger, most of it
  release/main.ray. Each is a *unit*, with names of its own (host/zig/native/common.zig, own.zig). They share a thread, a stack and the collector, and call each other through
  the host.
- **The base is a unit too**: the runtime and the prelude, which every program is compiled against (NOTES.md, "A base for many programs"),
  are in the file once. The others are translated and compiled without it: they see its source without the code of its large functions, so its small
  ones can still be built into their callers. All that a value is made of has the same type numbers in every unit.
- **Each run of a program has variables of its own**, but the code has them in one place. So the host swaps the base's (8 KB), and those of a unit
  that runs twice at once (journal/parts.ray), when one program calls another. What is the same whoever makes it, such as a constant string, is made once
  and shared.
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
  usually, but 45 ms, up to 90, where 40,000 orders are kept (275 MB), when it moves
  objects together, as it marks all that is kept each time. V8's longest was 6.5 ms there. That is the main thing to improve. A server that has had nothing to do for
  5 ms (`RAISIN_GC_IDLE=MS`, 0: not) makes such a collection then, if it is due, or one of new objects if half their room is taken
  (host/zig/native/collector.c). `RAISIN_GC_LOG=FILE` writes a line for each collection, with its parts (NOTES.md, "Collections while a native server waits").
- **Where an error happened**: around each call in a function that tracebacks show are two marks, which put no
  instruction in the code, but an entry in a table: this address, and the call's place in the source. An error walks the
  stack by its frame pointers and looks each return address up. Nothing is spent on it while there is no
  error, except that these calls aren't built into their callers (3%).
- **Exceptions** (`try_table`): what is tried becomes a function of its own, called by a few lines of
  assembly code that a throw returns to.
- **Too deep recursion** is found by the runtime, as in V8, at 100,000 calls. If the stack is used up before that, a
  page after it can't be used, and a signal handler turns the fault into the same error as in V8.
- **Building**: the exchange takes 10 seconds on 4 cores, a small program 5. The base, the host, Whippet and the journal's programs are compiled
  once (under two minutes, and half a minute more for a server's) and kept in `~/.cache/raisin`, until their source changes. The source is compiled in as many parts as there are cores:
  each has a share of the large functions, and all small ones that it calls, so that those can be built into their callers.
  No part has more than 12 MB of source, which takes about 1 GB of memory to compile.

tests/native.sh builds a few of the other tests' programs with LLVM, or each Nth of them all, and all of them quick (below), and compares what
they print. tests/native_releases.sh tests what native programs do with releases,
and tests/native_serving.sh native servers. The tests of any server run with native ones by tests/native_serve.sh, and those of
several servers and of groups by tests/native_cluster.sh.

### Quick builds

`bin/raisin build --quick` builds one program after another in 0.02 to 0.4 s each, and a server in a few seconds, so that tests can run what we ship
natively without waiting for LLVM ([issue 358](https://github.com/raisinlang/raisin/issues/358)). It is for tests and tools:

- **`bin/raisin build --quick SOCKET`** stays, and whoever has `RAISIN_QUICK=SOCKET` in its environment has it do `bin/raisin build`, with or without
  `--serve`, unknowingly (as `RAISIN_STAY` has commands done, whose way of asking it is). It builds one at a time. tests/native_quick.sh runs the tests of journals,
  releases and servers so, in the usual test run (RAISIN=tests/native_run.sh, RAISIN_SERVE=tests/native_serve.sh): 25 of them in under two minutes.
- **Without a socket**, each line of its input asks for a program, as JSON (host/zig/quick.zig). `node tests/quick.mjs [N]` runs the other tests' programs, or
  every Nth, so, and with `--fresh=K` builds every Kth again with a Zig that starts anew, to compare. tests/native.sh builds all of them so, and `tests/native.sh N`
  every Nth, and every 20th of those again anew (`tests/native.sh 1` before a release, say).
- **The same units as `raisin build`** are linked (the journal's and a server's own programs, compiled by LLVM once and kept), with the host of the same kind, as a Zig
  that stays for each kind: plain programs, those with a journal, servers. What the program says of itself (about.zig) is added to the file, as there.
- **A program built twice isn't the same file twice**, as Zig patches the last one, and a server started with another file makes a release of it. So the tests keep what
  they built (NATIVE_KEEP) and use it again.
- **Several at once**: each process builds one program at a time, so tests/quick.mjs starts one for each core (`--jobs=J`). All 961 small programs are built and run in
  18 s on 4 cores, where tests/compile.sh, extensions.sh and frp.sh take 48 s in V8 (which do more: they also check what must not compile).

How:

- **Processes that stay**: the compiler, the checker and the translator stay loaded in V8, and Zig's compiler gets each program as an edit of the last one
  (`-fincremental`), and patches the file it made. That file can be run at once, until the next program is asked for.
- **Zig's own code generator and linker**, which this needs, are for Linux on x86-64. The program's code isn't optimized. The base, the host and the collector are, and they do most of the work.
- **The program is translated in another form** (`_quick_source` in lib/zig.ray): one part, functions named for what they are and not by their position, and the base's
  functions called by name (host/zig/native/quick/objects.zig), not built in. What is slow without optimization is called there too (host/zig/native/rt_quick.zig).
- **So that an edit changes little**: Zig compiles again only what changed, but it reads all of the file again, and a large function takes it longer to read. So a large function
  that returns nothing, as what is at the top level, is in parts of about 800 instructions (`_part`), functions of their own that it calls one after another, as the body of a try. And the lines and
  columns of the source that the program has as values (where a None came from, where a reactive variable is read) are globals of their own (lib/runtime.ray's `place`), whose
  values are set from one table (`smalls`): when lines move, only that table changes. The exchange after a line was added above its code took Zig 264 ms before, and 83 now (when nothing
  changed, 95 before and 70 now).
- **The program's own variables, which are another for each run of it** (a group's, say, engine_native.zig), are the fields of one variable, `vars`, as Zig's own linker
  makes no sections for them: the host puts those of another run in their place. native/quick/start.s and stop.s make the names of the sections of the units that LLVM compiled.
- **Where an error happened**: Zig's own assembler knows no sections. So two instructions that do nothing follow each call, `cmpl $NUMBER, %esp`, and their numbers say which function
  it is in and which place there. An error reads them from the code after each return address (`quick` in host/zig/engine_native.zig).

V8 in a process that stays (NOTES.md, "A process that stays") builds and runs one program faster than this, as there is no Zig. With a process for each core,
the small programs are built and run natively in less time than tests/compile.sh, extensions.sh and frp.sh take in V8. What was measured is in
[NOTES.md](../NOTES.md), "Quick native builds", and "Without V8" there.

### Native servers

`bin/raisin build --serve [--templates=DIR] [--descriptor_set=FILE] [options] prog.ray [-o SERVER]` makes a program that is its own web and gRPC
server, checked as `bin/raisin serve` checks at a start. It is run as
`SERVER [--addr=…] [--journal=FILE] [--grpc=…] …`, with the other options of `bin/raisin serve`, and `SERVER --upgrade`, `--rollback`, `--backup`,
`--restore` are its own too.

- **It needs nothing but its file.** The templates, the files beside them that a page can ask for, the descriptor set and the program's flags are built in
  (host/zig/site.zig), so a changed page needs a new build, and those options are refused when it is run. A file that the *program* writes is still
  read from the disk, in that same directory.
- **Its journal** is `SERVER.journal`, beside it, unless `--journal` says otherwise.
- **serve.ray is one more unit**, and so is what it makes of the program (`prog.serve.ray`): the same thread runs them all, as in V8. The
  program's values go to serve.ray as text, where V8 hands them over as objects.
- **Backups, readers and groups** ([clusters.md](clusters.md)) are as in V8: the same options, and the same programs of raisin's own (cluster/, load/, release/),
  which are units of the file too. As all programs of a process share a thread and a heap, one of raisin's own that is to run beside the served one
  is run by *a child process*, the same file started again with `--%program=NAME`, which is asked over pipes (host/zig/far.zig).
- **An upgrade or a rollback while it serves**: it stops taking connections and requests, waits up to 5 seconds for those it has, has the switch prepared,
  and then starts the current release's program *in its own place* (`exec`), which gets the listening sockets. Connections wait meanwhile, for about 0.6 s, and
  none is refused. A gRPC request that waits longer than that for its answer is cut off (UNAVAILABLE), where a server in V8 keeps it.
  With backups, each server does that with the file that the one that leads made the release of, so all must have the same kind of processor. A request that a backup passes on just then
  can be cut off as well: clients send it again, as when a server ends. With groups, the front stays the program that it was, and makes the pages of what its groups run.
- **A journal goes over from V8's server** with `bin/raisin serve --journal=FILE SERVER`, at a start, not while it serves.
- **The admin's prompt** (`/admin/ask`) can't answer, since it needs the compiler, and says so.

It is as fast as V8's or faster: an exchange order takes 1.6 ms, not 2.0, and 2.3 with Go and Node (NOTES.md, "Native servers"). It uses a third of V8's memory or less, and its file is about 57 MB. Each release keeps that file, also at each backup and for each group.

## Guesses that can be changed

- `raisin build --serve` as the way to build a server, with its pages built in.
- An upgrade starts the new program in the same process, and cuts off gRPC requests that wait long.

- V8 from Deno's builds, not built by us, which takes long and much disk space.
- nghttp2 for gRPC, not HTTP/2 of our own.
- gRPC's messages read and written in Zig, not by lib/proto.ray.
- A cluster's Raft last.
- Whippet, though its pauses are longer than V8's for programs that keep much.
- Native programs for Linux on x86-64 first. Others need their own 30 lines of assembly code, and a computer to test them on.
- A native release keeps the whole program, not its source, which it doesn't need to be compared or run again.
- Whippet's source is downloaded, not kept in this repository.
