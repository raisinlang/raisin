// build.mjs — assemble the browser REPL as a static site:
//
//   node web/build.mjs [outdir]        (default out/site)
//
// outdir gets web/'s page, the host code it shares with the Node REPL
// (host/wasmhost.mjs, host/system.mjs, host/repl_core.mjs), base.wasm, what all of
// raisin's programs are compiled against (compiler/link.ray), compiler.wasm, the compiler
// (compiler/main.ray), typecheck.wasm, the type checker (typecheck/main.ray), and
// session.wasm, the REPL's session (session/main.ray); and raisin serve's web platform,
// run by the browser itself (NOTES.md, "Serving in a browser"): serve.wasm
// (serve/main.ray, which loads serve/serve.ray: tools/wasmcache.mjs's
// compileServe, as bin/raisin serve runs it), the service worker serve_sw.js over host/serve_web.mjs,
// and for each example site of SITES, its files under apps/<name>/ (listed
// in apps/<name>.json) and serve/<name>/index.html, the page that installs
// the worker (web/serve_start.html), which then answers serve/<name>/.
// and the pages of the repository's files (below).
// Serve outdir with any static file server, e.g.
//   python3 -m http.server -d out/site
// (which doesn't answer other paths with 404.html, as GitHub Pages does: a
// file's page is then /404.html?path=README.md).
// .github/workflows/pages.yml publishes it with GitHub Pages.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { compileServe, compileBase, compileSession, compileStar, TOOL_FLAGS, withoutBase } from "../tools/wasmcache.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(process.argv[2] ?? join(ROOT, "out/site"));
// The site's files: published path -> contents.
const files = new Map();
for (const f of ["index.html", "theme.css", "repl.js", "drawing.js", "charts.js", "text_field.js", "repl_worker.js", "session_text.js", "serve_sw.js"]) files.set(f, readFileSync(join(ROOT, "web", f), "utf8"));
for (const f of ["wasmhost.mjs", "system.mjs", "repl_core.mjs", "serve_web.mjs", "changes.mjs", "warnings.mjs"]) files.set(`host/${f}`, readFileSync(join(ROOT, "host", f), "utf8"));

// (ThorVG, as published on npm: web/drawing.js)
for (const f of ["webcanvas.esm.js", "thorvg.wasm", "LICENSE"]) files.set(`vendor/thorvg/${f}`, readFileSync(join(ROOT, "web/vendor/thorvg", f)));

