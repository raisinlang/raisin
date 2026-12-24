// pack.mjs — the strings of a state as compiler/ext/pack.ray writes it (its
// header says how).

const LETTERS = Buffer.from("NTFZnx"); // nothing after them but another value,
const NUMBERS = Buffer.from("idStOolme@q" + "s"); // or a number first
const kinds = new Uint8Array(256);
for (const c of LETTERS) kinds[c] = 1;
for (const c of NUMBERS) kinds[c] = 2;
const [PLAIN, QUOTED, END] = Buffer.from("sq.");

// text (a Buffer), such a state, with each string (as a Buffer: how it is
// written) replaced by edit(string); null if it isn't one.
export function editStrings(text, edit) {
  if (!text.subarray(0, 2).equals(Buffer.from("=1"))) return null;
  const out = [];
  let from = 0; // what is before it is in out
  let at = 2;
  while (at < text.length) {
    const c = text[at];
    if (c === END) return at === text.length - 1 ? Buffer.concat([...out, text.subarray(from)]) : null;
    const kind = kinds[c];
    if (kind === 0) return null;
    const start = at++;
    if (kind === 1) continue;
    let n = 0;
    let unit = 1;
    for (; text[at] < 0x40; at++, unit *= 32) n += (text[at] & 31) * unit;
    n += (text[at++] & 63) * unit;
    if (c !== PLAIN && c !== QUOTED) continue;
    const s = text.subarray(at, at + n);
    at += n;
    const now = edit(s);
    if (now === s) continue;
    out.push(text.subarray(from, start + 1), number(now.length), now);
    from = at;
  }
  return null; // (cut off)
}

function number(n) {
  const out = [];
  for (; n > 63; n = Math.floor(n / 32)) out.push(0x20 + (n % 32));
  return Buffer.from([...out, 0x40 + n]);
}

// What hash_password makes (host/serve/auth.go), wherever it was copied to.
const HASH = /pbkdf2_sha256\$\d+\$[\w+/=-]+\$[\w+/=-]+/g;

// line (a Buffer), without the hashes of users' passwords in it.
export function withoutHashes(line) {
  if (!line.includes("pbkdf2_sha256$")) return line;
  // (latin1: a byte a character, whatever it is)
  return Buffer.from(line.toString("latin1").replace(HASH, "(hidden)"), "latin1");
}
