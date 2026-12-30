// stored_compiler.mjs — compiler/stored.wasm, the compiler compiled: a fresh
// checkout compiles the compiler's sources with it (host/wasmcache.mjs,
// host/zig/tools.zig), so nothing else is needed.
//
//   node tools/stored_compiler.mjs
//       makes it again, from the sources as they are now. It has to be made again
//       only once they use what the stored one can't compile, or if the stored one
//       has a mistake that ends up in the compiler that it makes.
//   node tools/stored_compiler.mjs --check STARLARK
//       whether the sources, run by starlark-go's own command
//       (go install go.starlark.net/cmd/starlark@latest), make the same compiler,
//       byte for byte, as they do from the stored one. Takes about a minute. So
//       the stored one needn't be trusted: whoever does this has made the
//       compiler from its sources alone.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { STORED, TOOL_FLAGS, compileWith, defaultCompiler, withoutHeader } from "../host/wasmcache.mjs";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
process.chdir(ROOT);
const MAIN = "compiler/main.ray";

// The compiler as the compiler from these sources compiles it: which one it was
// made with makes no difference any more.
function fromStored() {
  const first = withoutHeader(defaultCompiler());
  const second = compileWith("first", first, MAIN, TOOL_FLAGS, (p) => readFileSync(p));
  const third = compileWith("second", second, MAIN, TOOL_FLAGS, (p) => readFileSync(p));
  if (Buffer.compare(second, third) !== 0) throw new Error("the compiler doesn't compile itself to itself");
  return second;
}

// ... and as starlark-go's command does, which can only load files, by names that
// start where it runs, and print.
function fromSources(starlark) {
  const files = ["compiler", "lib", "template"].flatMap((d) => readdirSync(d, { recursive: true }).map((f) => `${d}/${f}`)).filter((f) => f.endsWith(".ray"));
  const dir = mkdtempSync(join(tmpdir(), "raisin-stored-"));
  try {
    for (const f of files) {
      const text = readFileSync(f, "utf8").replace(/^(load\(\s*")([^"]+)"/gm, (_, start, name) => `${start}${posix.join(posix.dirname(f), name)}"`);
      mkdirSync(join(dir, dirname(f)), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
    writeFileSync(join(dir, "compiler/host.ray"), `FILES = ${JSON.stringify(Object.fromEntries(files.map((f) => [f, readFileSync(f, "utf8")])))}

def read_text(path):
    return FILES[path]

def write_out(path, data):
    for i in range(0, len(data), 4096):
        print("%s: %s" % (path, " ".join([str(b) for b in data[i:i + 4096]])))

def as_list(x):
    return x

def arguments():
    return ${JSON.stringify([...TOOL_FLAGS, MAIN, "out"])}
`);
    // (it prints to standard error)
    const { status, stderr: said } = spawnSync(resolve(starlark), ["-recursion", MAIN], { cwd: dir, encoding: "utf8", maxBuffer: 2 ** 28, stdio: ["ignore", "ignore", "pipe"] });
    if (status !== 0) throw new Error(`${starlark}: ${said.slice(-1000)}`);
    return Buffer.concat(said.split("\n").filter((l) => l.startsWith("out: ")).map((l) => Buffer.from(l.slice(5).split(" ").map(Number))));
  } finally {
    rmSync(dir, { recursive: true });
  }
}

const [option, starlark] = process.argv.slice(2);
if (option === undefined) {
  const bytes = fromStored();
  writeFileSync(`${STORED}.new`, bytes);
  renameSync(`${STORED}.new`, STORED);
  console.log(`compiler/stored.wasm: ${bytes.length} bytes`);
} else if (option === "--check" && starlark) {
  const [a, b] = [fromStored(), fromSources(starlark)];
  const same = Buffer.compare(a, b) === 0;
  console.log(same ? `the same compiler from the stored one as by starlark-go from the sources alone (${a.length} bytes)` : `DIFFERENT: ${a.length} bytes from the stored one, ${b.length} by starlark-go from the sources alone`);
  process.exit(same ? 0 : 1);
} else {
  console.error("usage: node tools/stored_compiler.mjs [--check STARLARK]");
  process.exit(2);
}
