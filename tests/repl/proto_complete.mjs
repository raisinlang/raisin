// Tab completion of proto values in the REPL (Session.complete, with a
// descriptor set: the checker types them from the schema). test.sh
// compares the output with tests/repl/proto_complete.out.
//   node tests/repl/proto_complete.mjs [compiler.wasm]
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadModule } from "../../host/wasmhost.mjs";
import { compileBase, compileSession, compileStar, defaultCompiler, TOOL_FLAGS } from "../../tools/wasmcache.mjs";
import { Session } from "../../host/repl_core.mjs";

const compilerBytes = process.argv[2] ? readFileSync(process.argv[2]) : null;
const start = (descriptorSet, files = new Map()) => new Session({
  session: loadModule(compileSession()),
  compiler: loadModule(compilerBytes ?? defaultCompiler()),
  base: loadModule(compileBase([], compilerBytes)),
  descriptorSet,
  sessionPath: "session.ray",
  wasmPath: "session.wasm",
  readFile: (p) => files.get(p) ?? readFileSync(p),
  writeFile: (p, data) => files.set(p, data),
  out: () => {},
  err: (t) => process.stdout.write(t),
  checker: () => loadModule(compileStar(fileURLToPath(new URL("../../typecheck/main.ray", import.meta.url)), TOOL_FLAGS, compilerBytes)),
});
const show = async (session, text) => {
  const r = await session.complete(text);
  console.log(`${JSON.stringify(text)} @${r.from}: ` + r.items.map((i) => i.name + (i.detail ? ": " + i.detail : "")).join(" | "));
};
const session = start("tests/proto/test.binpb");
await session.feed('p3 = proto.file("p3.proto")');
await session.feed('n = p3.Node(name = "x")');
for (const text of [
  "p3.", // a file's messages and enums
  "p3.Node.", // a message descriptor's nested types and fields
  "n.", // a message's fields
  "n.inner.k",
  "p3.Color.", // an enum's values
  "p3.Color.RED.",
  "n.kids.", // a repeated field: append
  "proto.", // the module's functions
  "p3.Scalars(i32 = 1, ", // a message's fields, as keyword arguments
]) await show(session, text);

// after `give`, what the services' methods take from a program, and the
// fields of its message
const shop = start("examples/grpc/shop.binpb");
await show(shop, "give ");
await show(shop, "give a Pl");
await show(shop, "x = re");
await shop.feed("give a Place_response:");
await shop.feed('    status: "ok"');
await show(shop, "    s");
await show(shop, "    t");
await show(shop, "    skus: t");

// after `take`, what the services' methods give a program; after its `on`,
// held and unique, and the fields of its message; in a held one's block,
// those fields, but the one that it is held by
const buy = start("examples/grpc/shop.binpb");
await show(buy, "take ");
await show(buy, "take a Pl");
await show(buy, "take a Place_request on ");
await show(buy, "take a Place_request on held ");
await show(buy, "take a Place_request on held customer, ");
await show(buy, "take a Place_request on unique c");
await buy.feed("take a Place_request on held customer:");
await show(buy, "    c");
await show(buy, "    s");
// and what reads a taken relation: its name, and its members' fields
const fills = start("examples/grpc/shop.binpb");
await fills.feed("take a fill on held sku:");
await fills.feed("    qty: 0");
await fills.feed("");
await show(fills, "n : fi");
await show(fills, "n : fill.q");
await show(fills, "n : fill[\"x\"].");
