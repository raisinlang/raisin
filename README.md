# raisin

A self-hosting [Starlark](https://starlark-lang.org/) → WebAssembly (WasmGC) compiler, written in Starlark.

Also: an attempt to make programming better overall!

<details>
<summary>Features on top of Starlark</summary>
    
* first class reactivity
* full type inference with row polymorphism
* type safe contagious None with provenance
* transparent persistence and event sourcing
* easy failover and load balancing
* a light django-esque web framework

The web repl has amenities:
* local storage for persistence
* tab completion and type checking
* previous lines can be edited
* sessions can be tested in your browser, saved to a GitHub pull request
* run the web server in the browser locally

</details>

Still working on resaonable documentation:

* [INTRODUCTION](INTRODUCTION.md)
* [SPECIFICATION](SPECIFICATION.md): raisin's differences from Starlark
* [OPERATIONS](OPERATIONS.md): installing, starting, upgrading, rolling back and backing up
* The [design docs](design/README.md) show some negotiatation of larger features with Claude

For a lot more detail, see Claude's [NOTES as it goes along](NOTES.md) and its
[attempt to document EXTENSIONS to starlark](EXTENSIONS.md). You might be interested in its
[comparison to Sodium FRP and other reactive platforms](https://github.com/raisinlang/raisin/blob/main/tests/frp/ANALYSIS.md).

**[▶ Try the REPL in your browser](https://raisinlang.github.io/raisin/)**: the
compiler, compiled to Wasm by itself, runs in the page and compiles each
input you type. (Needs a browser with WebAssembly GC and exceptions:
Chrome/Edge 137+, Firefox 131+, Safari 18.4+.)

From a checkout, with Go ≥ 1.25 and Node 22.19+, 24.15+ or 25+ (and curl, for
the tests), at the top of the checkout:

    (cd host && go build -o ../bin/raisinhost .)         # build the compiler
 
    node host/repl.mjs                                   # the REPL in a terminal (.help, .quit)
    node host/run.mjs examples/hello.ray                 # run a program (--whole: slower to compile, faster to run)
    node host/typecheck.mjs examples/hello.ray           # check its types (writes examples/hello.ray_it)
    printf 'qty: 3\n' | node host/run.mjs --changes examples/total.ray   # a reactive program: what each line changes

    pip install ziglang==0.17.1 && host/zig/build.sh     # optional: the same without Node (design/native.md)
    bin/raisin examples/hello.ray
    bin/raisin serve examples/order/order.ray            # ... a web site, or gRPC, as with raisinserve below
    bin/raisin build examples/hello.ray -o hello && ./hello    # ... built as one native program (Linux on x86-64)
    bin/raisin build --serve examples/order/order.ray -o orders && ./orders    # ... and a web site, with its pages in it

    (cd host && go build -o ../bin/raisinserve ./serve)  # build the web platform
    bin/raisinserve examples/order/order.ray             # a reactive program as a web site: http://localhost:8080/
    bin/raisinserve --addr=none --descriptor_set=examples/grpc/shop.binpb \
        --grpc=localhost:50061 examples/grpc/prices.ray  # ... or a gRPC client and server
    bin/raisinserve --descriptor_set=examples/exchange/fix.binpb \
        --grpc=localhost:50071 examples/exchange/exchange.ray  # a stock exchange: FIX's messages over gRPC, and its book as a web page

    ./test.sh                                            # build and test everything, several parts at a time
    ./test.sh serve grpc                                 # ... or only some parts (./test.sh --list names them)

