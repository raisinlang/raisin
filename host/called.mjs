// called.mjs — a program with reactive variables run in this thread, called
// for the lines it is given, in place of a process that reads them from a
// pipe: host/run.mjs with all that it does for a journal (its main()), for
// host/serve_node.mjs, in whose thread bin/raisinserve's serve.ray runs.
//
// start(cli, told, reader) is `node host/run.mjs <cli>`, run as far as it goes without a
// line of input: null if it can't be run so (it needs threads that wait:
// --shards; or it was compiled before programs could be called: a release
// gone back to), having done nothing. Else {converse, stop, how}:
//   converse(until, lines)  gives it lines (the text of one or more, or ""
//                           for none), and returns what it has printed, output
//                           and errors in order: up to the line that is
//                           until, or fewer lines if they are many (MANY);
//                           null once it has ended and all is read
//   stop()                  ends it, as the end of its input would
//   settle()                syncs its journal, with what is noted as sent. To be
//                           called before anything that may come of its lines
//                           leaves this process (run.mjs's "late"); false if it
//                           can't be, and then the program has ended, or is lost()
//   lost()                  has it worked on lines that don't count? Then it has to
//                           be started again
//   how()                   how it ended, by itself ("exit status 1"), or null
import { Values } from "./wasmhost.mjs";
import { APART, main } from "./run.mjs";

const MANY = 1 << 20; // about the most bytes that one answer holds

//
// told (Values of wasmhost.mjs, or null) is given the values that the change
// feed's lines are about, if the program has the types of the module that
// reads them; they are there until it is given lines again (other than `.sent`).
// agreed (or null): of one of several copies of a server (run.mjs's "late").
export function start(cli, told = null, reader = null, agreed = null) {
  let printed = []; // Buffers, not returned yet
  let due = []; // lines it hasn't been given
  let call = null; // applies the lines due
  let close = null;
  let ended = null; // how
  const print = (data) => printed.push(typeof data === "string" ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength));
  // f()'s exit status, a failure of the host's own (a journal that can't be
  // written) being 3, as of the process that run.mjs is
  const status = (f) => {
    try {
      return f();
    } catch (e) {
      print(`${e.stack || e}\n`);
      return 3;
    }
  };
  const end = (code) => {
    ended = `exit status ${code}`;
    call = null;
    due = [];
    const closing = close;
    close = null;
    if (closing) status(closing);
  };
  const late = { settle: null, agreed, lost: false };
  const code = status(() => main(cli, {
    late,
    write: (fd, data) => print(data),
    told: (module) => (told && Values.shared(module, reader) ? told : null),
    line: () => (due.length ? due.shift() : null),
    keep: (c, end) => ([call, close] = [c, end]),
  }));
  if (code === APART) return null;
  if (!call) end(code);

  /** Takes from printed the lines up to the one that is until, or about MANY bytes of them. */
  function take(until) {
    const all = printed.length === 1 ? printed[0] : Buffer.concat(printed);
    let to = all.length;
    if (all.length > MANY) {
      const nl = all.indexOf(10, MANY);
      if (nl >= 0) to = nl + 1;
    }
    const mark = Buffer.from(until + "\n");
    for (let at = all.indexOf(mark); at >= 0 && at < to; at = all.indexOf(mark, at + 1)) {
      if (at > 0 && all[at - 1] !== 10) continue; // (in a line)
      to = at + mark.length;
      break;
    }
    printed = to < all.length ? [all.subarray(to)] : [];
    const text = all.toString("utf8", 0, to);
    return text.replace(/\r?\n$/, "").replace(/\r+\n/g, "\n");
  }

  return {
    converse(until, lines) {
      if (lines !== "" && call) {
        if (told && !printed.length && !lines.startsWith(".sent ")) told.list = [];
        for (const line of lines.split("\n")) due.push(Buffer.from(line));
        const code = status(call);
        if (code !== 0) end(code);
      }
      return printed.length ? take(until) : null;
    },
    settle() {
      if (late.lost) return false;
      if (!call || !late.settle) return true;
      const code = status(() => {
        late.settle();
        return 0;
      });
      if (code !== 0) end(code);
      return code === 0 && !late.lost;
    },
    lost: () => late.lost,
    stop() {
      if (close) end(0);
      ended = null;
      printed = [];
    },
    how: () => ended,
  };
}
