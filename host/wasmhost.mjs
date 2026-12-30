// wasmhost.mjs — runs compiled Starlark modules: host imports, argv,
// files, and starlark-go-style tracebacks. For browsers, and
// tests (bin/raisin has its own: host/zig/host.zig).
//
// Host imports provided under "host" (see lib/runtime.ray):
//   write(fd, ptr, len)        fd 1/2: stdout/stderr; fd 3: file being written;
//                              fd 4: the host's channel (a reactive program's
//                              changes and answers to commands: opts.host)
//   exit(code)                 stop with an exit status
//   fail(ptr, len, plain)      a Starlark error: report a traceback and the
//                              message (like starlark-go), exit status 1;
//                              plain: no "Error in <builtin>" prefix
//   file_size(ptr, len)        load the named file; returns size or -1
//   file_chunk(off, ptr, n)    copy n loaded bytes from off into memory
//   out_begin(ptr, len)        start writing the named file (via fd 3)
//   out_end()                  finish it: -1, or, if it can't be written, the
//                              length of why, fetched with file_chunk
//   arg_count() arg_len(i) arg_copy(i, ptr)
//   float_fmt(x, conv)         format a float (Go strconv style) at memory 0
//   float_parse(ptr, len)      parse a float; f64 at memory 0; 0/1/2 status
//   float_mod(x, y)            fmod
//   time_query(ptr, len)       the time module's questions (timeQuery below):
//                              the answer at memory 0; its length, or -1
//   print_i32 / print_i64      (milestone 1 demo)
// and, for programs with reactive variables (compiler/ext/reactive.ray):
//   read_line(before)          next line of standard input (opts.readLine;
//                              without one, there is none): its length,
//                              fetched with file_chunk; -1 if there is none
//                              (before 0: at the end of the program's top
//                              level; else at a sync point before source
//                              line `before`, see compiler/ext/reactive.ray)
//   keep(f)                    1 if the host will call f(), via the
//                              reactive_call0 export, whenever it has lines
//                              for read_line (opts.keep); else 0, and the
//                              program asks for lines until there are none
//   told(v)                    v's number in opts.told, or -1 without it
//   value(i), value_text(v)    of opts.values: a value, and its text
//   caught(ptr, len, plain, report) / caught_file() / caught_col()
//                              an error the program catches (contagious
//                              None): its line, file and column; if
//                              report, its traceback is kept, to be
//                              printed if the program rejects the None
//                              it became (report_error)
//   report_error(ptr, len)     print the kept traceback of the error whose
//                              key ("file:line:col: message") is at ptr:
//                              1, or 0 if none is kept; len -1: forget them
//   txn(op)                    effects (files written) during a
//                              transaction: 0 begins one (writes are held),
//                              1 commits it (they are done), 2 aborts it
//                              (they are dropped); -1, or, if a commit can't
//                              write them, the length of why and their paths,
//                              separated by NULs, fetched with file_chunk
//   try_call(f)                call f() via the reactive_call0 export; on a
//                              Starlark error print its traceback (only the
//                              frames inside f) and return 1
// and, for programs compiled with --test (tests/upstream/):
//   catch(f)                   call f() via the test_call0 export; -1, or
//                              the length of its error message (at 0);
//                              with opts.entry, f is kept, not called
//                              (serve.ray in a browser: serve_web.mjs)
//   test_error(ptr, len)       report a test failure (see testErrorLine)
//   matches(plen, slen)        regexp at 0 matches the string after it
//   floateq(x, y)              equal within 1 ULP
// It runs in browsers too (web/): no Node-only API is used, except node:fs
// as the default for file access, when there is one.
const nodeFs = globalThis.process?.getBuiltinModule?.("node:fs") ?? null;
const noFs = () => {
  throw new Error("no file system");
};
const textEncoder = new TextEncoder();
const encode = (s) => textEncoder.encode(s);

// ---- Time zones (the time module's time_query import; lib/time.ray)
//
// A zone is what Go's time.LoadLocation reads: a TZif file of the system's
// time zone database, when there is a file system with one (so names,
// offsets and abbreviations are Go's); else Intl says the offsets, and the
// abbreviations are the best it has ("EST", but "+01" where Go says "CET").

const ZONE_DIRS = ["/usr/share/zoneinfo/", "/usr/share/lib/zoneinfo/", "/usr/lib/locale/TZ/", "/etc/zoneinfo/"];
const zoneCache = new Map();

// A TZif file (RFC 8536) as {tx: [{when, index}], zone: [{name, offset, isDST}], extend}.
function parseTzif(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length < 44 || String.fromCharCode(...b.subarray(0, 4)) !== "TZif") return null;
  const counts = (at) => [0, 1, 2, 3, 4, 5].map((i) => dv.getUint32(at + 20 + 4 * i));
  let at = 0, wide = false;
  let [nUT, nStd, nLeap, nTime, nType, nChar] = counts(0);
  if (b[4] >= 0x32) {
    // version 2+: skip the 32-bit data; the same again with 64-bit times
    at = 44 + nTime * 5 + nType * 6 + nChar + nLeap * 8 + nStd + nUT;
    [nUT, nStd, nLeap, nTime, nType, nChar] = counts(at);
    wide = true;
  }
  at += 44;
  const size = wide ? 8 : 4;
  const tx = [];
  for (let i = 0; i < nTime; i++) {
    const when = wide ? Number(dv.getBigInt64(at + i * size)) : dv.getInt32(at + i * size);
    tx.push({ when, index: b[at + nTime * size + i] });
  }
  at += nTime * (size + 1);
  const chars = at + nType * 6;
  const zone = [];
  for (let i = 0; i < nType; i++) {
    let end = chars + b[at + i * 6 + 5];
    const start = end;
    while (end < chars + nChar && b[end] !== 0) end++;
    zone.push({ name: String.fromCharCode(...b.subarray(start, end)), offset: dv.getInt32(at + i * 6), isDST: b[at + i * 6 + 4] !== 0 });
  }
  at = chars + nChar + nLeap * (size + 4) + nStd + nUT;
  let extend = "";
  if (wide && b[at] === 10) {
    const end = b.indexOf(10, at + 1);
    if (end > at) extend = String.fromCharCode(...b.subarray(at + 1, end));
  }
  return zone.length ? { tx, zone, extend } : null;
}

const isLeap = (y) => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
const DAYS_BEFORE = [0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334, 365];

