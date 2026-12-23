// test_worker.js — runs tests (tests.js) in a worker of a page, for
// test_pool.js, and compiles raisin's tools when a pull request changes
// them. Messages in, the first one of these:
//   {type: "build", from, compiler, name}: compile the compiler and the type
//     checker from the repository's files as from has them (repo_reader.js),
//     with compiler (the site's); answered with {compiler, checker}
//     (WebAssembly.Modules), or {error}. They are kept in the browser, under
//     name, which says what they are made from.
//   {type: "start", from, compiler, checker}: then
//   {type: "run", test}, answered with {result}
import { repoReader } from "../github/repo_reader.js";
import { runGo } from "./go_host.js";
import { buildTool, runTest } from "./tests.js";

let env = null;
let raisinhost = null; // starlark-go: a promise of its module, once a test needs it

function environment(from) {
  const read = repoReader(from);
  return {
    read,
    list: (dir) => from.site.all.filter((p) => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes("/")).map((p) => p.slice(dir.length + 1)),
    async go(args, edits) {
      raisinhost ??= Promise.all([import("./wasm_exec.js"), fetch(new URL("../raisinhost.wasm", import.meta.url)).then((r) => r.arrayBuffer())])
        .then(([, bytes]) => WebAssembly.compile(bytes));
      return runGo(await raisinhost, args, (path) => (path in edits ? new TextEncoder().encode(edits[path]) : read(path)));
    },
  };
}

async function build({ from, compiler, name }) {
  const env = { ...environment(from), compiler };
  const kept = await caches.open("raisin-tools").catch(() => null); // (storage may be off)
  const url = (tool) => new URL(`tools/${tool}.wasm?${name}`, import.meta.url).href;
  const tools = {};
  for (const [tool, src] of [["compiler", "compiler/main.ray"], ["checker", "typecheck/main.ray"]]) {
    const had = await kept?.match(url(tool)).catch(() => null);
    let module;
    if (had) module = await WebAssembly.compile(await had.arrayBuffer());
    else {
      const bytes = buildTool(env, src);
      module = await WebAssembly.compile(bytes);
      // (only the last one is kept)
      for (const r of (await kept?.keys().catch(() => [])) ?? []) if (!r.url.endsWith(`?${name}`)) await kept.delete(r).catch(() => {});
      await kept?.put(url(tool), new Response(bytes)).catch(() => {});
    }
    tools[tool] = module;
    if (tool === "compiler") env.compiler = module;
  }
  return tools;
}

onmessage = async ({ data: m }) => {
  if (m.type === "start") env = { ...environment(m.from), compiler: m.compiler, checker: m.checker };
  else if (m.type === "build") {
    try {
      postMessage(await build(m));
    } catch (e) {
      postMessage({ error: e.message });
    }
  } else {
    let result;
    try {
      result = await runTest(env, m.test);
    } catch (e) {
      result = { state: "unknown", note: `not run: ${e.message}`, diffs: [] };
    }
    postMessage({ result });
  }
};
