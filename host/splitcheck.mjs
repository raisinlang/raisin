// splitcheck.mjs — would a server give the same if it were split into groups?
// (raisinserve --independent-by=check:FIELD [--related-by=FIELD2 [--spread=N]]; EXTENSIONS.md, "Groups")
//
//   node host/splitcheck.mjs --keys=KEYS --groups=N
//       --journal=FILE [host/run.mjs's options] prog.ray
//
// KEYS: as host/serve/keys.go has them, FIELD[,NAME.OTHER]...[,FIELD...][,related=FIELD2][,spread=N]...
//
// The journal's events are given to the program whole, and to N more of it, to
// each those of its group, as host/serve/groups.go would. What each event
// changed is compared. The journal is only read. The exit status is 1 if
// something differs that isn't only numbered differently.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { journalLines, validLines } from "./journal.mjs";

const RUN = fileURLToPath(new URL("./run.mjs", import.meta.url));
const END = "splitcheck: the next event";
const SHOWN = 200; // characters of a value

// The text s, cut at the top level's sep: not in brackets, nor in strings.
function cut(s, sep) {
  const parts = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"') for (i++; s[i] !== '"' && i < s.length; i++) i += s[i] === "\\" ? 1 : 0;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (depth === 0 && s.startsWith(sep, i)) {
      parts.push(s.slice(from, i));
      from = i + sep.length;
      i = from - 1;
    }
  }
  return [...parts, s.slice(from)];
}

// The fields of a struct's text, by name; or null, if it is something else.
function fields(text) {
  if (!text.startsWith("struct(") || !text.endsWith(")")) return null;
  const inner = text.slice("struct(".length, -1);
  if (inner === "") return new Map();
  return new Map(cut(inner, ", ").map((f) => [f.slice(0, f.indexOf(" = ")), f.slice(f.indexOf(" = ") + 3)]));
}

// The value of a field as text, as a request or a form has it.
function plain(text) {
  if (!text.startsWith('"')) return text;
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(1, -1); // (an escape that JSON hasn't)
  }
}

// As host/serve/groups.go's hashOf.
function hashOf(key) {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(key)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h;
}

// The groups of an event with key ({value, which}, or null) and a, the value of
// the related key (or null), as host/serve/groups.go gives it: [k], or with only
// a, those that have a's data (withData); with neither, null (every group).
function groupsOf(by, a, n, spread) {
  const key = by === null ? null : by.value;
  if (spread === null || by?.which > 0) return key !== null ? [hashOf(key) % n] : null;
  if (a === null || (a === "" && key !== null)) {
    if (key !== null) throw new Error(`an event has ${key} but no value of the --related-by field, which --spread needs`);
    return null;
  }
  const s = Math.min(spread.of.get(a) ?? spread.all, n);
  const some = [...Array(s).keys()].map((j) => ((hashOf(a) % n) + j) % n);
  return key !== null ? [some[hashOf(key) % s]] : some;
}

// A line's key, as {value, which (of keys: {field, others}, by name)}, or null if
// it names none.
function keyOf(line, keys) {
  for (const part of cut(line, ";")) {
    const at = part.indexOf(":");
    const name = part.slice(0, at).trim();
    const value = fields(part.slice(at + 1).trim());
    const other = (k) => k.others.get(name) ?? k.others.get(name.replace(/_request$/, ""));
    const said = keys.findIndex((k) => other(k) !== undefined);
    for (const [which, k] of keys.entries()) {
      if (said >= 0 && which !== said) continue;
      const key = value?.get(other(k) ?? k.field);
      if (key !== undefined && key !== "None") return { value: plain(key), which };
    }
  }
  return null;
}

// The program, run with these options: next() is what it prints for the next
// event, as lines, or null at its end.
function run(argv, lines) {
  const p = spawn(process.execPath, [RUN, ...argv], { stdio: ["pipe", "pipe", "pipe"] });
  let said = ""; // (the end of it: refused events are no news here)
  p.stderr.setEncoding("utf8").on("data", (t) => (said = (said + t).slice(-2000)));
  p.stdin.on("error", () => {}); // (it has ended: its output says so)
  p.stdin.end([...lines.flatMap((l) => [`.echo ${END}`, l]), `.echo ${END}`, ""].join("\n"));
  // (through another stream: what isn't being read when p ends would be lost)
  const out = p.stdout.pipe(new PassThrough()).setEncoding("utf8");
  const events = (async function* () {
    let rest = "";
    let now = [];
    for await (const chunk of out) {
      const got = (rest + chunk).split("\n");
      rest = got.pop();
      for (const line of got) {
        if (line === END) {
          yield now;
          now = [];
        } else now.push(line);
      }
    }
  })();
  const closed = new Promise((r) => p.on("close", r));
  return { said: () => closed.then(() => said), next: async () => (await events.next()).value ?? null, kill: () => p.kill() };
}

