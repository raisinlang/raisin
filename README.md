# raisin

A self-hosting [Starlark](https://starlark-lang.org/) → WebAssembly (WasmGC) compiler, written in Starlark. 

Also: an attempt to make programming better overall! Features on top of Starlark:
* first class reactivity
* full type inference with row polymorphism
* type safe contagious None with provenance
* transparent persistence and event sourcing
* a light django-esque web framework

The web repl has amenities:
* local storage for persistence
* tab completion and type checking
* previous lines can be edited
* sessions can be saved as you go in a GitHub pull request, given a token
* run the web server in the browser locally
* any file of this repository as a page, to run and change: Markdown such as [ON.md](https://raisinlang.github.io/raisin/ON.md), and [tests](https://raisinlang.github.io/raisin/tests), which show whether they pass with your changes ([how](web/pages/README.md))

Still working on documentation written by humans for humans:

* [INTRODUCTION](INTRODUCTION.md)
* [SPECIFICATION](SPECIFICATION.md): raisin's differences from Starlark

See the bottom of the page for links to generated documentation.

**[▶ Try the REPL in your browser](https://raisinlang.github.io/raisin/)**: the
compiler, compiled to Wasm by itself, runs in the page and compiles each
input you type. (Needs a browser with WebAssembly GC and exceptions:
Chrome/Edge 137+, Firefox 131+, Safari 18.4+.)

From a checkout, with Go ≥ 1.25 and Node 22.19+, 24.15+ or 25+ (and curl, for
the tests), at the top of the checkout:

    (cd host && go build -o ../bin/raisinhost .)         # build the compiler

    # test 
    node host/repl.mjs                                   # the REPL in a terminal (.help, .quit)
    node host/run.mjs examples/hello.ray                 # run a program
    node host/typecheck.mjs examples/hello.ray           # check its types (writes examples/hello.ray_it)
    printf 'qty: 3\n' | node host/run.mjs --changes examples/total.ray   # a reactive program: what each line changes

    (cd host && go build -o ../bin/raisinserve ./serve)  # build the web platform
    bin/raisinserve examples/order/order.ray             # a reactive program as a web site: http://localhost:8080/
    bin/raisinserve --addr=none --descriptor_set=examples/grpc/shop.binpb \
        --grpc=localhost:50061 examples/grpc/prices.ray  # ... or a gRPC client and server
    bin/raisinserve --descriptor_set=examples/exchange/fix.binpb \
        --grpc=localhost:50071 examples/exchange/exchange.ray  # a stock exchange: FIX's messages over gRPC, and its book as a web page

    ./test.sh                                            # build and test everything, several parts at a time
    ./test.sh serve grpc                                 # ... or only some parts (./test.sh --list names them)

A program's first run takes a while (it is compiled); the Wasm is cached
in `__wasmcache__/` next to it.

To run a program as a server, or a cluster of them, see [OPERATIONS](OPERATIONS.md): installing, starting,
upgrading, rolling back and backing up, with the options in [OPERATIONS_DETAILS](OPERATIONS_DETAILS.md).

For a lot more detail, see Claude's [NOTES as it goes along](NOTES.md) and its
[attempt to document EXTENSIONS to starlark](EXTENSIONS.md);
[ON](ON.md) is its short guide to which events update which members of a relation. You might be interested in its
[comparison to Sodium FRP and other reactive platforms](https://github.com/raisinlang/raisin/blob/main/tests/frp/ANALYSIS.md).

The [design docs](design/README.md) say why the larger features work the way they do,
and what is proposed next.