// The zone a POSIX TZ string (a TZif file's footer) gives at sec, as Go's
// tzset: {name, offset}, or null if the string isn't understood.
function posixZone(s, sec) {
  let at = 0;
  const name = () => {
    let m;
    if (s[at] === "<") m = /^<([^>]*)>/.exec(s.slice(at));
    else m = /^([^0-9,+\-]{3,})/.exec(s.slice(at));
    if (!m) return null;
    at += m[0].length;
    return m[1];
  };
  const offset = () => {
    const m = /^([+-]?)(\d+)(?::(\d+))?(?::(\d+))?/.exec(s.slice(at));
    if (!m || Number(m[2]) > 24 * 7 || Number(m[3] ?? 0) > 59 || Number(m[4] ?? 0) > 59) return null;
    at += m[0].length;
    const v = Number(m[2]) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0);
    return m[1] === "-" ? -v : v;
  };
  const rule = () => {
    let r, m;
    if ((m = /^J(\d+)/.exec(s.slice(at)))) r = { kind: "J", day: Number(m[1]) };
    else if ((m = /^M(\d+)\.(\d+)\.(\d+)/.exec(s.slice(at)))) r = { kind: "M", mon: Number(m[1]), week: Number(m[2]), day: Number(m[3]) };
    else if ((m = /^(\d+)/.exec(s.slice(at)))) r = { kind: "D", day: Number(m[1]) };
    else return null;
    at += m[0].length;
    r.time = 2 * 3600;
    if (s[at] === "/") {
      at++;
      r.time = offset();
      if (r.time === null) return null;
    }
    return r;
  };
  const stdName = name();
  if (stdName === null) return null;
  let stdOffset = offset();
  if (stdOffset === null) return null;
  stdOffset = -stdOffset;
  if (at === s.length || s[at] === ",") return { name: stdName, offset: stdOffset };
  const dstName = name();
  if (dstName === null) return null;
  let dstOffset = stdOffset + 3600;
  if (at < s.length && s[at] !== ",") {
    dstOffset = offset();
    if (dstOffset === null) return null;
    dstOffset = -dstOffset;
  }
  if (at === s.length) {
    s = ",M3.2.0,M11.1.0"; // the default rules (tzcode)
    at = 0;
  }
  if (s[at] !== "," && s[at] !== ";") return null;
  at++;
  const startRule = rule();
  if (!startRule || s[at] !== ",") return null;
  at++;
  const endRule = rule();
  if (!endRule || at < s.length) return null;
  const date = new Date(sec * 1000);
  const year = date.getUTCFullYear();
  const ysec = sec - Date.UTC(year, 0, 1) / 1000; // (years 0..99: not after a zone's last transition)
  const ruleTime = (r, off) => {
    let d;
    if (r.kind === "J") d = r.day - 1 + (isLeap(year) && r.day >= 60 ? 1 : 0);
    else if (r.kind === "D") d = r.day;
    else {
      const dow = new Date(Date.UTC(year, r.mon - 1, 1)).getUTCDay();
      d = r.day - dow;
      if (d < 0) d += 7;
      const daysIn = DAYS_BEFORE[r.mon] - DAYS_BEFORE[r.mon - 1] + (r.mon === 2 && isLeap(year) ? 1 : 0);
      for (let i = 1; i < r.week; i++) {
        if (d + 7 >= daysIn) break;
        d += 7;
      }
      d += DAYS_BEFORE[r.mon - 1] + (isLeap(year) && r.mon > 2 ? 1 : 0);
    }
    return d * 86400 + r.time - off;
  };
  let startSec = ruleTime(startRule, stdOffset);
  let endSec = ruleTime(endRule, dstOffset);
  let std = { name: stdName, offset: stdOffset }, dst = { name: dstName, offset: dstOffset };
  if (endSec < startSec) {
    // the southern hemisphere: summer time spans the new year
    [startSec, endSec] = [endSec, startSec];
    [std, dst] = [dst, std];
  }
  return ysec < startSec || ysec >= endSec ? std : dst;
}

// Go's Location.lookup on a parsed file.
function tzifLookup(z, sec) {
  const { tx, zone } = z;
  if (tx.length === 0 || sec < tx[0].when) {
    // (Go's lookupFirstZone)
    let first = 0;
    if (tx.some((t) => t.index === 0)) {
      first = -1;
      if (tx.length > 0 && zone[tx[0].index].isDST) {
        for (let zi = tx[0].index - 1; zi >= 0 && first < 0; zi--) if (!zone[zi].isDST) first = zi;
      }
      if (first < 0) first = zone.findIndex((x) => !x.isDST);
      if (first < 0) first = 0;
    }
    return zone[first];
  }
  let lo = 0, hi = tx.length;
  while (hi - lo > 1) {
    const mid = lo + ((hi - lo) >> 1);
    if (sec < tx[mid].when) hi = mid;
    else lo = mid;
  }
  if (lo === tx.length - 1 && z.extend !== "") {
    const e = posixZone(z.extend, sec);
    if (e) return e;
  }
  return zone[tx[lo].index];
}

