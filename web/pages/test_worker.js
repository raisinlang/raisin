// test_worker.js — runs tests (tests.js) in a worker of a page, for
// test_pool.js, and compiles raisin's tools when a pull request changes
// them. Messages in, the first one of these:
//   {type: "build", from, compiler, own, name}: compile the compiler, the type
//     checker and what programs are compiled against (lib/base.ray) from the
//     repository's files as from has them (repo_reader.js), with compiler (the
//     site's, compiled against own); answered with {compiler, checker, base}
//     (WebAssembly.Modules), or {error}. They are kept in the browser, under
//     name, which says what they are made from.
//   {type: "start", from, compiler, checker, base, own}: then (own: what the
//     compiler and the checker were compiled against, if they were)
//   {type: "run", test}, answered with {result}
import { repoReader } from "../github/repo_reader.js";
import { against } from "../../host/wasmhost.mjs";
import { buildTool, runTest } from "./tests.js";

let env = null;

function environment(from) {
  const read = repoReader(from);
  return {
    read,
    list: (dir) => from.site.all.filter((p) => p.startsWith(`${dir}/`) && !p.slice(dir.length + 1).includes("/")).map((p) => p.slice(dir.length + 1)),
  };
}

async function build({ from, compiler, own, name }) {
  const env = { ...environment(from), compiler: against(compiler, own) };
  const kept = await caches.open("raisin-tools").catch(() => null); // (storage may be off)
  const url = (tool) => new URL(`tools/${tool}.wasm?${name}`, import.meta.url).href;
  const tools = {};
  for (const [tool, src] of [["compiler", "compiler/main.ray"], ["checker", "typecheck/main.ray"], ["base", "lib/base.ray"]]) {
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
  if (m.type === "start") {
    env = { ...environment(m.from), compiler: m.compiler, checker: m.checker, base: m.base };
    if (m.own) for (const tool of [env.compiler, env.checker]) against(tool, m.own);
  }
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
