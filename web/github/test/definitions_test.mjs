// What control-click finds (web/github/definitions.js), in the repository's
// own files and in made-up ones.
//   node web/github/test/definitions_test.mjs
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { find, normalize } from "../definitions.js";

const ROOT = new URL("../../../", import.meta.url).pathname;
const made = new Map(Object.entries({
  "repl/lib.ray": "load(\"sub/more.ray\", \"deep\", d2 = \"deep\")\ndef twice(x, *, by = 2):\n    return x * by\n",
  "repl/sub/more.ray": "# more\ndeep = 1\n",
}));
const files = {
  read: async (p) => made.get(p) ?? (existsSync(ROOT + p) && statSync(ROOT + p).isFile() ? readFileSync(ROOT + p, "utf8") : null),
  exists: async (p) => made.has(p) || (existsSync(ROOT + p) && statSync(ROOT + p).isFile()),
  list: async () => readdirSync(ROOT + "examples/spa").map((f) => `examples/spa/${f}`),
};
// Where the "|" in text leads: "path: the line there", or for the same
// file "line:column".
async function at(text, path = "repl/x.ray") {
  const offset = text.indexOf("|");
  text = text.slice(0, offset) + text.slice(offset + 1);
  const r = await find(files, path, text, offset);
  if (!r || r.url) return r?.url ?? null;
  if (r.path === path) return `${r.line}:${r.column}`;
  return `${r.path}: ${(await files.read(r.path)).split("\n")[r.line - 1]}`;
}
const is = async (text, want, path) => assert.equal(await at(text, path), want, text);
const like = async (text, want, path) => assert.match(String(await at(text, path)), want, text);

// names of the file itself
await is("x = 1\ny = |x", "1:0");
await is("x = 1\nx = 2\ny = x|\nx = 3", "2:0");
await is("def f(a, b = 1):\n    c = a\n    return c| + b\nc = 3\n", "2:4");
await is("def f(a, b = 1):\n    c = a\n    return c + |b\nb = 3\n", "1:9");
await is("def f(a):\n    return g(a)\ndef g(z): return z\nf|(1)", "1:4");
await is("def f(a):\n    return g|(a)\n\ndef g(z): return z\n", "4:4");
await is("x = 5\nl = [|x for x, y in ps]\n", "2:11");
await is("x = 5\nl = [x for x in ps] + [x|]\n", "1:0");
await is("x = 5\nl = sorted(ps, key = lambda x, y = 1: x[|y])\n", "2:31");
await is("def f(aa, bb = 2):\n    pass\nf(1, b|b = 3)", "3:0".replace("3:0", "1:10"));
await is("def f():\n    for i, (j, k) in xs:\n        print(k|)\n", "2:15");
await is("a, b = 1, 2\nb| == a\n", "1:3");
await is("price: 10\ntotal: |price * 2\nprice: 7\n", "1:0");
await is("an order:\n    id oid: 1\n    qty: 2\n    cost: qt|y * 3\n", "3:4");
await is("an order on new(order, req):\n    qty: 2\ntotal: sum([o.q|ty for o in order])\n", "2:4");
await is("p = struct(count = 1, y = 2)\nq = p.coun|t\n", "1:11");
await is("def half(x, y):\n    return x\n(8).hal|f(2)\n", "1:4");
await is("s = \"\"\"\nx = 1\n\"\"\"\nx = 2\nx|\n", "4:0");
await is("nope|", null);
await is("x = 1 |+ 2", null);

// load
await is("load(\"lib.ray\", \"twice\")\ntwic|e(1)", "repl/lib.ray: def twice(x, *, by = 2):");
await is("load(\"lib.ray\", \"tw|ice\")", "repl/lib.ray: def twice(x, *, by = 2):");
await is("load(\"lib.ray\", t = \"tw|ice\")", "repl/lib.ray: def twice(x, *, by = 2):");
await is("load(\"lib.ray\", t = \"twice\")\n|t(1, by = 3)", "repl/lib.ray: def twice(x, *, by = 2):");
await is("load(\"li|b.ray\", \"twice\")", "repl/lib.ray: load(\"sub/more.ray\", \"deep\", d2 = \"deep\")");
await is("load(\"lib.ray\", \"d2\")\nd2|", "repl/sub/more.ray: deep = 1");

