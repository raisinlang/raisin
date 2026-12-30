// prompt.mjs — host/ask.mjs (or $RAISIN), which answers the questions of /admin/ask
// (tests/serve.sh asks them through the pages): where it gets the program's
// state, and its limits.
//
//   node tests/prompt.mjs
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";

const DIR = "out/prompt";
const { RAISIN } = process.env; // bin/raisin, which answers them itself (host/zig/question.zig)
rmSync(DIR, { recursive: true, force: true });
mkdirSync(DIR, { recursive: true });
const journal = `${DIR}/j`;
const program = `${DIR}/shop.ray`;
const src = `take an order_in

take a user on held id:
    name: ""
    password: ""
an order:
    qty: order_in.qty
total : sum([o.qty for o in order])
`;
writeFileSync(program, src);
const ARGS = ["host/run.mjs", `--journal=${journal}`, "--savestate=0", "--releases"];
const run = (input, ...more) => execFileSync("node", [...ARGS, ...more, program], { input });
// the same, but it goes on until a state is saved (in the background)
const runSaved = (input, ...more) => execFileSync("bash", ["-c", `(cat; for i in $(seq 300); do [ -s ${journal}.state ] && break; sleep 0.1; done) | node "$@"`, "bash",
  ...ARGS, ...more, program], { input });

let failed = 0;
let checks = 0;
const check = (what, got, want) => {
  checks++;
  if (want instanceof RegExp ? want.test(got) : got === want) return;
  failed++;
  console.log(`prompt: ${what}: want ${want},\n got ${got}`);
};

function ask(expr, more = {}) {
  const job = {
    path: `${DIR}/shop.ask.ray`, src: `${src}def question():\n    return:\n        answer: (\n${expr}\n        )\n`, name: "question",
    lines: [[src.split("\n").length + 3, src.split("\n").length + 2 + expr.split("\n").length, "question", 1]], program: "shop.ray", flags: [], templates: DIR, journal, ...more,
  };
  const res = spawnSync(RAISIN ?? "node", [RAISIN ? "--%ask" : "host/ask.mjs"], { input: JSON.stringify(job), encoding: "utf8" });
  try {
    const said = JSON.parse(res.stdout);
    return said.error ?? /^struct\(answer = (.*)\)$/s.exec(said.answer)?.[1] ?? res.stdout;
  } catch {
    return `no answer: ${res.stdout}${res.stderr}`;
  }
}

// the state's ann is bob: an answer can say that it was used
const otherName = () => {
  const [head, ...lines] = readFileSync(`${journal}.state`, "latin1").split("\n");
  const text = Buffer.from(lines.join("\n").replace("sCann", "sCbob"), "latin1");
  const said = head.replace(/"state":"\w+"/, `"state":"${createHash("sha256").update(text).digest("hex")}"`);
  writeFileSync(`${journal}.state`, Buffer.concat([Buffer.from(`${said}\n`), text]));
};

const hash = "pbkdf2_sha256$200000$n5cc69Bza8uwssUPt1-UmA$fyjH6EDCKjVXrdbqrh92Z7juz7WU0rx-mwohRGL0LSI";
const lines = [`user : struct(name = "ann", password = "${hash}")`];
for (let i = 1; i <= 40; i++) lines.push(`order_in : struct(qty = ${i})`);
run(lines.join("\n") + "\n");
const before = readFileSync(journal);
check("the journal alone", (rmSync(`${journal}.state`, { force: true }), ask("(total, len(order))")), "(820, 40)");

runSaved("order_in : struct(qty = 1)\n".repeat(200));
const sum = 1020;
check("a state is saved", existsSync(`${journal}.state`), true);
check("a saved state, and the journal after it", ask("total"), String(sum));
const saved = readFileSync(`${journal}.state`, "latin1");
const nl = saved.indexOf("\n");
check("the hash is in the state", saved.includes(hash), true);
writeFileSync(`${journal}.state`, saved.slice(0, nl + 1).replace(/"program":"./, '"program":"x') + saved.slice(nl + 1), "latin1");
check("the state of another program isn't used", ask("total"), String(sum));
writeFileSync(`${journal}.state`, saved, "latin1");
otherName();
check("the state is used", ask("[u.name for u in user]"), '["bob"]');
writeFileSync(`${journal}.state`, saved, "latin1");
check("no hashes", ask("str(user)"), /\(hidden\)/);
check("no hashes, of the state", ask("[u.password for u in user]"), '["(hidden)"]');

// a snapshot, with no saved state
run(".snapshot\n");
rmSync(`${journal}.state`, { force: true });
check("a snapshot is made", existsSync(`${journal}.snapshot`), true);
check("a snapshot", ask("total"), String(sum));
check("no hashes, of the snapshot", ask("[u.password for u in user]"), '["(hidden)"]');
for (const f of ["", ".snapshot"]) rmSync(journal + f, { force: true });
rmSync(`${journal}.releases`, { recursive: true });
rmSync(program.replace(/ray$/, "release"), { force: true });
run(lines.join("\n") + "\n");

check("too long", ask("[0 for i in range(1000000000) if i < 0]", { seconds: 0.5 }), "stopped: the question took over 0.5 seconds");
check("too much memory", ask("[[i] for i in range(1000000000)]", { megabytes: 200 }), "stopped: the question took over 200 MB of memory");
check("a state that takes long to copy", ask("total", { copy_seconds: 0.001 }), /^stopped: (compiling|copying)/);
check("a long answer", ask('"x" * 20000000'), "the answer is too long (20 MB)");
check("where an error is", ask("[\n  o.qtyy for o in order]"), /^question:2:4: error: struct has no field 'qtyy'.*\n +2 \| {3}o\.qtyy for o in order\]\n/);
check("where the program is", ask("[o.qtyy for o in order]"), /\nshop\.ray:6:4: note: /);
check("nothing written to the journal", readFileSync(journal).subarray(0, before.length).equals(before), true);
check("nothing left beside the program", readdirSync(DIR).filter((f) => f.startsWith("shop.ask")).join(), "");

console.log(failed ? `prompt: ${failed} of ${checks} checks FAILED` : `prompt: ok (${checks} checks)`);
process.exit(failed ? 1 : 0);