// (Vega and VegaFusion, for web/charts.js, as published on npm: 19 MB, so they
// aren't in the repository, but fetched here, by npm, once: out/npm/ keeps them)
const NPM = {
  "vega@6.5.0": "sha512-PUXDp+JTqx2XbskDKb5nElmHQV2crMFqX8nr8G1bpNkT+kJDc1T9HHOEALmn6Z7feTpYhCXk9Z78nAdQX+S2BA==",
  "vega-lite@6.6.0": "sha512-DxKaxBjoswcTcDK1Yq65VfJL3mrtzKfuZYlQg3julv27Bv5XsrcYycyFHFpdUp/Y/m4ibHAKslG9HxdZY7vWDA==",
  "vega-embed@7.5.0": "sha512-yMWESpohQ/l9UIRtjZSC73pMjQfaxJSxBc77TFfvWU5ppczdqclyidWK0+hM62uaY+hx4x8TDgFJbwG+MbyGUQ==",
  "vegafusion-wasm@2.0.3": "sha512-hNAViyNtGOYFoCznu0sr/Otwk8FkqVBNF1poxRNKtomTM+6556pN72xSI+gtT2DLYenss2A1qXreA1rAEeYLwQ==",
};
function npm(name, path) {
  const dir = join(ROOT, "out/npm"), tgz = join(dir, `${name.replace("@", "-")}.tgz`);
  mkdirSync(dir, { recursive: true });
  if (!existsSync(tgz)) execFileSync("npm", ["pack", name, "--silent", "--pack-destination", dir], { stdio: ["ignore", "ignore", "inherit"] });
  const is = `sha512-${createHash("sha512").update(readFileSync(tgz)).digest("base64")}`;
  if (is !== NPM[name]) throw new Error(`web/build.mjs: ${tgz} is ${is}, not ${NPM[name]}`);
  return execFileSync("tar", ["-xzOf", tgz, `package/${path}`], { maxBuffer: 1 << 26 });
}
for (const [name, lib] of [["vega@6.5.0", "vega"], ["vega-lite@6.6.0", "vega-lite"], ["vega-embed@7.5.0", "vega-embed"]]) {
  files.set(`vendor/vega/${lib}.min.js`, npm(name, `build/${lib}.min.js`));
  files.set(`vendor/vega/LICENSE.${lib}`, npm(name, "LICENSE"));
}
files.set("vendor/vegafusion/vegafusion.wasm", npm("vegafusion-wasm@2.0.3", "vegafusion_wasm_bg.wasm"));
files.set("vendor/vegafusion/host.js", readFileSync(join(ROOT, "web/vendor/vegafusion/host.js"), "utf8"));
{
  // (its module, which imports bare names, for a bundler, and a file that the package lacks)
  let text = npm("vegafusion-wasm@2.0.3", "vegafusion_wasm_bg.js").toString();
  for (const [was, is] of [
    [/^import \{ (.*) \} from '\.\/snippets\/.*';$/m, 'import { $1, embed as default1, fetch } from "./host.js";'],
    [/^import \{ default as default1 \} from 'vega-embed';$/m, ""],
    [/arg0\.fetch\(arg1\)/, "fetch(arg1)"],
  ]) {
    if (!was.test(text)) throw new Error(`web/build.mjs: vegafusion_wasm_bg.js should have ${was}`);
    text = text.replace(was, is);
  }
  files.set("vendor/vegafusion/vegafusion.js", text);
}

// (web/github/: saving on GitHub; its README.md and test/ stay here)
const GITHUB = ["api.js", "auth.js", "config.js", "definitions.js", "file.js", "github.css", "github.js", "repo_reader.js", "review.js", "saver.js", "site_files.js", "viewer.js"];
for (const f of GITHUB) files.set(`github/${f}`, readFileSync(join(ROOT, "web/github", f), "utf8"));

// The pages of the repository's files (web/pages/; its README.md and test/
// stay here): GitHub Pages answers any path that it has no file at with
// 404.html, which shows the repository's file of that path. files/ has those
// files (but for .github/, ...), as they are here, and files.json git's hash
// of each. Without git, there are none: the pages read them from GitHub.
files.set("404.html", readFileSync(join(ROOT, "web/pages/page.html"), "utf8"));
const PAGES = readdirSync(join(ROOT, "web/pages")).filter((f) => /\.(js|css)$/.test(f));
// (host/ is next to pages/ there)
for (const f of PAGES) files.set(`pages/${f}`, readFileSync(join(ROOT, "web/pages", f), "utf8").replaceAll('"../../host/', '"../host/'));
for (const f of ["marked.esm.js", "purify.es.mjs", "LICENSE.marked", "LICENSE.dompurify"]) files.set(`pages/vendor/${f}`, readFileSync(join(ROOT, "web/pages/vendor", f), "utf8"));

