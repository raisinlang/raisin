# raisin

A self-hosting [Starlark](https://starlark-lang.org/) → WebAssembly (WasmGC) compiler, written in Starlark.

Also: an attempt to make programming better overall! There is relatively little human-written documentation, more to come:
* [INTRODUCTION](INTRODUCTION.md)
* [SPEC](SPEC.md): the language's differences from Starlark, in the style of the Starlark spec
* [Operator PRECEDENCE](PRECEDENCE.md)

**[▶ Try the REPL in your browser](https://raisinlang.github.io/raisin/)**: the
compiler, compiled to Wasm by itself, runs in the page and compiles each
input you type. (Needs a browser with WebAssembly GC: Chrome/Edge 119+,
Firefox 120+, Safari 18.2+.)

From a checkout, with Go ≥ 1.25 and Node ≥ 22 (and curl, for the tests),
at the top of the checkout:

    (cd host && go build -o ../bin/raisinhost .)         # build the compiler
 
    node host/repl.mjs                                   # the REPL in a terminal (.help, .quit)
    node host/run.mjs examples/hello.rey                 # run a program
    node host/typecheck.mjs examples/hello.rey           # check its types (writes examples/hello.reyt)
    printf 'qty: 3\n' | node host/run.mjs examples/total.rey   # a reactive program

    (cd host && go build -o ../bin/raisinserve ./serve)  # build the web platform
    bin/raisinserve examples/order/order.rey             # a reactive program as a web site: http://localhost:8080/
    bin/raisinserve --addr=none --descriptor_set=examples/grpc/shop.binpb \
        --grpc=localhost:50061 examples/grpc/prices.rey  # ... or a gRPC server (and client: EXTENSIONS.md, "gRPC")

    ./test.sh                                            # build and test everything

A program's first run takes a while (it is compiled); the Wasm is cached
in `__wasmcache__/` next to it.

For a lot of text, see Claude's [NOTES as it goes along](NOTES.md) and its
[attempt to document EXTENSIONS to starlark](EXTENSIONS.md). You might be interested in its [comparison to Sodium FRP and other reactive platforms](https://github.com/raisinlang/raisin/blob/main/tests/frp/ANALYSIS.md).

Here's the summary of language features on top of starlark:
* first class reactivity
* full type inference with row polymorphism
* type safe contagious None with provenance
* unambiguous operator precedence
* transparent persistence and event sourcing
* basic templating and a simple web framework

The web repl has amenities:
* local storage for persistence
* tab completion
* editing any line