// A zone from Intl: offsets from the engine's data; abbreviations as good
// as it has them.
function intlZone(name) {
  let parts, short;
  try {
    const o = { timeZone: name, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" };
    parts = new Intl.DateTimeFormat("en-US", o);
    short = new Intl.DateTimeFormat("en-US", { timeZone: name, timeZoneName: "short" });
  } catch {
    return null;
  }
  const lookup = (sec) => {
    const ms = Math.max(-8.64e15, Math.min(8.64e15, Math.floor(sec) * 1000));
    const f = {};
    for (const p of parts.formatToParts(ms)) f[p.type] = Number(p.value);
    const local = new Date(0);
    local.setUTCFullYear(f.year, f.month - 1, f.day);
    local.setUTCHours(f.hour, f.minute, f.second, 0);
    const offset = Math.round((local.getTime() - ms) / 1000);
    let abbr = short.formatToParts(ms).find((p) => p.type === "timeZoneName")?.value ?? "";
    const m = /^(?:GMT|UTC)([+-])(\d+)(?::(\d+))?$/.exec(abbr);
    if (m) abbr = m[1] + m[2].padStart(2, "0") + (m[3] ?? ""); // as Go's zones without a name: "+03"
    return { name: abbr, offset };
  };
  return {
    lookup,
    names(sec) {
      // (no list of a zone's abbreviations: those of that year's winter and summer)
      const year = new Date(Math.max(-8.64e15, Math.min(8.64e15, sec * 1000))).getUTCFullYear();
      return [lookup(Date.UTC(year, 0, 1) / 1000), lookup(Date.UTC(year, 6, 1) / 1000)];
    },
  };
}

// The zone called name ("Local": the system's), or null if there is none:
// {lookup(sec) -> {name, offset}, names(sec) -> [{name, offset}]}.
function loadZone(name) {
  if (zoneCache.has(name)) return zoneCache.get(name);
  const env = globalThis.process?.env ?? {};
  let files = [], intl = name;
  if (name === "Local") {
    // as Go: $TZ names it ("": UTC); unset, /etc/localtime
    const tz = env.TZ;
    if (tz === undefined) files = ["/etc/localtime"];
    else if (tz !== "" && tz !== ":") {
      const n = tz.replace(/^:/, "");
      files = n.startsWith("/") ? [n] : ZONE_DIRS.map((d) => d + n);
    }
    intl = tz === undefined ? Intl.DateTimeFormat().resolvedOptions().timeZone : tz.replace(/^:/, "") || "UTC";
  } else {
    files = [...(env.ZONEINFO ? [env.ZONEINFO.replace(/\/?$/, "/")] : []), ...ZONE_DIRS].map((d) => d + name);
  }
  let zone = null;
  if (nodeFs) {
    for (const f of files) {
      let z = null;
      try {
        z = parseTzif(nodeFs.readFileSync(f));
      } catch {
        continue;
      }
      if (z) {
        zone = { lookup: (sec) => tzifLookup(z, sec), names: () => z.zone };
        break;
      }
    }
  }
  if (!zone) {
    // not in a time zone database in files (there is none, or it lacks
    // the name, as some lack the old ones, "US/Eastern"): the engine's
    zone = intlZone(intl) ?? (name === "Local" ? intlZone("UTC") : null);
  }
  zoneCache.set(name, zone);
  return zone;
}

// The answer to a question of lib/time.ray's (_time_host), or null:
//   "now"                 "<seconds> <nanoseconds>" since 1970-01-01 UTC
//   "zone <name> <sec>"   "<offset> <abbreviation>" of the zone at that
//                         instant; null if there is no such zone
//   "names <name> <sec>"  "<abbreviation>:<offset> ..." of the zone's zones
function timeQuery(q) {
  if (q === "now") {
    const ms = globalThis.performance ? performance.timeOrigin + performance.now() : Date.now();
    const sec = Math.floor(ms / 1000);
    return `${sec} ${Math.floor((ms - sec * 1000) * 1e6)}`;
  }
  const m = /^(zone|names) (.*) (-?\d+)$/s.exec(q);
  const zone = m && loadZone(m[2]);
  if (!zone) return null;
  const sec = Number(m[3]);
  if (m[1] === "names") return zone.names(sec).map((z) => `${z.name}:${z.offset}`).join(" ");
  const z = zone.lookup(sec);
  return `${z.offset} ${z.name}`;
}
const concatBytes = (chunks) => {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
};

// ---- Floats (the runtime's float_fmt / float_parse imports)

// x formatted like Go's strconv.FormatFloat(x, conv, prec, 64) as
// starlark-go uses it: conv 'g'/'G' with the shortest round-trip digits
// (JavaScript's are the same), 'e'/'E'/'f' with 6 digits; str() adds ".0"
// to 'g' results that would otherwise look like ints.
// The exact value of finite a >= 0 as [m, e]: a = m * 2**e (BigInt m).
function exactParts(a) {
  const dv = new DataView(new ArrayBuffer(8));
  dv.setFloat64(0, a);
  const bits = dv.getBigUint64(0);
  const be = Number((bits >> 52n) & 0x7ffn);
  const frac = bits & ((1n << 52n) - 1n);
  return be === 0 ? [frac, -1074] : [frac | (1n << 52n), be - 1075];
}

// round(a * 10**p) to the nearest integer, ties to even (Go's rounding of
// the exact decimal value), as a BigInt.
function scaledDigits(a, p) {
  const [m, e] = exactParts(a);
  let num = m, den = 1n;
  if (e >= 0) num <<= BigInt(e); else den <<= BigInt(-e);
  if (p >= 0) num *= 10n ** BigInt(p); else den *= 10n ** BigInt(-p);
  const q = num / den, r2 = (num % den) * 2n;
  return r2 > den || (r2 === den && (q & 1n) === 1n) ? q + 1n : q;
}

// sign of a - 10**d, exactly
function cmpPow10(a, d) {
  const [m, e] = exactParts(a);
  let l = m, r = 1n;
  if (e >= 0) l <<= BigInt(e); else r <<= BigInt(-e);
  if (d >= 0) r *= 10n ** BigInt(d); else l *= 10n ** BigInt(-d);
  return l < r ? -1 : l > r ? 1 : 0;
}

// Go's strconv.FormatFloat(x, 'g', -1, 64 or 32) as the protobuf text
// format writes floats: shortest digits (of x as a float32 for 'u'), no
// ".0", and nan / inf / -inf.
function formatShortest(x, conv) {
  if (Number.isNaN(x)) return "nan";
  if (x === Infinity) return "inf";
  if (x === -Infinity) return "-inf";
  const neg = x < 0 || Object.is(x, -0) ? "-" : "";
  const a = Math.abs(x);
  let m, e;
  if (conv === "u" && a !== 0) {
    // the fewest digits that read back as the same float32
    for (let p = 1; p <= 9; p++) {
      [m, e] = a.toExponential(p - 1).split("e");
      if (Math.fround(Number(a.toExponential(p - 1))) === a) break;
    }
  } else {
    [m, e] = a.toExponential().split("e");
  }
  const digits = m.replace(".", "");
  const exp = a === 0 ? 0 : Number(e);
  const expo = (k) => (k < 0 ? "-" : "+") + String(Math.abs(k)).padStart(2, "0");
  let s;
  if (exp < -4 || exp >= 6) {  // Go: %e when exp < -4 || exp >= 6 (shortest)
    s = digits[0] + (digits.length > 1 ? "." + digits.slice(1) : "") + "e" + expo(exp);
  } else if (exp < 0) {
    s = "0." + "0".repeat(-exp - 1) + digits;
  } else if (digits.length > exp + 1) {
    s = digits.slice(0, exp + 1) + "." + digits.slice(exp + 1);
  } else {
    s = digits + "0".repeat(exp + 1 - digits.length);
  }
  return neg + s;
}

const formatted = new Map(); // conv:x -> formatFloat's bytes (float_fmt)

export function formatFloat(x, conv) {
  if (conv === "t" || conv === "u") return formatShortest(x, conv);
  if (Number.isNaN(x)) return "nan";
  if (x === Infinity) return "+inf";
  if (x === -Infinity) return "-inf";
  const neg = x < 0 || Object.is(x, -0) ? "-" : "";
  const a = Math.abs(x);
  const expo = (e) => (e < 0 ? "-" : "+") + String(Math.abs(e)).padStart(2, "0");
  const upper = conv === "G" || conv === "E";
  let s;
  if (conv === "f") {
    const n = scaledDigits(a, 6).toString().padStart(7, "0");
    s = n.slice(0, -6) + "." + n.slice(-6);
  } else if (conv === "e" || conv === "E") {
    let d = a === 0 ? 0 : Math.floor(Math.log10(a));
    // fix the estimate exactly: 10**d <= a < 10**(d+1)
    if (a !== 0) {
      while (cmpPow10(a, d) < 0) d--;
      while (cmpPow10(a, d + 1) >= 0) d++;
    }
    let n = scaledDigits(a, 6 - d);
    if (n === 10n ** 7n) { n = 10n ** 6n; d++; }
    const t = n.toString().padStart(7, "0");
    s = t[0] + "." + t.slice(1) + "e" + expo(d);
  } else {
    // shortest digits d1 d2 ... dn and decimal exponent: x = d1.d2...dn * 10**exp
    let [m, e] = a.toExponential().split("e");
    const digits = m.replace(".", "");
    const exp = a === 0 ? 0 : Number(e);
    if (exp < -4 || exp >= 6) {  // Go: %e when exp < -4 || exp >= 6 (shortest)
      s = digits[0] + (digits.length > 1 ? "." + digits.slice(1) : "") + "e" + expo(exp);
    } else if (exp < 0) {
      s = "0." + "0".repeat(-exp - 1) + digits;
    } else if (digits.length > exp + 1) {
      s = digits.slice(0, exp + 1) + "." + digits.slice(exp + 1);
    } else {
      s = digits + "0".repeat(exp + 1 - digits.length);
    }
    if (!s.includes(".") && !s.includes("e")) s += ".0";
  }
  return neg + (upper ? s.toUpperCase() : s);
}

// float(s) / float literals: [status, value]; status 0 ok, 1 invalid
// syntax, 2 out of range (as Go's strconv.ParseFloat).
export function parseFloat_(s) {
  const t = s.replace(/^([+-]?)(?:inf|infinity)$/i, "$1Infinity").replace(/^[+-]?nan$/i, "NaN");
  if (t === "NaN") return [0, NaN];
  if (!/^[+-]?(Infinity|(\d(_?\d)*\.?(\d(_?\d)*)?|\.\d(_?\d)*)([eE][+-]?\d+)?)$/.test(t)) return [1, 0];
  const v = Number(t.replace(/_/g, ""));
  if (!Number.isFinite(v) && !/Infinity/.test(t)) return [2, 0];
  return [0, v];
}

class Exit extends Error {
  constructor(code) {
    super(`exit ${code}`);
    this.code = code;
  }
}

class StarlarkError extends Error {}

// ---- Tracebacks
//
// The compiler emits these custom sections:
//   raisin.marks  (function index, module offset, tag) for every call that
//                   may fail, placed right before the call instruction
//   raisin.pos    per tag: file, line, column, builtin + 1, and for
//                   method calls the "." line/column (LEB128)
//   raisin.debug  JSON: files, builtins, funcs (which Wasm functions are
//                   Starlark frames, and their names)
// V8 reports each Wasm frame as wasm-function[index]:0xOFFSET, where OFFSET
// is the call instruction being executed in that frame; the marker at that
// offset gives the Starlark position.
Error.stackTraceLimit = 200000; // starlark-go tracebacks can be 100,000 frames deep

const debugCache = new WeakMap();
const baseOf = new WeakMap(); // module -> the base that it was run with (opts.base)

// With the base's functions, all hidden or the runtime's, as `base`.
function readDebugInfo(mod) {
  const debug = readOwnDebugInfo(mod);
  if (debug && baseOf.has(mod)) debug.base = readOwnDebugInfo(baseOf.get(mod))?.funcs;
  return debug;
}

function readOwnDebugInfo(mod) {
  if (debugCache.has(mod)) return debugCache.get(mod);
  const dbg = WebAssembly.Module.customSections(mod, "raisin.debug");
  const mk = WebAssembly.Module.customSections(mod, "raisin.marks");
  let result = null;
  if (dbg.length > 0) {
    const info = JSON.parse(new TextDecoder().decode(dbg[0]));
    const funcs = new Map(info.funcs.map(([idx, kind, name, entry]) => [idx, { kind, name, entry }]));
    const reader = (buf) => {
      const b = new Uint8Array(buf);
      let p = 0;
      return () => {
        let r = 0, shift = 0, x;
        do { x = b[p++]; r += (x & 0x7f) * 2 ** shift; shift += 7; } while (x & 0x80);
        return r;
      };
    };
    const marks = new Map(); // function index -> [[offset, tag], ...] ascending
    if (mk.length) {
      const leb = reader(mk[0]);
      for (let groups = leb(); groups > 0; groups--) {
        const f = leb(), ms = [];
        for (let n = leb(), off = 0; n > 0; n--) {
          off += leb();
          ms.push([off, leb()]);
        }
        marks.set(f, ms);
      }
    }
    const pos = []; // per tag: [file, line, col, builtin or -1, dotLine, dotCol]
    const ps = WebAssembly.Module.customSections(mod, "raisin.pos");
    if (ps.length) {
      const leb = reader(ps[0]);
      for (let n = leb(); n > 0; n--) pos.push([leb(), leb(), leb(), leb() - 1, leb(), leb()]);
    }
    info.pos = pos;
    result = { info, funcs, marks };
  }
  debugCache.set(mod, result);
  return result;
}

function markAt(dbg, f, off) {
  const ms = dbg.marks.get(f);
  if (!ms) return -1;
  let lo = 0, hi = ms.length - 1, best = -1;
  while (lo <= hi) { // last marker at or before off
    const mid = (lo + hi) >> 1;
    if (ms[mid][0] <= off) { best = ms[mid][1]; lo = mid + 1; } else hi = mid - 1;
  }
  return best;
}

// Starlark frames, outermost first: [{where, name, builtin}]. builtin: the
// builtin the frame was calling when the error happened, if any: named by
// the call's marker (a direct call), or else by the outermost hidden frame
// called from it (a builtin called as a value).
// A hidden frame named "%dyn" (rt_obj_calldyn: a library object being
// called) takes its name from callnames, innermost first.
function starlarkFrames(dbg, stack, plain, callnames = []) {
  const frames = [];
  let dyn = 0;
  let hidden = null; // outermost hidden frame since the last Starlark frame
  for (const line of stack.split("\n")) { // innermost first
    const m = /wasm-function\[(\d+)\]:0x([0-9a-f]+)/.exec(line);
    if (!m) continue;
    const f = Number(m[1]), off = parseInt(m[2], 16);
    // (V8's URL of a module: wasm://wasm/NAME-HASH, a base's name being raisin.base)
    const fn = (dbg.base && line.includes("wasm/raisin.base") ? dbg.base : dbg.funcs).get(f);
    if (!fn) continue;
    if (fn.kind === "hidden") { // prelude code and wrappers act like builtins
      // (private prelude functions, "_..." , only called by generated code
      // such as compiler/ext/reactive.ray's, are not named as builtins)
      const name = fn.name === "%dyn" ? callnames[dyn++] ?? "?" : fn.name;
      if (!name.startsWith("_")) hidden = name;
      continue;
    }
    let tag;
    if (fn.kind === "dyn") {
      // argument binding failed before the body started: report the
      // callee's frame at its entry; otherwise its body frame is shown
      if (frames.length > 0) continue;
      tag = fn.entry;
    } else {
      tag = markAt(dbg, f, off);
    }
    if (tag < 0) continue;
    let [file, ln, col, bi, dl, dc] = dbg.info.pos[tag];
    // attribute errors of a method call point at its "."
    if (plain && frames.length === 0 && dl > 0) [ln, col] = [dl, dc];
    frames.push({
      where: `${dbg.info.files[file]}:${ln}:${col}`,
      name: fn.name,
      builtin: bi >= 0 && !dbg.info.builtins[bi].startsWith("_") ? dbg.info.builtins[bi] : hidden,
    });
    hidden = null;
  }
  return frames.reverse();
}

/** Called by a host function (opts.stdout, say): the program's calls that led to it, as "file:line:col", outermost first. */
export function callers(mod) {
  const debug = readDebugInfo(mod);
  return debug ? starlarkFrames(debug, new Error().stack, false).map((f) => f.where) : [];
}

// A test_error() report: one line, "@@test_error " + JSON {msg, frames},
// frames being the Starlark call stack ("file:line:col"), outermost first.
// tests/upstream/oracle/main.go prints the same.
function testErrorLine(mod, message, stack) {
  const debug = readDebugInfo(mod);
  const frames = debug ? starlarkFrames(debug, stack, false).map((f) => f.where) : [];
  return "@@test_error " + JSON.stringify({ msg: message, frames }) + "\n";
}

// Go's regexp syntax, as far as JavaScript's RegExp shares it.
function goRegExp(pattern) {
  const p = pattern.replace(/\\p([A-Z])/g, "\\p{$1}").replace(/\\P([A-Z])/g, "\\P{$1}");
  try {
    return new RegExp(p, "u");
  } catch {
    return new RegExp(p);
  }
}

// Go's floating-point equality within 1 ULP (starlarktest's floateq).
function floatEq(x, y) {
  if (x === y) return true;
  if (Number.isNaN(x)) return Number.isNaN(y);
  if (Number.isNaN(y)) return false;
  const dv = new DataView(new ArrayBuffer(16));
  dv.setFloat64(0, x);
  dv.setFloat64(8, y);
  const a = dv.getBigUint64(0), b = dv.getBigUint64(8);
  return a === b + 1n || b === a + 1n;
}

function formatError(mod, message, stack, plain = false, callnames = []) {
  const debug = readDebugInfo(mod);
  const frames = debug ? starlarkFrames(debug, stack, plain, callnames) : [];
  let out = "";
  if (frames.length) {
    out += "Traceback (most recent call last):\n";
    frames.forEach((fr, i) => {
      out += `  ${fr.where}: in ${fr.name}\n`;
      // a builtin that called back into Starlark (sorted(key=f), min(key=f),
      // ...) shows as its own frame, as in starlark-go
      if (fr.builtin && i < frames.length - 1) out += `  <builtin>: in ${fr.builtin}\n`;
    });
  }
  const inner = frames[frames.length - 1];
  out += inner && inner.builtin && !plain ? `Error in ${inner.builtin}: ${message}\n` : `Error: ${message}\n`;
  return out;
}

// ---- Files

// Why path can't be written, for the program: Node's message, without the
// call and its path (which may be a temporary file's).
const cannotWrite = (path, e) => `cannot write ${path}: ${String(e?.message ?? e).replace(/, \w+( '.*')?$/s, "")}`;

// Write files ([path, bytes], in order), all of them or, if one can't be
// written, none: null, or why not. Each is first written beside its target,
// under a temporary name, which finds nearly everything that can go wrong
// (no such directory, no permission, a full disk) while nothing has
// changed; then each is renamed to its target. If a rename fails even so,
// those done are undone. What this can't do: a crash between two renames
// leaves the first files new and the others old (each file is whole), and
// so another process may see them; and a pipe or a device is written as it
// is, last, and can't be undone.
// A file to be added to or cut, rather than written: the path that the
// program gives write_file for it is "\0a\0" + path (data is added at its
// end) or "\0c" + size + "\0" + path (it is cut back to size bytes):
// files that the program writes a line at a time (compiler/ext/reactive.ray,
// _r_write_files). {path, op: "a" or "c", size}, or null for a plain one.
export function fileEdit(p) {
  if (!p.startsWith("\0")) return null;
  const j = p.indexOf("\0", 1);
  const op = p.slice(1, j);
  return { path: p.slice(j + 1), op: op[0], size: op[0] === "c" ? Number(op.slice(1)) : 0 };
}
const plainPath = (p) => fileEdit(p)?.path ?? p;

export function writeFiles(files) {
  const fs = nodeFs;
  const { basename, dirname, join } = globalThis.process.getBuiltinModule("node:path");
  const tag = `.raisin-${process.pid}-${Math.random().toString(36).slice(2)}-`;
  const temps = []; // to remove at the end
  const tempFor = (target) => {
    temps.push(join(dirname(target), `${tag}${temps.length}.tmp`));
    return temps[temps.length - 1];
  };
  const stat = (path) => fs.statSync(path, { throwIfNoEntry: false });
  const steps = new Map(); // target -> {path, data, st, inPlace}: the last write of a file is the one that counts
  const streams = []; // {path, data}
  const edits = []; // {path, op, size, data}: added to, or cut back (fileEdit), in order
  const done = [];
  let path;
  try {
    for (const [p, data] of files) {
      const edit = fileEdit(p);
      if (edit) {
        path = edit.path;
        const st = stat(edit.path);
        if (st?.isDirectory()) throw new Error("EISDIR: illegal operation on a directory");
        edits.push({ ...edit, data });
        continue;
      }
      path = p;
      const st = stat(p);
      if (st?.isDirectory()) throw new Error("EISDIR: illegal operation on a directory");
      if (st ? !st.isFile() : fs.lstatSync(p, { throwIfNoEntry: false })) {
        streams.push({ path: p, data }); // (a pipe, a device, a link to nothing yet)
        continue;
      }
      if (st) fs.accessSync(p, fs.constants.W_OK); // (a rename would replace a read-only file)
      const target = st ? fs.realpathSync(p) : join(fs.realpathSync(dirname(p)), basename(p));
      steps.delete(target);
      steps.set(target, { path: p, target, data, st });
    }
    const backups = steps.size + streams.length > 1; // (one rename needs no undoing)
    for (const s of steps.values()) {
      path = s.path;
      // (written in place, where a new file would lose something: its other
      // names, its owner)
      s.inPlace = s.st && (s.st.nlink > 1 || (process.getuid && s.st.uid !== process.getuid()));
      if (!s.inPlace) {
        const temp = tempFor(s.target);
        try {
          fs.writeFileSync(temp, s.data, { flag: "wx" });
          if (s.st) fs.chmodSync(temp, s.st.mode & 0o7777);
          s.temp = temp;
        } catch (e) {
          // (a file that may be written, in a directory that may not)
          if (!s.st || !["EACCES", "EPERM"].includes(e.code)) throw e;
          s.inPlace = true;
        }
      }
      if (s.inPlace) {
        try {
          s.old = fs.readFileSync(s.target);
        } catch {} // (may be written, not read: can't be undone)
      } else if (s.st && backups) {
        const backup = tempFor(s.target);
        try {
          fs.linkSync(s.target, backup);
        } catch {
          fs.copyFileSync(s.target, backup); // (a file system without links)
        }
        s.backup = backup;
      }
    }
    // what is added to files, or cut off, first: it may still fail for want
    // of space, and is undone by cutting back, or adding back
    for (const e of edits) {
      path = e.path;
      const st = stat(e.path);
      const size = st?.size ?? null;
      if (e.op === "c") {
        if ((size ?? 0) < e.size) throw new Error(`it has ${size ?? 0} bytes, fewer than the ${e.size} that it had (it was cut short, or replaced)`);
        if (size === null || size === e.size) continue;
        const fd = fs.openSync(e.path, "r");
        const tail = Buffer.alloc(size - e.size);
        try {
          fs.readSync(fd, tail, 0, tail.length, e.size);
        } finally {
          fs.closeSync(fd);
        }
        done.push({ path: e.path, undo: () => fs.appendFileSync(e.path, tail) });
        fs.truncateSync(e.path, e.size);
      } else {
        done.push({ path: e.path, undo: () => (size === null ? fs.unlinkSync(e.path) : fs.truncateSync(e.path, size)) });
        fs.appendFileSync(e.path, e.data);
      }
    }
    // those that may still fail for want of space first
    for (const s of [...steps.values()].sort((a, b) => !!b.inPlace - !!a.inPlace)) {
      path = s.path;
      if (s.inPlace) done.push(s); // (a write that fails may have done a part)
      if (s.inPlace) fs.writeFileSync(s.target, s.data);
      else fs.renameSync(s.temp, s.target);
      if (!s.inPlace) done.push(s);
    }
    for (const s of streams) {
      path = s.path;
      fs.writeFileSync(s.path, s.data);
    }
    return null;
  } catch (e) {
    let why = cannotWrite(path, e);
    const kept = [];
    for (const s of done.reverse()) {
      try {
        if (s.undo) s.undo();
        else if (s.old) fs.writeFileSync(s.target, s.old);
        else if (s.backup) fs.renameSync(s.backup, s.target);
        else if (!s.st) fs.unlinkSync(s.target);
        else throw e;
      } catch {
        kept.push(s.path);
      }
    }
    if (kept.length) why += ` (and couldn't put back ${kept.join(", ")})`;
    return why;
  } finally {
    for (const t of temps) {
      try {
        fs.unlinkSync(t);
      } catch {} // (renamed, or never made)
    }
  }
}

// ---- Running

// The smallest module with a try_table, which programs have (lib/dsl.ray's
// try_): (func (block (try_table (catch_all 0)))).
const TRY_TABLE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0,
  10, 13, 1, 11, 0, 0x02, 0x40, 0x1f, 0x40, 1, 2, 0, 0x0b, 0x0b, 0x0b,
]);