// builtins: in the prelude, or the Wasm written by lib/
await is("|zip([1], [2])", "lib/prelude.ray: def zip(*args, **kwargs):");
await is("min(xs, ke|y = f)", "lib/prelude.ray: def min(*args, key = None):");
await is("\"a b\".spli|t()", "lib/prelude.ray: def _m_split(s, sep = None, maxsplit = -1):");
await like("len|(x)", /^lib\/runtime\.ray: +add_func\(m, "rt_len"/);
await like("lis|t(x)", /^lib\/\w+\.ray: +add_func\(m, "rt_list_of"/);
await like("xs.appe|nd(x)", /^lib\/builtins\.ray: +method\("append"/);
await is("math.sqr|t(2)", "lib/math.ray: def _mod_math__sqrt(*args, **kwargs):");
await like("math.p|i", /^lib\/math\.ray: +if name == "pi"/);
await like("|math.pi", /^lib\/math\.ray: .*_math_module/);
await is("time.no|w()", "lib/time.ray: def _mod_time__now(*args, **kwargs):");
await is("x from(y): 1\nprint(|x)", "1:0");
await is("an x from(y):\n    v: 1\nprint(|x)", "1:3");
await is("a from(y): 1\nprint(|a)", "1:0");
await like("an x on matchin|g(x, y):\n    a: 1", /^compiler\/ext\/matching\.ray: #/);
// every builtin that the compiler lists leads somewhere
const listed = /^BUILTINS = \{([^]*?)^\}/m.exec(await files.read("compiler/codegen.ray"))[1];
for (const [, name] of listed.matchAll(/^ {4}"([a-z]\w*)"/gm)) assert.ok(await at(`|${name}(1)`), name);
// (and those of the prelude's own code)
const prelude = await files.read("lib/prelude.ray");
const call = prelude.indexOf("_comparable(", prelude.indexOf("def _minmax"));
assert.equal(await at(prelude.slice(0, call) + "|" + prelude.slice(call), "lib/prelude.ray"), `${prelude.slice(0, prelude.indexOf("def _comparable")).split("\n").length}:4`);

// paths in strings and comments
await is("x = 1 # see lib/dsl.r|ay.", `lib/dsl.ray: ${(await files.read("lib/dsl.ray")).split("\n")[0]}`);
await is("# see https://example.com/a|b.", "https://example.com/ab");
await like("read_file(\"../LICE|NSE\")", /^LICENSE: /);

// markdown
await like("see [the |spec](SPECIFICATION.md)", /^SPECIFICATION\.md: /, "README.md");
await is("see [x](EXTENSIONS.md#cont|agious-none)", "EXTENSIONS.md: ## Contagious None", "README.md");
await is("see [x](../../lib/math.ray#L5|5)", "lib/math.ray: def _mt_isnan(x):", "web/github/README.md");
await is("# A b!\n\n## C\nsee [x|](#a-b)", "1:0", "README.md");
await like("[here|][r]\n\n[r]: LICENSE\n", /^LICENSE: /, "README.md");
await like("[x|](https://github.com/raisinlang/raisin/blob/main/LICENSE)", /^LICENSE: /, "README.md");
await is("[x|](https://example.com/)", "https://example.com/", "README.md");
await like("the `lib/dsl|.ray` file", /^lib\/dsl\.ray: /, "README.md");
await is("[gone|](nope.md)", null, "README.md");
await is("just wor|ds", null, "README.md");

// `give` in front of a reactive definition, and as a name
await is("give total : 3\nx : total|", "1:5");
await is("give a row:\n    n: 1\nx : row|.n", "1:7");
await is("give : 3\nx : give|", "1:0");

// `take`: what something outside gives values is found at its take line,
// with its value or its block, and its fields in that block
await is("take a fill\nx from(fill): fil|l.qty", "1:7");
await is("take qty : 1\nx : qt|y", "1:5");
await is("give take a price on held symbol:\n    px: 1\nx : pri|ce[\"a\"].px", "1:12");
await is("take a price on held symbol:\n    px: 1\nx : price[\"a\"].p|x", "2:4");

// HTML
await like("<a class=x hre|f=\"pick_time.html?a=1\">", /^examples\/spa\/pick_time\.html: /, "examples/spa/index.html");
await like("<form action=\"/pick_ti|me\">", /^examples\/spa\/pick_time\.html: /, "examples/spa/index.html");
await like("<img src='static/dai|sy.svg'>", /^examples\/spa\/static\/daisy\.svg: /, "examples/spa/index.html");
await like("$include header|.html", /^examples\/spa\/header\.html: /, "examples/spa/index.html");
await like("<p $for=\"days\">$da|ys</p>", /^examples\/spa\/spa\.ray: give days/, "examples/spa/index.html");
await is("<a href=\"#mo|re\">\n<p id=\"more\">", "2:3", "examples/spa/index.html");

assert.equal(normalize("a/../../b"), null);
console.log("definitions: ok");
