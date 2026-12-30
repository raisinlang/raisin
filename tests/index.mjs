// Automatic indexes (EXTENSIONS.md, "Automatic indexes"): a program that
// compares a field in a comprehension or an `on` must print, after random
// changes, what it prints when the comparison is written so that no index is
// used for it (`(a == b) == True`). Updates that are refused and members that
// are deleted are among the changes.
// Usage: node tests/index.mjs [number of seeds]
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RAISIN } from "./raisin.mjs";

const program = (eq) => `
take a customer_in
take an order_in

def few(n):
    if n > 5:
        fail("too many")
    return n

a customer from(customer_in):
    id id: customer_in.id
    id customer_in_id: customer_in.id
    region: customer_in.region
    del: customer_in.gone
an order from(order_in):
    id id: order_in.id
    id order_in_id: order_in.id
    c: order_in.c
    open: order_in.open
    qty: order_in.qty
    note: order_in.note if order_in.open else 0
    del: order_in.gone
of_each : [(c.id, [(o.id, o.qty) for o in order if ${eq("o.c", "c.id")}]) for c in customer]
second : {c.id: len([o for o in order if o.open and o.qty > 2 and ${eq("c.id", "o.c")}]) for c in customer}
both : [o.id for o in order if ${eq("o.open", "True")} and ${eq("o.qty", "3")}]
pairs : [(o.id, c.region) for o in order for c in customer if ${eq("c.id", "o.c")} and c.region != "n"]
regions : [(o.id, d.id) for o in order if ${eq("o.open", "True")} for d in customer if ${eq("d.region", "customer[o.c].region")} ?? False]
an order_page from(order) or (order_page is not None and customer is not None and ${eq("customer.id", "order_page.c")}):
    id order_id: order.id
    c: order.c
    region: customer[order.c].region ?? "?"
a visit from(order_in) or (visit is not None and ((${eq("customer_in.id", "visit.c")}) ?? False)):
    id order_in_id: order_in.id ?? visit.order_in_id
    c: order_in.c ?? visit.c
    n: (previous(visit).n ?? 0) + 1
    mine: [o.id for o in order if ${eq("o.c", "visit.c")}]
    count: few(len([o for o in order if ${eq("o.c", "visit.c")}]))
`;

const seeds = Number(process.argv[2] ?? 6);
const dir = mkdtempSync(join(tmpdir(), "index"));
let bad = 0, n = 0, refused = 0;
writeFileSync(join(dir, "with.ray"), program((a, b) => `(${a} == ${b})`));
writeFileSync(join(dir, "without.ray"), program((a, b) => `((${a} == ${b}) == True)`));
for (let seed = 1; seed <= seeds; seed++) {
  let x = seed * 7919;
  const r = (k) => (x = (x * 1103515245 + 12345) % 2147483648, Math.floor(x / 65536) % k);
  const lines = [];
  for (let i = 0; i < 150; i++, n++) {
    const gone = r(8) === 0 ? "True" : "False";
    lines.push(r(4) === 0
      ? `customer_in : struct(id=${r(5)}, region="${"nsew"[r(4)]}", gone=${gone})`
      : `order_in : struct(id=${r(24)}, c=${r(5)}, open=${r(3) ? "True" : "False"}, qty=${r(7)}, note=${r(9)}, gone=${gone})`);
  }
  const [a, b] = ["with.ray", "without.ray"].map((f) => {
    const p = spawnSync(RAISIN[0], [...RAISIN.slice(1), "--changes", join(dir, f)], { input: lines.join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 28 });
    return (p.stdout + p.stderr.replaceAll("without.ray", "with.ray").replace(/ at \S+:\d+:\d+/g, "")).split("\n");
  });
  refused += a.filter((l) => l.includes("update not applied")).length;
  const at = a.findIndex((l, i) => l !== b[i]);
  if (at >= 0 || a.length !== b.length || a.length < 300) {
    bad++;
    console.log(`seed ${seed}: MISMATCH at line ${at + 1} of ${a.length}, ${b.length}\n  with:    ${a[at]}\n  without: ${b[at]}`);
  }
}
rmSync(dir, { recursive: true });
console.log(bad ? `index: ${bad} of ${seeds} seeds differ` : `index: ok (${n} changes, ${refused} refused)`);
process.exit(bad ? 1 : 0);