/** Compile Wasm bytes; throws an Error("invalid module: ...") on failure. */
export function loadModule(bytes) {
  try {
    return new WebAssembly.Module(bytes);
  } catch (e) {
    const old = WebAssembly.validate(TRY_TABLE) ? "" :
      " (this engine lacks WebAssembly's try_table: Node needs to be 22.19+, 24.15+ or 25+)";
    throw new Error(`invalid module: ${e.message}${old}`);
  }
}

/**
 * The values that a program gives its host, in place of their text, for
 * another module that runs in this thread and has the same types of values:
 * the program's opts.told, the other's opts.values (both below).
 */
export class Values {
  list = []; // by number
  text = null; // (value) -> its repr, a string of theirs: the program's
  /** For two modules: do they have the same types (lib/wasm.ray's group_types)? */
  static shared(a, b) {
    const types = [a, b].map((m) => WebAssembly.Module.customSections(m, "raisin.values")[0]);
    if (!types[0] || !types[1] || types[0].byteLength !== types[1].byteLength) return false;
    const [x, y] = types.map((t) => new Uint8Array(t));
    return x.every((c, i) => c === y[i]);
  }
}

/** Does this module, of a program with reactive variables, give its host a function to call (opts.keep below)? */
export function callable(module) {
  try {
    return WebAssembly.Module.imports(module).some((i) => i.module === "host" && i.name === "keep");
  } catch {
    return true; // (Safari can't say, and has no module from before)
  }
}

