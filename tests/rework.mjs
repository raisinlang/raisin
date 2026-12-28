// Corrected, moved and deleted rows (EXTENSIONS.md, "Rows and events"):
// after random changes of its rows, a program's relations must hold what
// they hold when only the last version of each row comes, in the order in
// which the rows first came. (Also restarted in between.)
// Usage: node tests/rework.mjs [number of seeds [the program]]
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// name: [program, rows of an input at random (r(n): 0..n-1),
// the rows that come first]
const programs = {
  // the filter of each entry depends on what the earlier ones did
  account: [`take an entry
take an opening
keep opening.id
keep entry.id
an account on new(opening) or (matching(entry) and entry.qty > 0 and account.open):
    id k: opening.k ?? entry.k
    total: account.total + (entry.qty if entry is not None else 0)
    hash: ((account.hash ?? 7) * 31 + (entry.qty if entry is not None else 0)) % 1000003
    last: entry.id ?? account.last ?? None
    open: (account.open ?? True) and not (entry.close if entry is not None else False)
`, {
    opening: (r) => ({ id: r(5), k: r(4) }),
    entry: (r) => ({ id: r(14), k: r(4), qty: r(7) - 1, close: r(20) === 0 }),
  }],
  // an order that a replace gives another id: its reports are matched by the
  // id that it had when they came
  renamed: [`take a replace
take a report
take a single
keep single.id
keep replace.id
keep report.id
an order on new(single) or ((replace.orig == order.clordid) ?? False) or matching(report):
    id clordid: replace.clordid ?? single.clordid ?? order.clordid
    qty: replace.qty ?? single.qty ?? order.qty
    filled: order.filled + (report.qty if report is not None else 0)
`, {
    report: (r) => ({ id: r(14), clordid: `"${"ABCDEF"[r(6)]}"`, qty: r(7) }),
    single: (r) => ({ id: r(4), clordid: `"${"AB"[r(2)]}"`, qty: r(9) }),
    replace: (r) => ({ id: r(6), orig: `"${"ABCDEF"[r(6)]}"`, clordid: `"${"ABCDEF"[r(6)]}"`, qty: r(9) }),
  }],
  // a chain, with rows of two relations in one sum
  sums: [`take a pay
take an order
keep order.id
keep pay.id
a line:
    id order_id: order.id
    cust: order.cust
    qty: order.qty
    del: order.cancel
a sum on from(line) or from(pay):
    id cust: line.cust ?? pay.cust
    qty: sum.qty + (line.qty if line is not None else 0)
    paid: sum.paid + (pay.amt if pay is not None else 0)
    n: sum.n + 1
    due: sum.qty - sum.paid
a tier:
    id cust: sum.cust
    size: sum.qty // 10
    qty: sum.qty
a group on from(tier):
    id size: tier.size
    qty: group.qty + tier.qty
    custs: group.custs + 1
`, {
    order: (r) => ({ id: r(14), cust: r(5), qty: r(6), cancel: r(5) === 0 }),
    pay: (r) => ({ id: r(14), cust: r(5), amt: r(5) }),
  }],
  // rows that bring no id, told apart by another field
  named: [`take a pay
take an order
keep order.num
keep pay.ref
a sum on from(order) or from(pay):
    id cust: order.cust ?? pay.cust
    qty: sum.qty + (order.qty if order is not None else 0)
    paid: sum.paid + (pay.amt if pay is not None and pay.amt < 4 else 0)
    hash: (sum.hash * 31 + (order.num if order is not None else 7)) % 1000003
a line:
    id num: order.num
    cust: order.cust
    del: order.qty == 0
a held from(line):
    id cust: line.cust
    n: held.n + 1
`, {
    order: (r) => ({ num: r(14), cust: r(5), qty: r(6) }),
    pay: (r) => ({ ref: r(14), cust: r(5), amt: r(5) }),
  }],
  // the elements of lists that are corrected, moved and deleted: of an input,
  // and of a relation that takes its members away (a line added by a
  // correction comes last, so nothing here depends on the order)
  lists: [`take a product
take an order
keep order.id
keep product.id
a line for i, l in enumerate(order.lines) if l.qty > 0:
    id place: (order.id, l.sku)
    cust: order.cust
    qty: l.qty
    at: i
    price: product[l.sku].price ?? 0
a total for l in order.lines:
    id sku: l.sku
    qty: total.qty + l.qty
    n: total.n + 1
a cust from(line):
    id cust: line.cust
    qty: cust.qty + line.qty * line.price
a held:
    id order_id: order.id
    lines: order.lines
    cust: order.cust
    del: order.cust == 0
a pair for l in held.lines for m in held.lines if l.sku < m.sku:
    id skus: (l.sku, m.sku)
    n: pair.n + 1
    qty: pair.qty + l.qty * m.qty * held.cust
a size for l in held.lines if l.qty != 3:
    id size: l.qty % 3
    n: size.n + 1
`, {
    order: (r) => ({ id: r(8), cust: r(4), lines: `[${[0, 1, 2, 3, 4].filter(() => r(2)).map((sku) => `struct(sku=${sku}, qty=${r(5)})`).join(", ")}]` }),
  }, [0, 1, 2].map((i) => ["product", { id: i, price: i + 1 }])],
  // members looked up by key: by a row, and by what an earlier row left
  priced: [`take a product
take an order
keep product.id
keep order.id
a bill on from(order) and (product[order.prod].price ?? 0) > 1:
    id cust: order.cust
    total: bill.total + order.qty * product[order.prod].price
    all: ((bill.all ?? 0) * 3) % 1009 + order.qty * product[(bill.all ?? 0) % 6].price
    last: product[order.prod].name
a pair on from(bill):
    id cust: bill.cust
    other: product[bill.total % 6].name
`, {
    order: (r) => ({ id: r(14), cust: r(5), prod: r(6), qty: r(7) }),
  }, [0, 1, 2, 3, 4, 5].map((i) => ["product", { id: i, name: `"p${i}"`, price: i + 1 }])],
  // members of many rows, whose sums a correction adjusts by the difference
  // (_r_rows_quick): with a filter, two relations, a lookup, fields made from
  // the last row and from the sums, and an update that is refused after they changed
  many: [`take a product
take a pay
take an order
keep product.id
keep order.id
keep pay.id
def mean(a, n):
    return a // n if n > 0 else 0
a total on from(order) and order.qty > 0:
    id cust: order.cust
    qty: total.qty + order.qty * 2 - 1
    n: 1 + total.n
    last: order.id
    mean: mean(total.qty, total.n)
    paid: total.paid + (product[order.prod].price ?? 0) * order.qty
    prod: product[order.prod].name ?? "?"
a balance from(order) or from(pay) and pay.amt != 3:
    id cust: order.cust if order is not None else pay.cust if pay is not None else -1
    due: balance.due + (order.qty if order is not None else 0)
    paid: balance.paid + (pay.amt if pay is not None else 0)
    left: balance.due - balance.paid
    both: (order.id if order is not None else 99) * 100 + (pay.id if pay is not None else 99)
a mixed from(order):
    id cust: order.cust
    qty: mixed.qty + order.qty * 0.1
    n: mixed.n + 1
a rank from(total):
    id n: total.n
    qty: rank.qty + total.qty
a checked from(order):
    id order_id: order.id
    ok: order.qty if order.qty < 5 or order.prod < 4 else product[99].price
`, {
    order: (r) => ({ id: r(40), cust: r(6) ? r(2) : 2 + r(2), prod: r(6), qty: r(6) }),
    pay: (r) => ({ id: r(40), cust: r(6) ? r(2) : 2 + r(2), amt: r(6) }),
  }, [0, 1, 2, 3, 4].map((i) => ["product", { id: i, name: `"p${i}"`, price: i + 1 }])],
};

