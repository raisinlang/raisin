// times.mjs — when a journal's events came (FILE.times, beside FILE: see
// run.mjs's "Times"). Restoring a backup up to a time goes by it
// (journal/backup.ray); nothing that a program computes does.
//
// Its first line says which of the journal's files it is about, by the number
// of the segment before it: "raisin times 1 SEGMENT". Each other line,
// "OFFSET SECOND", says that the events from there on (up to the next such
// line's offset) came in that second (Unix time). It is written before the
// event is, so one for an event that never got into the journal can be there:
// of two with the same offset the last one counts. It isn't synced to the
// disk, as the journal is.
import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";

const headerOf = (segment) => `raisin times 1 ${segment}\n`;

export class Times {
  constructor(path) {
    this.path = `${path}.times`;
    this.fd = -1;
    this.segment = -1;
    this.second = null; // that of the last line
  }

  // The next event is offset bytes into the file after that segment.
  note(segment, offset) {
    const second = Math.floor(Date.now() / 1000);
    if (second === this.second && segment === this.segment) return;
    try {
      if (segment !== this.segment) this.open(segment, offset);
      writeSync(this.fd, `${offset} ${second}\n`);
      this.second = second;
    } catch {
      this.close(); // (a time that is missing is no reason to stop)
    }
  }

  open(segment, offset) {
    this.close();
    const old = parseTimes(readText(this.path));
    // (one that ends after the journal does is another journal's)
    const goesOn = old && old.segment === segment && (old.marks.at(-1)?.[0] ?? 0) <= offset;
    if (!goesOn) rmSync(this.path, { force: true });
    this.fd = openSync(this.path, "a");
    if (!goesOn) writeSync(this.fd, headerOf(segment));
    else if (!old.whole) writeSync(this.fd, "\n"); // (cut short by a crash)
    this.segment = segment;
  }

  close() {
    if (this.fd >= 0) closeSync(this.fd);
    this.fd = -1;
    this.segment = -1;
    this.second = null;
  }
}

function readText(path) {
  try {
    return readFileSync(path, "latin1");
  } catch {
    return "";
  }
}

// The text of a times file: {segment, marks: [[offset, second]], whole: does
// it end with a line's end}, or null if it isn't one.
export function parseTimes(text) {
  const m = /^raisin times 1 (\d+)\n/.exec(text);
  if (!m) return null;
  const marks = [];
  for (const [, offset, second] of text.slice(m[0].length).matchAll(/^(\d+) (\d+)\n/gm)) {
    const mark = [Number(offset), Number(second)];
    if (marks.at(-1)?.[0] === mark[0]) marks.pop();
    marks.push(mark);
  }
  return { segment: Number(m[1]), marks, whole: text.endsWith("\n") };
}
