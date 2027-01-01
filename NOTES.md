# raisin — self-hosting Starlark → WasmGC compiler

Goal: a compiler written in a subset of Starlark that compiles that same
subset to WebAssembly (WasmGC), runtime included, with no language
additions. The runtime is *generated* by Starlark code through the
instruction-builder API (the Hoot / V8 CSA approach), not hand-written WAT.

## Layout

    host/zig/             bin/raisin: runs programs in V8, serves them, and builds native ones
                          (main.zig; design/native.md, EXTENSIONS.md)
    host/*.mjs            what a browser runs, and tests: wasmhost.mjs runs compiled
                          modules (host imports, files, argv, tracebacks), system.mjs
                          raisin's own programs, repl_core.mjs the REPL, serve_web.mjs a site
    tools/wasmcache.mjs   .ray -> __wasmcache__/*.wasm, for scripts (tests, web/build.mjs);
                          host/zig/tools.zig keeps the same files
    session/              the REPL's session, in raisin's own dialect: what an
                          input is, its code, runs, types, completions
                          ("REPL"); host/zig/repl.zig runs it in a terminal
                          (terminal.zig), host/repl_core.mjs in a browser
    system/               what raisin's own programs (session/, serve/,
                          release/) ask of their host, apart from the language
                          ("Host code in raisin"); host/zig/system.zig answers,
                          and disk.zig for its files
    cluster/              how copies of a journal agree: Raft, and what a server does
                          with it (design/clusters.md); host/zig/copies.zig runs it
    journal/              what keeps the files of a journal: backups,
                          restoring, copies to play on, the record of its releases
                          (design/journal.md); host/zig/journal.zig calls it
    release/              releases of a program: what changed between two, and
                          whether the new one can go on from the old one's
                          state, or is safe; upgrades, rollbacks, checking a
                          backup; host/zig/command.zig calls it
    web/                  the REPL in a browser (web/build.mjs assembles
                          the site; .github/workflows/pages.yml publishes it),
                          and the sites of `raisin serve` run by the browser
                          (web/serve_sw.js, a service worker)
    web/drawing.js        the shapes that a session gives, drawn by ThorVG
    web/charts.js         the charts that a session gives, drawn by Vega
                          (EXTENSIONS.md, "Drawing in the web REPL")
    web/pages/            the repository's files as pages, at their paths on
                          that site: Markdown whose code runs, and tests,
                          run in the browser (web/pages/README.md)
    lib/wasm.ray         Wasm + WasmGC binary encoder (instructions as data:
                          each a tuple (op, a, b, n, t, u), header of the file)
    lib/zig.ray          the same instructions as Zig source, for native programs
    lib/dsl.ray          code fragments (closures that append instructions:
                          seq, I, In, ...) and expression-style builders:
                          call, op, if_, while_, field...
    lib/runtime.ray      add_runtime(m): value types + core rt_* functions
    lib/builtins.ray     add_builtins(m): builtins, methods, slicing, unpacking,
                          files/argv for compiled programs, prelude primitives
    lib/prelude.ray      builtins and methods written in Starlark (min, max,
                          zip, string methods, format, list/dict extras...)
    lib/literal.ray      add_literal(m): reads a value from its repr, fast
                         (unrepr's usual path, and the server's)
    lib/unicode_tables.ray  Unicode properties (generated from Go)
    lib/proto.ray        the proto module (starlark-go's lib/proto) in
                          Starlark: descriptors, messages, wire and text format
    lib/time.ray         the time module (starlark-go's lib/time) in
                          Starlark: times, durations, Go's layouts
    lib/math.ray         the math module (starlark-go's lib/math) in
                          Starlark: Go's math package, ported
    tools/exchange_times.mjs  how long an order takes, served over gRPC
    tools/grpc/           gRPC clients for the tests, without a library
    tools/stored_compiler.mjs  renews and checks compiler/stored.wasm
    tools/gen_unicode.go  generates lib/unicode_tables.ray (the only Go left: Go's tables
                          are the data)
    tests/proto/          the proto tests' schemas and descriptor set
    compiler/lexer.ray   source -> tokens (indent/dedent, escapes, literals)
    compiler/parser.ray  tokens -> dict-based AST (format documented at top)
    compiler/reflect.ray what a program says (its reactive variables, their
                          fields), as typed structs, for serve/ (NOTES.md,
                          "A reflective API")
    compiler/descriptors.ray the schema in a descriptor set, decoded, for the
                          compiler and the type checker
    compiler/link.ray    compiling a program against a base: a module with the
                          runtime and all of the prelude ("A base for many
                          programs")
    lib/base.ray         what the base is compiled from (nothing)
    compiler/resolve.ray scope analysis: which variables closures capture (cells)
    compiler/codegen.ray AST -> Wasm module (scopes, calls, loops, closures)
    compiler/extensions.ray  hook points for extensions (EXTENSIONS.md)
    compiler/ext/         one file per extension (dir.ray: zero-arg dir();
                          reactive.ray: reactive variables; reads.ray:
                          which fields a function reads, for it; case.ray:
                          each case value created in one place; none.ray:
                          contagious None with provenance; method.ray:
                          x.f(y) for a module's function f)
    compiler/main.ray    driver: raisin --recursion --starlarkcompat compiler/main.ray in.ray out.wasm
    compiler/host.ray    all that the compiler asks of its host (read a file, write one, its arguments, a cast)
    compiler/stored.wasm the compiler, compiled: what a fresh checkout begins with
    compiler/options.ray  its options, and native.ray's
    compiler/native.ray  the same, but to Zig source (lib/zig.ray), for
                          bin/raisin build (design/native.md)
    typecheck/            static type checking and inference, in Starlark (an
                          extension: EXTENSIONS.md, "Static types"); main.ray
                          is its command line; precedence.ray, the
                          operator precedence it requires (PRECEDENCE.md);
                          mutation.ray, what reactive definitions may
                          not mutate; nones.ray, where contagious None
                          gets past the types otherwise; stalls.ray, a
                          warning for fields that silently keep their value;
                          gives.ray, whether `give` definitions fit the pages
                          and the messages that name them, or the shapes
                          that the web REPL draws (shapes.ray, chart.ray)
    host/zig/typecheck.zig  runs it: raisin check prog.ray. (A program with reactive
                          variables is checked before it runs, too: tools.zig)
    host/zig/stay.zig     raisin stay: a warm compiler and checker for the commands of
                          others ("A process that stays"); system/warm.ray warms it, and
                          system/served/ for raisin watch serve
    host/zig/saves.zig    raisin watch: a program, run again whenever it is saved
    host/warnings.mjs     the warnings in what it prints (web/pages/)
    template/             a template language in plain Starlark, independent
                          of everything else here (template/README.md)
    host/serve_web.mjs    serve.ray and the program, run in a browser
                          ("Serving in a browser")
    serve/serve.ray      a reactive program over HTTP, as HTML
                          from templates (an extension: EXTENSIONS.md,
                          "Serving reactive programs"), in raisin's own
                          dialect, compiled to Wasm (serve/main.ray, the
                          functions a host calls; serve/host.ray, what it
                          has of its host)
    host/zig/serve.zig    runs it: bin/raisin serve prog.ray; its HTTP is web.zig, and what
                          replaces a running program live.zig
    serve/grpc.ray       ... and over gRPC, served and called (EXTENSIONS.md,
                          "gRPC"); host/zig/grpc.zig, with h2.zig (nghttp2), proto.zig
                          (messages) and calls.zig (the calls kept in FILE.calls)
    host/zig/cluster.zig  several copies of the server, one of which leads
                          (EXTENSIONS.md, "Backups")
    examples/order/       its example: an order book, its pages and style.css
    examples/grpc/        gRPC examples: shop.proto, a server, a server that
                          calls another, a client with web pages
    examples/exchange/    a stock exchange over gRPC with FIX's messages
                          (fix.proto): matches orders, streams each client its
                          reports, and shows the book
    examples/demo.ray    milestone 1 demo (i64 factorial)
    tests/*_test.ray     Starlark unit tests (encoder bytes vs. spec)
    tests/runtime/        build.ray: a program made of the runtime's functions; its
                          output is in tests/golden/runtime.txt
    tests/golden/         expected outputs / error messages
    tests/compile/        plain Starlark programs, each with its expected output (.out),
                          and errors (.err) if it must fail
    tests/errors/         programs that fail, with their tracebacks (.err)
    tests/compile_one.sh  one of these (compile.sh runs them in parallel)
    tests/repl/           scripted REPL session and its expected transcript
    tests/extensions/     tests of extensions (EXTENSIONS.md): <name>.ray
                          must print <name>.out (tests/extensions.sh)
    tests/serve.sh        test of bin/raisin serve: requests and the expected
                          responses (tests/serve/order.out)
    tests/journal_serve.sh  ... and of where it keeps the events, if nobody says
    tests/called.mjs      test of programs that their host calls for each line
    tests/settle.mjs      ... and of when their journal is on disk
    tests/grpc.sh         test of its gRPC: examples/grpc/ and
                          tests/grpc/caller.ray, three servers; and refusals
                          (tests/grpc/quotes.ray, refused.ray)
    tests/grpc_stop.sh    test of its health checks, and of stopping it
    tests/grpc_cut.sh     test of the calls that are cut off when it is killed
    tests/copies.mjs      test of several copies of a server, killed and held
    tests/join.mjs        test of a server alone that becomes the first of several, and back
    tests/exchange.sh     test of examples/exchange/, and of gRPC's streams
    tests/types/          tests of the type checker: programs with their
                          expected inferred types (.ray_it.expected) or diagnostics
                          (.err) (tests/types.sh)
    EXTENSIONS.md         features beyond starlark-go, one section each
    PRECEDENCE.md         operator precedence, as the type checker has it
    tests/compile_errors/ "# error: <text>" first line; compile must fail so;
                          with a .err file beside it, the whole message is that
    tests/upstream/       starlark-go's own test files (testdata/*.ray) run
                          against raisin; see tests/upstream/README.md
    test.sh               runs everything (the parts that tests/parts.txt
                          lists, several at a time: tests/parts.mjs); uses
                          wasm-tools validate if present. ./test.sh NAME...
                          runs only those parts, ./test.sh --list says how
                          long each took last time; out/parts/NAME.txt is
                          a part's output
    tests/parts.sh        the parts that have no script of their own
    tests/stay.sh         has the commands of a test script that runs alone done by
                          a process that stays, as tests/parts.mjs has all parts'
    tests/watch.mjs       test of that process, and of raisin watch

Setup: `./test.sh`, which builds bin/raisin first. It requires Zig 0.17.1 (`pip install ziglang==0.17.1`), and Node 22.19+, 24.15+ or
25+ (the first with both WasmGC and `try_table` on by default).

`host/zig/build.sh --watch` keeps Zig's compiler running, and has it patch bin/raisin after each change
(`-fincremental`): 7 s at first, then 0.3 s, most of it to copy the 220 MB, where a whole build with LLVM takes a minute. A
program started before goes on with its own copy. Its bin/raisin runs tests/placing.ray in 1.4 s instead of 1.2.
Zig's own linker doesn't make `__start_gc_info_section`, which V8 reads. host/zig/section.s defines it, and has to be the first
object: otherwise the name is after V8's part of the section, and V8 stops at once with "Check failed: is_valid(value)".
test.sh takes the bin/raisin that is there if it is newer than the source, so also this one: `host/zig/build.sh` makes the one to test at the end.

## Encoder conventions (lib/wasm.ray)

- Instructions are tuples `("op", imm...)`; bare `"op"` is shorthand; bodies
  nest freely; `None` in a body is ignored.
- Everything is by name: locals, funcs, globals, types, struct fields, data
  segments, labels (`("block", None, "exit")` ... `("br", "exit")`; ints work
  too). Labels shadow like WAT: innermost match wins.
- Value types: `I32 I64`, packed `I8 I16` (fields only),
  `ref(T, null=False)` where T is a type name or abstract heap type
  (`"any" "eq" "i31" "struct" "array" "none" "func" "extern"`...).
  `EQREF = ref("eq", True)`.
- The types that values are made of are first, a rec group that is the same
  in every program, so that one can be given another's values
  (lib/runtime.ray's add_value_types).
- All other named types go in ONE rec group (so they can be mutually recursive);
  each is `sub final` unless `final=False`.
- `ref.test`/`ref.cast` take a reftype; nullability picks the opcode.
- Encoder checks: unknown op/name, immediate counts, int ranges, branch
  depth, balanced blocks. Stack typing is left to the engine/wasm-tools.
- `encode(m)` adds a `name` section (function, local, type, global and
  field names), so V8 errors and `wasm-tools print` show real names.

## Value representation (lib/runtime.ray header has details)

Every Starlark value is an `eqref`:

| Starlark | Wasm |
|---|---|
| int | `i31ref` if −2^30 ≤ n < 2^30, else `$Int {i64}`, else `$Big {neg, mag: $I32A}`; always normalized |
| None | `$NoneType {via, prev}`; the plain one is a global, and the only one unless the contagious-None extension gives Nones a provenance (EXTENSIONS.md). Tested by type, not identity |
| True / False | singleton structs in immutable globals |
| string | `$Str {mut hash i32, b: $U8}`, UTF-8, byte-indexed like starlark-go |
| tuple | `$Tuple {items: $Vals}` |
| list | `$List {mut len, mut items: $Vals}`, doubling growth |
| dict | `$Dict`: insertion-ordered compact dict, open addressing, index size S (pow2), entry cap S/2 |
| set | `$Set {d: $Dict}`: elements are the dict's keys (values None); shares its order, hashing, frozen flag |
| float | `$Float {v: f64}` |
| bytes | `$Bytes {mut hash, b: $U8}`: same layout as `$Str` but a distinct type; ops wrap the array in a `$Str` to reuse string code |
| struct | `$Struct {d: $Dict}`: field → value, keys sorted |
| function | `$Func` (see below); builtins as values too (`Sig.kind` ≠ 0) |
| bound method | `$Bound {recv, fn: $Func, name}` |
| null | not a value: "unbound" / "missing" sentinel |

- Strings constants: one passive data segment; per-constant lazy global +
  getter function; use `S(m, "text")` to emit one.
- `vi(n)` emits an int constant already normalized.
- Errors: `rt_fail(str)` prints `Error: msg` to stderr, calls host.exit(1).
  (With the contagious-None extension, inside one of its `try` blocks, an
  error about a NoneType is thrown as a Wasm exception instead: EXTENSIONS.md.)
- Output: bytes copied into a 64 KiB linear memory, then host.write(fd, ptr, n).
- Hashes: FNV-1a for strings (cached), murmur3 finalizer for ints,
  multiplicative combine for tuples. Lists/dicts are unhashable.
- Truthiness, `==` (deep), `<` (ints, strings bytewise, lists/tuples
  lexicographic), `in`, indexing (negative ok), `len`, `+ - * // % & | ^ << >>`,
  unary `-`, `not`, `str`, `repr`, `type`, `print`, for-loop snapshot (`rt_iter`).

## Self-hosting (milestones 4-5)

The compiler compiles itself. The compiled one is kept in the repository
(compiler/stored.wasm), and reaches a byte-identical fixpoint in two steps:

    bin/raisin compiler/stored.wasm -- --recursion --starlarkcompat compiler/main.ray out/stage1.wasm
    bin/raisin out/stage1.wasm -- --recursion --starlarkcompat compiler/main.ray out/stage2.wasm
    bin/raisin out/stage2.wasm -- --recursion --starlarkcompat compiler/main.ray out/stage3.wasm
    # stage2 == stage3

The stored one only has to be able to compile the sources as they are now, so it is renewed (`node tools/stored_compiler.mjs`)
only when they begin to use something that it can't. "Without Go" says more. Programs are compiled, and kept, with

    bin/raisin [--globalreassign] [--recursion] prog.ray [-- args...]

That (host/zig/tools.zig) keeps prog.ray's module in __wasmcache__/prog[.<options>].wasm
next to it, with a header (a custom section, "raisin.cache") recording
what it was compiled from: a hash of the compiler's Wasm (Python's magic
number), the source path as given (it is in tracebacks), the options, and
the mtime and size of every file the compiler read (the program, every
module it load()s, the descriptor set). If any of that differs, it is
recompiled and rewritten atomically; if the cache isn't writable, the
program is just compiled in memory. The compiler itself is
compiler/__wasmcache__/main.recursion.starlarkcompat.wasm, built by compiler/stored.wasm (stage1)
whenever a .ray file under compiler/ or lib/ changes. `--compile`
compiles without running (python -m py_compile); `--compiler=FILE.wasm`
uses another compiler. What all programs have in common, the runtime and the prelude,
is lib/__wasmcache__/base.whole.wasm, compiled the same way ("A base for many programs"). A single test, e.g.:

    bin/raisin tests/extensions/reactive_basic.ray < tests/extensions/reactive_basic.in | diff tests/extensions/reactive_basic.out -

The test scripts compile and run every program that way (RUNFLAGS: more
options for raisin, e.g. --compiler=out/stage2.wasm). test.sh checks
the fixpoint.

What it took beyond milestone 3.5:
- `%` formatting (rt_format: %s %r %d %i %x %X %o %c %%, tuple/single/dict
  args), `sorted(key=, reverse=)` (stable merge sort), all/any,
  str.elem_ords(), fixed-arity builtins as values (`key = len`).
- load(): all reachable modules compiled into one Wasm module; per-module
  names ("m<id>.name", main unqualified); loaded names resolved statically
  (calls stay direct); init<id> functions run once; cycles, missing and
  `_private` names are compile errors.
- Freezing: a loaded module's globals and function values are deep-frozen
  (lists/dicts/functions carry a `frozen` flag) when its init finishes;
  mutations fail like starlark-go ("cannot insert into frozen hash table").
- 64-bit safety in the compiler's own source: no `1 << 63`/`1 << 64`
  (_check_range, MIN_I64), lexer range-checks literals before multiplying.

## Compiler

    bin/raisin --recursion --starlarkcompat compiler/main.ray -- [--globalreassign] [--recursion] prog.ray out/prog.wasm
    bin/raisin out/prog.wasm [-- args...]     # runs top level
    bin/raisin [--globalreassign] [--recursion] prog.ray [-- args...]   # both, cached

- Written in plain Starlark. It started out in a subset (no %, lambdas,
  closures or comprehensions) so the front end could compile itself early
  on; now that the compiler supports all of those, its sources use them
  where convenient (comprehensions and nested defs in codegen.ray, %
  formatting in lib/). The one rule left: the compiler's own code must not
  depend on starlark-go-only behavior, since stage2 runs it compiled.
- Each top-level `def f` -> Wasm func `f_f`, all eqref params/result. Calls
  are static (callee must be a def'd name): keyword args, defaults, `*args`
  packing resolved at compile time. Defaults are evaluated when the def
  executes, stored in globals `d_<f>_<param>`. With keyword args, arguments
  go through temps to keep source evaluation order.
- Dialect: starlark-go's defaults, set aside: by default no rebinding a
  top-level name, no while loops, no if/for/while at top level, and no
  recursion. Three flags, on the compiler, bin/raisinhost and the REPL:
  - `--globalreassign` (starlark-go's AllowGlobalReassign: its options
    GlobalReassign, While and TopLevelControl together). Without it,
    binding a top-level name twice (`x = 1; x = 2`, `x += 1`, a def or load
    of a bound name) is a compile error with starlark-go's message
    ("cannot reassign global x declared at ..."), a top-level use refers to
    the module variable even before its assignment (a run-time "global
    variable x referenced before assignment"; a loaded name read before its
    load: "local variable ..."), `while` is "this Starlark dialect does not
    support while loops" and a top-level if/for/while "... not within a
    function". With it: rebinding allowed, top-level uses resolve in source
    order (a use before the first binding is the builtin, or "undefined").
    Code: bind_top, check_control and e["preload"] in resolve.ray.
    Functions too: a top-level function is called statically by name, but
    one whose name is bound more than once at top level (another def, an
    assignment, a for target, a load) is a module variable instead: each
    def makes a closure where it runs and assigns it, as a nested def does,
    and calls go through the value (rt_call). Functions bound once are
    compiled exactly as without the option, so it costs them nothing. Code:
    redefined_funcs and s["redef"] in declare_module (codegen.ray). The
    recursion check doesn't follow calls of such a function (they are not
    statically known). tests/compile/redefine.ray. (A def inside a
    top-level if or loop is such a variable too.)
  - `--recursion` (starlark-go's Recursion). Without it, recursion is
    rejected at compile time, so compiled code pays nothing at run time
    (starlark-go checks at run time): a cycle of statically known calls
    (top-level and loaded defs, and nested defs bound only by their def) is
    "function f called recursively" at the call closing the cycle.
    Recursion through function values goes unnoticed, and a cycle is an
    error even if never taken (compiler/recursion.ray).
  The compiler and the tools are recursive: they run as `bin/raisin
  --recursion ...`, and the compiler is compiled with `--recursion`. Test
  programs that need an option say so with a line `# option:globalreassign`
  or `# option:recursion` (tests/compile_one.sh, compile_errors.sh and
  extensions.sh pass the flag to both sides, as tests/upstream does for
  starlark-go's own chunks). The prelude is always compiled with all
  options on. The REPL passes `--repl`, which lets `_` be rebound.
- Module variables: globals `g_<name>`; locals: Wasm locals; both null until
  assigned; reads check with br_on_non_null and fail with
  "local/global variable x referenced before assignment".
- Comprehension variables get fresh locals `%cN.name` (own scope).
- `for x in range(...)` compiles to an i64 counted loop (no list); other
  loops iterate a tuple snapshot from rt_iter.
- Loops: block "brk" { loop "top" { ...; block "cont" { body }; advance } };
  labels shadow, so break/continue always hit the innermost loop.
- Conditions compile to i32 directly (comparisons, and/or/not) instead of
  boxing a bool and testing it.
- Builtins: print fail len str repr type bool int list tuple dict range
  enumerate ord chr abs sorted read_file write_file argv (generated), plus
  the prelude's (all any min max zip reversed hasattr getattr dir set bytes
  struct). Methods: METHODS in lib/builtins.ray, plus the prelude's _m_*.
- Compiled code is ~4-5x faster than raisinhost on call-heavy code, unoptimized
  (note raisinhost here uses starlark-go's generic int path).

## REPL

    bin/raisin repl [--compiler=FILE.wasm]

Replay design: the session is the list of accepted inputs; each new input
is appended, the whole session recompiled by the self-compiled compiler (in
the same process, module cached) and run, and only output past what
was already printed is shown. Sound because Starlark is deterministic and
hermetic (read_file/write_file are replayed too). About 30 ms per input once
V8 has warmed up the compiler, and as much again for its type check: the
session is compiled against a base ("A base for many programs").

- An expression that isn't a call of print, write_file or fail is taken
  as `print(expr)` (its value also saved in `_`), and the session holds it
  so (.history shows it), since the compiler rejects such a statement at
  the top level (EXTENSIONS.md); a call of a method that changes a
  collection (`x.append(3)`) prints its repr (unless None) and sets `_`.
- The session is one file in the default dialect, so rebinding a
  top-level name in a later input is an error, as within a file, and so
  are top-level for/if, while and recursion; `_` is exempt (compiler
  --repl). `bin/raisin repl --globalreassign --recursion` passes the
  flags on, and `--descriptor_set=FILE` the proto module's descriptor set
  (to the compiler and the type checker). Contagious None is on unless
  `--starlarkcompat`, as everywhere, and by default it type checks each
  input (`.check on`, as the browser REPL does; `--checkdefs` only those
  that define a function, `.check defs`; `--nocheck` none, but for a session with
  reactive variables, which is always checked); an unknown option
  prints the usage.
- A failing input (compile or runtime error) is dropped, so state stays as
  before it; errors and tracebacks are mapped to `<input N>:line:col`,
  and the positions printed values hold (`provenance(x)`'s `"file",
  line, col`) to `"<input N>", line, col` (session/updates.ray).
- Blocks (first line ends with ":") end with an empty line; open brackets,
  triple-quoted strings and trailing backslashes continue on "..." lines.
  A "..." line starts indented (next_indent in session/text.ray):
  as the line before it, and one more tab after a line ending in ":"; not
  inside a triple-quoted string. The indentation is typed into the line
  (terminal.zig's in the terminal, the input's value in the browser),
  so backspace removes it and the following lines follow suit; a line left
  with only the indentation ends the block. tests/repl/indent.mjs.
- Pasting text copied from a REPL session (a line starts with ">>> ")
  enters the lines typed there, without their ">>> " and "... " prompts,
  and drops the lines the REPL printed (pasted_input in
  session/text.ray). The browser gets the text from the paste event; the
  terminal turns on bracketed paste, and types the lines filtered from
  what comes between its two marks. Piped input, and a
  terminal without bracketed paste, are taken as typed.
  tests/repl/paste.mjs.
- load() paths are relative to the current directory (the session file is
  `.raisin-repl-<pid>.ray` there, removed on exit).
- Cost of replay: slow computations entered earlier rerun on every input.
  The alternative, one module per input that imports the globals of the
  earlier ones, would now be a small step from the base; but what an input
  that fails has changed would have to be undone, and new definitions of
  reactive variables given to a program that runs.
- Commands: .help .history .snapshot .reset .quit (.edit N in the
  browser). .snapshot replaces the updates of reactive variables at the
  end of the session with the state they leave (EXTENSIONS.md, "Reactive
  variables"), as its program gives it: replays get cheaper.
- The program of a session with reactive variables stays alive after its
  last input (wasmhost.mjs's `opts.keep`), and an update is given to it as a
  line; any other input makes a new program, which takes its place.
- The session is session/, a raisin program that is compiled when needed, as
  the type checker is: session.ray, what each input and command does;
  text.ray, what kind of input a text is, from tokens of its own (it must do
  with text that doesn't parse); program.ray, the inputs as one program, and
  its runs; feed.ray, what of its change feed is shown; updates.ray, an
  update as a line, and positions; complete.ray and marks.ray, for the
  browser. host/repl_core.mjs only calls it, and loads the Wasm.

### In a browser

https://raisinlang.github.io/raisin/ (README.md links it): web/index.html is a
terminal over web/repl_worker.js, a module worker running the same session
as `raisin repl` (host/repl_core.mjs, system.mjs and wasmhost.mjs use no
Node-only API, node:fs being only the default file access), as session.wasm,
with the compiler as compiler.wasm. The page has a session.wasm of its own for
what it needs at once: indentation, and pasted text (web/session_text.js). The same site shows each file of the repository at
its path, sharing the REPL's worker, text field and GitHub code
(web/pages/README.md). Differences from the terminal REPL:

- Files are in memory: write_file, then read_file or load() of the file.
  The output is the same: tests/repl/browser_mode.mjs runs
  tests/repl/session.in this way (test.sh, and the Pages workflow before
  deploying).
- By "raisin" at the top is the number of the workflow's run that built the
  site (web/build.mjs), so that a page shows whether it is the newest.
- The session is saved in localStorage (web/repl.js): a journal of the
  inputs accepted (Session.journal(): as compiled, so restoring needs no
  re-classifying), the files in memory (load() is compiled before the
  replay's write_file() runs), the dialect, the screen and the ↑/↓ lines.
  Opening the page again restores it with one replay (Session.restore());
  a journal that no longer runs (say, after a compiler change) is dropped,
  with its error. .reset clears it but not the screen, where the inputs
  before it stay as text that can't be edited (the new session gives out
  their numbers again); tabs share it (the last save wins). The
  reset button clears both.
  tests/repl/browser_mode.mjs checks that a restored session.in is the same.
  After .snapshot, the journal holds the snapshot in place of the updates
  it replaced.
- Type errors are marked in red in what is typed, with the type
  checker's message (and its notes) shown when the pointer is on a mark.
  diagnose in session/complete.ray runs the checker on the
  session plus the input being typed, as .check does, and returns
  [{line, from, to, message}]. The checker reports a position only, so
  diagnostic_range (session/marks.ray) picks what to mark from the text: at an operator, it
  and its operands; at a ".", the attribute; else the name, number,
  string or bracket there. For an input that doesn't parse (yet) it
  returns null, "can't tell": the lines entered keep their marks; [] (no
  type errors) clears them, so a mark made while a block was incomplete
  (an update one field short) goes once it is complete.
  The worker sends the marks of the input so far with each line it echoes
  (kept with the screen saved), and answers {type: "check"} for the line
  in the input field, which web/repl.js asks 200 ms after the last edit.
  An <input> can't color part of its text: when the line has marks,
  #marks shows it over the field, whose own text is then transparent; any
  edit removes the marks until the next check. The marks block nothing
  themselves, but the page starts with `.check on` (Session's `checking: true`), as the
  terminal REPL does, so an input with type errors (a def's body too) is
  reported and not run when entered, as is an edit (Session.edit) that
  would give one; `.check defs` checks only defs, `.check off` nothing.
  tests/repl/types.in, tests/repl/edit.mjs. tests/repl/diagnose.mjs.
- Earlier inputs can be edited (a definition, say, which retyping can't
  change in the default dialect): clicking an input's lines, or `.edit N`,
  opens it in a text box in its place (Enter indents as "..." lines do,
  Tab completes as in the input field, Shift-Tab dedents, Ctrl/Shift-Enter
  runs, Esc cancels). Its completions come from the session before that
  input, with the box's lines above the cursor's as the block it is in
  (Session.complete's `at`: {num, lines}). edit in
  session/session.ray replaces input num with src (an empty src removes
  it), trying the same forms as a new input (forms and _attempt,
  shared with submit), and replays the session with the inputs after it
  unchanged; if it fails (the input, or a later one that used the old
  version) nothing changes and the box shows the error. The inputs keep
  their numbers. The page then redraws the screen from its transcript:
  each input as typed and what it prints now. For that, run(split = True)
  (session/program.ray) splits the output per input: the code of each ends
  with a print of a marker, and feed.ray puts one where the program asks for
  the line after an update; if that run fails or the pieces don't add up, the plain run
  is used and the output goes with the last input. The page keeps each
  echoed line's input number (data-num, and in the screen saved); the
  worker reports it with the prompt (`accepted`). tests/repl/edit.mjs.
  An input the session refused (a def or a reactive definition with type
  errors, or one that failed) opens the same way, from its echoed lines
  (which carry a key of their own, data-refused, and entry[4] in the
  screen saved; not a command's). The key holds the number the input had
  (the worker reports it with the prompt, `refused`), so running the box
  adds it in its place, after the inputs numbered below it, and replays
  the session as an edit does (insert: a number taken or not given
  out, as after .reset, gets a new one, at the end); the screen is redrawn
  the same way. A key saved without a number enters the text as a new
  input, line by line. (Completions come from the whole session.)
- Stop terminates the worker (a long computation) and restores the session
  without that input; Stop during a restore drops the saved session. A
  change of dialect (--globalreassign, --starlarkcompat) starts over. Then too, as after .reset, the inputs on
  the screen can't be edited any more.

- Signed in to GitHub (with a token), the session is a file of its own in a
  pull request, repl/<a random name>.ray: committed there as it changes, and
  opened again by running it (Session.start). web/github/, with
  its own README.md; web/repl.js and web/repl_worker.js call it.
- Control-click on a name shows its definition, a builtin's in lib/ as it is
  on GitHub, in a pane where it can be changed: that goes in the same pull
  request (web/github/definitions.js, viewer.js). definitions.js finds
  builtins by how lib/ writes them (`add_func(m, "rt_len"`, `method("append"`,
  `def _m_split`, `_mod_math__sqrt`): keep it in step.

Locally: `node web/build.mjs` (into out/site; builds the compiler if
needed), then `python3 -m http.server -d out/site`.

### Host code in raisin

What a host does around programs is written in raisin where it can be, so
that each host (bin/raisin, a browser) only does what a program can't. So far:
serve/, session/, release/ and journal/.

- Such a program has functions that its host calls by name
  (system/host.ray's `entry`; `test_catch`, which hands them over, is only
  there with the compiler's `--test`), and asks its host questions through
  its files, under /%host/. These are no part of the language: they are
  modules in system/, which only raisin's own programs load, and nothing
  answers them in a program that people write or a REPL session (reading
  /%host/... there is reading a file that doesn't exist). So a new
  low-level capability goes in system/ (or in serve/host.ray, if only the
  server's hosts have it), not in the builtins.
- system/programs.ray: running a compiled program with given input, and
  one that lives on to be given more. host/zig/system.zig and host/system.mjs answer it
  (Programs), and run a raisin program for their host (Raisin).
- Files that a crash can't leave half changed (design/journal.md):
  - A reactive program says which files should be there, in variables whose
    names end with _file (system/wanted.ray). system/make.ray runs it, and has
    what one event changed be made on disk all together, before it returns
    what else changed.
  - system/files.ray does that (change), and has the files that lines are
    added to (open_log). host/zig/disk.zig answers it: each question is one
    thing to the system.
  - tests/files.mjs runs them on a pretend disk (tests/disk.mjs), whose power
    it cuts at each question. What wasn't synced is then lost, kept or kept in
    part, and each name on its own, whatever order they were given in. That
    is stricter than ext4 or APFS are. What it found: a file's name may be on
    disk before those of others given earlier in the same directory; a moved
    file is only there for sure once both directories are synced; and a
    directory has to be on disk before anything is moved into it. A program
    that was stopped may also leave what was done but not synced, so what is
    found has to be synced before anything counts on it.
- What keeps a journal's files is journal/ (design/journal.md), which
  host/zig/journal.zig calls. It was about 1,900 lines of JavaScript that each
  made their own sequence of steps safe. What runs programs is still
  JavaScript. Loading journal/main.ray takes about 55 ms at each start with
  --journal. Adding an event takes about 25 µs more than from JavaScript. Reading
  a call's arguments as JSON takes 10 µs even if there are none, so the calls
  that each event makes give them as text (tellJournal).
- tests/journal_files.mjs cuts the power at each step of a backup, a restore, a
  release that begins, a switch to one, a segment, a snapshot, a saved state and
  of adding events, on the same pretend disk. It also finishes switches that a raisin from before
  that left half done. A lock that a process made just before the power was cut
  may be there and empty: it counts as nobody's.
- Releases, upgrades, rollbacks and checking a backup were about 1,700 lines of
  JavaScript, and are now Raisin too (journal/recording.ray, release/), so that
  each host has them. A host only runs a program apart when asked
  (system/apart.ray), and keeps contents by their hash: states can have many
  megabytes, which a program wouldn't read quickly. With 20,000 events, a rollback takes
  4.1 s as before, an upgrade 1.8 s; a start with --releases takes
  0.1 s more (1.25 s). release/ is only loaded when it is asked.
- A call's arguments are JSON, which the program reads at about 3 MB a
  second; as text (Raisin's tell) it splits them at 25. So release/ is given
  a rollback's events as text: 30,000 of them take about 1.5 s more than
  when it was JavaScript, of 9.

### Serving in a browser

The REPL page's `.serve NAME` (or the "a web site" button, not
shown on phones and tablets: `.serve spa`)
opens examples/NAME/ (spa, order, payment, tasks) in a new tab as
bin/raisinserve would serve it, but with no server: the browser runs it
all, in a service worker, and keeps the site's data.

- serve.wasm is the same Wasm bin/raisinserve runs (EXTENSIONS.md,
  "Serving reactive programs", "How it is made"): serve/main.ray, compiled
  by raisin itself with `--test --recursion` (tools/wasmcache.mjs's
  compileServe). system/host.ray and serve/host.ray have what serve.ray needs of its host:
  `json_encode` and `json_decode` in raisin (tests/serve/host_json.ray
  prints what they make of JSON as starlark-go's lib/json did; decode
  reads the JSON as the text of a Starlark literal, then unrepr()s it,
  which keeps it typed), and the rest by asking the host through the one
  channel a compiled program has, its files: a write to
  /%host/<question> asks, a read of it answers ("+" text, or "-" for None).
  `converse` is the one that talks to the program: lines to write, and all
  that it prints for them.
- Calling serve.ray again and again: a compiled module runs its top level
  once (main). serve/main.ray's last line is `test_catch(entry(FUNCTIONS))`:
  the host (wasmhost.mjs's `opts.entry`) keeps the function given to
  test_catch instead of calling it, and calls it (the test_call0 export)
  for each call afterwards; the instance, and serve.ray's state in the
  closure, live on. The call comes as JSON in /%host/request (`{"fn":
  "handle", "args": [request]}`; or, for two strings, as plain text: "!name",
  a tab, the one, a tab, the other), its value goes to /%host/response and
  the body to /%host/body. A function that leaves something to do for after
  its answer writes /%host/later (only gRPC's does, not here).
- The program (host/serve_web.mjs, the WebServer): compiled by
  compiler.wasm and type checked by typecheck.wasm with the templates'
  forms, as raisin does, when the site starts (the Wasm is kept, with the
  hashes of the files it came from). It can't wait for its next line
  of input (no thread to block in without SharedArrayBuffer), so it is
  called instead: once its top level has run it hands the host a function
  that applies the lines there are (`opts.keep` of wasmhost.mjs's runModule;
  EXTENSIONS.md, "The change feed"), and lives on in between. serve_web.mjs
  calls it with the lines serve.ray sent (`.echo` is done here),
  then with "\0dump", which gives the state after them, to keep. A site that
  starts gives the program that state ("\0restore"), then "\0changes": what
  it prints from then on, and what its top level did, serve.ray reads as
  startup's. The snapshot is the journal, so an exchange costs writing the
  whole state. A snapshot that no longer fits the program (it changed) is
  dropped, with a note in the console.
- Kept in IndexedDB (database "raisin-serve", keys "<name>:<key>";
  service workers have no localStorage): the program's state, the admin's
  history (the files under the data directory), the cookie jar, the key
  that signs cookies, the program's Wasm. The site outlasts the tab, the
  worker (which the browser stops when idle: the next request starts the
  site again from what was kept) and the browser. `serve/NAME/.reset`
  forgets it.
- Cookies: browsers drop the Set-Cookie of a service worker's answers, so
  the WebServer keeps the cookies serve.ray sets (session, messages,
  transaction) in a jar of its own and sends them with each request.
  Password hashes and signatures are auth.go's (PBKDF2-SHA256, 200,000
  rounds; HMAC-SHA256), in JavaScript: crypto.subtle answers only
  asynchronously, and serve.ray asks mid-request (signing up takes ~2 s).
- Paths: a raisinserve site is at the root of its host (`/pick_time`,
  `action="/appointment_request"`); here it is under serve/NAME/, so the
  worker gives serve.ray paths without that, and puts it back in front of
  root-relative href, src, action and url() in HTML and CSS, of a
  redirect's Location, and takes it off a Referer (host/serve_web.mjs's
  rebase).
- web/serve_sw.js is the worker (a module worker, scope serve/): one
  request at a time per site, as raisinserve. Before it is installed, the
  static host answers serve/NAME/ with web/serve_start.html, which
  installs it and loads the page again. web/build.mjs puts each site's
  files under apps/NAME/ (listed in apps/NAME.json).
  Starting a site fetches all of them at once; GitHub Pages may answer some
  of a first visit's with 503, so the worker asks for those again (get()).
- Alarms (a program's `alarm`) fire on the next request after they are
  due (tick before each), not on their own: nothing runs between requests.
- Not covered: gRPC; a site's own pages linking elsewhere on
  the host by root-relative URLs in JavaScript (only HTML and CSS are
  rebased).
- Tests: tests/serve_web.mjs (in test.sh), in Node: tests/serve.sh's
  requests of examples/spa/ must get tests/serve/spa.out's answers, a
  restart included. tests/serve_crawl.mjs (in test.sh) serves each
  example program so, follows every link from / and /admin (once for each
  path and set of query names) and posts every form (filled in from its
  fields, empty, with each named button and each select's options),
  twice (the second time with the members the first made), as an admin
  where /admin is for admins: none may fail, answer 5xx or show a
  traceback. About 2,700 requests, under a minute; it reaches what
  tests/serve.sh's requests don't (a None planted in the admin's JSON
  export: tests/serve.sh passes, the crawl fails).
- How well the checks find bugs: tests/mutate_serve.mjs (not in test.sh;
  ~25 minutes for 48 mutants) plants one bug at a time in serve.ray (drop
  a `?? default`, a `.get` default, a test for None; a typo in a key, in
  a `.get` key; `return None`) and runs the type checker (default, and
  `--lax_any`) and the crawl on each. Its first run (8 of each kind):
  default 18 of 48, `--lax_any` 20, the crawl 15, any of them 29.
  `--lax_any` missed one the default found; the types found no key typo
  (a dict literal's record type is open: a key read that nothing stores
  extends it), the crawl 6 of 8; a `.get` typo (always None) none.

### A reflective API (compiler/reflect.ray)

What the tools that read programs (serve.ray, its admin, grpc.ray) need
to know of a program, as structs, from one module: `program(src, path)`
(its reactive variables, in order, and every name it reads),
`parse_value(text)` (a literal's value: `[v]` or `[]`) and
`template_lists(src, path, known)` (what field templates over names the
program doesn't define were expanded to). Their types are
compiler/reflect.ray_t: `Program`, `Var`, `Field`, `DeleteRule`, `Pos`.

- Why: the tools walked the parser's ASTs themselves. An AST is dicts of
  mixed shapes, which the checker can only see as Any, and in raisin's
  dialect, where serve runs, as maybe-None everywhere: hundreds of errors
  that are a tripwire, not a check (tests/typecheck_all.sh), and key
  reads it can't check at all (--persist: 3 of ~1,020 were checkable).
  A struct is a closed, row-typed record: a client of reflect.ray is
  checked field by field (`v.feilds`: "struct has no field 'feilds'
  (did you mean 'fields'?)"; `v.name + 1`; a bool used as a str).
- One shape per query, facts not policy: a Var says what is written
  (names read, in the order of a walk of the AST, unfiltered; names whose
  fields are read; the literal value; the block's named fields, each with
  its end-of-line comment, id field flag, the x of an `x.id` value),
  never what a tool concludes from it (which names are reactive, which
  relation is implicit, whether a delete rule fits the key): that stays
  in the tool, typed. Absence is `[]` or `""`, never None, so it is the
  same in both dialects and a client needs no `??`.
- The AST stays inside: the walking is portable code (no `??`, `is`),
  checked with --starlarkcompat (ok; with --lax_any ok; in raisin's
  dialect it has the AST's errors, which a client that loads it counts).
  A literal's value is Any (not Data: the checker can't see that what
  the AST gives is data).
- Clients: serve.ray's `analyze` (the reactive variables' table: what
  each reads, its fields and their types, key, delete rule, docs) and
  `_list_template_fields`, the read-back of a value's text in `exchange`,
  grpc.ray's `plan` and `request`; neither loads parser.ray any more.
  The type checker's errors in serve.ray's own lines went from 159 to
  131 (`analyze` and its AST helpers from 35 to 1, in the `info` dict it
  builds) and in
  grpc.ray's from 15 to 9; reflect.ray adds 23 where serve loads it
  (tests/typecheck_all.expected: serve.ray 481 -> 476, grpc.ray 496 ->
  485, main.ray 497 -> 486). The switch caught a bug of its own making:
  `x = parse_value(...)` in grpc.ray's `request` reused a name that a
  loop below it holds a str in (`--lax_any`: "for loop over it:
  expected list[Any], got str"); the AST's `.get("val")` it replaced was
  an Any, which hid such a mix.
- The same for serve's own table (step 3): what `analyze` says of each
  reactive variable is a struct, `Reactive` (serve.ray_t; made by
  `_reactive`, whose defaults fill what a kind of variable doesn't have:
  `key_of` "", `delete` [], `errors_of` "", `default` []), not a dict
  with optional keys read by `.get(k, default)` and `is None`. And the
  ways into the program's values (`_id`, `_members`, `_find`,
  `_public`) are declared, so their callers are checked against one
  type, not each other's. serve.ray's own lines: 131 -> 123 errors; what
  goes away is mostly confusion between records of different shapes
  (`humanize()` "expected str, got int", "loop variable 'f': expected
  int, got str", `_find()` "expected dict[str, _]" at 12 calls), and
  what is left of the table's errors is at its edge: the forms'
  types, which come from template.ray untyped
  (tests/typecheck_all.expected: serve.ray 476 -> 468, grpc.ray 485 ->
  477, main.ray 486 -> 478). Writing it, a replacement of
  `.get("transaction", False)` by `.transaction` also caught
  `server.get(...)` (server is a dict): the checker said so at once
  ("dict[...] has no method 'transaction'").
- Not here: the checker's own walk of programs (typecheck/), which needs
  the whole AST; expressions as values (opaque handles): no client needs
  one yet.
- Tests: tests/reflect_test.ray (in test.sh, with the unit tests): cases
  of each field, and the served programs' reflection, kept in
  tests/golden/reflect.txt (`--update` rewrites it).

### Checking raisin's own code: the plan

The goal: in as much of raisin's implementation as possible (serve,
template, the compiler, the checker: raisin proper, not throwaway), a
change that type-checks can be made without fear, and it is clear which
changes need tests.

- One discipline, conservative: a checked module has 0 errors, in
  raisin's dialect. No counts of expected errors, no tripwires: a module
  is either checked (0) or not yet. When the checker can't tell, it says
  so, and the code narrows (`type(x) == "list"`) or casts.
- Run-time failures come only from `cast` (EXTENSIONS.md, "cast()"):
  its target is a constructor, checked in constant time, and what it
  says of a container's elements is what the value's are. A None is an
  ordinary value (contagious None), handled with `??`, as everywhere.
- What can never be escaped, even by a cast: a reactive definition that
  mutates, a function kept in a reactive value (across transactions).
  A way around either is a bug in raisin (sanity and security).
- What can't be checked is as small as possible, ideally one bucket:
  the run time's `cast` and the builtins that make data of unknown
  shape (`unrepr`, JSON, what the program prints). Users don't see it.
  Declarations are kept to a minimum: the checker's own plain data (a
  number's bounds, the proto schema, what forms post) has a few, in small
  typecheck/*.ray_t files; nodes have none.
- The biggest source of what can't be checked is the syntax tree: dicts
  told apart by "kind", in about 620 places (parser, resolve, codegen,
  the extensions, template.ray, the checker). The plan gives the checker
  two things, and no more: a family of record dicts told apart by a
  "kind" literal (two nodes of different kinds join into the family;
  `n["kind"] == "call"` narrows n; an entry is read only after
  narrowing, but for those every kind has), and recursion through the
  family's name (unification stops at the name; no equirecursive
  types, which are costly and fragile). The family is named by a
  convention, not a declaration: the dicts that the parser's
  `node(kind, t)` makes; each kind's entries are inferred from where its
  nodes are built. A prototype first (reflect.ray, field_template.ray),
  then go/no-go. The fallback, if even that is too much: children typed
  as data, with a cast or a type() narrowing at each step.
- The compiler stays valid Starlark (starlark-go bootstraps it), not a
  fork of the language: `cast` and `type()` narrowing are both portable.
- Steps: (1) `cast` (done); (2) the checker treats an unknown as data,
  conservatively, and serve/* reaches 0 (its counts go); (3) the
  syntax-tree prototype; (4) the rest of raisin, module by module; (5)
  what needs tests written down, and the mutation harness
  (tests/mutate_serve.mjs) to measure what the checker alone catches.
- Which changes need tests (sharpened in step 5, below): one to checked code is safe from None
  mistakes, mutation and functions in reactive values, typos of fields and
  keys, and values of the wrong type; it needs tests for what it does
  (output, order, policy). One that adds or moves a cast, or changes
  the bucket, needs tests of that path.

Progress on step 2 (December 2026). serve/serve.ray went from 468
errors to 372 (grpc 477 to 381, main 478 to 382), with --lax_any still
ok everywhere and no new error elsewhere:
- A local whose type a def asks (`v = d.get(k)`, then `type(v) ==
  "NoneType"`) was Any (_type_tested). Now, assigned once (a plain `=`)
  and told apart from None or from one type only, it keeps the type it
  is assigned, which the test narrows. Assigned more than once, or told
  apart from several types (`t = type(v)`, or `type(v) == "dict"` and
  `type(v) == "list"`: _type_dispatched), it stays Any: it holds values
  of several types (a walk over a tree, `v = todo.pop()`).
- `x[0]` (an int index) narrows like `x["k"]`; the right operand of
  `and`/`or` is checked under what the left one says (`type(x) ==
  "NoneType" or type(x[0]) == ...`); a type test of a value of a known
  type that names another (a dict's value of several types, inferred as
  one) narrows to the type named.
- A parameter told apart from None only (`if type(s) == "NoneType":
  return`, and nothing else) keeps its type too: T | None, which the
  test narrows; told apart from a type, it takes values of others, and
  stays Any. serve 372 to 316 (grpc 325, main 326).
- It found a None bug in template.ray's _form_id (`<input name>` with
  no value: name[0] of None), fixed; and one in parser.ray (`a["name"]
  == "id"` for a positional argument, whose name is None: None == "id"
  is None in raisin's dialect, an if of it an error), fixed in step 4
  (parser.ray's _named; there the names come from a struct block's
  fields, so it couldn't fire yet).

What is left of the 316, roughly: the syntax tree (about half: the
nodes are one record merged across kinds, recursive positions Any,
generic walkers over any node), template.ray's form_types results, and
serve's `server` dict and its parameters whose type serve tests (Any,
None included). So step 2 can't reach 0 without step 3: the counts stay
a tripwire until the syntax tree is typed.

Progress on step 3 (December 2026): the prototype.
- First tried: recursive types in general (a dict's entry that holds
  the dict became an equirecursive `mu`). It typed the recursive
  positions but changed no error count, and touched unify, lower,
  generalize and every constraint that looks at parts; set aside.
- Then the node family (unify.ray, "Families"; infer.ray's
  _family_of, _kind_narrow; tests/types/err_families.ray). A def named
  `node`, unannotated, whose dict literal's "kind" entry is one of its
  parameters, makes the family of its module: its nodes are of type
  `fam`, with the family's id and the kinds the node may be (a literal,
  or several joined, or any). An entry written to a node of a known
  kind is that kind's; one written to every node (`pos`), shared. A
  test of `x["kind"]` (or `x.get("kind")`, a local assigned it, `in`
  a tuple, `or`, also of an entry: `e["fn"]["kind"]`) narrows x; a
  read of an entry no kind written has is an error, and one read before
  the kind is tested is one too. A def's parameter whose kind it tests,
  in a module that doesn't make nodes, is a node of the one family it
  sees (resolve.ray, reflect.ray). Assigning a node to a variable keeps
  its own kinds (the variable's are a copy). Only in raisin's dialect
  (contagious None, not lax_any): typecheck_all's --starlarkcompat
  sweep is unchanged, but for serve, 5 errors fewer each.
- What it took in the code (raisin's dialect, counts with MAX_SHOWN
  raised): reflect.ray from 30 errors to 1, field_template.ray from 39
  to 27 (25 checked alone), parser.ray 18 to 8, resolve.ray 84 to 82.
  No declaration. Edits: parser.ray's `text(t)` (a token's text as a
  str: a token's "val" is a name's, a string's, an int's value or None)
  at 21 places; in reflect.ray a `_text(x)` helper at 8 places of its
  generic walkers and 2 kind tests. The checker: about 490 lines.
- Why field_template.ray doesn't reach 0, and what remains: it doesn't
  load parser.ray, so checked alone it sees no family (a load of the
  family's module, or a declaration, would do); its generic walkers
  read an Any narrowed to a dict, whose comparisons are bool | None;
  dict keys built from names are Any | None; and positional arguments'
  "name" is None (the parser bug above: real None cases). reflect.ray's
  last error is field_template's: its expand_field_templates reads an
  entry of a node before testing its kind. Resolve.ray's scopes are
  dicts with a "kind" too (not nodes).

Progress on step 4 (December 2026), one module and one PR at a time,
leaves first; counts in raisin's dialect with MAX_SHOWN raised:
- template/template.ray 71 to 0. Tokens are made by node(kind, line,
  form); bounds by small top-level helpers (_least, _most, _either),
  not lambdas over builtins (which lose the types); _read fails at once
  on a template that isn't a string. The checker: three ways a dict's
  entry lost its type (an entry passed where None is fine was settled as
  not None; a def's own result entries were shared between calls of a
  generic def; a local tested against None and assigned twice lost its
  None), tests/types/entries_kept.ray. serve 321 to 236.
- compiler/lexer.ray was at 0. parser.ray 8 to 0: implicit_id through
  _no_id and _named; parse_on_def keeps the name in a local. The
  checker: d.get(k, default) on a dict of known values is of the values'
  type (was Any). serve to 228.
- compiler/resolve.ray 29 to 0 (48 to 0 checked inside codegen). It
  loads parser.ray's node for the types (a load of the family's module,
  as above). The checker: a parameter is a node only if tested against
  kinds its family's module uses, so resolve's scopes (kinds module,
  function, comp) aren't taken for nodes; tests/types/
  err_family_params.ray. Its generic walkers compare through _is,
  _kind_is, _flag; walk_function no longer takes a body that is either
  statements or an expression; _block_args and _expr fail where the
  parser can't give anything else. serve to 153, --lax_any ok again.
- compiler/ext/field_template.ray 25 to 0, and with it reflect.ray 1
  to 0 (its error was field_template's). It loads parser.ray's node for
  the types too. Statements are picked by kind through small defs whose
  parameter's kind is tested (_reactives, _defs: the statements come
  as a list of unknown type, and only a parameter becomes a node by a
  test of its kind; one variable used for both a node and an untyped
  statement is untyped); names the parser always
  gives (a reactive definition's, a struct block's fields', a
  template's) are read through _str, which fails on anything else; its
  generic walker compares through _is, _kind_is, _flag, as resolve's.
  component.ray now shows one more error of its own (the statements it
  makes and passes to expand_field_templates aren't nodes), and 25 fewer
  (field_template's).
- compiler/recursion.ray 23 to 0. Its None tests are type(x) ==
  "NoneType" (14 of them); walk_stmts walks one statement at a time
  (walk_stmt), with if and while apart (only an if has else_);
  add_function, nested_function and walk_function take the function's
  node alone, and test its kind (a def or a lambda: they fail on any
  other) rather than being told by a flag which it is and given its body
  apart; a context's calls start as [] (they were None: never read).
- compiler/ext/component.ray 36 to 0, after a checker fix in a commit
  of its own: dict(n) and dict(n, k = v) of a node were taken as
  dict(pairs) ("expected tuple[_, _], got str"); a copy of a node is now
  a node of its family and kind (tests/types/err_family_copy.ray). An
  instance is then a reactive definition with another value, a node
  that expand_field_templates takes. Statements go one at a time
  through _expand_stmt, whose parameter's kind is tested, and defs
  through _defs, as in field_template; a call of a name is read through
  _called (the name, or None); names the parser always gives, through
  _str; the lists of a comprehension's clauses, a lambda's parameters
  and a target's elements, through _list; the generic walkers compare
  through _is and _flag.
- lib/wasm.ray 7 to 0: three None tests written as type(x) ==
  "NoneType", one of them `as_name or field` (as_name: a str or None),
  now `field if type(as_name) == "NoneType" or as_name == "" else
  as_name`.
- lib/dsl.ray 36 to 0, after a checker fix in a commit of its own:
  the elements of a collection that a loop asks only whether they are
  None take None, as a parameter asked only that does (a *parts
  parameter's, and a list's that a loop variable told apart from None
  only goes over: seq and seq_of, where None is no code;
  tests/types/star_none.ray). The rest: five None tests written as type(x) ==
  "NoneType" (I's lookup of an instruction made once, Ib's result, seq
  and seq_of's parts, if_'s else_). Its None tests were the most of
  what lib/runtime.ray and lib/builtins.ray showed: with them, runtime
  goes from 2371 to 11 and builtins from 1625 to 2 of its own (the rest
  of builtins' are runtime's).
- lib/runtime.ray 11 to 0: four None tests written as type(x) ==
  "NoneType".
- lib/builtins.ray 2 to 0 (1625 before lib/dsl.ray's fix): one None
  test written as type(x) == "NoneType", which lets fail_named take
  None for its extra code.
- compiler/ext/dir.ray 6 to 0: two None tests written as type(x) ==
  "NoneType" (and with them a str where the key was str | None), one
  more of a function's scope; the names it lists come from the scope's
  tables (Any), so they are read through _str, which fails on anything
  but a name, before they are sorted (a None among them would make
  sorted None); the loops that collect them use their own variable, not
  the one the sorted names are listed in. Inside codegen one error
  remains here, from codegen's own types (a scope's "wasm" table), to
  go with codegen's.
- compiler/ext/none.ray 91 to 0, after two checker commits of their
  own. A dict literal whose "kind" is one of the parser's kinds, in a
  module that sees the nodes without making them, is a node of that kind
  (compiler/ext/reactive.ray's generated nodes; tests/types/
  err_literal_nodes.ray). And a kind starting with "%" (none.ray's
  "%code" stand-in) is a kind of its own; an entry stored into a node
  whose kind isn't known ("%via", "%core") is one every node may have,
  read before the store or after; dict(x) of a parameter is a node once
  x is one (_core's copy; tests/types/err_percent_kinds.ray). In
  none.ray: None tests written as type(x) == "NoneType"; .get and
  optional entries read into locals and narrowed (_op_pos, _ext_on, the
  "%via" and "%site" marks); the helpers that take a call node (_call,
  _method_call, _dynamic, _reactive_op, _args) test its kind first and
  fail on any other (expr calls them only for calls); a name's id and a
  dot's name are read where the kind is known; reactive.ray's "gen"
  through _flag; _mark's lambdas and comprehensions apart (_mark_fn).
  Two casts, in _entry: a node's line and column, ints from the
  parser's tokens (Any to the checker), where failing is right. The
  parser gives *args and **kwargs their star as "*" or "**", not the
  token's kind (the same string, Any to the checker). Checked inside
  extensions.ray, 27 errors remain here, from reactive.ray's nodes, to
  go with reactive's.
- A checker fix, in a commit of its own: a node's entry could become
  Any for the whole run, silently, from a use elsewhere. The family's
  entries are soft variables shared by every module the run loads, and
  two forgiving paths made one Any: an entry read before a node's kind
  is known, a failure that unify forgave where a soft variable was on
  the way (_soften_failed), and a use that an entry holding a list or a
  dict failed, which dispatch takes as two uses of the entry. Once
  compiler/ext/component.ray was loaded, a def's "body" was Any in
  reactive.ray and every other module of that run. Now the first
  failure is hard (not
  forgiven) and an entry of a family isn't made Any by the second
  (tests/types/err_family_entries.ray). What it found, all reads that
  the code's flow makes right: field_template.ray's _known_fields and
  _has_templates read a block's entries before its kind (now
  _struct_fields, _is_name, a kind test first); component.ray read a
  component's body, its last statement and its block without a kind
  (_check_stmt, _block_of, _args, _returned, _as_def, _as_call);
  none.ray read the operator of a generated prelude call
  (_string_val); reflect.ray's field names, triggers and flags are
  read through _text, _trigger_ids and _flag (a struct block's
  arguments hold the parser's Any | None names, which reflect.ray_t's
  str would not take). An Any stored into an entry still makes it Any
  (_any_to_soft; but not a node's entry, since step 4's infer.ray
  work: it is of the types its nodes store, an Any fitting any), as did
  a None then a node (the parser's return value, a slice's parts):
  those were left as they were.
- compiler/ext/reactive.ray 475 to 0, and compiler/extensions.ray with
  it (checked with every extension it loads), after the checker fix
  above (before it, a def's body was Any here, from component.ray).
  None tests written as type(x) == "NoneType"; names, which the parser
  gives as tokens' values (Any), read through _text; the generic
  walkers over the syntax tree (_mentions, _none_inside,
  _literal_nones, _fields_read, _dir_of_relations, _merge_operands)
  compare through _is, _kind, _name_of and _flag, or test a node's kind
  first; a relation's value is read through _struct_block (a call:
  the parser's struct block or component.ray's instance), a copy of a
  node through _copied (_copy, then a dict), the marks _field_deps
  leaves through _marks, a field's triggers through _on_of, and
  extensions.ray's hooks' results through type(code) == "NoneType".
  The implicit definitions (a relation that reads make, transaction,
  a relation of errors) now have an empty struct block as their value,
  not a dict with no kind (the shapes and tables they give are the
  same). Two casts, in _at (as none.ray's): a position's line and
  column, ints from the parser's tokens. What the checker found, all
  dead code that the parser no longer reaches: the reads of a
  definition's "when" (the parser rejects `when` now: a relation's
  member is deleted by a `del:` field) and of "start" (set by the
  `return on from(t):` blocks that component.ray now rejects), whose branches
  never ran; they are gone. In none.ray, checked with reactive.ray's
  nodes: range's bounds and a prelude call's operator are read through
  _int_arg, _unsigned and _val_of (an argument's value there may be
  Any: component.ray's copies store one).
- compiler/codegen.ray 393 to 0 (391 its own). Most were None tests
  (112 written as type(x) == "NoneType"). The rest: gen_call,
  gen_binop, gen_function, gen_augassign, gen_user_call, prelude_kind,
  first_pos and gen_dyn_entry test their node's kind first (each is
  called only for those kinds); a def from mc["allfuncs"] is read
  through _as_def, a top-level statement's kind through _kind_of, and
  names, def keys and scope tables' entries through _text and _flag; a
  def's "display" through _display; a load's rebound names through
  _rebinds (they were set with setdefault, which the checker doesn't
  see as a store); range's literal bounds through _int_literal and
  _small_int; getattr's literal names through _literal_attr; a dict
  comprehension's key and value through _key_value. compile_program
  makes the Wasm module up front (it was None until after parsing,
  which made mc["m"] Any) and takes the prelude module from add_prelude
  (mc["prelude"], the same dict); mc starts with "prelude_stmts" and
  "prelude_names" as None, which is_builtin and add_prelude test. One
  cast, in _byte_values: a bytes literal's value, which the lexer makes
  a list of ints and the checker types as str, where failing is right.
  Along with it: the parser gives a bare `*` or `**` parameter its star
  as "*" or "**" (as it does for arguments), none.ray's assign reads
  "%core" and "gen" through _flag, recursion.ray tells defs apart
  through _is_def (an extension's statements may be Any), and dir.ray
  reads the function scope into a local before its tables.
- Five casts so far (none.ray's _entry, reactive.ray's _at, codegen's
  _byte_values) and no declaration. The gate:
  tests/typecheck_all.sh checks each check of raisin's own code is
  ok, and the modules at 0 in raisin's dialect (DIALECT) so too; it
  records counts only for test programs.
- Two checker fixes found on the way to typecheck/*, each in a commit
  of its own. Checking typecheck/main.ray in raisin's dialect failed
  with "index 0 out of range": _settle_opt_flows took the T of the
  T | None a parameter had flowed to, which a soft variable's softening
  had made Any since (a comprehension's body, in resolve.ray's
  walk_expr); it flows to the Any now. And without contagious None,
  `type(x) == "NoneType"` now says what `x == None` says: an x of
  unknown type (a parameter, an entry of one) may be None, so the test
  narrows it (tests/types/none_type_test.ray).
- Two more, for typecheck/'s own None tests written as type() tests
  (each still a commit of its own, before that rewrite): a loop's
  elements are maybe None only when the loop's own body tests the loop
  variable, not when the variable is tested elsewhere (`m =
  msgs.get(n)`, then `for m in msgs.values():`,
  tests/types/narrow_type_loop.ray); and without contagious None, a
  variable tested only against "NoneType" is as one compared with None,
  no longer declared T | None from the start (which made a record
  entry's starting None its type, tests/types/none_type_local.ray).
  With them typecheck/'s tests for None, on 758 lines, are type()
  tests: typecheck/main.ray goes from 4,155 errors to 2,899 in raisin's
  dialect, and stays at 0 with --starlarkcompat.
- typecheck/'s own type terms were dicts told apart by "k", which the
  checker can't follow (about 1,300 of the 2,899). Josh chose to rename
  them into the family: they are now made by node(kind, at) in
  typecheck/terms.ray (kinds tvar, tcon, tfn, trec, trow, tf, tlit,
  tlab; a variable's own kind is its "sort"), and the constraints by
  node() in typecheck/preds.ray (two constraint kinds that a syntax
  tree's shared became lbinop and sliceable). Each node() is in a module
  of its own: a family's own module sees its nodes only as they are
  made, and types.ray's functions take terms. Two checker changes came
  with it, each in a commit of its own with its test: a run may have
  more than one family, and a tested kind picks the one whose kinds it
  names (tests/types/err_two_families.ray); and a call of a one-line
  predicate narrows its arguments to the kinds its test names, so
  `if is_con(t, "opt"): t["args"][0]` reads a tcon's entry
  (tests/types/err_narrow_predicate.ray; only narrowings to nodes, not
  a predicate's type() tests). The checker's state (st) is made in one
  place, unify.ray's new_state, with every entry (no .get or
  setdefault, which ran its entries' types together). Behaviour doesn't
  change. typecheck/main.ray in raisin's dialect: 2,899 errors to
  2,193. Found on the way, not fixed yet: a record made by one def from
  its parameters, given a parameter with a None default by another,
  ties the parameters' types together (def mk(kind, names): return
  {"kind": kind, "names": names}; def pred(kind, names = None): return
  mk(kind, names); pred("y", names = ["int"]) is an error, names being
  taken for str); pred() defaults names to [] to get around it.

Where step 4 stops (December 2026). Every module of raisin is at 0 in
raisin's dialect and in DIALECT, serve/ included, but two:
typecheck/infer.ray, at 136 (from 531; no casts), and typecheck/main.ray,
which loads it (6 errors of its own). Both are still checked with
--starlarkcompat, at 0, as the rest of typecheck/ is.
- Why it stops: about 117 of the 136 are an Any read through the
  checker's own state, or a `bool | None` from comparing one. main.ray
  makes the state, outside infer.ray, so in infer.ray's defs st has a
  structural type, and its entries (the proto schema "pb", "forms",
  "nz_calls", "modules") are Any, as is all that is read from them. The
  contexts (fc) are structural too, so a binding that _find returns is a
  type variable, and a kind test of one narrows to a variable of its own
  (_found_def returns `Y | None`).
- Tried, and dropped: the state as a family of one kind ("state", read
  through a kind-tested accessor), 140 to 154 (where st is still
  structural, an Any st then fails against the typed entries); new_state
  decoding the descriptor set itself, so "pb" has decode_pool's type,
  318; the NonZero call records as a family, 140 to 149; the family
  rule for a tested kind widened from parameters to any variable, 136
  to 222; a parameter read for an entry that only one family's nodes
  have taken as that family's node, 136 to 1,388 (plain dicts have such
  entries too: stubs.ray's parser state).
- What would get there: a way for a def's parameter to be known as the
  checker's state or a context without a kind test in each def, or
  declarations of their types, which the plan keeps out. Until then
  infer.ray and main.ray stay out of DIALECT. (Done since: next.)
- Gone with this: --lax_any (the experimental mode in which an Any isn't
  None unless a None went into it; on gated modules it found fewer
  mutants than the default checker, no key typos at all) and
  typecheck_all's NOT_YET (empty since serve/ reached 0). The notes
  above that mention --lax_any are as they were written.

Step 4, done (December 2026): infer.ray (166 errors by then) and main.ray
are at 0 in raisin's dialect and in DIALECT, so every module of raisin
is. No casts, and nothing new in the .ray_t language:
- Small .ray_t files (facts, proto, unify, mutation, infer) declare plain
  data: Fact, the schema (Msg, Field, ...), Form. A parameter that is a
  node is left without a type there: the .ray_t language can't name a
  node, and needn't. A type with a name in one is an alias, a shorthand;
  it can't be loaded, so Fact and Field are written in two files.
- Nodes are known by a test of their kind where they come out of the
  checker's state or an extension: _find (the scope), _expr, _statements,
  param_names, _infer_def_node, ... Each fails loudly if it is wrong. A
  kind test goes in a small def of its own, given the node: a parameter
  so tested is a node, a local isn't; and its callers must then know the
  kind too.
- Values that may be None are told so once: proto.ray's kind, containing
  and grpc_role give "" for nothing; facts are read into locals and tested.
- Comparisons of an Any go through _same, _is, _kind_is and _true.
- The checker: a variable narrowed from a node or None to a node stays so
  after an if whose branches both leave it a node (_same_kinds).
- A trap: a kind that two families have ("for": the syntax tree's, a
  template's tokens') depends on which one is loaded first, so main.ray
  loads template.ray after infer.ray, and a declaration made by a stub's
  def is of kind "sig", not "def".

Step 5: tests/mutate_serve.mjs, run again
after step 2's first changes (8 of each kind, as the first run):
default 20 of 48 (was 18), `--lax_any` 22 (20), the crawl 12, any of
them 33 (29). The types still find no key typo (`key`, `get_key`).

Step 5, after step 4's first modules (December 2026): the rule, and a
third run.
- The rule, as tests/typecheck_all.sh's top note says it: a change to a
  gated module (DIALECT there) is safe from None mistakes, mutation in
  reactive definitions, functions kept in reactive values, typos of
  struct fields and node entries, and values of the wrong type, for the
  values the checker has a type for: those that checked code makes. It
  needs tests for what it does (output, order, policy: a removed None
  test that changes only what is shown, a wrong value of the right
  type), for values that come from outside (what the host passes in: a
  request, the state it keeps between calls; data decoded from JSON or
  posted by a form: they are Any, so a typo in reading them isn't
  found), and for keys of plain dicts (`d["k"]` of a dict that isn't a
  record, and every `d.get("k")`: a typo reads None). A change that adds
  or moves a cast (`grep -n 'cast(' compiler typecheck template lib
  serve`), or touches the bucket (lib/prelude.ray's cast and unrepr,
  host/main.go's cast, system/host.ray's json and how it calls serve.ray),
  needs tests of that path.
- The run: `node tests/mutate_serve.mjs --n=8`, with the `field` kind
  (a typo in a struct field, `r.f_`) brought in from claude/reflect-4:
  56 mutants of serve/serve.ray, against serve at 143 errors (default),
  0 with `--lax_any`, the crawl passing. Per kind, found by the checker
  only / the crawl only / both / neither:

  | kind        | checker only | crawl only | both | neither |
  |-------------|--------------|------------|------|---------|
  | coalesce    | 8            | 0          | 0    | 0       |
  | get_default | 8            | 0          | 0    | 0       |
  | guard       | 4            | 2          | 1    | 1       |
  | key         | 0            | 6          | 0    | 2       |
  | field       | 0            | 4          | 3    | 1       |
  | get_key     | 0            | 0          | 0    | 8       |
  | return_none | 2            | 1          | 2    | 3       |
  | all         | 22           | 13         | 6    | 15      |

  Default 25 of 56, `--lax_any` 28 (one coalesce, one get_default and
  one return_none more), the crawl 19, any 41. Without `field`,
  as the earlier runs: default 22 of 48 (18, then 20), `--lax_any` 25
  (20, 22), the crawl 12 (15, 12), any 34 (29, 33).
- What only the crawl found (13), and whether one more rule would do:
  - 11 by one rule, by my reading of each mutant: serve.ray's
    `server` is a record it makes itself (start, line 231), but the
    host keeps it between calls and passes it back to handle and tick,
    so there it is Any: `server["reactives_"]` (3, and 1 more that
    neither found), and the reactive variables' structs read out of
    it, `r.has_fields_`, `x.delete_`, `r.key_of_` (4 field mutants,
    and r.transaction_, which neither found). The guards dropped before
    `checks["options"]` and `checks["maxlength"]`, and the key typo
    `checks["type_"]`, read the forms that template.ray makes (where
    those entries may be None), through the same state. And a handler's
    `return None` goes back to the host as its response. The rule:
    host.ray's entry passes start's result to handle and tick (their
    state parameter has its type), and takes their result as the
    response (its type is checked). Not done here: it types serve's
    whole state, so it belongs with bringing serve to 0.
  - 2 stay test-only: `req["time_"]` (the request is decoded from what
    the host sends: the bucket) and `vars["query_"]` (a key written to
    the variables a template is shown with: what it shows).
- What neither found (15): the 8 `.get` typos (members, forms, the
  transaction's value: data, where a missing key is None by design),
  `x["id_"]` of a member (data), a removed `v is not None` that only
  changes which message is shown, two handlers' `return None` and one in
  a function whose result is shown (the rule above would catch the
  handlers'), and the two the rule above names. So the rule's last
  clause, keys of plain dicts and data from outside, is what is left
  to tests; the rest is the checker's once the modules it reads are
  gated.
- The same run on two gated modules (December 2026, at the tree of
  #76: both modules at 0 in raisin's dialect), `node
  tests/mutate_serve.mjs --n=8 --file=F`: the mutants are planted in F,
  and the checks are still serve.ray's (which loads F) and the crawl.
  Kinds with no place to plant in F are left out (no `??` and no `is
  None` in either: both are Starlark, run by starlark-go).

  | F, kind                    | n  | default | lax | crawl | any |
  |----------------------------|----|---------|-----|-------|-----|
  | template.ray, get_default  | 2  | 2       | 2   | 0     | 2   |
  | template.ray, key          | 8  | 4       | 0   | 4     | 6   |
  | template.ray, return_none  | 8  | 5       | 5   | 5     | 5   |
  | template.ray, all          | 18 | 11      | 7   | 9     | 13  |
  | reflect.ray, get_default   | 2  | 2       | 2   | 2     | 2   |
  | reflect.ray, key           | 8  | 7       | 0   | 8     | 8   |
  | reflect.ray, get_key       | 5  | 0       | 0   | 2     | 2   |
  | reflect.ray, return_none   | 8  | 8       | 5   | 3     | 8   |
  | reflect.ray, all           | 23 | 17      | 7   | 15    | 20  |

  - Key typos: the default checker finds 11 of 16, `--lax_any` none.
    They are a node's entry (reflect.ray's `n["fn"]["kind_"]`,
    `e["x_"]`) or a record's that the module makes (template.ray's
    `tok["nl_"]`, `cur["fields_"]`): the families and records at work.
    Of the 5 it misses, 3 the crawl finds: they read what a module's
    entry point is given (template.ray's form_types and server_fields
    take what serve passes, typed by how they read it: `f["fields_"]`,
    `t["at_"]`) or what a `.get` returns (reflect.ray's `o["id_"]` of
    `s.get("on", [])`). The 2 that nothing finds are plain dicts' keys,
    `x["kind_"]` of a form field and `tag["name_"]` of a tag that a
    scanner returns; checking template.ray alone in raisin's dialect
    doesn't find them either.
  - get_key (`x.get("kind_")`): none found by the checker, as the rule
    says (every `.get` key is for tests: a typo reads None).
  - return_none: 13 of 16 by the checker. The 3 it misses in
    template.ray return None where the caller formats or passes the
    value on, which contagious None allows (`return files[0]`, `return
    f`, a line count).
  - So on gated modules the checker alone finds 28 of 41 mutants, and
    every one it misses is of a kind the rule leaves to tests: a value
    from outside, a plain dict's key, a `.get` key, a None that is passed
    on as a value. The crawl finds 24, all of them 33.

## The prelude: builtins written in Starlark

lib/prelude.ray holds ~45 builtins/methods as plain Starlark, compiled into
every program; generated Wasm (lib/runtime.ray, lib/builtins.ray) is kept
for value representation, hot operations, internals, and fast primitives.

- The source is a raw string (PRELUDE) loaded by codegen.ray, so the
  compiler carries it along and stage2.wasm is self-contained. Line numbers
  inside the string equal the file's lines.
- add_prelude_module() makes it one more module. It is compiled once, all of it, with
  the runtime, as the base that programs import from ("A base for many programs").
  (Before the base, a scan found what of it a program could reach, and only
  that was parsed and compiled.)
- Names: public prelude functions are found after the program's own
  globals (so user code can shadow them) and before generated builtins.
  `x.m(...)` uses the generated rt_m_<m> if there is one, else the prelude's
  `_m_<m>(receiver, ...)` as a static call; the receiver is positional-only.
- Primitives visible only inside the prelude (PRELUDE_INTRINSICS):
  `_error(msg)` (fails as the builtin being called: "Error in split: ..."),
  `_error_plain(msg)` (attribute errors: "Error: int has no .x ..."),
  `_find/_rfind(s, sub, lo, hi)` (byte search in Wasm), `_bytes_to_str`,
  `_frozen`, `_freeze`, `_ident` (a list's, dict's or set's identity: an
  int kept in its `id` field, given the first time it is asked for, so
  making one costs nothing more). Everything else is ordinary Starlark.
- Tracebacks: prelude functions are "hidden" frames. A builtin that calls
  back into Starlark (min/max/sorted key=) shows as `<builtin>: in max`,
  like starlark-go. Attribute errors on method calls point at the ".".
- In the prelude: all any min max zip reversed hasattr dir; string find
  rfind index rindex count startswith endswith (incl. tuples) removeprefix
  removesuffix partition rpartition split rsplit splitlines strip lstrip
  rstrip replace upper lower title capitalize isalpha isdigit isalnum
  isspace islower isupper istitle codepoints codepoint_ords format; list
  index insert remove clear; dict update popitem clear.
- Case mapping and character classes are ASCII-only (starlark-go is
  Unicode-aware); noted under deviations.

## Sets

Split between the two layers, as the prelude design suggests:
- Generated (lib/runtime.ray `_sets`, lib/builtins.ray): the `$Set` type,
  type/truth/len/in/iteration/repr ("set([1, 2])"), equality, the operators
  `| & ^ -` (dispatched from rt_or/rt_and/rt_xor/rt_sub after the int fast
  path), subset comparisons (`<` proper subset; `<=`/`>=` computed directly,
  since inclusion isn't a total order), unhashability, freezing, `pop`.
- Prelude: `set()` and add, discard, remove, clear, update, union,
  intersection, difference, symmetric_difference, issubset, issuperset,
  via `_set_new`, `_set_dict` (the element dict) and `_unhashable`.
- Element order matches starlark-go: `a | b` is a then b's new ones;
  `a & b` keeps b's order; `a - b` a's; `a ^ b` a's unique then b's.
  `pop` removes the oldest element. `|=` makes a new set (update() doesn't).
- intersection/difference/symmetric_difference take exactly one argument
  (starlark-go panics when called with none, so that isn't tested).

## Runtime errors and tracebacks

Runtime errors print the same thing starlark-go does, byte for byte (checked
on 45 programs in tests/errors/ plus every err_* program):

    Traceback (most recent call last):
      prog.ray:9:7: in <toplevel>
      prog.ray:4:13: in f
    Error in pop: pop: index -1 out of range: empty list

Zero cost at run time; no shadow stack. How it works:
- Codegen puts a source marker `("@pos", tag)` right before every call that
  can fail (callat/callbi in codegen.ray). The encoder emits no bytes for
  it but records the module offset of the next instruction.
- Sections: `raisin.marks` (per function: offset deltas + tags),
  `raisin.pos` (per tag: file, line, col, builtin), `raisin.debug` (JSON:
  file names, builtin names, which Wasm functions are Starlark frames and
  their display names). ~110 KB on the compiler's 450 KB module.
- rt_fail stages the message and calls `host.fail`, which captures a JS
  stack. V8 reports each Wasm frame as `wasm-function[i]:0xOFFSET`, the
  offset of the call instruction executing in that frame (verified), so the
  marker at that offset is the frame's position. Runtime helpers, dyn_
  entries and main are skipped.
- Positions follow starlark-go: calls at "(", operators at the operator
  (`not in` at `in`; `x += y` at `+=`), index/slice at "[", names at the
  name, dict entries at ":", unpacking at "=", for-loops at `for`.
- Argument-binding errors (rt_bind) get an extra frame for the callee at
  its "first instruction": the first variable read in evaluation order, else
  the def/lambda keyword (first_pos in codegen.ray).
- "Error in <builtin>: ..." when the innermost frame's marker is a builtin
  or method call. Messages match starlark-go's wording (index ranges,
  "function f missing 2 arguments (a, b)", "int < string not implemented",
  frozen-value errors, ...).
- Wasm traps (null deref, stack overflow) print a traceback as an
  "internal error" and exit 3.

## Functions as values (milestone 3.5)

- Value: `$Func {code: (ref $Code), sig: $Sig, env: cells or null,
  defaults: per-slot values or null, id}`. `$Code` = `(func (ref $Func)
  $Vals eqref) -> eqref`: function value, positional args, kwargs dict/null.
- Every def/lambda gets a body function plus a dynamic entry `dyn_...` of
  type `$Code` (declared with `add_func(..., typ="Code")` so `ref.func`
  yields `(ref $Code)` for `call_ref`). The entry calls `rt_bind`, which
  matches positional / `*args` / keyword-only / `**kwargs` slots, fills
  defaults and raises Starlark-style errors, then calls the body.
- `$Sig` (name, slot names, counts) is a constant global per function,
  built with constant expressions (`struct.new`/`array.new_fixed`).
- Direct calls to top-level defs by name stay static (no rt_bind); every
  other call is `rt_call(f, args, kw)`. Call sites with `*x`/`**x` or
  keywords build a list/dict in source order first.
- Closures: compiler/resolve.ray marks a binding as a cell when an inner
  def/lambda uses it, and gives every function in between a free list. Cells
  are created at function entry (params copied in) or at comprehension
  start; closures get an env array of cells in free-list order; free var i
  = `env[i].v`. Gives Starlark/Python late binding.
- Top-level def values live in globals `fv_<name>`, set when the def
  statement executes (as in Starlark).
- Functions: type "function", repr `<function name>` (`lambda` for
  lambdas), hashable by identity.

## Methods and builtins as values, getattr, struct, bytes (milestone 10)

- `x.name` not followed by a call compiles to a static call of the
  prelude's `_attr(x, "name")`: a struct's field, else a bound method
  (`_bound` → `$Bound`), else a plain error at the "." ("int has no .foo
  field or method"). getattr/hasattr/dir are prelude functions on top of it.
- Bound methods: `rt_call` prepends the receiver and calls `Bound.fn`, a
  `$Func` whose Sig has `recv = 1` (slot 0 is the receiver: never matched
  by a keyword, not counted in messages). The functions come from the
  global dict `method_funcs` that main fills after the prelude's init: the
  prelude's `fv__m_<name>`, or a hidden wrapper `bm_<name>` around a
  generated rt_m_<name>. Only methods the program may take as values go in:
  names in non-call `x.name` and `getattr(x, "literal")`, or every method if
  getattr is used any other way (add_prelude decides; mc["method_values"]).
- Builtins as values: generated builtins get a hidden wrapper `bi_<name>`
  with a dyn entry and Sig, created on first use (global `bv_<name>`);
  optional parameters default to the `Absent` sentinel. Prelude functions
  are already values. `Sig.kind`: 0 Starlark function, 1 builtin with
  positional-only parameters, 2 builtin with keyword parameters (prelude:
  2 iff keyword-only or **kwargs params). rt_bind words errors like
  starlark-go's UnpackPositionalArgs / UnpackArgs for kinds 1 / 2
  ("split: got 3 arguments, want at most 2", "sorted: missing argument for
  iterable", "split: unexpected keyword arguments"). type() is
  builtin_function_or_method; repr `<built-in function len>` /
  `<built-in method split of string value>`; equality is identity, so
  `len == len` but `[].append != [].append`, as in starlark-go.
- Tracebacks: when a frame's call marker names no builtin (a call through a
  value), the outermost hidden frame it called names it, so `f = len;
  f(1, 2)` says "Error in len: ..." and builtins calling back into Starlark
  still show `<builtin>: in max`.
- struct: prelude `struct(**kwargs)` → `_struct_new` (sorts the fields);
  generated type/repr (`struct(a = 1, b = [2])`), field-wise ==, hashing
  (unhashable if a field is), `+` (merge, right wins), freezing. When the
  program references `struct`, every method call `x.m(...)` first checks for
  a struct and then calls the field instead (fields shadow methods), and
  calls of non-method names go through `_attr`; otherwise such calls stay
  compile errors and method calls cost nothing extra.
  bin/raisinhost predeclares `struct` (starlark-go's starlarkstruct.Make, not
  a core builtin there) so the differential tests can use it.
- bytes: `b"..."`/`rb"..."` literals (lexer token "bytes": a list of byte
  values; `\xff`, octal up to `\377`, `\u` as UTF-8); type, len, index (a
  1-byte bytes), slices, `+`, `*`, `==`, `<` (bytewise), `in` (bytes or an
  int byte), hashing; repr `b"..."` keeps valid UTF-8 and escapes the rest
  (strings now also escape invalid UTF-8 as `\xNN`); `print` writes the raw
  bytes, `str()` replaces each invalid byte with U+FFFD, `%s`/`{}` use repr
  (all as starlark-go). Prelude `bytes(x)` (string, bytes, iterable of
  ints), `.elems()`.
- print(*args, sep=" ") takes sep, directly and as a value.
- Index errors now match starlark-go for empty sequences too ("index 0 out
  of range: empty string"; rt_norm_index takes a prefix and a type name).

## Lazy objects (milestone 11)

- range() returns `$Range {start, stop, step: i64}`, as starlark-go: repr
  `range(3)` / `range(1, 4)` / `range(10, 0, -3)`, type "range", len,
  indexing ("range index 5 out of range [-3:2]"), slicing gives a range
  (bounds scaled: `range(10, 0, -3)[::-1]` is `range(1, 13, 3)`), `in` for
  ints only, equality by elements (`range(0) == range(2, 2)`), truth = non-
  empty, "unhashable: range". Lengths are computed on unsigned differences,
  so huge ranges are fine until something needs their length.
  Argument errors: "range: for parameter 2: got string, want int" (also in
  the for-loop fast path).
- s.elems(), s.elem_ords(), s.codepoints(), s.codepoint_ords(), b.elems()
  return `$Lazy {kind, s}`: types "string.elems" (elems and elem_ords),
  "string.codepoints", "bytes.elems"; repr `"abc".elems()`; iterable;
  string.elems also has len and indexing; equal when same kind and string;
  "unhashable: string.elems"; always truthy. codepoints decode like Go (an
  invalid byte is a 1-byte string / U+FFFD). All are generated now (the
  prelude's _m_codepoints went away).
- for loops and comprehensions count through a range whatever its length
  (loop_setup checks for a $Range at run time; `for x in range(...)` written
  literally was always a counted loop). Other consumers (list(), sorted(),
  zip(), unpacking, ...) go through rt_iter, which materializes a range or
  lazy sequence as a tuple (`a, b = range(2)`; unpacking takes any
  iterable). len() and indexing work for ranges longer than 2^32; an index
  must fit in 32 bits ("range index: N out of range"), as in starlark-go,
  for every sequence.
- Slice errors: "zero is not a valid slice step", reported where starlark-go
  does: at the last positioned instruction while evaluating the operands
  (last_leaf in codegen.ray), else at the "[".

## Floats (milestone 12)

- Literals `1.5 .5 1. 1e3 2.5E-3` (lexer token "float", val = the text);
  literals that overflow are compile errors ("invalid float literal",
  decided on the digits, no float math in the compiler). A literal compiles
  to a getter that parses it once (runtime + host) and caches it in a
  global, so the compiler itself never needs floats.
- `$Float {v: f64}`; `/` (rt_div, always a float), `//`, `%` (Go's Mod:
  fmod then sign of the divisor), `+ - *` on mixed ints/floats; `/=`.
  Errors as starlark-go ("floating-point division by zero", "floored
  division by zero", "floating-point modulo by zero").
- Comparisons follow starlark-go: ints and floats compare exactly
  (rt_cmp_if, no rounding of the int), NaN equals itself and sorts above
  +inf; equal ints and floats hash alike (a float hashes as its integer
  part), so `{1: "a"}[1.0]` works.
- float(), int(float) (truncates; NaN/inf errors), abs, min/max/sorted on
  mixed numbers, `%d %i %x %X %o` of floats (truncated), `%e %f %g %E %G`.
  float() of a string accepts what Go's ParseFloat does here: decimal,
  `inf`/`infinity`/`nan` (any case, signed), digit underscores.
- str/repr: Go's FormatFloat 'g' with the shortest round-trip digits (+ ".0"
  if it would look like an int): 1e+06, 123456.0, 1e-05, +inf, nan, -0.0.
- The host does the parts that need exact decimal conversion: shortest
  digits and %e/%f (JavaScript's Number formatting; same digits as Go's),
  parsing (Number), and fmod (`%`). Imports float_fmt, float_parse,
  float_mod; everything else is generated Wasm (f64 opcodes added to the
  encoder).
- Also fixed: unary + is its own operation ("unknown unary op: + string");
  index type errors say "list index: got float, want int".

## Unbounded ints (milestone 13)

- Ints outside i64 are `$Big {neg, mag}`: sign and magnitude, 32-bit limbs
  least significant first, no zero limbs on top. rt_big_make normalizes, so
  a value that fits in an i64 is never a `$Big` and representations stay
  unique (`==` on two `$Big`s compares; a `$Big` never equals a small int).
- Every int operator keeps its i64 fast path (overflow detected inline) and
  falls back to the `$Big` code (rt_big_* on top of rt_mag_* limb routines:
  schoolbook add/sub/mul, short division by one limb, binary long division,
  shifts, two's-complement bit operations). `//` and `%` floor like Python;
  `~x` is its own operation now ("unknown unary op: ~ string").
- Shifts follow starlark-go: the count must fit in 32 bits ("N out of
  range"), be non-negative, and be < 512 for `<<` ("shift count too large").
- str/repr/%d/%x/%X/%o print big ints by repeated division by the largest
  power of the base below 2^31; int("...") parses any length.
- Floats: float(big) rounds correctly (top 64 bits plus a sticky bit, then
  an exact power of two; "int too large to convert to float" past the
  range); int(float) is exact for any finite float; int/float comparisons
  stay exact and integral floats hash like the equal int.
- Contexts that need a machine int report starlark-go's messages: "list
  index: N out of range", "range: for parameter 1: N out of range (want
  value in signed 64-bit range)", "repeat count N too large", "chr: N out
  of range".
- Literals: decimal and hex literals are unbounded (the lexer now just
  accumulates; codegen's vi() emits a `$Big` constant as limbs); octal and
  binary literals must fit in 64 bits ("invalid int literal"), as in
  starlark-go. The compiler's own source still avoids big ints.

## Mutation during iteration (milestone 15)

- As in starlark-go, a list, dict or set can't change while a for loop or
  comprehension goes over it, or while sorted()/min()/max() call a key
  function on it ("append: cannot append to list during iteration",
  "cannot insert into hash table during iteration", ...).
- The count of iterations in progress lives in the "frozen" field next to
  the frozen flag (bit 0 = frozen, the rest = count), so no layout changed;
  check_mutable() tests both. rt_iter_track(x, +2/-2) is called when a loop
  starts and ends: after the loop block (so break is covered), and before
  `return` inside loops (fc["iters"]; the return value is computed first).
  The prelude checks _iterating() next to _frozen().
- Since a list can't change during a loop, for loops now go over a list's
  items in place instead of copying them; dicts and sets still snapshot
  their keys.

## Closing the deviations (milestone 16)

- Comparisons recurse at most 10 levels into lists, tuples, dicts and
  structs, like starlark-go's CompareLimit ("comparison exceeded maximum
  recursion depth"); that also stops cyclic values. Containers get no
  identity shortcut (as in starlark-go: a 12-deep list isn't == itself).
- %e/%f round exact decimal ties to even like Go: the host formats them
  from the float's exact binary value with BigInt (scaledDigits).
- int / int: starlark-go converts both ints to floats too (and fails with
  "int too large to convert to float"), so this was never a deviation;
  tests/compile/intdiv.ray checks it.
- Calls never fail to compile because of their arguments. A static call
  whose arguments don't match (user defs, prelude builtins, generated
  builtins, methods), uses keywords where the builtin is positional-only,
  or passes *args/**kwargs to a builtin, becomes a dynamic call through
  the function's value (methods: a $Bound), so rt_bind reports
  starlark-go's message at run time, and only if the call runs. Calls of
  unknown methods compile to _attr (a run-time "has no .x field or
  method"). Removed compile errors: bad_kwarg, missing_arg, too_many,
  builtin_arity, unknown_method.
- Builtin signatures as starlark-go: int(x, base) (prelude: bases 0 and
  2..36 with 0x/0o/0b prefixes, starlark-go's parseInt rules), dict(pairs
  or mapping, **kwargs) (prelude), enumerate(x, start), fail(*args,
  sep=" "), startswith/endswith(prefix, start, end), start/end checks in
  find/count/index ("invalid start index: got string, want int"), str/type
  ("want exactly 1", "does not accept keyword arguments"), pop arity per
  type. KEYWORD_PRELUDE lists prelude builtins whose parameters may be
  passed by keyword (Sig.kind 2).
- Unicode: lib/unicode_tables.ray is generated from Go's unicode package
  by tools/gen_unicode.go: printable ranges (strconv.IsPrint), per-rune
  class flags (letter, digit, space, upper, lower, title, cased) and
  unicode.CaseRanges. They become passive data segments read as $I32A on
  first use. repr escapes non-printable code points (\u0085, \U000e0001)
  like strconv.Quote; upper/lower/title/capitalize and the is* methods are
  generated (rt_str_case / rt_str_class) and follow Go's unicode.To* and
  starlark-go's rules (title/istitle, cased = SimpleFold). The print table
  (~6 KB) is in every program; the class and case tables (~30 KB) only in
  programs that keep one of those methods.

## starlark-go's own tests (tests/upstream/)

tests/upstream/run.mjs splits starlark-go's test scripts into chunks and
runs each one under starlark-go as its own tests do, under starlark-go
configured like raisin (all options on), and compiled by raisin; a
chunk fails only when raisin differs from the second. The assert module
(tests/upstream/assert.star) needs five test-only builtins (test_catch,
test_error, ...), visible only with `compiler/main.ray --test`; normal
compiles, and the bootstrap, are unchanged. known_failures.txt lists what
raisin fails today, with reasons (now empty: every chunk that can pass
does; see tests/upstream/README.md for the verdicts that aren't failures).

Parity fixes these tests led to (milestone 18):

- Lexer/parser: `assert` is not reserved; tabs in indentation are allowed;
  `a, b, = ...` and `x = 1, 2,` are errors ("unparenthesized tuple with
  trailing comma"); `x[1, 2:]`; a lambda as a comprehension's `if`
  condition (its body may not be an unparenthesized conditional);
  `load("m")` with no names is an error.
- Resolver: call argument order (positional, named once each, *args,
  **kwargs) as starlark-go's messages; a loaded name may be rebound with
  GlobalReassign (tests/compile/load_rebind.ray; GlobalReassign is now
  off by default, see "Compiler"). Top-level names resolve
  in source order, as starlark-go with GlobalReassign: a use before the
  first binding means the builtin of that name, or "undefined: x"
  (tests/compile/toplevel_order.ray). Spelling hints ("did you mean")
  come from compiler/spell.ray, a port of starlark-go's internal/spell.
- Runtime: dict literals reject duplicate keys; dict | dict; bools are
  ordered; ord(bytes); bytes() of a string with invalid UTF-8; chr() and
  repeat-count messages; set.update rejects keywords; method-prefixed
  messages (discard:, ...); clear() of an empty frozen set; `x += y` for a
  list x extends it only for an iterable y (else x + y), and a frozen x
  says "cannot apply += to frozen list".
- The lexer and parser are ports of starlark-go's scanner and parser
  (scan.go, quote.go, parse.go): the same tokens, grammar, messages and
  positions (most syntax errors are reported just after the lookahead
  token, so tokens carry their end as eline/ecol). Columns count code
  points, not bytes, which also fixes runtime traceback columns on lines
  with non-ASCII text (tests/errors/utf8_column.ray). Reserved words are
  tokens no rule accepts ("got class, want primary expression"); a file
  not ending in a newline has no newline token. Assignment targets and
  parameter lists are checked by resolve.ray with starlark-go's resolver
  messages ("can't assign to callexpr", "duplicate parameter: a", ...), so
  a parse error anywhere in the file wins, as in starlark-go. Every
  tests/compile_errors file that starlark-go rejects statically gets its
  exact message (tests/compile_errors.sh checks); the upstream syntax and
  resolver chunks have no wording differences left.
- Calls nest at most 100,000 deep (counting the top level), then fail with
  "Starlark stack overflow", as starlark-go. Every non-prelude function
  counts itself in the call_depth global on entry and uncounts on return;
  test_catch restores the count. bin/raisin runs the module in a
  thread with a 512 MB stack so V8 has room for that depth, and the host
  keeps up to 200,000 traceback frames (tests/errors/stack_overflow.ray
  matches starlark-go's 100,003-line traceback byte for byte).

## Extensions (milestone 19)

Features starlark-go lacks are kept apart from the starlark-go-compatible
core: code in compiler/ext/ (hooked in through compiler/extensions.ray),
docs in EXTENSIONS.md, tests in tests/extensions/. See EXTENSIONS.md.

## Gotchas learned

- WasmGC: a non-nullable local only counts as initialized inside the block
  that set it. If it's assigned in an if/else and used after, declare it
  nullable (`ref(T, True)`).
- Remember the two stages: Starlark `if` picks code to emit; `if_` runs later.

- A self-hosting edge case: code in the compiler must not rely on big ints
  (e.g. the lexer checks literal range BEFORE multiplying; MAX_INT is
  written out because 1 << 63 overflows when compiled).

## The proto module (milestone 20)

`proto` is predeclared, as starlark-go's go.starlark.net/lib/proto (which
bin/raisinhost and bin/upstreamhost now predeclare, with a descriptor pool):
proto.file / has / get_field / set_field / marshal / unmarshal /
marshal_text / unmarshal_text, and the values they make. Programs that
never name `proto` don't contain any of it.

    bin/raisinhost --descriptor_set=set.binpb prog.ray
    bin/raisinhost --recursion compiler/main.ray --descriptor_set=set.binpb prog.ray prog.wasm

- Descriptors: the pool is a binary FileDescriptorSet (`protoc
  --include_imports --descriptor_set_out`, `buf build`, or tools/protoc).
  The compiler embeds its bytes (a string constant; _pb_descriptor_set())
  and lib/proto.ray decodes it on the first proto.file(): files,
  messages, fields, oneofs, enums, extensions as dicts, with proto2,
  proto3 and editions semantics resolved per field (presence, packed,
  delimited encoding, UTF-8 checks, required) the way protobuf-go does,
  and default values parsed (C-escaped bytes defaults, inf/nan, float32
  rounding). No .proto parser: a descriptor set is the interchange format.
  compiler/descriptors.ray decodes the same bytes for the compiler (the
  cases that the schema creates; which fields of gRPC's relations may be
  None) and the type checker.
- Values are *library objects*, a generic runtime mechanism: `$Obj {kind,
  data, id}`. The runtime knows nothing about protos; every operation on
  an $Obj (type, str/repr, truth, len, x[i], x[i] = v, `in`, iteration
  and iteration tracking, hash, ==, calls, freezing, x.f, x.f = v, dir,
  hasattr/getattr) calls one prelude function, `_obj_dispatch(op, x, a,
  b)`, whose $Func main stores in global obj_ops. Kind bits 256/512 tell
  the core prelude an object is iterable / a mapping (list(), dict(),
  sorted(), zip(), ... accept them). Calling one pushes its name (a
  message type's) on a stack the host reads through the callname_*
  exports, so tracebacks say "Error in Test: ..." as starlark-go does:
  rt_obj_calldyn is a hidden frame named "%dyn" in raisin.debug.
- New in codegen: assignment to attributes, `x.f = v` and `x.f += v`
  (prelude _setattr; anything but a message fails as starlark-go: "can't
  assign to .f field of struct"); `proto.<member>(...)` compiles to a
  static call of the prelude's `_mod_proto__<member>` (shown as
  proto.member); method-call syntax on a value that may be a library object
  checks for one first (like structs).
- State: a msg is [descriptor, {number: stored value}, unknown bytes,
  {number: extension descriptor}]; a Message value wraps a msg and a
  frozen cell shared by everything read through it, as starlark-go's
  wrappers share a `*bool`. So aliasing works like starlark-go's: message
  values assigned to fields are shared, Message(msg) is a shallow copy,
  unset fields read as fresh frozen defaults (so `m.r.append(x)` on an
  empty repeated field fails, as there), freezing a loaded module freezes
  its messages. The prelude's own globals are frozen after it runs, so
  its mutable state (the pool) lives inside a library object.
- Wire format: varints, zigzag, fixed32/64, floats, buffers and UTF-8
  checks are generated Wasm (_wire in lib/builtins.ray); the encode and
  decode loops are Starlark in lib/proto.ray. Decoding follows
  protobuf-go's slow path: wire-type mismatches and unknown numbers become
  unknown fields (kept and written back), packed and unpacked repeated
  input both accepted, messages merged, map entries with missing key or
  value, groups, required-field and invalid-UTF-8 errors, all with
  protobuf-go's messages.
- Text format: marshal_text is prototext with two-space indentation
  (fields by declaration, extensions by name, maps by key, Go's float
  formatting incl. float32 shortest digits via a new float_fmt conversion
  'u', escaping as appendString); unmarshal_text ports protobuf-go's
  tokenizer and decoder, error messages and positions included.
- Tests: tests/compile/proto_basic.ray and proto_wire.ray (600 lines
  of output) plus 166 error programs (tests/errors/proto_*.ray) match
  starlark-go byte for byte; starlark-go's own starlark/testdata/proto.star
  passes in tests/upstream. tests/compile_one.sh passes
  `--descriptor_set=tests/proto/test.binpb` to both sides.
- Where starlark-go can't be matched or compared:
  - proto.marshal: protobuf-go writes a dynamic message's fields in Go
    map order (random) and maps in random order; raisin writes fields
    by number and map entries by key (deterministic). Tests compare bytes
    only for single-field messages and round-trip the rest.
  - protobuf-go's errors start "proto: " or "proto:\u00a0" depending on a
    hash of the binary; bin/raisinhost normalizes its final error message to
    the plain space raisin uses.
  - Extensions: proto.unmarshal / unmarshal_text don't know the pool's
    extensions (starlark-go resolves them with protobuf-go's global
    registry, which only has extensions compiled into the Go binary), so
    they become unknown fields in both. Repeated extensions and clearing
    an extension crash starlark-go (a Go panic); raisin just works.
    google.protobuf.Any is not expanded in the text format.
  - starlark-go also panics printing an open enum's unknown number and
    assigning bytes to a string field; raisin prints `Color.5` and
    converts the bytes.
  - A for loop over a repeated field iterates a snapshot (as for dicts);
    starlark-go reads it live, so appending through *another* wrapper of
    the same field inside the loop runs more iterations there.

## The time module (milestone 22)

`time` is predeclared, as starlark-go's go.starlark.net/lib/time (which
bin/raisinhost and bin/upstreamhost now predeclare too): time.now,
time.time, time.from_timestamp, time.parse_time, time.parse_duration,
time.is_valid_timezone, the constants time.nanosecond ... time.hour, and
the two types, `time.time` (year, month, day, hour, minute, second,
nanosecond, unix, unix_nano; format(layout), in_location(name)) and
`time.duration` (hours, minutes, seconds, milliseconds, microseconds,
nanoseconds), with their arithmetic, order, equality, hashing, truth and
printing. Programs that never name `time` don't contain any of it.

    t = time.parse_time("2021-03-28T01:30:00Z").in_location("Europe/Berlin")
    print(t, t + time.hour, (t + time.hour).format("Mon 3:04PM MST"))
    # 2021-03-28 03:30:00 +0200 CEST 2021-03-28 04:30:00 +0200 CEST Sun 4:30AM CEST

- All of it is Starlark, lib/time.ray, added to the prelude like
  lib/proto.ray (`time.<member>(...)` is a direct call of
  `_mod_time__<member>`; in messages the functions are named as
  starlark-go's are: "Error in parse_time: ..."). Values are library
  objects ($Obj): a time is (unix seconds, nanoseconds, location), a
  duration its nanoseconds. Go's int64 arithmetic is kept: durations wrap,
  time - time saturates, integer division truncates.
- Library objects gained two operations for it (OBJ_BINARY, OBJ_CMP in
  lib/runtime.ray): where an arithmetic operator finds no builtin types
  it knows and an operand is an object, rt_obj_binary asks the left one,
  then the right one (asked for "r+"), as starlark-go's HasBinary; `<`
  and the other comparisons (and sorted, min, max) ask OBJ_CMP for -1, 0
  or 1. Without an answer the errors are the usual ones ("unknown binary
  op: time.duration + int", "time.time < int not implemented"). With
  both modules in a program, the `_obj_dispatch` codegen writes sends an
  operation to `_pr_dispatch` or `_tm_dispatch` by the object's kind.
- Layouts: Time.Format and time.Parse are ports of Go's
  src/time/format.go (nextStdChunk, appendFormat, parse, with the same
  ParseError texts), and so are Duration.String and ParseDuration.
  Calendar arithmetic is on days since 1970 (proleptic Gregorian, any
  year: ints are unbounded here, so years Go can't represent work too).
- Time zones are the host's: one import, `time_query(ptr, len)`
  (`_time_host` in the prelude; `timeQuery` in host/wasmhost.mjs), answers
  "now", "zone <name> <unix seconds>" (the offset and abbreviation in
  effect, or that there is no such zone) and "names <name> <sec>" (the
  zone's abbreviations, for parsing "PST"). The rest of Go's Location
  logic (local time to instant in time.Date, the zone a parsed offset or
  abbreviation means) is in lib/time.ray. The host reads the system's
  time zone database as Go does (TZif files in /usr/share/zoneinfo and
  the other directories Go searches, $ZONEINFO first; the footer's POSIX
  TZ rule for times after the last transition; "Local" is $TZ, else
  /etc/localtime). A zone that has no file there, or any zone where there
  is no file system (the browser), comes from Intl: the same offsets, but
  Intl has abbreviations only for some zones ("EST", "PST"), and others
  print as Go prints nameless zones: "+01" where Go has "CET".
- Tests: tests/compile/time_basic.ray (formats, parsing, zones,
  arithmetic: 257 lines) and 92 error programs (tests/errors/time_*.ray)
  match starlark-go byte for byte; starlark-go's own
  starlark/testdata/time.star passes in tests/upstream.
- Where it differs:
  - time.now() has the host's clock: microseconds in Node and browsers,
    not Go's nanoseconds.
  - The abbreviations above, when the zone database isn't in files; and
    Intl takes zone names without regard to case.

## The math module (milestone 23)

`math` is predeclared, as starlark-go's go.starlark.net/lib/math (which
bin/raisinhost and bin/upstreamhost now predeclare too): ceil, copysign,
fabs, floor, mod, pow, remainder, round, exp, sqrt, acos, asin, atan,
atan2, cos, hypot, sin, tan, degrees, radians, acosh, asinh, atanh, cosh,
sinh, tanh, log(x, base), gamma, and the constants e and pi. Every
function takes ints and floats (an int too large for a float is ±Inf, as
starlark-go's Int.Float); ceil and floor return ints. Programs that never
name `math` don't contain any of it.

- All of it is Starlark, lib/math.ray, added to the prelude as
  lib/time.ray is (`math.sqrt(x)` is a direct call of
  `_mod_math__sqrt`; "Error in sqrt: ..."). The module and its functions
  are library objects (kinds 65 and 66: `_obj_dispatch` sends kind & 224
  == 64 to `_mt_dispatch`); each function is one object, so
  `math.sqrt == math.sqrt`, as in starlark-go.
- The functions are Go's math package (src/math, Go 1.25) ported line by
  line: the portable pure-Go code (exp.go, log.go, log1p.go, expm1.go,
  pow.go, sin.go, tan.go, trig_reduce.go, asin.go, atan.go, gamma.go,
  ...). Two primitives, `_float_bits` and `_float_from_bits` (Go's
  Float64bits and Float64frombits: f64 reinterpretation, the bits as an
  int in [0, 2**64)), are all that isn't Starlark. Floor is `x // 1.0`;
  Sqrt is Go's software square root (sqrt.go: bit by bit, correctly
  rounded, as the hardware instruction Go uses instead); Payne-Hanek
  reduction (trigReduce) takes its 4/Pi window and 128-bit product from
  Starlark's big ints.
- Starlark's float order is total (NaN == NaN, NaN > +Inf) where Go's
  code assumes IEEE comparisons, and x / 0.0 fails where Go gets ±Inf: NaN
  is tested first wherever it would take another branch (tanh(NaN) would
  be 1), and no division has a zero divisor. Go's constant expressions
  (4/Pi, Sqrt2/2, 3*Pi/4) are exact before rounding: they are written as
  the float literals Go computes.
- Checked bit for bit against starlark-go built for GOARCH=386 (where Go
  uses the same portable code) on ~1500 arguments per function and ~2800
  pairs per two-argument function (random bit patterns, subnormals,
  huge, ±0, ±Inf, NaN, ints beyond float range): no difference.
- Where it differs: on amd64, Go's Exp is its own assembly (exp_amd64.s,
  with FMA where the CPU has it), which differs from Go's portable exp in
  the last bit for ~15% of arguments; so starlark-go's exp, cosh, sinh,
  tanh, pow (non-integer exponents) and gamma on amd64 can too. And
  amd64's Log (log_amd64.s) is wrong for subnormal x (log(5e-324):
  -709.09, not -744.44). tests/compile/math_basic.ray prints those
  through "%e" and leaves log of subnormals out; starlark-go's own
  math.ray passes in tests/upstream.
  - Values out of Go's range (a year beyond 292 billion, a time.time
    field given as 1 << 62) are computed exactly here, where Go wraps.

## Groups on several servers

The servers were first a fixed list (`--split` with `--copies=LIST`), with a
certificate for each server and a port for each group. Servers that join
(`--split` with `--join`, design/load.md) replaced it.

The third copy of a group ran the program too at first. A full backup of the exchange took 6.4 ms of CPU time an order where the leader took 6.7, so
three servers with three full copies would take no more orders than one leader (3.1 times with 9 servers, where it is 4.4 now that the third copy only
keeps the journal; worked out from those times). On one machine of four cores, three servers with three groups took 89 orders a second, and 166 with it.

Those options are now `--independent-by` and `--related-by` (`--split` and `--affinity` until 30 December 2026, and journals of
before have `affinity=` in FILE.groups). `METHOD.FIELD` could then be another name of the key or another key, and the server couldn't tell
which. There can now be several keys, and it is a name of the one before it.

## `--copies` (December 2026)

Several copies of a server began as a fixed list: `--copies=HOST:PORT,...` with three or five addresses,
`--copy` for a server's own, and a certificate for each (`--copies_cert`, `--copies_key`, `--copies_ca`). All of them ran the
program, and the first start waited until every one was there with the same journal. `--join` came later, for groups, and could
do all of that but run a program that isn't split. Now it does (one group, whose journal is the server's own), and `--copies` is gone,
with about 350 lines of host/serve, and one of two ways to do the same.

- Five copies went with it, of which two could fail, and certificates of one's own.
- The third copy no longer runs the program, so two servers answer pages in place of three, and it costs a tenth.
- A copy that joins gets the release of the one that leads. So its pages are those that were recorded, and a change to its own
  templates isn't seen until `--upgrade`, unless its program is at the same path. tests/copies.mjs told by the templates which
  copy had answered; now an answer says so itself (RAISIN_TELLS_COPY).
- A server's groups are processes of their own. Killing the server alone has them hand over in order, so a
  test of a failure has to kill them all.

Until 30 December 2026 two servers had one copy of each group, and three had three, without a choice. `--backups=N` came then, and
`--copies_timeout`, `--copies_log` and `--copies_check` became `--backups_timeout`, `--backups_log` and `--backups_check`. Raft waits
up to ten seconds after each failed try before it sends to a copy again, so one that was away for a minute heard nothing for a while
once it was back. The leader now keeps trying by itself
(host/serve/copynet.go, `insistent`).

## Calls instead of processes (December 2026)

How a server runs its program now is in design/calls.md. Before, it was three
processes: Go (raisinserve), Node for serve.ray, and Node for the program, which
was sent lines of text through Go. An order over gRPC crossed between them 6 times, with a
journal 10 (the `.sent` line went there and back too). A prototype with
two processes gained 0.1 to 0.8 ms of 3.5 to 7.7, less than hoped: a profile of an
order's 4.4 ms had 2.2 in the reactive runtime, 1.0 in text and JSON, 0.7
waiting for Go and the client, and 0.5 in the rest. So the steps were for
simplicity as much as for speed. An order of examples/exchange/, one client,
medians in ms (rests / trades), on 4 cores:

| | no journal | journal | 500 in the book, pages |
| --- | --- | --- | --- |
| three processes | 4.4 / 7.5 | 5.6 / 8.8 | 10.5 / 23.9 |
| the program called in serve.ray's thread | 3.7 / 6.7 | 4.5 / 7.4 | 9.9 / 23.8 |
| values in place of text in the feed | 3.7 / 6.6 | 4.5 / 7.2 | 5.3 / 10.9 |

Answering a request before serve.ray takes in its update gained about 0.3 ms more
(measured with 5 ms between orders, on a busy machine: 3.0 / 4.4 to 2.7 / 4.0, once the
exchange had stopped reading finished orders), and following only what gRPC
needs until there is a page makes a server with pages as fast as one without.
Keeping lists from update to update (EXTENSIONS.md, "Lists that are kept") took
an order with 500 in the book from 3.9 / 7.1 to 2.9 / 4.6, with 3,000 from 8.8 / 20
to 5.4 / 7.1.

With a journal an order still took 0.85 ms longer: two syncs, of its line and of
`.sent`, of which each found an idle disk and took 0.35 to 0.45 ms (0.09 in a tight
loop, which is what had been measured before). The first is now done by another
thread meanwhile, and what is waited for went from 0.8-0.9 ms on average to 0.5. Doing both at the end, one
after the other, took 0.8: a file system writes its own log for each file.

- `try_call` took a stack trace of each update, 0.2 ms, which only a failed one
  needs.
- `.echo` stayed: it costs nothing in a call, and serve.ray says the same to every
  host. The sync of `.sent` stays: if an answer went out and a crash
  lost the record, a rollback wouldn't know of it.
- Whether something changed was found by comparing texts; now values are
  compared, and rows that are the same object aren't looked into.

## Calls with several cores and copies (December 2026)

How servers with `--split`, `--copies`, `--join` and `--readers` call their programs is in design/calls.md. Before, with
any of these the program was a process of its own, which Go sent lines and whose printed text it read, and passed on to readers
and copies. Each step on its own, on one 4-core machine that the clients share, before and after:

| | before | after |
| --- | --- | --- |
| three groups, 12 clients, orders a second | 527 | 661 |
| one reader, one client | 325 to 340 | 424 to 443 |
| one reader, 12 clients | 354 to 375 | 473 to 486 |
| three copies called, one client, ms an order | 5.5 to 5.9 | 5.0 to 5.2 |
| ... whose leader works while they agree | 4.6 (main) | 3.3 |
| several requests in one call, 12 clients: one server, orders a second | 587 (main) | 745 |
| ... three copies | 171 (main) | 262 |

Servers had `--shards=N` too, which split the program inside and gave it requests without waiting for the answers to those before
(host/serve/pipeline.go), with processes that found each answer in what it printed. It took a simple request 3.2 times as
often as a server without it then did (991 a second, and 310), more than several requests in one call do (1.7 times). In a trial
with 12 clients on one day, a simple request was taken 658 times a second one at a time, 1,061 to 1,382 several in a call, 1,357 to
1,666 with `--shards=2`, and 1,393 with three groups; one with 6 ms of work 132, 144, 251 and 327 times. So it was taken out: it needed a second way to run a program, with code and tests of
its own for copies, releases and rollbacks. `node host/run.mjs --shards=N` went soon after, with about 1,500 lines (partition/, host/partition.mjs, router.mjs,
shards.mjs) and commands in the compiler's runtime that only it used. It found the relations that could run apart by itself, made from one input by its key and read by
nothing else, and ran them in N copies of the program, each in a thread: 200 updates of a few milliseconds each took 2.4 s as one, 0.9 s with four. The
journals and releases it left are recognized: their events count, but not their states.

- A request that a server in front of groups passed on just as the other server stopped was refused, though nothing had been
  sent: gRPC says that a connection is ready until it is used. It is sent again now.
- While a new copy catches up, the leader waits after each event: 7 ms, where 4 was enough before it worked while the others agreed. Waiting while the program worked, as at first when the two
  overlapped, slowed nothing, and the copy didn't catch up in 40 s.

## Less work for each event (December 2026)

Of an order of examples/exchange/ with 500 in the book, the program alone took
0.9 ms (rest) and 1.58 (trade): 0.35 and 0.61 now, called in one thread, without
a host's pipes or files. Over gRPC an order went from 2.05 / 2.95 ms to 1.5 / 2.0,
and with a journal from 2.35 / 3.25 to 1.8 / 2.25. A profile had no single
cause. What it was:

- A relation's row was built again after each of its fields, so that the next
  could read it (`order.qty` in `left: order.qty - ...`): for 20 fields, 20
  structs, each sorted. It is now one that grows (`_r_so_far`, with
  `_struct_put`). A field that hands the whole row on (`text(order)`) still
  gets a copy of its own, as whoever takes it may keep it.
- Making a struct was written in Starlark (sort the names, make a dict), and so
  was `dict(d)`. Both are native, and use the hashes that are there.
- `x.name` was a call of the prelude's `_attr`; now the call is only made if x
  isn't a struct with that field.
- Comparing two values tried the rare types first. Two strings or two small
  ints, nearly all there are, are now looked at first; `in`, `<` and `d[k]`
  the same.
- An input line was read character by character in Starlark, 15% of what was
  left. An ordinary one is read natively (`rt_line`, lib/literal.ray); one with
  a None, an escape or a mistake still goes to `_r_line`, which has the
  messages, and works out where on the line something is only if asked.

- An error that becomes a None (`previous(order).version ?? 0` of a new order)
  took a stack trace each time, 0.1 ms. Only its innermost frames are written
  out now, and the rest if the error is shown (`caught`, host/wasmhost.mjs). An
  order of examples/order/ went from 0.37 to 0.15 ms with all of this.

What is left is spread thin: no function has more than a tenth of the time.
Knowing at compile time which definitions an event reaches, which was the plan,
would now gain little: finding them takes about 4%.

## Wasmtime's speed (December 2026)

Would running everything in Go be faster? Programs were run by Node 22.24 and by
Wasmtime 52.0.1 (from Rust, and from Go through its C library, which was as fast), each
with a small host that gives a line and takes the time until the next is
asked for. Outputs were the same. ms an event, on 4 cores; "copying" and
"counting" are Wasmtime's garbage collectors:

| | Node | copying | counting |
| --- | --- | --- | --- |
| exchange, 500 in the book, rests: median / 99% | 0.88 / 1.7 | 1.18 / 9 | 11.4 |
| the same, trades | 1.54 / 2.6 | 2.2 / 11 | 24 |
| the same, mean of both | 1.27 | 1.90 | 17.8 |
| exchange, 5,000 in the book, mean | 3.05 | 4.3 | |
| examples/order, median | 0.24 | 0.31 | |
| examples/total, median | 0.033 | 0.046 | |

- The compiler compiling the exchange: 1.6 s in Node, 1.8 to 2.0 in Wasmtime. Six small
  programs (calls, dicts, sorting, strings, floats, structs) took 0.8 to 1.5
  times as long as in Node.
- Without any garbage collection an order's median is as slow, so it is the code that is slower,
  and the collector adds the pauses: 10 to 20 ms, up to 28 after 6,000
  finished orders. A heap of 512 MB makes them rare, not shorter.
- Wasmtime's inlining (`compiler_inlining`) gains about 10%, for 1.5 times the
  compile time and over 1 GB of memory while compiling. The rows above are without it, but for the
  5,000 in the book.
- The program runs from its first line at full speed, and in the same memory as in Node (about 150 MB).
- wasmtime-go 51 has only the counting collector, and can't pass our values
  to Go functions: a host needs its own calls to the C library.
- `caught` is left out for examples/order: for each error that becomes None, Node took
  and read a whole stack trace, 0.1 ms, which was a quarter of that program's update.
  Wasmtime would need one too.

## Native programs through Zig (December 2026)

A trial, not a part of raisin: a program's WebAssembly translated to Zig (0.17.1),
compiled to a native program, with bdwgc 8.2.12 for its garbage. The code generator and
the runtime (lib/runtime.ray) are used as they are. The translator is about 230 lines of
JavaScript, with 340 of Zig for objects, exceptions and arithmetic, and a host for
measuring only. The exchange and raisin's own compiler both ran, unchanged. The exchange's
output, 230 MB of changes and a snapshot, was the same as in Node, and so was the Wasm
that the compiler made. What was left out: where errors happened (`caught`,
tracebacks), a check for too deep recursion, the time, files, and the journal.

ms an event, in the program alone, on 4 cores, Node 22.24; "parallel" is
bdwgc marking with 4 threads, "incremental" bdwgc told of each reference that is stored
(the translator knows them all), both from one run or the middle of a few:

| | Node | Zig, heap from 256 MB | parallel, the same heap | incremental |
| --- | --- | --- | --- | --- |
| 500 in the book, rests: median / 99% | 0.29 / 0.85 | 0.18 / 0.30 | 0.18 / 0.29 | 0.25 / 2.1 |
| the same, trades | 0.55 / 1.55 | 0.34 / 0.50 | 0.34 / 0.49 | 0.49 / 2.6 |
| the same, longest | 2.8 | 9.5 | 13 (marking with one) | 4 |
| 5,000 in the book, mean of both | 1.1 | 1.1 | 1.1 | 1.2 |
| 40,000 orders after another, kept: mean | 0.40 | 0.35 | 0.30 to 0.32 | 0.64 |
| the same, longest | 6.5 | 180 | 58 | 27 to 34 |
| the same, memory | 350 MB | 380 MB | 390 MB | 190 MB |

- Without any garbage collection the code takes 0.15 and 0.30 ms (500 in the book):
  about 1.8 times as fast as V8's. With 5,000 in the book, 1.06 becomes 0.81.
- The pauses are the problem. bdwgc marks everything that is kept, each time, so
  they grow with the orders. V8 collects new objects by themselves, and marks the rest
  while the program runs. With bdwgc's own small heap, the 99% are 2 to 3 ms, as it
  collects every 35 orders. Incremental collection bounds the pauses better, but
  its code is then no faster than V8's.
- bdwgc finds which pages were written by protecting them, unless told. That
  took twice the time, and turned itself off at 40,000 orders (too many memory maps).
- The compiler compiling the exchange: 1.25 s in Node, 1.25 in Zig with bdwgc's own heap,
  0.8 with 512 MB to start with.
- It starts in 1 ms, where Node takes 20 besides its own start. The exchange is a program of
  4 MB, without its debug information (2 MB with ReleaseSmall, at half the speed).
- Building takes long: the exchange is 368,000 lines of Zig, 2 minutes on one core
  (35 s with ReleaseSmall), the compiler 636,000 and 5 minutes. A debug build took 10 s, but
  didn't link: Zig's own backend doesn't find the names in the exceptions' assembly code.
- Exceptions (`try_table`) are 60 lines of the translator: what is tried becomes a function
  of its own, called by a few lines of assembly code (x86-64 only) which a throw returns to.
  Calls that throw nothing pay nothing.

So the translation is sound and small, and good for released programs, not while
developing. What decides is the collector, so another was tried: Whippet
(https://github.com/wingo/whippet, November 2026), a C library. Its `mmc` collector
collects new objects by themselves, is told of references stored in old ones, looks at fields
that are references (the translator gives a table of them) and only guesses about the stack. It
took 150 lines to connect, and gave the same 230 MB of output. ms an event, as above, with its growing heap
and 4 threads collecting:

| | Node | Zig with Whippet |
| --- | --- | --- |
| 500 in the book, rests: median / 99% | 0.29 / 0.85 | 0.18 / 0.5 to 0.6 |
| the same, trades | 0.55 / 1.55 | 0.35 / 0.6 to 0.8 |
| the same, longest | 2.8 | 11 to 13 |
| 5,000 in the book, mean of both | 1.1 | 0.77 |
| the same, longest / memory | 12 / 150 MB | 8 / 53 MB |
| 40,000 orders after another, kept: mean | 0.40 | 0.31 |
| the same, 99% (rests, trades) | 0.57 to 1.0, 1.45 | 0.31, 0.65 |
| the same, longest / memory | 6.5 / 350 MB | 47 to 57 / 235 MB |

- In the last case 158 collections of new objects took 1 ms each (11 at most), and 36 that
  moved objects together 13.5 ms (46 to 53 at most). It does those when more than a tenth of its
  memory is lost in gaps; allowing more gaps made the program slower and the pauses longer (75
  to 80 ms). It has no marking beside the program, so these grow with what is kept.
- With one thread collecting, the longest is 75 to 95 ms.

So native programs are 1.3 to 1.5 times as fast as V8 with their garbage
collected, in half the memory, with a pause of 50 ms now and then if they keep a lot. That was
good enough to go on: design/native.md.

Then it was built: the translator in Raisin (lib/zig.ray), `bin/raisin build`. What was found:

- Places of errors were first taken from the line numbers that Zig puts in a program (DWARF): each call on a line of its
  own. That worked, but it made builds three times as slow, and needed 400 more lines to read them. Marks in assembly
  code, whose entries go in a section of their own, need no debug information. LLVM joins equal
  calls in two branches, or moves them, and takes away what follows a call that doesn't return: so there is
  a mark on both sides of each call, with different numbers, and the return after a failing call is
  hidden from it (rt.zig, `never`).
- The exchange took 107 to 118 s to build in 4 parts; 43 s when each mark became text in the source, in place of
  `comptimePrint`: Zig's own evaluation at compile time was most of it. The translation takes 3 s.
- The section needs the flag "aR", or the linker drops it.
- A struct in a generic Zig function is one type for all arguments that it doesn't mention, and so are its variables.
- `zig build-obj` leaves out the code that starts a program: the host has a C `main` of its own instead (native_main.zig).
- Through pipes, with the program's start and all the output, an order takes 0.43 to 0.47 ms, in V8 0.62.
- With the programs that keep releases, the exchange is 37 MB, and starts in 20 ms with a journal, 200 ms with `--releases` (V8: also 200 once
  it is compiled): it reads and hashes itself. Compiling them for size (ReleaseSmall) saves only a tenth.

## V8 in a Zig program (December 2026)

The library is what Deno publishes for its Rust bindings (rusty_v8 158.1.0, V8 15.8, 209 MB): V8 with C functions in
front. Zig 0.17.1 links it in 4 seconds; of what it misses, dates written in Rust
and calls back into Rust, 300 names become a function that stops the program. A host of
1,700 lines with the same host functions as host/wasmhost.mjs ran the exchange with the same 230 MB of
output, and as fast as Node, ms an event:

| | Node 22.24 | V8 in Zig |
| --- | --- | --- |
| 500 in the book, rests: median / 99% | 0.30 / 1.05 | 0.30 / 0.85 |
| the same, trades | 0.57 / 1.65 | 0.59 / 1.4 |
| 5,000 in the book, mean of both | 1.1 | 1.0 |

- A frame of V8's stack traces has the place in the module as its column, so where
  errors happened needs no parsing of a stack's text.
- Starting and running a small program that is compiled takes 10 ms, with `node host/run.mjs` 100.
- V8 15.8's optimizing compiler gives some calls no place, so a frame then has the place of a call
  before it in the same function (always the same ones with `--no-liftoff`; Node 22's V8 is right). The host
  notices when the call there is of another function than the one that is running, and takes the next call
  of that one (host/zig/wasm.zig, `tagAt`). Between two calls of the same function it can't tell.
- V8 goes by its flag `--stack-size` too where Wasm calls the host, not only by the isolate's
  stack limit: without it "Maximum call stack size exceeded" came far too early.
- `bin/raisin` with `--releases`, against Node (10,000 orders and 10,000 fills): the first run 5.8 s (7.1),
  a restart 1.25-1.35 s (the same), a rollback 4.5 s (4.2). Most of these is the program itself, in the same V8.
- /proc/PID/stat says that it is empty: a reader that goes by a file's size gets nothing.
- A native program with a journal (the same 20,000 lines; ms, native / V8 in Zig / Node): without a journal 750 / 2000 / 1230,
  first run 3980 / 5010 / 6100, restart 770 / 1130 / 1200, restart from a snapshot 17 / 100 / 180. Its file is 15 MB, of which the journal's
  programs are 13. Most of a first run is the disk: two syncs for each line.
- Zig's errors are numbers that each compilation gives out by itself. An `Io` made in one object and used in another gave errors with
  the wrong names ("switch on corrupt value" at best). So nothing that can fail may be called across objects compiled apart, but
  through C functions; that is also why the host has its own `main`, not Zig's.

## A server without Go and Node (December 2026)

`bin/raisin serve`, one process of Zig with V8 in it, against `bin/raisinserve`, Go with a Node process.
examples/order with a journal, 4 cores, the clients on the same machine:

| | Go and Node | Zig |
| --- | --- | --- |
| orders a second, one client (median) | 600 (1.62 ms) | 664 (1.47 ms) |
| the same, 8 clients | 738 | 972 |
| pages a second, one client | 760 | 1091 |
| the same, 8 clients | 956 | 2094 |
| memory | 700 MB | 738 MB |
| start, on the journal | 3.2 s | 2.8 s |

- Most of an order is the program and the disk, which are the same in both; what is gone is the JSON between the two processes, and the
  wait for each other.
- serve.ray and the program get each other's values as they are, without JSON, if the compiler described their types alike, in a section of the
  WebAssembly that the host compares. (V8 takes structs of the same shape and the same recursion group for one type, whichever module made them.)
- A test with malformed requests (tests/http.mjs) found that a request without any headers ended the server; 12,000 garbled ones then found nothing more.

gRPC (host/zig/h2.zig with nghttp2, grpc.zig, proto.zig), against grpc-go and Go's dynamic messages. Milliseconds of an order of
examples/exchange, with a journal, 500 in the book, one at a time; and requests a second of examples/grpc/prices.ray:

| | Go and Node | Zig |
| --- | --- | --- |
| an order that rests, median (99%) | 2.90 (7.0) | 1.90 (2.9) |
| an order that trades | 3.99 (7.1) | 3.03 (4.4) |
| quotes a second, one client | 731 | 1412 |
| the same, 8 clients | 2241 | 4275 |
| the same, 4 clients with 16 at once each | 4402 | 5964 |

- 860,000 connections with garbled HTTP/2 and messages found no crash. They did find that a connection's files stayed open until the program had
  seen its last request, thousands of them if clients leave faster than the program works; now they are closed when it ends.

## Native servers (December 2026)

`bin/raisin build --serve` (design/native.md), against `bin/raisin serve` and `bin/raisinserve`, on 4 cores that the client shares. Medians in
milliseconds, with 99% in brackets; the exchange with a journal and 500 in the book:

| | Go and Node | V8 in Zig | native |
| --- | --- | --- | --- |
| exchange: an order that rests | 2.30 (3.8) | 1.98 (3.2) | 1.58 (2.6) |
| exchange: an order that trades | 3.02 (4.9) | 2.67 (4.2) | 2.17 (4.0) |
| examples/order: an order posted, 300 to 2,300 there | 2.30 (4.5) | 1.71 (2.9) | 1.41 (3.1) |
| the same, 8 clients: a second | 550 | 822 | 1059 |
| examples/order: a page (/new) | 1.52 (2.9) | 1.13 (1.8) | 1.12 (1.6) |
| /api/order?id=5, one client | 1.61 (3.1) | 1.10 (2.0) | 1.22 (1.8) |
| the same, 8 clients: a second | 753 | 1951 | 1325 |
| quotes a second, one client | 688 | 997 | 1944 |
| the same, 4 clients with 16 at once each | 4045 | 5809 | 7579 |
| memory after 4,300 orders | 22 MB and Node's | 602 MB | 165 MB |

- serve.ray compiled for size (`ReleaseSmall`) made 2 MB less of 60, and pages a quarter slower than in V8. It is compiled for speed.
- What is left slower than in V8 is a request that reads the program's values: they go to serve.ray as text.
- Compiling serve.ray in 4 parts of 90 MB of Zig ran out of 15 GB of memory: each part had the source of all of it. Now each has its own
  functions only, and takes 1 GB.
- Zig gives each thread a stack for signals in its thread-local storage, 7 MB with a recursion guard of ours, and a thread with a stack of 1 MB then can't
  start: `std_options.signal_stack_size = null`.
- One start among hundreds ended with "ran out of space". From its source, Whippet gives a large object up if the heap, having just grown instead of
  being collected, still lacks room for it. Only one growth is allowed before the next collection, so asking again does collect, and
  grows by what is missing (host/zig/native/whippet.c). It couldn't be provoked in some 30,000 runs made for it,
  with or without this, so the cause is read from the source, not seen.

## Raft in Raisin (December 2026)

cluster/raft.ray (design/clusters.md), and its simulation, tests/raft.ray.

- 200,000 entries agreed on by three copies in one process take 3.3 s in V8 (16 µs each, for all three), and 4.7 s natively.
- It passed 600 worlds the first time that it ran, which said more of the worlds than of it: of 15 mistakes put in on purpose, 5 weren't found. Worlds
  in which leaders are given up on in 25 ms, the power goes for all at once, and copies stop just after they said something found the others, but one.
- Two "mistakes" turned out to change nothing: a leader's first entry always goes out with those before it, so a copy that takes a message never has a longer log of
  an older leader left.
- A copy with a log shorter than the leader's keeps is offered a snapshot, but that isn't answered at once by another offer: the two would go back and forth
  without end.

## Copies of a server without Go (December 2026)

`bin/raisin serve --join` against `bin/raisinserve --join`, three copies of tests/copies/ledger.ray on one machine with 4 cores, which the clients share:

| Clients | Zig and Raisin | Go |
| --- | --- | --- |
| 1 | 290 orders a second, half within 3.0 ms, 99% within 10.5 | 305, 3.0, 7.7 |
| 8 | 510, 15.2, 24.5 | 690, 11.2, 20.2 |

With eight, all four cores are busy. In Zig, three copies run the program, in Go two; that this explains the difference is a guess. Between machines it wouldn't matter.

What went wrong on the way, and was found by tests/copies.mjs only when it ran beside another test:

- **A copy got the others' journal twice.** While it fetched the journal, the leader went on saying "you are behind", as its first self had asked. One of these came just after the
  journal was in place, to the part of the program that was about to end, so that all began again, with a journal from which the last entry's note was left out. The copy had said before that it has that
  entry. Raft never offers an entry again that a copy said it has, so this copy got nothing more, until it was so far behind that it got the whole journal.
- **After a lost message, entries were sent hundreds of times:** a copy says no to each message that was on the way after the lost one, and each no had the leader send all again. It now sends them at the first.
- **A server that hands the lead over** has to wait until the other's program runs, not only its log: a copy that has just started has all entries, and answers nobody for seconds.
- **Two copies at a stop:** the leader that stops has to stay until the other leads, as neither has a majority without it.

## Faster code from the checker's types: tried and removed (December 2026)

For some days the compiler had `--optimize`: the type checker wrote what it
knew of the types of a program's expressions (`--hints=FILE`), and where all
operands of an operator had such a hint, the compiled code tested them and
called a version of the runtime's function made for those types, else the
general one. A hint was never trusted, so a wrong one cost a test only.
First the versions were written by hand, then a partial evaluator
(compiler/specialize.ray, 280 lines) made them from the general functions.
Both, with the hints of the prelude (lib/hints.ray, 280 KB, to be generated
again after each change of it), are gone, since real programs gain too
little:

| ms, without / with | V8 | native (Zig) |
| --- | --- | --- |
| exchange, an order that rests, 500 in the book | 0.40 / 0.39-0.40 | 0.30 / 0.26 |
| exchange, an order that trades | 0.63-0.66 / 0.63-0.65 | 0.52 / 0.47 |
| OMS, price / place / fill | 0.13, 0.17, 0.15 / no better | 0 to 5% less |
| the compiler, compiling itself | 3230 / 3100 | |
| the type checker, on compiler/codegen.ray | 6755 / 6130 | |

Only tight loops over ints gained much (20 million steps: 698 -> 562 ms).
The Wasm grew: the compiler's from 3.45 to 4.00 MB, the checker's from 3.50
to 4.75. A native exchange took 46 s to build with hints and takes 36
without; it loses about 10% of its speed, the largest loss. (`git log --
compiler/specialize.ray` has the evaluator, if that is wanted back.)

What was found on the way helps every program, and stayed:

- startswith and endswith don't slice the string (rt_str_affix): 6072 -> 2158
  ms in a loop of them. They were 11.6% of the time of an order that rests
  (_r_names tests the name of every variable on each event).
- rt_lt and rt_in have a fast path for small ints, rt_lt one for floats.
- `l.insert(i, x)` moves the list's items natively (rt_list_insert, through
  the prelude's _list_insert), and the host keeps the text of the last 4,096
  floats it formatted (wasmhost.mjs's float_fmt: a program prints the same
  prices again and again): together 3 to 4%.
- Fast paths for d.get, d.pop, l.append, d["literal"] (an inline cache) and
  d["literal"] = v made nothing faster that the runs could tell, and were
  left out.
- A builtin with optional arguments (`range`, `sorted`, `print`, ...) was
  written twice: for a direct call, and for the function that it is as a
  value. builtin_def (codegen.ray) has each once: an argument is PRESENT,
  MISSING or DYNAMIC, and `given(a, present, missing)` is one of its two
  codes if that is known when the code is generated, else a test. That needs
  no evaluator. The reactive extension and the proto module have nothing
  written twice for speed that one could derive: their run time is general
  code already.

The measures below are from while `--optimize` was there.

Then rows, and every struct, with a fixed layout. A struct's fields were a
dict of its own: keys, hashes and an index made for each struct (a row of a
relation, a fill, ...). Now structs with the same fields share one layout,
those three arrays (lib/builtins.ray's rt_struct_new: the last struct made
with each of 64 layouts is kept, by the hash of its fields, and a new one
with the same fields takes its arrays), and each holds only its values. The
arrays are never changed in place: _struct_put copies them before it adds
a field. Rests and trades took about 3%
less (0.46 ms, 1.07 ms).

What is left is the reactive runtime's own work for each event, on dicts
of any type: rt_dict_find alone is 14% of a trade, most of it from
_r_made (making a relation's sorted list again: an index of the book by
price would be the next step) and the indexes' upkeep (_r_ix_note,
_r_ix_put).

Over gRPC, as a client sees it, with a journal (`node tools/exchange_times.mjs`:
bin/raisinserve and host/serve/timingclient, one order at a time, 500 in the
book; medians of 6 runs of 2,000 orders each, in ms, rests / trades):

| | before | now | now, --optimize |
| --- | --- | --- | --- |
| gRPC (client, connection, grpc-go) | 0.30 / 0.32 | 0.28 / 0.30 | 0.28 / 0.29 |
| raisinserve (decode, send) | 0.04 / 0.04 | 0.04 / 0.04 | 0.04 / 0.04 |
| waiting for the order before | 0.91 / 0.94 | 0.84 / 0.91 | 0.86 / 0.89 |
| pipes to node | 0.22 / 0.23 | 0.21 / 0.22 | 0.21 / 0.22 |
| serve.ray | 0.22 / 0.23 | 0.21 / 0.23 | 0.22 / 0.22 |
| the program | 0.95 / 2.47 | 0.89 / 2.09 | 0.81 / 1.72 |
| the journal | 0.34 / 0.39 | 0.32 / 0.36 | 0.31 / 0.35 |
| total | 3.10 / 4.81 | 2.88 / 4.31 | 2.82 / 3.87 |
| total, 99% | 5.99 / 8.29 | 5.21 / 7.56 | 5.46 / 6.97 |

("before": main before the hints, with the timing added; "waiting": as
orders come one at a time, for serve/grpc.ray's after of the order before,
the work that it does once it is answered.) The program does more here
than alone in one thread: a trade's reports go to ANN's stream. Less than
a third of a rest is the program's; the largest other part is that wait.

That wait was a second call of node for each order: an answer that the
program's output said plainly went out first, and serve/grpc.ray's after()
was called again for the rest of what the update did (here, the reports
for ANN's stream), with a journal wait of its own. Now now() does as many()
did: when the update printed more that may be for others (a stream's
messages, a call), it takes it all in that call, and the answer and the
rest go out together, after one journal wait. With --optimize, 4 runs
against the timing alone: totals 2.89 / 3.89 -> 2.45 / 3.47 ms (rests 15%,
trades 11% less), 99% 5.72 / 6.94 -> 3.87 / 5.48. serve.ray's part grew
(0.22 -> 0.51 ms: it does after()'s work before the answer now), waiting
went from 0.88 ms to 0.01, and a stream's reports go out with the answer,
not about 0.9 ms after it.

That put after()'s work before the answer, which an order that comes to an
idle server paid for. Now the answer goes out as soon as what the program
was given is on disk (serve/host.ray's answer_early, host/serve_node.mjs's
"early", grpc.go's answerEarly; the handler no longer gives the program
the requests itself, but has a goroutine do it, so that it can go on), and
the rest of the call, a stream's messages with it, goes out when the call
ends. With --optimize, 3 runs of 1,000 orders each, rests / trades: orders
5 ms apart (each comes to an idle server, `--gap=5`) 2.93 / 3.68 -> 2.33 /
3.17 ms (20% and 14% less); one right after another the same as before,
2.71 / 3.68 -> 2.77 / 3.81 (the next order waits for that rest of the
call again: 0.7 to 0.85 ms).

## Division by what may be 0 (December 2026)

The type checker used to demand a divisor known not to be 0 for `//` and `%`,
and gave a parameter that a def divides by the type `NonZero[T]`, checked at
each call. So `(1 // inc(2)) ?? 0` was an error: `??` had nothing to replace.
Now they are `T | None` like `xs[i]`, and `NonZero` with its following of
calls is gone (some 230 lines); the facts about numbers stay. No program in
examples/ needed a change, nor did raisin's own code.

A def may return such a None as it is, but data is strict: a list, dict or
struct takes no `d.get(k)`, nor a call that may give None, without `??`
(EXTENSIONS.md, "What leaves"). That took `?? None` in about 44 places of
raisin's own code and 37 of the tests, none in examples/. Most of the own ones are a
list used at once (`[m for m in [_find(ms, i) ?? None for i in ids] if m is
not None]`) or a record's entry that may be None.

More operations became fallible in the same way (a shift, a call with `*xs`,
`int(total / n)`, reading a time, a duration divided by 0). Two things came
up. The `time` module's values are all Any, and an Any isn't checked for None
where it leaves; a result that may have failed is a marked Any (`failed_any`),
which narrowing and `??` drop, as they do an ordinary Any's None. And inside
a def, `time.parse_time(s) ?? x` gave None: calls of `time`'s, `math`'s and
`proto`'s functions weren't compiled as operations that catch their failure
(compiler/ext/none.ray, `_module_call`), so it ended the def.

## Finite floats (December 2026)

With contagious None, `/` used to follow IEEE 754 (`x / 0` was an infinity or
nan), as did `math.sqrt(-1)`, so that `int(total / n)` needed a rule of its own,
which `r = total / n; int(r)` escaped. Now an infinity or nan is None
(EXTENSIONS.md, "Floats are finite"), and `/` is typed as `//` is. Of the some
1,400 programs in the repository one test needed a change
(tests/frp/c09_bounce.ray). The prelude still computes with infinities:
its operators are other functions (`rt_add`, against the program's
`rt_add_fin`). system/host.ray's JSON writer was the one place in raisin's own
programs that tested for an infinity. `infinity` (EXTENSIONS.md) is a value of its own for what
infinities were still wanted for, comparing; it is a Float at run time, since no
other Float is infinite, so that comparisons needed no change. A loop of nothing but float arithmetic takes
about 10% longer for the test of each result; one of ints takes no longer.

Module `math`'s functions took a `float | None` without the None showing in
the result's type (they aren't builtins by name, `_calls_builtin`); found when
`x / n` became one.

## A base for many programs (December 2026)

A small program is mostly runtime and prelude, compiled again each time. With
a base (compiler/link.ray) they are compiled once, as a module of their own:

- lib/base.ray, an empty program, is compiled without a base, so with the runtime, all
  of the prelude, proto, time, math and the reactive run time (1.7 MB, 1.7
  s). It exports its functions, globals and tags, and lists them, with their
  types and the parameters of the prelude's defs, in its section raisin.names.
- `--base=FILE`, FILE having that list, compiles a program with none of it:
  its module imports from the base what its code names (link, once all code
  is generated). What the program needs otherwise than another (its case
  values, its descriptor set) its main gives the base first. A definition of
  the program hides one of the same name in the base.
- A host runs both: a new instance of the base for each
  run, so programs share no state, only V8's code for it. A trace has frames
  of both; the base's are known by its module name, raisin.base.
- The types of values were a group of their own already ("raisin.values");
  now each other type is one by itself, since a function's type is the same in
  two modules only if its group is.

All 1,105 programs of tests/compile/, errors/ and extensions/ print the same,
errors and tracebacks too (tests/base.mjs --all; the test suite runs some of
them). One after another in one process, the 330 of extensions/, many with
reactive variables, take 96.5 -> 7.4 s to compile and 1.5 -> 1.1 s to run.

An input of the REPL, all told, on a busy 4-core machine: 110 -> 56 ms
without reactive variables, 593 -> 57 ms with; in a browser (Chromium) the
latter 400 -> 55. (Before that, parsing only
what is reached of the prelude had made it 58 and 474.) So the plan of an
interpreter for the REPL, for which one was tried that reads the code
generator's instructions (PR 334: 550 lines, a loop 150 times as slow as
compiled), was dropped.

V8 doesn't inline across modules, so what computes much is slower: seven small loops took 1%
(integers) to 26% (lists, dicts, strings) longer than compiled as one module, the
compiler 8 to 12%, the type checker 9%. The exchange (0.42 ms an order in, 0.68 all told) and the OMS were as fast. A start with
all compiled is 10 to 20 ms slower. An edited examples/total.ray starts in 0.26 s, not 0.64.

At first only the REPL and programs without a journal used a base, and the rest was compiled whole.
**Now every program is compiled against the base, and there is one base.**

- compiler/codegen.ray has one way through: 350 lines that found which parts of the prelude a program
  reaches are gone, and so are compiler/pieces.ray, the second base (for `--starlarkcompat`), `--as_base` and `--whole`.
  What differed between programs in the prelude's own code is now a variable that the program's main sets.
- Without `--base` the compiler makes a module that needs no other. That is how the base is made, and
  compiler/stored.wasm and the compiler built from it, which have to run before there is a base.
- **A program's file, wherever it is kept to be run later or elsewhere, has its base in it**: a custom section at its end
  (raisin.base; wasm.zig's `joined`). So releases keep the base that they were made with, and journals, backups and rollbacks needed
  no change. Each is 1.8 MB larger. (Releases from before the change aren't supported.) Only __wasmcache__/ and the browser's files
  are without it. bin/raisin gives V8 a base once, however many programs have it.
- In native programs the base is a unit of its own (design/native.md). A build of a small program with reactive variables
  takes 4.6 s, not 11, and the first one, with all that is kept, 1 min 50, not 2 min 20. Compiled in one piece with
  the base, the source would have been 23 MB, not 9, for each unit. The exchange as a native server is as
  fast as before (an order that rests 1.33 ms, one that trades 1.99; 1.37 and 2.04).

V8 15, bin/raisin's, can say for optimized code that another call is being made
than the one that is, one before it. If that one was inlined, its function is
in the trace too, though it isn't running: such frames are dropped, as nothing
in them calls the next (wasm.zig's misplaced). tests/index.mjs came upon it.

A value that both make on first use needs to be one: `cast(x, str)` compares
str with the prelude's own str. So the globals of such values are the base's
where it has them (add_value_global).

The web REPL's page needs the base before its prompt, which is there 1.84 s after the start at 20
Mbit/s; it took 1.52 s when the first inputs could be compiled whole. The other files are smaller: the compiler
and the base are 1.54 MB compressed, 1.01 before, but the session's program is 0.41, not 0.51, and the type checker's 1.04, not 1.15.

## Without Go (December 2026)

Go was there for three things: a server (host/serve, 21,000 lines), a first compiler of the compiler (bin/raisinhost, which was starlark-go with the
few functions that the compiler asks of its host), and starlark-go as what tests are compared with. The last commit with all of it is ab35efc.

**The first compiler is now the compiler itself**, compiled, in the repository: 3.1 MB, 1.0 MB compressed in git. It compiles the compiler
in 3 s, where raisinhost took 17. It isn't a file that has to be trusted: compiler/ and lib/ are plain Starlark but for one module, compiler/host.ray (read a file, write one, the arguments, a cast),
so `node tools/stored_compiler.mjs --check STARLARK` has the stock `starlark` command (`go install go.starlark.net/cmd/starlark@latest`) compile the compiler from its source, with that module
replaced, and compares: byte for byte the same (24 s). It has no part in test.sh.

- The other choice was a small interpreter of our own in Zig for the first time. With the stored file there is no second interpreter to keep.
- `cast()`, which only the type checker needs, was in the way of the stock command: it is in that module too.
- `print` of the stock command goes to standard error, which has the module's bytes as text there.

**What tests expected of starlark-go is written down.** tests/compile and tests/errors have their expected outputs beside them, as every other test has: 720 programs
that fail in the way they should. tests/upstream has starlark-go's own test files, and how starlark-go does on the few chunks where that isn't what they expect.
Outputs that depend on the time zone are for UTC. One traceback was 4.5 MB: a line that comes 1,000 times or more is kept as `LINE [N times]`.

**The test clients** for gRPC (tools/grpc) are 280 lines for Node's HTTP/2, without a library: the messages are encoded by hand.

## Without Node's host (December 2026)

host/run.mjs, repl.mjs, typecheck.mjs and what only they used (the journal, its files, releases, saved states, a question's answer: 16
files, 2,900 lines) are gone, for bin/raisin does all of it. The scripts that test and build are Node's still, and use host/*.mjs, a browser's.

- `raisin repl` needed three things: a session's questions answered (host/zig/repl.zig, on system.zig's Programs), compiling against the base (there already),
  and a line editor (host/zig/terminal.zig, 400 lines), in place of Node's readline.
- `raisin check` of a small program takes 0.16 s, where Node took 0.26.
- Until this, tests of programs ran twice, with Node and with Zig (tests/zig.sh). What they expect is the same, so nothing is lost by one run.
- The real disk is compared with the pretend one (tests/files.mjs) through `raisin --%call DIR`, which calls one of raisin's own programs from outside.

## Groups without Go (December 2026)

`--readers`, `--independent-by` and its check were 3,700 lines of Go and 280 of JavaScript. They are 1,800 lines of Zig and 250 of Raisin (release/split.ray).

- **Readers are threads**, each with a V8 of its own, where they were processes. A group is a process still: one that fails takes no other's state with it, and it is the same server as one without groups.
- **Several groups take a related event in the same order** because the one in front begins such requests one after another on one connection to each, and a group's HTTP/2 server hands on messages in the
  order in which their streams began (h2.zig, `ordered`). In Go the order was a list that each group was given.
- **The server in front asks the groups for what a page needs while the page is made**, each part of a group's state with the moment it is of. If a group went on in between, the page is made again,
  and gets all of that at once.
- **The check runs the program apart** (system/apart.ray), first whole, then once for each group, where it was N + 1 processes in step.
- **Speed.** The exchange, 12 clients, 4 cores that they share: 900 orders a second whole, 1390 in 2 groups, 1400 in 3. It was 217 and 500 (3 groups) when Go's server had
  them, though much of that is from what the server and the program have gained since. Pages over 3 groups, 200 rows: 160 a second, and 288 with `--readers=2`; 267 and 507 whole.

### On several servers

- **The list of the servers is one more log**, by the same Raft and the same code as a group's (cluster.zig), whose "program" is the last line: a dict that Raisin decides on (cluster/list.ray). In Go it had a
  store and messages of its own.
- **One port for all.** A connection's first two bytes are its group's number. The server in front reads those, and passes the socket itself to the group's process (SCM_RIGHTS). So no byte between copies goes through it.
- **Who does what:** every 0.2 s each server says which groups it leads and who has them. The one that leads the list moves two groups at a time, one copy at a time, and the group's own leader does it.
- **A lead is handed over only to a copy that has nearly all.** Without that, a group that had just come to a server went back and forth between two leaders under load, and requests waited over 2 s.
- **Two mistakes that one group had too.** A new leader kept the time at which it would have asked for votes again as the time of its next message, up to two timeouts
  away; with nothing to send, the others gave up on it, and the lead went back and forth. The made-up worlds hadn't seen it, as they only check that somebody leads in the end. And a
  leader that was held (SIGSTOP) while another led got, in one message, the entries in place of its own and that they count, and took its own event of that number for agreed on: one
  line in its journal that no other copy has. tests/copies.mjs had met that by chance.

### Upgraded together

- **Raisin decides here too** (release/together.ray): the server in front asks what to ask the groups, asks them, and gives back what they said, round after round, until there is
  nothing more to ask. So all that can go wrong half way is tried without a server: tests/together.ray, 200 worlds in under a second.
- **A rollback that is asked for twice undoes itself,** which is wrong for one that only some groups made. So each group is asked first which release it runs and which was before,
  and those that run what the last one went back to are left out.
- **Files from a server that is gone.** A copy that is told that it lacks the log's beginning stops taking part until it has the leader's files. If the leader was killed just
  then, with three copies, the third couldn't be elected without its vote, and it waited for the dead one's files: nobody led until that one was back. Now it takes part again as it was
  once nobody leads. It needed a kill within some 50 ms of a switch, which one of three runs of the test had; it kills there on purpose now.

A server that stays away is replaced (`--replace-after`, 31 December 2026) as Go's was. Its tests found older mistakes:

- A copy that came back after all the others that it knew had been replaced never learned that it was removed. It asks all servers of `--join` now.
- The first server of `--join`, once it had become a spare without a copy, began anew alone with an empty journal. It notes that others have the journal
  before it lets its own go.
- The lead went to a copy that lacked up to 100 events. When programs start on all cores, as when servers join, one took 20 ms for each, so requests were
  refused after 2 s now and then (tests/groups_servers.mjs, "no copy of the server leads"). It has to be within 10 now.
- A server that stopped could end while its answer to another server's request was still on its way, or while one more came: that failed with "error reading from
  server: EOF". It now tells the others first that it takes no more, and waits until all is sent.
  Two gaps were left, each hit once in some ten stops: a request that crossed with GOAWAY found the connection cut (the one that serves now leaves the end to the client, for 0.5 s), and
  one sent on a connection that was just made (nothing is asked now before the other side has said something).
- `files.read` gives nothing for the files of /proc and /sys, whose size is told as 0.
- A leader whose only backup was killed right after the entry "that one is in step" waited for it for ever: that entry could count only with the
  other, and no member could be changed before it counted. Members without a vote can now be changed while the last such change waits (cluster/raft.ray, `may_change`).
- With servers of unlike sizes, the lead of two groups could go back and forth for ever, and a move could leave a group without any copy that was there
  (cluster/placing.ray; found by trying some thousand clusters).

**`--load`** was 1,000 lines of Go. The noting, minute by minute, is Zig (host/zig/load.zig), as it is done for each event; what is made of it, the weekly file and the tables is
Raisin (load/report.ray, tests/load.mjs), started for the command alone. The files and the output are as Go's were.

**Backups that only keep the journal** (one runs the program, the others don't).

- One of those that keeps the journal has to run it when the one that did is lost, and then a second failure within the seconds that this takes is noticed: clients wait. tests/copies.mjs killed
  the next leader one second after the first, and waits now until another is ready.
- A copy that leads needs its program, and there may be nobody else: with two of three gone and `--failover`, one that kept the journal leads, and starts the program first.
- It is sent the last saved state now and then, file by file, only what is new of those that only get longer (cluster.zig, `Had`). Else its start would replay the whole journal.
- **What is not used was half of the memory.** An idle copy of the exchange took 440 to 760 MB, whether it ran the program or not: the compiler, the type checker and what they
  had used stayed in V8's heap, which only collects when it needs room, and in malloc's. Now both are let go before a server begins to serve (tools.zig, `rests`): 265 MB for the one that leads,
  207 for the backup that runs the program, 197 for one that keeps the journal. So what a journal backup saves is what the program's data takes, and its work, not the process.
- Six answered orders were lost by one backup, which then led: such a backup remembers where its journal ended when its program did, and cuts it back to there before the program
  starts again. It left its group, joined again with a newer journal, and still remembered the old end, which was before what its log begins with. Now the end is noted anew
  whenever a copy goes on from another's journal. Only tests/groups_lost.mjs found it, as it compares every answered order after servers left and came back.

**Work that moves by itself** (`--balance`) was Go's too. The choice is Raisin (load/balance.ray), made by a command that the server starts each night, as `--balance=now` does,
and that asks the cluster for one move at a time.

- For 64 groups on 8 servers it thinks for 17 s, one core. In the server itself that would have been 17 s of the list's own work; a process of its own can take that long.
- Leads and backups are placed by their number, evenly. After a move for load that would have been undone at once, so the list says that numbers don't count any more
  (`evens`) until a server comes or goes for good.
- A lead moves by being handed over, and with groups the copies did that by themselves only for evenness. The plan now says who is wanted (`wants`), also for a program without groups.
- tests/moves.ray tries 300 made-up clusters with 10,000 steps: every group keeps its copies all the way, and nothing goes back and forth.

**Dividing a group** (`--divide=K`), the last that Go had.

- Go's new group had a log of its own from the start, and its leader pulled the other's lines and proposed them again. Here the new group's copies are first copies of the other
  group without a vote, so what a copy that joins does was all there: snapshots, catching up, the order of lines. At the line that divides, each begins a log whose base is that line.
- Each of them does that alone, at the same line, so nobody leads the new group at that moment. Waiting for the usual silence held its requests up for 2 s and more. Now the first of the
  copies asks for votes almost at once if its log is new and it has heard of no leader, and they wait well under a second.
- Its copies are all chosen when it begins. When they came one after the other, evenly shared, a division took twice as long.

## A process that stays (December 2026)

Most of a test's time was the compiler and the checker starting cold: V8 compiles their functions anew in each process. `bin/raisin stay SOCKET` (host/zig/stay.zig) has both loaded and warm, and runs each
command in a copy of itself (`fork`). Whatever has `RAISIN_STAY=SOCKET` in its environment and runs bin/raisin gets that, unknowingly: the test scripts are as they were. `RAISIN_STAY=` (empty) does
without, and so does everything where it can't be reached, isn't the same bin/raisin, or isn't Linux.

Seconds on 4 cores, nothing compiled before, the same output:

| | cold | with one that stays (its start included, 3 s) |
| --- | --- | --- |
| tests/compile.sh | 75 | 20 |
| tests/extensions.sh | 65 | 29 |
| tests/types.sh | 47 | 17 |
| tests/frp.sh | 30 | 12 |
| every eighth file of tests/typecheck_all.sh, most of it the time of raisin's own largest | 65 | 54 (started before) |
| `print(1)`, checked, compiled and run | 0.19 | 0.04 |
| the exchange, the same | 0.54 (1.1 of processor time) | 0.40 (0.39) |

Why copies and not one process that runs them all: nothing that a program does, or how it ends, is left for the next (its directory, its environment, a crash, memory), all of the command line works
without being written for it, and one warm process is enough for all cores. It costs about 15 ms a command over running them all in one process.

- **V8 leaves its memory out of a fork** (`madvise(MADV_DONTFORK)` on all it allocates). The copy then ends with a segmentation fault at its first step. `MADV_DOFORK` on every mapping, once it is warm, puts it back.
- **V8 must have no other threads** (`--single-threaded`, and the platform for that), as a copy has only the one that forks. So its optimizing compiler runs in between, not beside. A function that is nearly
  worth optimizing when the copies are made is then optimized in *each* copy: with 4 rounds of warming, a small reactive program took 150 ms, with 1 or 12 rounds 60 to 70. So 12.
- For the same reason (V8's collector has no other threads either) checking raisin's largest files takes 20 to 30% longer there on an idle machine: serve.ray 8 s, not 6.3. The small ones make up for it.
- And a big program that isn't warm is slower there: what makes a server's next program (mostly serve.ray's work) took 2.2 s, and 1.2 in a process of its own. One that isn't warm for it refuses it.
- A lower budget before optimizing (`--wasm-tiering-budget`) made tests slower, optimizing everything at once (`--no-liftoff`) much slower. More room for new objects (`--min-semi-space-size=16`) saves 10 ms.
- The copy ends with who asked for it: `F_SETOWN`, `F_SETSIG` and `O_ASYNC` on the connection. (SIGIO, the usual signal, is taken by Zig's `Io.Threaded`. Zig 0.17.1's `std.c.F.SETOWN` is 9 on Linux, which is `F_GETOWN`:
  until January 2027 a copy that didn't read its input went on after its asker was killed.)
- A command with a journal isn't given to it: tests kill those with SIGKILL and start them again at once, and the copy would live a moment longer.
- When raisin's own source or bin/raisin changes, it starts itself anew, still listening. The command that came then runs cold.

`raisin watch` (host/zig/saves.zig) runs its commands by such a process. Each notes the files that it reads for the program in `$RAISIN_SEEN`, also those that aren't there. They are looked at every 50 ms. A small
program runs 80 ms after it is saved.

### For servers (January 2027)

What makes a server's next program took 1.3 s, nearly all of it V8 starting cold with serve/, journal/ and release/. So `raisin watch serve` has a process that stays which is warm for those too: before it listens, it takes
system/served, a small program with forms and gRPC, through a dozen versions, without a server (`--serves=upgrades`), or serves each of them and asks for its pages, without a journal (`--serves=anew`).
Until it is ready an edit is made in a process of its own, as before. ms from a save until the server has said that it goes on, or, without a journal, has answered (4 cores):

| | cold | warm |
| --- | --- | --- |
| examples/order | 1,370 | 460 |
| the exchange | 2,050 | 1,040 |
| examples/order, `--journal=none` | 990 | 220 |
| the exchange, `--journal=none` | 1,550 | 730 |

- It takes 17 s to be ready (12 without a journal), on one core, and then has some 700 MB, which its copies share.
- With 5 versions an upgrade took 0.8 s, with 12 to 50 0.45 to 0.5: with few, each copy has V8 optimize the same functions again. More room for new objects gained 5%.
- What it is warmed with matters: after a program with forms alone, the exchange (gRPC, a descriptor set) took 0.4 s longer.
- Of the 460 ms, about 20 are until the edit is noticed, 20 waiting for an editor to write its other files, 15 starting the copy, 110 checking and compiling (the program, and what serve.ray derives from it), 60 what both versions define, 60 running the two
  on the state. Reading what an old version defines again could be saved by keeping it with the release.
- The server goes on once the switch is made (release/upgrade.ray says "done"): what a release says and writes down as it begins, 70 ms, comes after that. So every upgrade's pause is shorter, 0.1 s for examples/order, not 0.2. Not a native server's: it
  becomes the new program, and says the rest itself.
- A server that runs in a copy is told to end through its asker, which ends after it: the next one wants the same address.

## Quick native builds (December 2026)

Can tests do without V8? `bin/raisin build --quick` (design/native.md, "Quick builds") keeps the compiler and Zig's (0.17.1, `-fincremental`) running. The 955 programs
of tests/compile, errors, extensions and frp that can run so print what is expected, tracebacks too. Mean ms from the source to the end of the program's run, one at a time on 4 cores:

| | V8, as the tests run it now | native, quick | V8, in a process that stays |
| --- | --- | --- | --- |
| plain programs (compile, errors) | 277 | 38 | 17 |
| programs that are type checked, most of them reactive | 377 | 226 | 64 |
| the exchange after an edit, without its run | 1,100 | 350 | 180 |

- tests/compile.sh takes 91 s; the same 775 programs in 4 such processes 25 s. So most of the time now is starting: the compiler begins cold for each program.
- Of the exchange's 350 ms, the check takes 50, the translation 165, Zig 135. Zig takes that long too if nothing changed: it reads the whole source again. An edit that moves lines takes it 380,
  as the origins of None have line numbers in the code.
- Of a reactive test program's time in Zig, half is one function, what is at the top level (`init0`, up to 220 KB of Zig).
- `-OReleaseFast -fstrip` takes Zig half as long as a debug build, though its own code generator doesn't optimize: there are no checks to generate.
- Shorter text for the same code (pointers in place of rt.zig's inline functions, one line for each constant string) made no difference.
- The programs run about as fast as V8's: fib(30) in 184 ms (V8 with its start and a kept compilation 164, LLVM's build 112), dicts, sorting, strings, floats and structs in 0.4 to 0.7 of V8's time, 800 orders of the exchange with
  `--changes` in 1.3 s (V8 1.6).
- Zig's compiler needs 110 to 130 MB, also after 200 programs. The first program takes 1.7 s, and a minute more if the runtime has to be compiled.
- Zig's own linker doesn't make `__start_SECTION` and `__stop_SECTION` names: host/zig/native/quick/start.s and stop.s do, as the first and the last object.
- Its assembler takes `cmpl $N, %esp`, but no `nopl` with an address, no labels that are numbers, and no `.long`.
- When the root module has no `main` of Zig's, it needs `pub const _start = {};`, or std's own start is compiled, and fails.

### Journals, servers and clusters (January 2027)

`bin/raisin build --quick SOCKET` now builds what `raisin build` and `raisin build --serve` build, linked with the same units (the journal's and a server's own programs, which LLVM
compiled once), and `bin/raisin build` has it do that with `RAISIN_QUICK=SOCKET` (design/native.md, "Quick builds"). On 4 cores, tests/native_quick.sh, which runs the 25 tests of journals,
releases and servers with native ones, takes 100 s, of it 10 s to start and to build one of each kind. tests/native.sh, which runs 4 of them with LLVM's builds of the
programs (not optimized) and a few small programs, takes 4½ minutes, once raisin's own programs are compiled and kept. A server takes 1 to 4 s
to build, most of it serve.ray making the program's server (prog.serve.ray) in V8, and Zig 0.3 s.

- *A program built twice isn't the same file twice*: Zig patches the file of the last one. A server that was started again with the same program built again made a release of it
  (tests/upgrade_grpc.sh): the tests' kept programs (NATIVE_KEEP) had another name for a program given its templates' directory than for one that found them beside it.
- *Servers that a test starts together come one after another*, as one process builds them. tests/grpc.sh only waited for the last one of three: it waits for all now.
- *The first program of each kind takes Zig 20 to 60 s*, once: tests/quick_builder.sh builds one of each before the tests.
- *Memory*: the process that builds them grew to 12 GB over the 85 builds of tests/native_quick.sh, as each took what a command takes and kept it, and loaded the compiler and the
  checker anew. Warm once (stay.zig's Warm), and given back after each build (`command.runWith`, and V8's), it stays under 0.9 GB.
- *The program's variables* were in no place of their own, as Zig's own linker makes no sections: they are fields of one variable now, which the host swaps for another run's, as a group's.
  Reactive test programs took no longer with them so.

The tests of clusters and groups (tests/native_cluster.sh all: copies.mjs, join.mjs, groups_*.mjs, balance.mjs, room.mjs), one at a time, s:

| | V8 | native, built quick (its start apart, 30 s) |
| --- | --- | --- |
| copies (rollback, ledger, caller, checks, cut, two, spare, alone, upgrade) | 275 | 256 |
| many --readers=2, join, groups, groups_failover, groups_file, groups_keys | 174 | 99 |
| groups_related, groups_servers, groups_related_servers, groups_lost, groups_upgrade | 331 | 289 |
| groups_divide | 315 | 132 |
| balance, room | 77 | 50 |
| all, with copies pages (and natively tests/cluster_commands.sh, 3 s) | 1,191 | 846 |

So nearly all of their time is waiting, in both: building is a few seconds of each. With LLVM's builds the same took about 50 minutes. `copies pages` fails in both, and on main before this too,
in V8: a copy that was started again answers none of the pages asked of it.

`node tests/quick.mjs 1 --fresh=20`: the 961 small programs, and every 20th built again by a Zig that starts anew, in 92 s; all print what they should, and the same both ways.

### Without V8 (January 2027)

The rest of issue 358: could development do without V8? Raisin's compiler, translator and checker built natively (`bin/raisin build --recursion --starlarkcompat
compiler/native.ray`, and typecheck/main.ray: 80 and 45 s, with LLVM, optimized), each run as a process of its own, against them in V8 that stays, in the process that
builds quick (ms, the best of three, 4 cores):

| | check: native / V8 | compile and translate: native / V8 |
| --- | --- | --- |
| the exchange | 34 / 45 | 136 / 110 |
| tests/frp/c04_pump.ray | 26 / 30 | 108 / 95 |
| c07_zombies.ray | 25 / 27 | 77 / 66 |
| c13_drag_refactor.ray | 20 / 21 | 65 / 55 |
| `print(1)` | | 8 / 8 |

About 8 ms of each native one is its start, which one that stays wouldn't have. So the checker would be a third faster, and the translator about as fast as in V8. That isn't worth a
native program that stays, kept and built again (over a minute) whenever the compiler changes. So they stay in V8, which also runs serve.ray's making of a server's program,
and the compiler made from compiler/stored.wasm. (A start without V8 is possible: starlark-go runs the compiler's sources, as `node tools/stored_compiler.mjs --check` does, and
could run compiler/native.ray on them for a native compiler. That wasn't tried.)

Where Zig's time goes (`RAISIN_ZIG_TIMES=1 bin/raisin build --quick`, Zig's own account, ms): for c04_pump.ray (1.4 MB of Zig) built again unchanged, 9 to read the file and 36 to
make its first form (AstGen), of 57; another program after it, 181: 133 of it analysis (Sema), 52 code, 33 linking. So it is most of all the code that there is, whatever its shape:

- *What is at the top level in parts* (lib/zig.ray's `_part`, of about 800 instructions): a reactive program's Zig took 83 ms, the median 67 (72 before), one after another.
  The exchange built again unchanged, 70 (95), as AstGen takes longer for a large function.
- *Lines and columns as values, in a table*: 348 places of the exchange's code had the line of a None's origin or of a reactive variable, so an edit that moves lines
  changed 288 of its functions. With each of them a global whose value is set from one table (lib/runtime.ray's `place`, `smalls` in lib/zig.ray), only
  the function that sets them is. A line added at the top of the exchange: 264 ms before, 180 with parts, 83 with the table. As a `var` the table didn't help: Zig analyzes again
  what reads a variable whose first value changed.
- *Several Zigs at once*: tests/quick.mjs starts a process that builds for each core. All 961 programs: 46 s one at a time, 18 s with 4 (each program takes longer then,
  as they share the processors: 198 ms, not 134, for a reactive one). tests/compile.sh, extensions.sh and frp.sh, which run the same programs in V8 that stays and also check
  what must not compile, take 15, 23 and 10 s. So tests/native.sh builds all of them now, not every 40th.

## Native servers together (December 2026)

Backups, readers and groups in native servers (design/native.md, "Native servers"). The tests of `bin/raisin serve` run with them unchanged but for building the programs first, and found:

- *Memory.* A backup had 820 MB, four copies of its own file and of the release's (130 MB each in a debug build), read to compare them. Files are mapped now, which takes none. MB for each
  process of the exchange, two groups on three servers, at the start and after 3,000 orders:

  | | V8 | native |
  | --- | --- | --- |
  | leads | 257 to 279, then 380 | 60, then 80 |
  | runs the program as a backup | 199 to 248, then 320 to 347 | 45, then 81 |
  | only keeps the journal | 175, then 197 to 206 | 31 to 43, then the same |

- *What a process hands to the one that takes its place* (`exec`) has to be marked again to be closed, or the processes that it starts keep it: whoever had asked for an upgrade then waited for ever,
  as raisin's own program beside it had its connection.
- *`/proc/self/exe` starts the same program again* when its file was replaced, or is a release's that isn't on the disk as a file. The name of the file that was started has to be passed on (`--%at`).
- Slower starts showed two mistakes that V8's servers had too: an order that came to a server just as that lost its copy was held for 2 s and refused, and such a server, started again, only asked the server
  that it was first told of.
- Disk: tests/groups_upgrade.mjs writes 5 GB of releases.

## Collections while a native server waits (January 2027)

Issue 359. `node tools/exchange_times.mjs --native=PROGRAM`, the exchange built with `bin/raisin build --serve`, against `bin/raisin serve`, with a journal, on 4 cores
that the client shares. ms for an order that rests / one that trades, 2,000 of each, one right after another:

| | 500 in the book: V8 | native | 40,000 in the book: V8 | native |
| --- | --- | --- | --- | --- |
| median | 2.08 / 3.16 | 1.74 / 2.72 | 8.5 / 15.7 | 5.1 / 10.0 |
| 99% | 4.0 / 4.9 | 3.3 / 4.2 | 12.5 / 22.1 | 9.4 / 16.7 |
| 99.9% | 8.1 / 13.1 | 17.0 / 20.5 | 20.7 / 35.4 | 16.3 / 125 |
| longest | 11.3 / 22.1 | 20.9 / 24.8 | 21.9 / 73 | 19.2 / 154 |

- With 40,000 in the book each order takes longer, in V8 too, and the book takes 4 minutes to fill. 400,000 would take hours, and wasn't measured.
- `RAISIN_GC_LOG=FILE` has a native program write a line for each collection (host/zig/native/whippet.c). With 500 in the book: 86 of new objects (1 ms), 31 that
  move objects together (6 ms, up to 19 with 55 MB kept), one of all. With 40,000: 45 ms, up to 90, with 275 MB kept. Of such a 19 ms, 18.5 are marking and moving
  what is kept, 0.5 the roots with the stack, 0.3 the end. Some take 2 to 5 ms more at their start, to sweep what was left to sweep.
- So moving less at a time wouldn't help much: Whippet already moves only the blocks with the fewest kept objects, as many as there is room for (nofl-space.h), and
  marks all that is kept each time. What would shorten them is marking while the program runs.

Now a native server that has had nothing to do for 5 ms (`RAISIN_GC_IDLE=MS`; 0: not) collects, if the next collection would be one of all or one that moves objects, or half
the room for new objects is taken (host/zig/native/collector.c, which is Whippet's mmc.c with that). It doesn't once less than 1 MB was allocated since the last, and checks once
each time it waits. The same, with so many ms between an order's answer and the next one (99.9%, two runs of native, one of V8; of 40,000, 1,000 of each, so that the longest):

| | V8 | native | native, collecting while it waits |
| --- | --- | --- | --- |
| 500 in the book, 20 ms apart | 9.5 / 15.1 | 16.9 to 23.5 / 21.4 to 26.8 | 10.7 to 11.8 / 10.8 to 17.3 |
| the same, 50 ms apart | 11.9 / 13.8 | 17.0 to 17.9 / 9.0 to 14.2 | 7.1 to 8.0 / 10.6 to 35.0 |
| 40,000 in the book, 50 ms apart | 33.6 / 47.5 | 52 / 104 | 15.6 / 39.4 |

- Medians, with 500: 2.5 to 2.9 / 3.7 to 4.2 before, 2.6 to 2.9 / 3.8 to 5.2 with it, V8 3.4 to 3.8 / 5.8 to 6.0; with 40,000: 9.4 / 13.1, 8.0 / 13.0, V8 17.3 / 22.4.
- The longest still varies from run to run, in V8 too (up to 35 ms with 500): an order may come while it collects, and the journal is on a disk.
- It helps only a server that waits now and then: one that is busy all the time collects as before, and so did these while the book was filled.

## VegaFusion for charts: tried and removed (January 2027)

VegaFusion's WebAssembly (vegafusion-wasm 2.0.3) computed the bins and sums of charts, before
Vega drew them, as it can for Vega-Altair. Time to
draw a chart in Chromium, in ms, the best of 2 or 3, once all was loaded:

| rows | histogram: Vega / VegaFusion | median by group | scatter plot |
|---|---|---|---|
| 1,000 | 8 / 43 | 10 / 32 | 14 / 35 |
| 10,000 | 14 / 50 | 9 / 34 | 73 / 101 |
| 50,000 | 24 / 102 | 23 / 72 | 419 / 410 |
| 200,000 | 107 / 255 | 82 / 245 | 1393 / 1599 |
| 1,000,000 | 649 / 1304 | 503 / 1228 | |

So VegaFusion was slower, or at best even (scatter plots of 50,000). Writing the rows as JSON for it, which is how it
takes data from a page, is about 260 ms of its time at 1,000,000 rows. It was 4.8 MB
to download, against Vega's 0.3, and needed workarounds: a file that its package lacks, a made-up URL for the data, and a time limit, since it doesn't answer after a
failure inside. So Vega does it all. The code is in pull requests 419 and 420.

## Known deviations / not yet done

- Lists, tuples and materialized ranges hold at most 134,217,724
  (2^27 - 4) elements: V8's largest GC array ("list too large", "range
  too large to materialize"); starlark-go is limited only by memory. Such a
  list takes over 1 GB; lifting the limit would mean chunked storage for
  every list (a slower representation for all programs), so it stays.
  Loops over ranges are not limited (they count).
- Unicode data comes from the Go toolchain that ran tools/gen_unicode.go
  (lib/unicode_tables.ray, Unicode 15.0 from Go 1.24); a starlark-go built
  with a Go of another Unicode version may classify new characters
  differently. Regenerate with `go run tools/gen_unicode.go >
  lib/unicode_tables.ray`.
- Small message differences that remain in rare paths, e.g. sorted() with
  a positional None key (starlark-go: "for parameter key: got NoneType,
  want callable"), unhashable values inside dict()/set() arguments
  (starlark-go prefixes "dict: "), "{+0}".format (starlark-go parses the
  field with strconv.Atoi, which accepts a sign).

## Milestones

1. [x] Encoder in Starlark; module returning 42; recursive i64 fact; loop macro.
2. [x] WasmGC encoding; value representation; generated runtime (~70 funcs,
       ~15 KB); differential test vs starlark-go (69 lines) + error goldens.
3. [x] Lexer, parser, codegen; 10 differential programs (5 expected to fail)
       vs starlark-go; 18 compile-error tests; compiled front end parses all
       44 project .ray files identically to the interpreted one.
3.5 [x] Functions as values: closures with cells, lambdas, nested defs,
       dynamic calls, *args/**kwargs at call sites and in params. Tests:
       closures.ray, funcvalues.ray, 4 err_* programs, 3 compile errors.
4. [x] Self-host: % formatting, load(), freezing, sorted/all/any, builtins
       as values; the compiler compiles its own ~5k lines.
5. [x] Fixpoint: stage1 == stage2 == stage3, byte-identical; self-compiled
       compiler passes the whole suite.

6. [x] Runtime errors with starlark-go-identical tracebacks (file:line:col
       per frame), zero runtime cost, via source markers + V8 stack offsets.

7. [x] Prelude: ~45 builtins/methods written in Starlark on top of six
       primitives; outputs and tracebacks identical to starlark-go
       (tests/compile/prelude.ray + 51 error programs).

8. [x] set: generated core + prelude methods; tests/compile/sets.ray and
       25 error programs match starlark-go (incl. frozen sets).

9. [x] REPL (replay-based) on the self-compiled compiler; host code split
       into host/wasmhost.mjs.

10. [x] Methods and builtins as values, getattr, struct, bytes, hash(),
       print(sep=), cycle-safe repr; tests/compile/{values,structs,bytes,
       hash,cycles}.ray + 63 error programs (tests/errors/value_*.ray)
       match starlark-go.
11. [x] Lazy range and string/bytes element sequences, as starlark-go;
       tests/compile/{lazy,unpack_lazy}.ray + 41 error programs.
12. [x] Floats; tests/compile/{floats,floats2}.ray + 43 error programs.
13. [x] Unbounded ints; tests/compile/{bigint,bigint2}.ray (incl. divmod
       identities over mixed big/small/negative operands) + 26 error programs.
14. [x] Ranges of any length in loops; arrays up to V8's limit (lists grow
       to 2^27 - 4 elements instead of trapping at 2^26); 64-bit range
       len/indexing; tests/compile/bigrange.ray + 6 error programs.
15. [x] Mutation during iteration is an error, as in starlark-go; lists
       are iterated without copying; tests/compile/iteration.ray + 31
       error programs.
16. [x] The remaining deviations: comparison depth, Go rounding of %e/%f,
       arguments checked at run time for every call, full builtin
       signatures (int base, dict, enumerate start, fail sep, ...), Unicode
       repr and case/classes from Go's tables. tests/compile/{unicode,
       builtins_sig,fmtties,intdiv,compare_depth,startswith_bounds}.ray +
       ~90 error programs.

17. [x] starlark-go's own test files run against raisin
       (tests/upstream/): 182 chunks, failures listed with reasons in
       tests/upstream/known_failures.txt.
18. [x] Every upstream chunk that can pass does (143 pass, 9 first-error,
       3 compile-time, 26 dialect, 1 n/a); fixes listed under
       "starlark-go's own tests". Static errors identical to starlark-go's.
19. [x] Extensions kept separate (compiler/ext/, EXTENSIONS.md,
       tests/extensions/); the first: dir() with no arguments, as Python.
20. [x] The proto module (starlark-go's lib/proto) on generic library
       objects; descriptor sets embedded at compile time; wire and text
       formats; tests/compile/proto_{basic,wire}.ray, 166 error programs,
       upstream proto.ray.

21. [x] starlark-go's default dialect: `--globalreassign` (reassignment,
       while, top-level control) and `--recursion` (checked statically),
       both off by default; upstream: 148 pass, 13 first-error,
       3 compile-time, 16 dialect, 1 n/a, 2 known (the static recursion
       check).

22. [x] The time module (starlark-go's lib/time) in Starlark, on library
       objects with arithmetic and order; Go's layouts ported; zones from
       the host (TZif files, else Intl); tests/compile/time_basic.ray, 92
       error programs, upstream time.ray.

23. [x] The math module (starlark-go's lib/math) in Starlark: Go's
       portable math functions ported, bit for bit; two primitives (a
       float's bits); tests/compile/math_basic.ray, 26 error programs,
       upstream math.ray.