const seeds = +(process.argv[2] ?? 4), only = process.argv[3], changes = 120;
const dir = mkdtempSync(join(tmpdir(), "rework-"));
const lit = (v) => typeof v === "boolean" ? (v ? "True" : "False") : String(v);
const line = ([rel, row]) => `${rel} : struct(${Object.entries(row).map(([k, v]) => `${k}=${lit(v)}`).join(", ")})\n`;

function run(file, lines, ...opts) {
  const r = spawnSync("node", ["host/run.mjs", "--changes", ...opts, file], { input: lines.map(line).join(""), encoding: "utf8", maxBuffer: 1 << 28 });
  if (r.status !== 0 || r.stderr.includes("Traceback")) throw new Error(`exit status ${r.status}: ${r.stderr.slice(0, 2000)}`);
  return r;
}
// The members that a change feed ends with, by relation, without the ids
// that raisin gave them (which depend on what was there before).
function members(...feeds) {
  const rels = {};
  for (const m of feeds.join("").matchAll(/^%(\w+) ([+-]) (.*)$/gm)) {
    const rel = rels[m[1]] ??= new Map();
    if (m[2] === "-") { rel.delete(m[3]); continue; }
    rel.set(m[3].match(/\bid = (\w+)/)[1], m[3].replace(/\bid = \w+(, )?/, ""));
  }
  return Object.entries(rels).map(([k, v]) => `${k}: ${[...v.values()].sort().join(" ")}\n`).filter((l) => !/^\w+_error|: \n$/.test(l)).sort().join("");
}
const refusedLines = (err) => new Set([...err.matchAll(/^<stdin>:(\d+): update not applied/gm)].map((m) => +m[1]));

let fail = 0, total = 0, refused = 0, skipped = 0;
for (const [name, [src, rels, first = []]] of Object.entries(programs)) {
  if (only && only !== name) continue;
  const file = join(dir, `${name}.ray`);
  writeFileSync(file, src);
  for (let seed = 1; seed <= seeds; seed++) {
    let s = seed * 7919;
    const r = (n) => { s = (Math.imul(s, 1103515245) + 12345) >>> 0; return (s >>> 16) % n; };
    const names = Object.keys(rels), lines = [...first];
    for (let i = 0; i < changes; i++) { const rel = names[r(3) % names.length]; lines.push([rel, rels[rel](r)]); }
    const one = run(file, lines);
    const no = refusedLines(one.stderr), last = new Map();
    lines.forEach(([rel, row], i) => { if (!no.has(i + 1)) last.set(`${rel} ${row.id ?? row.num ?? row.ref}`, [rel, row]); });
    total += changes; refused += no.size;
    const alone = run(file, [...last.values()]);
    if (name === "renamed" && refusedLines(alone.stderr).size) { skipped++; continue; }  // (two orders had one id for a while)
    const want = members(alone.stdout);
    const check = (how, got) => { if (got !== want) { fail = 1; console.log(`rework ${name}, seed ${seed}${how}: MISMATCH\n--- from its last rows\n${want}--- got\n${got}`); } };
    check("", members(one.stdout));
    const accepted = lines.filter((_, i) => !no.has(i + 1)), half = accepted.length >> 1;
    const journal = `--journal=${join(dir, `${name}${seed}`)}`;
    const a = run(file, accepted.slice(0, half), journal), b = run(file, accepted.slice(half), journal);
    check(", restarted", members(b.stdout));
  }
}
rmSync(dir, { recursive: true });
if (skipped > seeds / 2) { fail = 1; console.log(`rework: ${skipped} seeds of ${seeds} had nothing to compare with`); }
if (!fail) console.log(`rework: ok (${total} changes, ${refused} of them refused)`);
process.exit(fail);
