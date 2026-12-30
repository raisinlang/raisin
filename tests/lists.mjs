// Lists that are kept (EXTENSIONS.md): a list made from a relation's members,
// sorted or not, must be after random changes what it is when it is written so
// that it is made anew each time (its values go through a def). Members that
// change, move and are deleted, updates that are refused, ties, None and keys
// of several types are among them.
// Usage: node tests/lists.mjs [number of seeds]
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RAISIN } from "./raisin.mjs";

// kept: as it is; else every value goes through a def
const program = (kept) => {
  const v = (x) => (kept ? x : `same(${x})`);
  return `
take a least_in
take an order_in

def same(x):
    return x

def few(n):
    if n > 38:
        fail("too many")
    return n

def odd(n):
    if n % 8 == 2:
        fail("refused")
    return n

an order from(order_in):
    id id: order_in.id
    id order_in_id: order_in.id
    side: order_in.side
    qty: few(order_in.qty)
    price: order_in.price
    any: order_in.any
    del: order_in.gone
a bound from(least_in):
    id least_in_id: least_in.id
    n: least_in.n
least : bound.n ?? 3
buys : sorted([${v("o")} for o in order if o.side == "buy"], key = lambda o: (-o.price, o.id))
sells : sorted([${v("o")} for o in order if o.side == "sell" and o.qty > 0], key = lambda o: o.price)
down : sorted([${v("(o.price, o.qty)")} for o in order], reverse = True)
ties : sorted([${v("(o.id, o.side)")} for o in order if o.qty > least], key = lambda o: o[1], reverse = True)
quantities : sorted([${v("o.qty")} for o in order])
plain : [${v("o.id")} for o in order if o.side != "sell"]
total : sum([${v("o.qty * 2")} for o in order if o.qty > least], 0)
mixed : sorted([${v("o")} for o in order], key = lambda o: o.any)
maybe : [${v("o.any")} for o in order if o.qty > 20]
shapes : {"n": len([${v("struct(a = o.id, b = max(o.qty, 5))")} for o in order if o.qty < 30]), "first": [${v("o.id")} for o in order if o.price < 3][:3]}
last : odd(total)
`;
};

const seeds = Number(process.argv[2] ?? 6);
const dir = mkdtempSync(join(tmpdir(), "lists"));
let bad = 0, n = 0, refused = 0;
writeFileSync(join(dir, "kept.ray"), program(true));
writeFileSync(join(dir, "anew.ray"), program(false));
for (let seed = 1; seed <= seeds; seed++) {
  let x = seed * 7919;
  const r = (k) => (x = (x * 1103515245 + 12345) % 2147483648, Math.floor(x / 65536) % k);
  const lines = [];
  let again = null; // (an update that was refused may come again, a little different)
  for (let i = 0; i < 300; i++, n++) {
    // (some seeds have keys that can't be compared, or are None)
    const any = seed % 3 === 0 && r(40) === 0 ? "None" : seed % 3 === 1 && r(60) === 0 ? '"x"' : r(9);
    if (r(15) === 0) lines.push(`least_in : struct(n=${r(12)})`);
    else {
      if (!again || r(2)) again = `id=${r(seed % 2 ? 60 : 30)}, side="${["buy", "sell", "none"][r(3)]}", price=${r(7)}${r(2) ? ".5" : ""}, any=${any}, gone=${i > 60 && r(6) === 0 ? "True" : "False"}`;
      lines.push(`order_in : struct(${again}, qty=${r(42)})`);
    }
  }
  const [a, b] = ["kept.ray", "anew.ray"].map((f) => {
    const p = spawnSync(RAISIN[0], [...RAISIN.slice(1), "--changes", join(dir, f)], { input: lines.join("\n") + "\n", encoding: "utf8", maxBuffer: 1 << 28 });
    return (p.stdout + p.stderr.replaceAll("anew.ray", "kept.ray").replace(/ at \S+:\d+:\d+/g, "")).split("\n");
  });
  refused += a.filter((l) => /^%\w+_error \+/.test(l)).length;
  const at = a.findIndex((l, i) => l !== b[i]);
  if (at >= 0 || a.length !== b.length || a.length < 300) {
    bad++;
    console.log(`seed ${seed}: MISMATCH at line ${at + 1} of ${a.length}, ${b.length}\n  kept: ${a[at]}\n  anew: ${b[at]}`);
  }
}
rmSync(dir, { recursive: true });
console.log(bad ? `lists: ${bad} of ${seeds} seeds differ` : `lists: ok (${n} changes, ${refused} refused)`);
process.exit(bad ? 1 : 0);
