// mutate_serve.mjs — how well do the checks find bugs in serve/serve.rey?
// Plants one bug at a time (a mutant: a small change of a line, of a kind
// that a person makes), and runs each check on it:
//   default  the type checker, as tests/typecheck_all.sh runs it: more
//            errors than the original has
//   lax      the type checker with --lax_any: more errors than the original
//   crawl    tests/serve_crawl.mjs: a failure (it stops at the first)
//   compile  the compiler rejects the mutant (then the others aren't run)
// and prints, for each kind of mutant, how many each check found, and the
// mutants that none found (some may change nothing: an equivalent mutant).
//
//   node tests/mutate_serve.mjs [--n=N] [--seed=S] [--jobs=J] [--kind=K] [-v]
//                               [--extra=OPTION] [--no_crawl]
//
// N mutants of each kind (default 6), chosen with seed S (default 1), J at
// a time (default 3), each in its own copy of the sources (out/mutate/).
// Slow: a mutant takes a minute or two (the crawl most of it). Not run by
// test.sh: it measures the checks, it doesn't check serve.rey.
// --extra=OPTION: one more check, the type checker with OPTION (an
// experimental mode: --extra=--track_any=loose; options apart by spaces), the column "extra".
// --no_crawl: the type checker only (the crawl's column is then empty).
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const arg = (name, dflt) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : dflt;
};
const N = Number(arg("n", "6"));
const JOBS = Number(arg("jobs", "3"));
const ONLY = arg("kind", "");
const verbose = process.argv.includes("-v");
const EXTRA = arg("extra", "");
const NO_CRAWL = process.argv.includes("--no_crawl");
let seed = Number(arg("seed", "1"));
const random = () => {
  // (mulberry32: the same mutants for the same seed)
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

// The kinds of mutant: each a regular expression for a place in a line of
// code, and what that place becomes.
const SIMPLE = String.raw`(?:""|''|0|False|True|None|\[\]|\{\}|[A-Za-z_][\w.]*)`;
const KINDS = {
  // x ?? default → x: a None that was replaced is not
  coalesce: { re: new RegExp(String.raw` \?\? ${SIMPLE}(?![\w.(\[])`, "g"), to: () => "" },
  // d.get(k, default) → d.get(k): a missing entry gives None
  get_default: { re: new RegExp(String.raw`(\.get\([^(),]+), ${SIMPLE}\)`, "g"), to: (m, a) => `${a})` },
  // x is not None and y → y; x is None or y → y: a test for None dropped
  guard: { re: /[\w.\[\]"]+ is (?:not None and|None or) /g, to: () => "" },
  // d["key"] → d["key_"]: an entry it doesn't have (a typo)
  key: { re: /\["([a-z_]+)"\]/g, to: (m, k) => `["${k}_"]` },
  // d.get("key") → d.get("key_"): always None
  get_key: { re: /\.get\("([a-z_]+)"\)/g, to: (m, k) => `.get("${k}_")` },
  // return x → return None, in a def that returns a value
  return_none: { re: /^(\s*)return (?!None\b)(.+)$/g, to: (m, ind) => `${ind}return None` },
};

// The lines that are code: not comments, nor in a docstring.
function codeLines(src) {
  const out = [];
  let doc = false;
  src.split("\n").forEach((line, i) => {
    const t = line.trim();
    const quotes = (line.match(/"""/g) || []).length;
    if (doc || t.startsWith('"""')) {
      if (quotes % 2 === 1) doc = !doc;
      return;
    }
    if (!t.startsWith("#") && t !== "") out.push(i);
  });
  return out;
}

function mutants(src) {
  const lines = src.split("\n");
  const code = codeLines(src);
  const all = [];
  for (const [kind, k] of Object.entries(KINDS)) {
    if (ONLY && kind !== ONLY) continue;
    const sites = [];
    for (const i of code) {
      const line = lines[i].replace(/\s+#.*$/, (c) => (/["']/.test(c) ? c : "")); // (a comment after the code)
      for (const m of line.matchAll(k.re)) sites.push({ i, at: m.index, len: m[0].length, to: k.to(...m) });
    }
    for (let n = 0; n < N && sites.length; n++) {
      const s = sites.splice(Math.floor(random() * sites.length), 1)[0];
      const before = lines[s.i];
      const after = before.slice(0, s.at) + s.to + before.slice(s.at + s.len);
      const out = lines.slice();
      out[s.i] = after;
      all.push({ kind, line: s.i + 1, before: before.trim(), after: after.trim(), src: out.join("\n") });
    }
  }
  return all;
}

function run(cmd, args) {
  return new Promise((done) => {
    const p = spawn(cmd, args, { cwd: ROOT });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (out += d));
    p.on("close", (status) => done({ status, out }));
  });
}

// "N type errors in ...", or 0
const errors = (out) => {
  const m = /(\d+) type errors? in /.exec(out);
  return m ? Number(m[1]) : 0;
};

// A copy of the sources serve.wasm is made from, for worker w.
function workdir(w) {
  const dir = join(ROOT, "out", "mutate", `w${w}`);
  rmSync(dir, { recursive: true, force: true });
  for (const d of ["serve", "compiler", "template", "lib"]) {
    cpSync(join(ROOT, d), join(dir, d), { recursive: true, filter: (p) => !p.includes("__wasmcache__") });
  }
  return dir;
}

async function check(dir, src) {
  const file = join(dir, "serve", "serve.rey");
  writeFileSync(file, src);
  const r = {};
  const [d, l, x] = await Promise.all([
    run("node", ["host/typecheck.mjs", "--host=serve", file]),
    run("node", ["host/typecheck.mjs", "--host=serve", "--lax_any", file]),
    EXTRA ? run("node", ["host/typecheck.mjs", "--host=serve", ...EXTRA.split(" "), file]) : Promise.resolve({ out: "" }),
  ]);
  r.default = errors(d.out);
  r.lax = errors(l.out);
  r.extra = errors(x.out);
  // (a syntax error, or one the compiler finds: the checker says so, not "N type errors")
  r.rejected = (d.status !== 0 && r.default === 0) ? d.out.trim().split("\n").slice(-1)[0] : "";
  if (r.rejected || NO_CRAWL) return r;
  const c = await run("node", ["tests/serve_crawl.mjs", "--stop", `--serve=${join(dir, "serve", "main.rey")}`]);
  r.crawl = c.status !== 0;
  r.compile = /CompileError|compiler exited|Error: .*\.rey:\d+:\d+/.test(c.out) && !/serve crawl: FAILED/.test(c.out);
  r.crawlOut = c.out.trim().split("\n").slice(0, 3).join(" | ").slice(0, 300);
  return r;
}

const original = readFileSync(join(ROOT, "serve", "serve.rey"), "utf8");
const todo = mutants(original);
console.log(`mutate serve: ${todo.length} mutants, ${JOBS} at a time`);
const dirs = Array.from({ length: JOBS }, (_, w) => workdir(w));

const base = await check(dirs[0], original);
if (base.rejected || base.crawl) {
  console.log("mutate serve: the original fails:", base.rejected || base.crawlOut);
  process.exit(1);
}
console.log(`original: ${base.default} errors (default), ${base.lax} (--lax_any)` +
  (EXTRA ? `, ${base.extra} (${EXTRA})` : "") + (NO_CRAWL ? "" : ", the crawl passes"));

const results = [];
let next = 0;
await Promise.all(
  dirs.map(async (dir) => {
    for (; next < todo.length; ) {
      const m = todo[next++];
      const r = await check(dir, m.src);
      const found = {
        compile: !!r.rejected || !!r.compile,
        default: r.default > base.default,
        lax: r.lax > base.lax,
        extra: r.extra > base.extra,
        crawl: !!r.crawl && !r.compile,
      };
      results.push({ ...m, r, found });
      const by = Object.entries(found).filter(([, v]) => v).map(([k]) => k);
      console.log(`${results.length}/${todo.length} ${m.kind} line ${m.line}: ${by.join(", ") || "NOT FOUND"}` +
        (verbose ? `\n    ${m.before}\n -> ${m.after}${r.crawl ? "\n    " + r.crawlOut : ""}` : ""));
    }
  }),
);

// the table: for each kind, how many each check found
const checks = ["compile", "default", "lax", ...(EXTRA ? ["extra"] : []), "crawl"];
const row = (name, rs) => {
  const n = (f) => rs.filter(f).length;
  const cells = checks.map((c) => String(n((x) => x.found[c])).padStart(8));
  const any = n((x) => checks.some((c) => x.found[c]));
  const types = n((x) => x.found.default || x.found.lax || x.found.extra);
  return `${name.padEnd(12)} ${String(rs.length).padStart(5)} ${cells.join("")} ${String(types).padStart(8)} ${String(any).padStart(6)}`;
};
console.log(`\n${"kind".padEnd(12)} ${"n".padStart(5)} ${checks.map((c) => c.padStart(8)).join("")} ${"types".padStart(8)} ${"any".padStart(6)}`);
for (const kind of Object.keys(KINDS)) {
  const rs = results.filter((x) => x.kind === kind);
  if (rs.length) console.log(row(kind, rs));
}
console.log(row("all", results));
const lost = results.filter((x) => !checks.some((c) => x.found[c]));
const laxOnlyMiss = results.filter((x) => x.found.default && !x.found.lax);
if (laxOnlyMiss.length) {
  console.log("\nfound by the default checker but not --lax_any:");
  for (const x of laxOnlyMiss) console.log(`  ${x.kind} line ${x.line}: ${x.before}\n      -> ${x.after}`);
}
if (EXTRA) {
  for (const [title, f] of [["found by " + EXTRA + " but not the default checker", (x) => x.found.extra && !x.found.default],
                            ["found by the default checker but not " + EXTRA, (x) => x.found.default && !x.found.extra]]) {
    const xs = results.filter(f);
    if (!xs.length) continue;
    console.log(`\n${title}:`);
    for (const x of xs) console.log(`  ${x.kind} line ${x.line}: ${x.before}\n      -> ${x.after}`);
  }
}
if (lost.length) {
  console.log("\nfound by none:");
  for (const x of lost) console.log(`  ${x.kind} line ${x.line}: ${x.before}\n      -> ${x.after}`);
}
mkdirSync(join(ROOT, "out"), { recursive: true });
writeFileSync(join(ROOT, "out", "mutate_serve.json"),
  JSON.stringify(results.map(({ src, ...x }) => x), null, 1));
