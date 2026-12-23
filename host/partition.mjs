// partition.mjs — the partitions of a reactive program (partition/partition.ray,
// compiled to Wasm and cached as any .ray program: wasmcache.mjs), for
// host/run.mjs's --shards=N (EXTENSIONS.md, "Partitions").
//
//   node host/partition.mjs prog.ray     prints the plan
import { fileURLToPath } from "node:url";
import { loadModule, runModule } from "./wasmhost.mjs";
import { compileStar, TOOL_FLAGS } from "./wasmcache.mjs";

export const PARTITIONER = fileURLToPath(new URL("../partition/partition.ray", import.meta.url));

/**
 * The plan for the program at file: {text (the plan's lines), partitions:
 * [{relations: [name], roots: {name: field}, keys: {name:
 * field, of the others}}], excluded: [[name, reason]],
 * once: {root: true} for those whose events must have a key (`once
 * fill.id`), off: reason or null, transaction: whether the program reads it, time:
 * whether it has a source time}. Throws if the partitioner fails (a syntax error).
 */
export function partitionPlan(file) {
  const out = [];
  let err = "";
  const code = runModule(loadModule(compileStar(PARTITIONER, TOOL_FLAGS)), {
    progArgs: [file],
    stdout: (bytes) => out.push(Buffer.from(bytes)),
    stderr: (text) => (err += text),
  });
  if (code !== 0) throw new Error(err.trimEnd().split("\n").pop() || `the partitioner failed (status ${code})`);
  const text = Buffer.concat(out).toString();
  const plan = { text, partitions: [], excluded: [], off: null, transaction: false, time: false, once: {} };
  for (const line of text.split("\n")) {
    const [kind, ...rest] = line.split(" ");
    if (kind === "partition") plan.partitions.push({ relations: rest.slice(1), roots: {}, keys: {} });
    else if (kind === "root") plan.partitions[plan.partitions.length - 1].roots[rest[0]] = rest[1];
    else if (kind === "key") plan.partitions[plan.partitions.length - 1].keys[rest[0]] = rest[1];
    else if (kind === "once") plan.once[rest[0]] = true;
    else if (kind === "excluded") plan.excluded.push([rest[0], rest.slice(1).join(" ")]);
    else if (kind === "off") plan.off = rest.join(" ");
    else if (kind === "transaction") plan.transaction = true;
    else if (kind === "time") plan.time = true;
  }
  return plan;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file || process.argv.length > 3) {
    process.stderr.write("usage: node host/partition.mjs <program.ray>\n");
    process.exit(2);
  }
  try {
    process.stdout.write(partitionPlan(file).text);
  } catch (e) {
    process.stderr.write(`partition.mjs: ${e.message}\n`);
    process.exit(1);
  }
}