// What an event changed: {name + op: [the values' texts]}, and what was printed.
function changes(lines) {
  const out = new Map();
  for (const line of lines) {
    const m = /^%([^% ]\S*) ([-+=~]) (.*)$/.exec(line) ?? /^%([^% ]\S*) ([-+=~])()$/.exec(line);
    const [key, text] = m ? [`${m[1]} ${m[2]}`, m[3]] : ["", line];
    if (!out.has(key)) out.set(key, []);
    out.get(key).push(text);
  }
  return out;
}

const short = (s) => (s === undefined ? "nothing" : s.length > SHOWN ? `${s.slice(0, SHOWN)}...` : s);

async function main(args) {
  let split = "";
  let journal = "";
  let n = 0;
  const options = [];
  for (const a of args) {
    if (a.startsWith("--keys=")) split = a.slice("--keys=".length);
    else if (a.startsWith("--groups=")) n = Number(a.slice("--groups=".length));
    else if (a.startsWith("--journal=")) journal = a.slice("--journal=".length);
    else options.push(a);
  }
  // (,related=FIELD2: an event without the field goes to every group, as
  // any other does here; with ,spread=N, to the groups of its value of FIELD2)
  const parts = split.split(",");
  const related = parts.find((r) => r.startsWith("related="))?.slice("related=".length) ?? null;
  const spreads = parts.filter((r) => r.startsWith("spread=")).map((r) => r.slice("spread=".length));
  const spread = spreads.length === 0 ? null : { all: Number(spreads[0]), of: new Map(spreads.slice(1).map((r) => [r.slice(0, r.lastIndexOf("=")), Number(r.slice(r.lastIndexOf("=") + 1))])) };
  const by = [];
  for (const part of parts.filter((r) => !/^(related|spread)=/.test(r))) {
    const [name, other] = part.split(".");
    if (other === undefined) by.push({ field: name, others: new Map() });
    else by.at(-1).others.set(name, other);
  }
  const field = by.map((k) => k.field).join(" or ");
  if (!field || !(n > 0) || !journal || options.length === 0) throw new Error("want --keys=FIELD --groups=N --journal=FILE and a program");
  if (existsSync(`${journal}.groups`)) throw new Error(`the events of ${journal} are in groups already: it takes the journal of a server without --independent-by`);
  const lines = [...journalLines(journal, 0), ...validLines(readFileSync(journal))].map(String).filter((l) => l.trim() !== "" && !l.startsWith("."));

  const keys = lines.map((l) => keyOf(l, by));
  const every = [...Array(n).keys()];
  // each line's groups; all, given to more than one, aren't compared
  const groups = keys.map((k, i) => groupsOf(k, related === null ? null : keyOf(lines[i], [{ field: related, others: new Map() }])?.value ?? null, n, spread) ?? every);
  const runs = every.map((k) => run(["--changes=live", `--keys=${k + 1}/${n}`, ...options], lines.filter((_, i) => groups[i].includes(k))));
  const whole = run(["--changes=live", ...options], lines);
  const next = async (r) => {
    const got = await r.next();
    if (got !== null) return got;
    const said = await r.said();
    [whole, ...runs].forEach((x) => x.kill());
    throw new Error(`the program ended before the journal did:\n${said.trimEnd()}`);
  };
  for (const r of [whole, ...runs]) await next(r); // (what it starts with)

  const everywhere = new Map(); // what has events without a key -> how many
  const lone = new Map(); // the variables with another value in each group -> at how many events
  const found = new Map(); // what differs -> {count, of, first, pairs (a group's, by the whole's, by group), renamed}
  const note = (what) => {
    if (!found.has(what)) found.set(what, { count: 0, of: 0, first: "", pairs: new Map(), renamed: true });
    return found.get(what);
  };
  const differs = (what, i, a, b) => {
    const f = note(what);
    f.count++;
    f.first ||= `event ${i + 1}: ${short(a)} whole, ${short(b)} split`;
    return f;
  };
  const compare = (what, i, a, b) => {
    const fa = fields(a);
    const fb = fields(b);
    if (fa && fb) {
      for (const name of new Set([...fa.keys(), ...fb.keys()])) compare(`${what}.${name}`, i, fa.get(name) ?? "None", fb.get(name) ?? "None");
      return;
    }
    const f = note(what);
    f.of++;
    // (a number that each group gives itself: one of its for one of the whole's)
    const k = groups[i][0];
    const [there, back] = f.pairs.get(k) ?? f.pairs.set(k, [new Map(), new Map()]).get(k);
    if ((there.get(a) ?? b) !== b || (back.get(b) ?? a) !== a) f.renamed = false;
    there.set(a, b);
    back.set(b, a);
    if (a !== b) differs(what, i, a, b);
  };
  let compared = 0;
  for (const [i, line] of lines.entries()) {
    const all = keys[i] === null;
    const got = await Promise.all([whole, ...groups[i].map((k) => runs[k])].map(next));
    if (all) {
      const name = line.slice(0, line.indexOf(":")).trim();
      everywhere.set(name, (everywhere.get(name) ?? 0) + 1);
      continue;
    }
    compared++;
    const [a, b] = got.map(changes);
    for (const key of new Set([...a.keys(), ...b.keys()])) {
      const va = a.get(key) ?? [];
      const vb = b.get(key) ?? [];
      const [name, op] = key.split(" ");
      if (op === "=" && !(va[0] && vb[0] && fields(va[0]) && fields(vb[0]))) {
        if (va[0] !== vb[0]) lone.set(name, (lone.get(name) ?? 0) + 1);
        continue;
      }
      if (va.length !== vb.length) {
        const at = va.findIndex((v, k) => v !== vb[k]);
        const what = key === "" ? "what is printed" : op === "+" ? `the rows of ${name}` : op === "-" ? `the rows that ${name} loses` : key;
        differs(what, i, va[Math.max(at, 0)], vb[Math.max(at, 0)]).renamed = false;
        continue;
      }
      for (const [k, v] of va.entries()) compare(key === "" ? "what is printed" : name, i, v, vb[k]);
    }
  }

  const used = new Set(groups.filter((_, i) => keys[i] !== null).map((g) => g[0])).size;
  const print = (text) => process.stdout.write(`${text}\n`);
  print(`${compared} events with ${new Set(keys.filter((k) => k !== null).map((k) => `${k.which} ${k.value}`)).size} values of ${field}, in ${used} of ${n} groups, whole and split:`);
  for (const [name, count] of everywhere) print(`- ${name}: ${count} without ${field}, given to ${spread === null ? "every group" : `the groups of its ${related}`}, and not compared`);
  // An id is the group's own number for the whole's, and so is what is made of
  // one (`"%s-%d" % (report.symbol, report.id)`). What else differs is wrong,
  // though it may look as one: a running total does.
  const ids = new Set();
  const numbered = (f) => [...f.pairs].flatMap(([k, [there]]) => [...there].filter(([a, b]) => a !== b).map(([a, b]) => [k, a, b]));
  for (const [what, f] of found) if (what.endsWith(".id") && f.renamed) for (const p of numbered(f)) ids.add(p.join(" "));
  for (const f of found.values()) {
    f.renamed &&= numbered(f).every(([k, a, b]) => {
      const [x, y] = [a, b].map((v) => v.split(/([0-9]+)/));
      return x.length === y.length && x.every((v, i) => v === y[i] || ids.has(`${k} ${v} ${y[i]}`));
    });
  }
  const list = (title, some) => {
    if (some.length > 0) print(`${title}\n${some.map(([what, f]) => `- ${what}: ${f.count} of ${Math.max(f.of, f.count)}; the first, ${f.first}`).join("\n")}`);
  };
  const seen = [...found].filter(([, f]) => f.count > 0);
  const wrong = seen.filter(([, f]) => !f.renamed);
  list("DIFFERENT:", wrong);
  list("Ids, and what is made of them, which only are other numbers:", seen.filter(([, f]) => f.renamed));
  if (lone.size > 0) print(`With a value of its own in each group, so that no page can show it: ${[...lone.keys()].join(", ")}`);
  print(wrong.length > 0 ? "The program doesn't do the same when it is split." : "The rest is the same.");
  return wrong.length > 0 ? 1 : 0;
}

main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (e) => {
    process.stderr.write(`raisinserve: --independent-by=check: ${e.message}\n`);
    process.exitCode = 2;
  },
);
