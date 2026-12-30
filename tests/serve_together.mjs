// Servers of one program, started from one directory while others run or
// start: each writes the program that it runs beside it (NAME.serve.ray), and
// must never leave it there half written, as another may be about to run it
// (an empty program ends at once, and says nothing).
//
//   node tests/serve_together.mjs
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

process.chdir(dirname(dirname(fileURLToPath(import.meta.url))));
const dir = "out/serve_together";
rmSync(dir, { recursive: true, force: true });
mkdirSync(dir, { recursive: true });
for (const f of ["ledger.ray", "index.html"]) cpSync(join("tests/copies", f), join(dir, f));
const port = Number(process.env.TOGETHER_PORT ?? 18720);
const running = new Set();
process.on("exit", () => running.forEach((p) => p.kill("SIGKILL")));

// starts one, and stops it once it serves: what it said, if it ended before
const start = (i) => new Promise((done) => {
  const p = spawn("bin/raisin", ["serve", `--addr=localhost:${port + i}`, "--journal=none", "--descriptor_set=examples/grpc/shop.binpb", `${dir}/ledger.ray`], { stdio: ["ignore", "ignore", "pipe"] });
  running.add(p);
  let text = "", serves = false;
  p.stderr.on("data", (d) => {
    text += d;
    if (!serves && text.includes("http://")) {
      serves = true;
      p.kill("SIGTERM");
    }
  });
  p.on("close", () => (running.delete(p), done(serves ? null : text)));
});

let failed = false;
const bad = (text) => {
  console.log(`serve together: FAIL: ${text}`);
  failed = true;
};
const said = await start(0);
if (said !== null) bad(`the first ended: ${said}`);
const copy = join(dir, "ledger.serve.ray");
const whole = readFileSync(copy, "utf8");
let reads = 0, parts = 0, watching = true;
const watch = () => {
  for (const end = Date.now() + 20; Date.now() < end; reads++) if (readFileSync(copy, "utf8") !== whole) parts++;
  if (watching) setImmediate(watch);
};
watch();
for (let k = 0; k < 4; k++) for (const text of await Promise.all([0, 1, 2].map(start))) if (text !== null) bad(`one ended while starting: ${text}`);
watching = false;
if (parts) bad(`${copy} was half written ${parts} of the ${reads} times that it was read`);
const left = readdirSync(dir).filter((f) => f.includes(".tmp"));
if (left.length) bad(`files left: ${left}`);
if (!failed) console.log("serve together: ok");
process.exit(failed ? 1 : 0);
