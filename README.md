# raisin

A self-hosting [Starlark](https://starlark-lang.org/) → WebAssembly (WasmGC) compiler, written in Starlark.

Also: an attempt to make programming better overall!

<details>
<summary>Features on top of Starlark</summary>
    
* first class reactivity
* full type inference with row polymorphism
* type safe contagious None with provenance
* transparent persistence and event sourcing
* easy failover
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
* [CHARTS](https://raisinlang.github.io/raisin/CHARTS.md): charts to play with in your browser
* [OPERATIONS](OPERATIONS.md): installing, starting, upgrading, rolling back and backing up
* The [design docs](design/README.md) show some negotiatation of larger features with Claude

For a lot more detail, see Claude's [NOTES as it goes along](NOTES.md) and its
[attempt to document EXTENSIONS to starlark](EXTENSIONS.md). You might be interested in its
[comparison to Sodium FRP and other reactive platforms](https://github.com/raisinlang/raisin/blob/main/tests/frp/ANALYSIS.md).

**[▶ Try the REPL in your browser](https://raisinlang.github.io/raisin/)**: the
compiler, compiled to Wasm by itself, runs in the page and compiles each
input you type. (Needs a browser with WebAssembly GC and exceptions:
Chrome/Edge 137+, Firefox 131+, Safari 18.4+.)

From a checkout, on Linux or macOS, with Zig 0.17.1 (`pip install ziglang==0.17.1`) and curl, at the top of the checkout:

    host/zig/build.sh                                    # build bin/raisin

    bin/raisin examples/hello.ray                        # run a program
    printf 'qty: 3\n' | bin/raisin --changes examples/total.ray   # a reactive program: what each line changes
    bin/raisin serve examples/order/order.ray            # a reactive program as a web site: http://localhost:8080/
    bin/raisin serve --addr=none --descriptor_set=examples/grpc/shop.binpb \
        --grpc=localhost:50061 examples/grpc/prices.ray  # ... or a gRPC client and server
    bin/raisin serve --descriptor_set=examples/exchange/fix.binpb \
        --grpc=localhost:50071 examples/exchange/exchange.ray  # a stock exchange: FIX's messages over gRPC, and its book as a web page
    bin/raisin build examples/hello.ray -o hello && ./hello    # ... built as one native program (Linux on x86-64)
    bin/raisin build --serve examples/order/order.ray -o orders && ./orders    # ... and a web site, with its pages in it

    bin/raisin watch examples/hello.ray                  # run a program, and again each time it, or what it loads, is saved
    bin/raisin watch serve examples/order/order.ray      # ... or serve it: the server goes over to what is saved, with its state

    bin/raisin repl                                      # the REPL in a terminal (.help, .quit)
    bin/raisin check examples/hello.ray                  # check its types (writes examples/hello.ray_it)

To change what is written in Zig (host/zig), on Linux on x86-64: this builds bin/raisin in about 10 seconds, and then
again in less than one whenever a file is saved. It isn't optimized.

    host/zig/build.sh --watch                            # ... until it is stopped

With Node 22.19+, 24.15+ or 25+ too:

    ./test.sh                                            # build and test everything, several parts at a time
    ./test.sh serve grpc                                 # ... or only some parts (./test.sh --list names them)

