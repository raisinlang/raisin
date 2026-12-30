// lines.mjs — reading a part of a file, and its whole lines.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

// The valid lines (each ended by "\n") of data, without their "\n"s.
export function validLines(data) {
  const lines = [];
  const end = data.lastIndexOf(10) + 1;
  for (let at = 0; at < end; ) {
    const nl = data.indexOf(10, at);
    lines.push(Buffer.from(data.subarray(at, nl)));
    at = nl + 1;
  }
  return lines;
}

// The file at path from offset on (a Buffer), up to the offset `to`, or its
// end.
export function readFrom(path, offset, to = Infinity) {
  const fd = openSync(path, "r");
  try {
    const data = Buffer.alloc(Math.max(0, Math.min(to, fstatSync(fd).size) - offset));
    for (let off = 0; off < data.length; ) {
      const n = readSync(fd, data, off, data.length - off, offset + off);
      if (n === 0) throw new Error(`${path} is shorter than it was`);
      off += n;
    }
    return data;
  } finally {
    closeSync(fd);
  }
}