/**
 * Run an export of a compiled module.
 *   opts.exportName  default "main"
 *   opts.rawArgs     values passed to the export (Number, or BigInt)
 *   opts.progArgs    what the program sees as argv (strings)
 *   opts.stdout(bytes: Uint8Array), opts.stderr(text: string)
 *   opts.host(text: string)  what a reactive program tells its host: lines
 *                    (each with its "\n") of what changed, and answers to
 *                    the host's commands (compiler/ext/reactive.ray); default:
 *                    dropped
 *   opts.readLine(before) -> Uint8Array (a line of standard input, without
 *                    its line end) or null if none is due (see read_line
 *                    below); default: no input
 *   opts.keep(call)  for a program with reactive variables: once its top
 *                    level has run, it hands the host call, and is done.
 *                    call() applies the lines that opts.readLine gives until
 *                    null, any number of times (the instance lives on), and
 *                    returns an exit status as below: after one that isn't 0,
 *                    the program is over. Default: it asks for its lines
 *                    itself, until there are none (as do programs compiled
 *                    before there was this: callable() below)
 *   opts.told        Values, for a program with reactive variables: it adds
 *                    each value that a line of its change feed is about, and
 *                    writes "\0" and its number in place of its text.
 *                    Default: the text
 *   opts.values      Values, for a program compiled with --test: what its
 *                    test_value and test_text read
 *   opts.entry(call)  for a program compiled with --test: its first
 *                    test_catch(f) doesn't call f, but returns None and hands the host
 *                    call, which calls f (any number of times, after the
 *                    run too: the instance lives on) and returns an exit
 *                    status as below (bin/raisin serve's serve.ray, run in a
 *                    browser: web/serve_host.js)
 *   opts.readFile(path) -> Uint8Array, opts.writeFile(path, bytes): the
 *                    program's file access (read_file and the compiler's
 *                    output); default: node:fs, relative to the cwd (none
 *                    in a browser). The files a reactive program's update
 *                    writes are written all or none (writeFiles) by
 *                    default, and one by one, up to one that fails, with
 *                    opts.writeFile
 *   opts.beforeWrite(paths, update)  called before files are written;
 *                    update: are they those of a reactive program's update
 *                    (or startup)? Then false says not to write them
 *   opts.base        the module that this one was compiled against, if it was
 *                    (compiler/link.ray): the runtime and the prelude
 *   opts.clock(t)    called whenever the program asks for the time (t: the
 *                    clock's answer); what it returns, if anything, is the
 *                    answer instead
 * Returns the exit status: 0 ok, 1 Starlark error or exit(1), 3 internal
 * error (a Wasm trap), 2 no such export.
 */