// The example sites the REPL can open (.serve NAME): examples/<name>/,
// whose program is <name>.ray. (Not examples/grpc/: no gRPC in a browser.)
const SITES = ["spa", "order", "payment", "tasks"];
const sites = new Map(); // (bytes, apart from files: they aren't text)
const siteFiles = (dir, at = "") => readdirSync(dir).sort().flatMap((n) => {
  if (n === "__wasmcache__" || n.endsWith(".serve.ray") || n.endsWith(".ray_it") || n.includes(".journal")) return [];
  return statSync(join(dir, n)).isDirectory() ? siteFiles(join(dir, n), `${at}${n}/`) : [`${at}${n}`];
});
for (const name of SITES) {
  const list = siteFiles(join(ROOT, "examples", name));
  for (const f of list) sites.set(`apps/${name}/${f}`, readFileSync(join(ROOT, "examples", name, f)));
  files.set(`apps/${name}.json`, JSON.stringify({ program: `${name}.ray`, files: list, serve: ["admin.css", "admin.js"] }) + "\n");
  files.set(`serve/${name}/index.html`, readFileSync(join(ROOT, "web/serve_start.html"), "utf8"));
}
files.set("apps/index.json", JSON.stringify(SITES) + "\n");
for (const f of ["admin.css", "admin.js"]) sites.set(`apps/serve/${f}`, readFileSync(join(ROOT, "serve", f)));

