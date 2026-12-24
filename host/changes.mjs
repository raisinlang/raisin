// changes.mjs — what a reactive program's host prints of its change feed
// (host/run.mjs --changes; EXTENSIONS.md, "The change feed").
//
// --changes: the program's standard output, and its host channel's lines
// of changes (`%x = ...`), written in order with it by write; a line of
// the program's own that starts with "%" gets another "%" in front.
// (No Buffer here: web/pages/tests.js runs it in a browser too.)
export function changes(write) {
  let atStart = true;
  return {
    stdout(b) {
      const out = [];
      for (const c of b) {
        if (atStart && c === 0x25) out.push(0x25);
        out.push(c);
        atStart = c === 10;
      }
      write(Uint8Array.from(out));
    },
    line(line) {
      if (line.startsWith("%")) write(new TextEncoder().encode(line + "\n"));
    },
  };
}

// opts.host (wasmhost.mjs) that calls each(line), without its "\n", for
// each line the program tells its host, which come in pieces.
export function hostLines(each) {
  let pending = []; // of the last line (it may be long: searched once)
  return (text) => {
    let at = 0;
    for (let nl = text.indexOf("\n"); nl >= 0; nl = text.indexOf("\n", at)) {
      const line = pending.join("") + text.slice(at, nl);
      pending = [];
      at = nl + 1;
      each(line);
    }
    if (at < text.length) pending.push(text.slice(at));
  };
}
