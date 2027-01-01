// repl_core.mjs — the REPL's session (session/session.ray, a raisin program;
// see host/zig/repl.zig for how it works), in a web page: web/repl_worker.js
// drives it. It uses no Node-only API.
import { Programs, Raisin } from "./system.mjs";

/**
 * The functions of session/text.ray and marks.ray that need no session.
 * module: session/main.ray compiled (tools/wasmcache.mjs's compileSession,
 * the site's session.wasm), a WebAssembly.Module.
 */
export function sessionText(module) {
  const raisin = new Raisin(module);
  return {
    /** Whether text (the lines typed so far) needs more lines. */
    needsMore: (text) => raisin.call("needs_more", text),
    /** The indentation that the line after text starts with. */
    nextIndent: (text) => raisin.call("next_indent", text),
    /** Text pasted into the REPL, as the lines to type. */
    pastedInput: (text) => raisin.call("pasted_input", text),
    /** What a diagnostic at column col (from 0) of line is about, [from, to). */
    diagnosticRange: (line, col) => raisin.call("diagnostic_range", line, col),
  };
}

const CHECKING = { true: "on", false: "off", defs: "defs" };

/**
 * A REPL session.
 *   session       session/main.ray compiled (a WebAssembly.Module)
 *   compiler      the compiler (a WebAssembly.Module)
 *   base          the base that the compiler made (compiler/link.ray,
 *                 wasmcache.mjs's compileBase, a WebAssembly.Module)
 *   dialectFlags  compiler options (--globalreassign, --recursion, --starlarkcompat)
 *   descriptorSet (optional): the path of a binary FileDescriptorSet (read
 *                 with readFile): the .proto files of the proto module,
 *                 for the compiler and the type checker
 *   sessionPath   the file the session is compiled from (load() paths are
 *                 relative to it); wasmPath: where the compiler writes
 *   readFile(path) -> Uint8Array, writeFile(path, bytes): file access, for
 *                 the compiler and the session's program (default: Node's)
 *   out(text), err(text): the session's standard output and error
 *   web           is it a web page's (its .help)?
 *   checking      .check: true (on), false (off, the default) or "defs"
 *   onHeld(typed, held) (optional): called before an input runs as other
 *                 text than was typed (an expression with no effect,
 *                 `x`, runs as `print(x)`), to show that instead
 *   onChange()    (optional): called when the inputs accepted change, e.g.
 *                 to save journal() (web/: in the browser's localStorage)
 *   checker()     (optional): the type checker (typecheck/main.ray
 *                 compiled, a WebAssembly.Module), called when first needed
 * What it does with an input is session/session.ray's, as are the results
 * of feed ("more", "quit" or ""), edit, insert, start, restore (null or an
 * error), diagnose and journal.
 */
export class Session {
  constructor({ session, compiler, base, checker, dialectFlags = [], descriptorSet, sessionPath, wasmPath, readFile, writeFile, out, err, web = false, checking = false, onHeld, onChange }) {
    let checkerModule = null;
    const programs = new Programs({
      named: (name) => name === "compiler" ? compiler : name === "checker" ? (checkerModule ??= checker?.() ?? null) : null,
      readFile, writeFile, base,
    });
    const told = {
      out, err,
      held: (arg) => onHeld?.(...arg.split("\0")),
      changed: () => (this.changed = true),
    };
    this.onChange = onChange;
    this.raisin = new Raisin(session, {
      answer: (q, arg) => programs.answer(q, arg) ?? (told[q](arg), ""),
      readFile, writeFile,
    });
    this.raisin.call("open", sessionPath, wasmPath, dialectFlags, descriptorSet ? [`--descriptor_set=${descriptorSet}`] : [], web, CHECKING[checking]);
  }

  call(fn, ...args) {
    this.changed = false;
    try {
      return this.raisin.call(fn, ...args);
    } finally {
      if (this.changed) this.onChange?.();
    }
  }

  feed(line) { return this.call("feed", line); }
  finish() { return this.call("finish"); }
  command(line) { return this.call("command", line); }
  snapshot() { return this.call("snapshot"); }
  edit(num, src) { return this.call("edit", num, src); }
  insert(num, src) { return this.call("insert", num, src); }
  start(inputs) { return this.call("start", inputs); }
  restore(journal) { return this.call("restore", journal) || null; }
  /** The session as data (JSON-able), for restore() into an empty one. */
  journal() { return this.call("journal"); }
  /** The state of its program (compiler/ext/reactive.ray, "snapshots"). */
  state() { return this.call("state"); }
  /** What it gives to draw (web pages only): {svg, an SVG document, or "" (session/drawing.ray), charts, Vega-Lite's specifications (session/chart.ray)}. */
  drawn() { return this.call("drawing"); }
  drawing() { return this.drawn().svg; }
  /** What of the pointer on the drawing it takes: "click", "move". */
  events() { return this.call("events"); }
  /** A click or a move (name) at x, y of the drawing (integers), an input as if typed; whether it was accepted. */
  point(name, x, y) { return this.call("point", name, x, y); }
  diagnose(line) { return this.call("diagnose", line); }
  /** Completions at cursor: {from, to, items: [{name, detail}]}, each to replace text[from:to]. */
  complete(text, cursor = text.length, at = null) {
    const { typed, items } = this.call("complete", text, text.slice(0, cursor), at);
    return { from: cursor - typed, to: cursor, items };
  }

  /** The accepted inputs, as in journal(). */
  get history() { return this.journal().history; }
  /** {inputNum, buffer (the lines of an unfinished input), checking, printed, last (the last accepted input's number, or 0), indent (to start the next line with)} */
  get status() { return this.call("status"); }
  set checking(on) { this.call("check", CHECKING[on]); }
  /** The text of accepted input num as typed, or null. */
  source(num) { return this.call("source", num); }
}