// The page's footer names the commit the site was built from: its
// "<!--sha-->" becomes the seven digit sha, linked to the commit ("+"
// after it if tracked files differ from the commit). Without git (a
// source tarball), it stays a comment.
const SHA_MARK = "<!--sha-->";
if (files.get("index.html").split(SHA_MARK).length !== 2) throw new Error(`web/build.mjs: index.html should contain ${SHA_MARK} once`);
const git = (...args) => execFileSync("git", ["-C", ROOT, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
let sha = "";
try {
  const full = git("rev-parse", "HEAD");
  sha = full.slice(0, 7) + (git("status", "--porcelain", "--untracked-files=no") ? "+" : "");
  files.set("index.html", files.get("index.html").replace(SHA_MARK,
    ` at <a href="https://github.com/raisinlang/raisin/commit/${full}"><code>${sha}</code></a>`));
  const format = git("rev-parse", "--show-object-format");
  const hashes = {};
  for (const f of git("ls-files").split("\n")) {
    if (/^\.|\/\./.test(f) || !statSync(join(ROOT, f), { throwIfNoEntry: false })?.isFile()) continue;
    const data = readFileSync(join(ROOT, f));
    hashes[f] = createHash(format).update(`blob ${data.length}\0`).update(data).digest("hex");
    sites.set(`files/${f}`, data);
  }
  files.set("files.json", JSON.stringify(hashes) + "\n");
} catch { /* not a git checkout */ }
// By "raisin" at the top of the pages, "<!--build-->" becomes the
// number of the GitHub Pages build (Actions' GITHUB_RUN_NUMBER), so a page
// shows whether it is the newest; elsewhere it stays a comment.
const BUILD_MARK = "<!--build-->", run = process.env.GITHUB_RUN_NUMBER;
for (const f of ["index.html", "404.html"]) {
  if (files.get(f).split(BUILD_MARK).length !== 2) throw new Error(`web/build.mjs: ${f} should contain ${BUILD_MARK} once`);
  if (/^\d+$/.test(run ?? "")) files.set(f, files.get(f).replace(BUILD_MARK, `<span class="build" title="GitHub Pages build ${run}${sha && `, commit ${sha}`}">${run}</span>`));
}
// what all of them are compiled against (compiler/link.ray), and the compiler
files.set("base.wasm", compileBase());
files.set("compiler.wasm", withoutBase(compileStar(join(ROOT, "compiler/main.ray"), TOOL_FLAGS)));
// the type checker (.type, .types, .check), fetched when first used
files.set("typecheck.wasm", withoutBase(compileStar(join(ROOT, "typecheck/main.ray"), TOOL_FLAGS)));
// the REPL's session (repl_worker.js, session_text.js)
files.set("session.wasm", withoutBase(compileSession()));
// serve/serve.ray, for the sites (serve_sw.js)
files.set("serve.wasm", withoutBase(compileServe()));

// Browsers cache GitHub Pages' files for 10 minutes, so after a deploy a
// reload could run the new page with the old scripts. Each reference
// between the files gets "?v=<hash of the site>": a new version of the
// site loads only new files.
const hash = createHash("sha256");
for (const [f, data] of [...files, ...sites].sort()) hash.update(f).update(data);
const v = hash.digest("hex").slice(0, 12);
const refs = [ // [file, the reference in it, exactly]
  ["index.html", '<link rel="stylesheet" href="theme.css">'],
  ["index.html", '<script type="module" src="repl.js">'],
  ["404.html", '<link rel="stylesheet" href="theme.css">'],
  ["404.html", '<link rel="stylesheet" href="pages/page.css">'],
  ["404.html", '<script type="module" src="pages/page.js">'],
  ...PAGES.flatMap((f) => (files.get(`pages/${f}`).match(/(?:from |import\(|fetch\(|get\(|new URL\(|new Worker\()"[\w./]+\.(?:js|mjs|wasm)"/g) ?? []).map((ref) => [`pages/${f}`, ref])),
  ["github/site_files.js", 'fetch("files.json")'],
  ["text_field.js", 'from "./session_text.js"'],
  ["session_text.js", 'from "./host/repl_core.mjs"'],
  ["session_text.js", 'from "./host/wasmhost.mjs"'],
  ["session_text.js", 'new URL("session.wasm"'],
  ["session_text.js", 'new URL("base.wasm"'],
  ["repl.js", 'from "./drawing.js"'],
  ["drawing.js", 'import("./vendor/thorvg/webcanvas.esm.js")'],
  ["drawing.js", 'new URL("./vendor/thorvg/thorvg.wasm"'],
  ["repl.js", 'from "./charts.js"'],
  ["charts.js", 'import("./vendor/vegafusion/vegafusion.js")'],
  ["charts.js", 'new URL("./vendor/vegafusion/vegafusion.wasm"'],
  ["repl.js", 'from "./text_field.js"'],
  ["repl.js", 'new Worker("repl_worker.js"'],
  ["repl.js", 'from "./session_text.js"'],
  ["repl.js", 'from "./github/github.js"'],
  ["repl_worker.js", 'from "./host/repl_core.mjs"'],
  ["repl_worker.js", 'from "./host/wasmhost.mjs"'],
  ["repl_worker.js", 'from "./github/repo_reader.js"'],
  ["github/github.js", 'new URL("github.css"'],
  ...GITHUB.flatMap((f) => (files.get(`github/${f}`).match(/from "\.\/\w+\.js"/g) ?? []).map((ref) => [`github/${f}`, ref])),
  ["repl_worker.js", 'fetch("session.wasm")'],
  ["repl_worker.js", 'fetch("compiler.wasm")'],
  ["repl_worker.js", 'fetch("base.wasm")'],
  ["repl_worker.js", 'fetch("typecheck.wasm")'],
  ["host/repl_core.mjs", 'from "./system.mjs"'],
  ["host/system.mjs", 'from "./wasmhost.mjs"'],
  ["serve_sw.js", 'from "./host/serve_web.mjs"'],
  ["serve_sw.js", 'from "./host/wasmhost.mjs"'],
  ["serve_sw.js", 'module("base.wasm")'],
  ["serve_sw.js", 'module("serve.wasm")'],
  ["serve_sw.js", 'module("compiler.wasm")'],
  ["serve_sw.js", 'module("typecheck.wasm")'],
  ["host/serve_web.mjs", 'from "./wasmhost.mjs"'],
];
for (const [f, ref] of refs) {
  const text = files.get(f);
  if (text.split(ref).length !== 2) throw new Error(`web/build.mjs: ${f} should contain ${ref} once`);
  files.set(f, text.replace(ref, ref.replace(/(\.(?:js|mjs|wasm|css|json))"/, `$1?v=${v}"`)));
}

for (const [f, data] of [...files, ...sites]) {
  mkdirSync(dirname(join(out, f)), { recursive: true });
  writeFileSync(join(out, f), data);
}
writeFileSync(join(out, ".nojekyll"), "");
console.log(`web/build.mjs: ${out} (version ${v}${sha && `, commit ${sha}`})`);
