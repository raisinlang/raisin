// values.mjs — the values of a program's variables as text, as repr writes
// them (the change feed's, a journal's).

// The parts of text between its commas that are in no bracket or string
// (text: what is inside a list, or struct(...), as repr writes it).
export function parts(text) {
  const out = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
    } else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "," && depth === 0) {
      out.push(text.slice(from, i).trim());
      from = i + 1;
    }
  }
  const last = text.slice(from).trim();
  if (last) out.push(last);
  return out;
}

// Field f of the struct that text writes, as text, or undefined.
export function field(text, f) {
  if (!text.startsWith("struct(")) return undefined;
  const p = parts(text.slice("struct(".length, -1)).find((x) => x.startsWith(`${f} = `));
  return p?.slice(f.length + 3);
}

// The members that text, a relation's value, lists; or the value, if it is
// no list.
export const listed = (text) => (text.startsWith("[") ? parts(text.slice(1, -1)) : [text]);