export function runModule(module, opts = {}) {
  const { exportName = "main", rawArgs = [] } = opts;
  // (an argument `%keys=K/N` isn't the program's: it is to give only the keys
  // K, K + N, K + 2N... to new members, as one of N servers that share them.
  // An argument, since a journal's program is run with those it had wherever
  // it is run again)
  const progArgs = (opts.progArgs ?? []).filter((a) => !a.startsWith("%keys="));
  let keys = opts.progArgs?.find((a) => a.startsWith("%keys="));
  const stdout = opts.stdout ?? (() => {});
  const stderr = opts.stderr ?? (() => {});
  const host = opts.host ?? (() => {});
  const lines = opts.readLine ?? (() => null);
  const readLine = (before) => {
    if (!keys) return lines(before);
    const [k, n] = keys.slice("%keys=".length).split("/");
    keys = null;
    return new TextEncoder().encode(`\0keys ${k} ${n}`);
  };
  const readFile = opts.readFile ?? nodeFs?.readFileSync ?? noFs;
  const writeFile = opts.writeFile ?? nodeFs?.writeFileSync ?? noFs;
  const utf8 = new TextDecoder();
  const encodedArgs = progArgs.map((a) => new TextEncoder().encode(a));
  let instance;
  let keep = opts.keep ?? null; // (until it is given)
  let entry = opts.entry ?? null; // (until it is given)
  let loaded = null; // bytes of the last file_size() call
  let outPath = null;
  let outChunks = [];
  const mem = (ptr, len) => new Uint8Array(instance.exports.memory.buffer, ptr, len);
  // names of the library objects being called (see "%dyn" frames), innermost first
  const callNames = () => {
    const x = instance.exports;
    if (!x.callname_count) return [];
    const names = [];
    for (let k = 0, n = x.callname_count(); k < n; k++) names.push(utf8.decode(mem(0, x.callname_get(k))));
    return names;
  };

  let tries = 0; // the try_calls being run
  let caughtFile = new Uint8Array(0);
  let caughtCol = 0;
  const keptErrors = new Map(); // "file:line:col: message" -> its traceback, when called (caught, report_error)
  let held = null; // files written during a transaction (txn), [path, bytes]
  const commit = (files) => {
    if (opts.beforeWrite?.([...new Set(files.map(([path]) => plainPath(path)))], true) === false) return null;
    if (!opts.writeFile && nodeFs) return writeFiles(files);
    const written = [];
    for (const [p, data] of files) {
      const edit = fileEdit(p);
      const path = edit?.path ?? p;
      try {
        if (edit) {
          // (one by one, as the host's own writeFile has it)
          let old = new Uint8Array(0);
          try {
            old = readFile(path);
          } catch {}
          if (edit.op === "c" && old.length < edit.size) throw new Error(`it has ${old.length} bytes, fewer than the ${edit.size} that it had`);
          writeFile(path, edit.op === "c" ? old.subarray(0, edit.size) : concatBytes([old, data]));
        } else writeFile(path, data);
        written.push(path);
      } catch (e) {
        return cannotWrite(path, e) + (written.length ? ` (already written: ${written.join(", ")})` : "");
      }
    }
    return null;
  };
  const imports = {
    host: {
      write(fd, ptr, len) {
        const data = mem(ptr, len).slice(); // copy: memory is reused
        if (fd === 3) outChunks.push(data);
        else if (fd === 2) stderr(utf8.decode(data));
        else if (fd === 4) host(utf8.decode(data));
        else stdout(data);
      },
      exit(code) {
        throw new Exit(code);
      },
      fail(ptr, len, plain) {
        const e = new StarlarkError(utf8.decode(mem(ptr, len)));
        e.trace = new Error().stack;
        e.plain = plain;
        e.callnames = callNames();
        throw e;
      },
      caught(ptr, len, plain, report) {
        // an error that the program is about to catch (contagious None):
        // where it happened, for the program; the traceback, if asked
        const message = utf8.decode(mem(ptr, len));
        // (writing a stack out is slow, 0.1 ms in an update, and most of
        // these errors are never shown: only the innermost frames are
        // written here, enough for where it happened, nearly always)
        const names = callNames();
        const debug = readDebugInfo(module);
        const all = new Error();
        const whole = (inside = tries > 0) => {
          const stack = all.stack;
          if (!inside) return stack;
          // inside try_call: the traceback starts in the function called
          // (try_call's own frame, the innermost)
          const lines = stack.split("\n");
          const at = lines.findIndex((l) => /\btry_call\b/.test(l) && !/wasm:|wasm-function/.test(l));
          return at >= 0 ? lines.slice(0, at + 1).join("\n") : stack;
        };
        const limit = Error.stackTraceLimit;
        Error.stackTraceLimit = 8;
        const near = new Error().stack;
        Error.stackTraceLimit = limit;
        let frames = debug ? starlarkFrames(debug, near, plain, names) : [];
        if (debug && !frames.length) frames = starlarkFrames(debug, whole(), plain, names);
        const m = frames.length ? /^(.*):(\d+):(\d+)$/.exec(frames[frames.length - 1].where) : null;
        if (report) {
          const key = m ? `${m[1]}:${m[2]}:${m[3]}: ${message}` : `:0:0: ${message}`;
          // (the first: the same error at the same place, made again
          // through other calls, shows where it first happened)
          const inside = tries > 0;
          if (!keptErrors.has(key)) keptErrors.set(key, () => formatError(module, message, whole(inside), plain, names));
        }
        caughtFile = encode(m ? m[1] : "");
        caughtCol = m ? Number(m[3]) : 0;
        return m ? Number(m[2]) : 0;
      },
      report_error(ptr, len) {
        if (len < 0) {
          keptErrors.clear();
          return 0;
        }
        const text = keptErrors.get(utf8.decode(mem(ptr, len)));
        if (text === undefined) return 0;
        stderr(text());
        return 1;
      },
      txn(op) {
        if (op === 0) held = [];
        else {
          const files = held || [];
          held = null;
          const why = op === 1 && files.length > 0 ? commit(files) : null;
          if (why !== null) {
            loaded = encode([why, ...new Set(files.map(([path]) => plainPath(path)))].join("\0"));
            return loaded.length;
          }
        }
        return -1;
      },
      caught_col() {
        return caughtCol;
      },
      caught_file() {
        loaded = caughtFile; // read with file_chunk, like a file
        return loaded.length;
      },
      file_size(ptr, len) {
        try {
          loaded = readFile(utf8.decode(mem(ptr, len)));
          return loaded.length;
        } catch {
          return -1;
        }
      },
      file_chunk(off, ptr, n) {
        mem(ptr, n).set(loaded.subarray(off, off + n));
      },
      out_begin(ptr, len) {
        outPath = utf8.decode(mem(ptr, len));
        outChunks = [];
      },
      out_end() {
        if (held) held.push([outPath, concatBytes(outChunks)]);
        else {
          opts.beforeWrite?.([outPath]);
          try {
            writeFile(outPath, concatBytes(outChunks));
          } catch (e) {
            if (!/^E[A-Z0-9]+$/.test(e?.code)) throw e; // (not the file system's: the host's own)
            loaded = encode(cannotWrite(outPath, e));
            return loaded.length;
          }
        }
        outChunks = [];
        return -1;
      },
      arg_count: () => encodedArgs.length,
      arg_len: (i) => encodedArgs[i].length,
      arg_copy(i, ptr) {
        mem(ptr, encodedArgs[i].length).set(encodedArgs[i]);
      },
      float_fmt(x, conv) {
        // (a program prints the same few floats again and again, as prices:
        // the last ones formatted are kept)
        const key = `${conv}:${Object.is(x, -0) ? "-0" : x}`;
        let b = formatted.get(key);
        if (b === undefined) {
          if (formatted.size >= 4096) formatted.clear();
          b = encode(formatFloat(x, String.fromCharCode(conv)));
          formatted.set(key, b);
        }
        mem(0, b.length).set(b);
        return b.length;
      },
      float_parse(ptr, len) {
        const [status, v] = parseFloat_(utf8.decode(mem(ptr, len)));
        new DataView(instance.exports.memory.buffer).setFloat64(0, v, true);
        return status;
      },
      float_mod: (x, y) => x % y,
      time_query(ptr, len) {
        const q = utf8.decode(mem(ptr, len));
        let answer = timeQuery(q);
        if (q === "now") answer = opts.clock?.(answer) ?? answer;
        if (answer === null) return -1;
        const b = encode(answer);
        mem(0, b.length).set(b);
        return b.length;
      },
      catch(f) {
        if (entry) {
          // (the host's entry point: kept, called later; see opts.entry)
          const given = entry;
          entry = null;
          given(() => guarded(() => instance.exports.test_call0(f)));
          return -1;
        }
        try {
          instance.exports.test_call0(f);
          return -1;
        } catch (e) {
          if (!(e instanceof StarlarkError)) throw e;
          const b = encode(e.message).subarray(0, 65536);
          mem(0, b.length).set(b);
          return b.length;
        }
      },
      read_line(before) {
        const line = readLine(before);
        if (line === null) return -1;
        loaded = line; // read with file_chunk, like a file
        return line.length;
      },
      keep(f) {
        if (!keep) return 0;
        const given = keep;
        keep = null;
        given(() => guarded(() => instance.exports.reactive_call0(f)));
        return 1;
      },
      told: (v) => (opts.told ? opts.told.list.push(v) - 1 : -1),
      value: (i) => opts.values.list[i],
      value_text: (v) => opts.values.text(v),
      try_call(f) {
        tries++;
        try {
          instance.exports.reactive_call0(f);
          return 0;
        } catch (e) {
          if (!(e instanceof StarlarkError)) throw e;
          const outer = new Error().stack.split("\n").length; // header, try_call, its callers
          // drop the frames of try_call's callers (the program's top level
          // at a sync point): the traceback starts in f
          const lines = e.trace.split("\n");
          const inner = lines.slice(0, Math.max(1, lines.length - (outer - 2))).join("\n");
          stderr(formatError(module, e.message, inner, e.plain, e.callnames));
          return 1;
        } finally {
          tries--;
        }
      },
      test_error(ptr, len) {
        stderr(testErrorLine(module, utf8.decode(mem(ptr, len)), new Error().stack));
      },
      matches(plen, slen) {
        return goRegExp(utf8.decode(mem(0, plen))).test(utf8.decode(mem(plen, slen))) ? 1 : 0;
      },
      floateq: (x, y) => (floatEq(x, y) ? 1 : 0),
      print_i32: (x) => stdout(encode(String(x) + "\n")),
      print_i64: (x) => stdout(encode(String(x) + "\n")),
    },
  };

  // Only supply the imports the module actually asks for. (Safari can't
  // list the imports of a module importing a function with a GC reference
  // parameter, try_call or catch: it throws. Then supply them all: the
  // module takes just its own.)
  let wanted = imports;
  let base = null;
  if (opts.base) {
    base = new WebAssembly.Instance(opts.base, imports);
    baseOf.set(module, opts.base);
  }
  try {
    if (base) throw null; // (it imports from its base only)
    wanted = {};
    for (const imp of WebAssembly.Module.imports(module)) {
      wanted[imp.module] ??= {};
      wanted[imp.module][imp.name] = imports[imp.module]?.[imp.name];
    }
  } catch {
    wanted = imports;
  }
  if (base) {
    instance = base; // (whose memory the host functions use)
    instance = { exports: { ...base.exports, ...new WebAssembly.Instance(module, { base: base.exports }).exports } };
  } else instance = new WebAssembly.Instance(module, wanted);
  if (opts.told) opts.told.text = instance.exports.reactive_text;

  const fn = instance.exports[exportName];
  if (typeof fn !== "function") {
    stderr(`no exported function "${exportName}"\n`);
    return 2;
  }
  return guarded(() => {
    let result;
    try {
      result = fn(...rawArgs.map(Number));
    } catch (e) {
      if (!(e instanceof TypeError) || rawArgs.length === 0) throw e;
      result = fn(...rawArgs.map(BigInt));
    }
    if (result !== undefined) stdout(encode(String(result) + "\n"));
  });

  // call() as the program's entry: its exit status, errors reported
  function guarded(call) {
    try {
      call();
      return 0;
    } catch (e) {
      if (e instanceof Exit) return e.code;
      if (e instanceof StarlarkError) {
        stderr(formatError(module, e.message, e.trace, e.plain, e.callnames));
        return 1;
      }
      // Wasm traps (unreachable, null deref, bad cast, stack overflow): still a
      // traceback, but this is an internal error, so exit status 3.
      stderr(formatError(module, `internal error: ${e.message}`, e.stack || ""));
      return 3;
    }
  }
}
