// changes.mjs — what a reactive program's host prints of its change feed
// (host/run.mjs --changes; EXTENSIONS.md, "The change feed").
//
// --changes: the program's standard output, and its host channel's lines
// of changes (`%x = ...`), written in order with it by write; a line of
// the program's own that starts with "%" gets another "%" in front.
export function changes(write) {
  let atStart = true;
  return {
    stdout(bytes) {
      const b = Buffer.from(bytes);
      const parts = [];
      let from = 0;
      for (let i = 0; i < b.length; i++) {
        if (atStart && b[i] === 0x25) {
          parts.push(b.subarray(from, i), Buffer.from("%"));
          from = i;
        }
        atStart = b[i] === 10;
      }
      parts.push(b.subarray(from));
      write(Buffer.concat(parts));
    },
    line(line) {
      if (line.startsWith("%")) write(Buffer.from(line + "\n"));
    },
  };
}

// opts.host (wasmhost.mjs) that calls each(line), without its "\n", for
// each line the program tells its host, which come in pieces.
export function hostLines(each) {
  let pending = "";
  return (text) => {
    pending += text;
    for (let nl = pending.indexOf("\n"); nl >= 0; nl = pending.indexOf("\n")) {
      const line = pending.slice(0, nl);
      pending = pending.slice(nl + 1);
      each(line);
    }
  };
}

