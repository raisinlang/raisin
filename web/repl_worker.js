// repl_worker.js — the browser REPL's session (session/, run by
// host/repl_core.mjs), in a
// module worker so that a long computation doesn't freeze the page (and
// can be stopped by terminating the worker).
//
// Messages from the page: {type: "init", flags: [...], journal, schema, file, tools},
// journal being a saved session (Session.journal()) or
// null, schema the bytes of a FileDescriptorSet the page was given (the
// .proto files proto.file() opens; for the compiler and the type checker,
// as --descriptor_set) or null, file null or the GitHub file whose session
// it is (web/github/github.js's toRun()): {path, inputs, from}: without a
// journal, its inputs are run (Session.start), answered with {type:
// "started", error, transcript}; the files of its repository can be read,
// {type: "edit-file", path, text} saying what the user made of one (null: it is
// as on GitHub again): what runs from then on reads it,
// tools: {compiler, checker, base}, the WebAssembly.Modules to use, or null for the
// site's (web/pages/, when a pull request changes them);
// then {type: "line", line} for each line typed, and {type: "complete", id,
// text, cursor, at?} for Tab (at: in an earlier input being edited, {num,
// lines}), answered with {type: "completions", id, from, to,
// items: [{name, detail}]} (Session.complete). To the page:
// {type: "restored", count, error} after restoring the journal (error:
// null, or why the session couldn't be restored), {type: "ready"},
// {type: "echo", text, marks} (the line, after its prompt; marks: the type
// errors of the input so far, [{line, from, to, message}] as
// Session.diagnose finds them, or null if it can't tell) before running it; {type: "check", id,
// text} asks for those of the line being typed, answered with
// {type: "checked", id, marks};
// {type: "reset"} after the echo of a .reset (the inputs on the screen are
// no longer the session's),
// {type: "out" | "err", text}, {type: "prompt", more, accepted, src,
// refused} after each line (accepted: the number of the input it completed,
// if the session kept it, else null; src: that input as the session holds
// it, else null; refused: the number of the input it completed, if the
// session refused it, else null),
// {type: "draw", svg, events} when what the session gives to draw changes
// (Session.drawing; "": nothing), or what of the pointer on it it takes (Session.events):
// {type: "click", x, y} is then answered as the line `click: struct(...)`,
// and {type: "move", x, y}, which isn't shown, with {type: "moved"},
// {type: "charts", charts} when the charts it gives change (Vega-Lite's specifications),
// {type: "fatal", text} if the compiler can't be loaded, and
// {type: "journal", journal} whenever the inputs accepted change, to save:
// the session's journal() plus `files`, the files in memory (base64), which
// the restore needs before replaying: the session's load()s are compiled
// before it runs the write_file()s that make them.
//
// Editing an earlier input (Session.edit): {type: "source", num} asks for
// input num as typed, answered with {type: "source", num, src} (src null
// if the session has no such input; ".edit N" typed sends that too);
// {type: "edit", num, src} replaces it and replays the session, answered
// with {type: "edited", num, ok, error, transcript} (transcript: the
// session's inputs, each with what it printed, to redraw the screen with).
// {type: "insert", num, key, src} adds an input that was refused, fixed,
// in its place (Session.insert), answered the same way, with key (the
// page's) and num (the number it got).
//
// Files live in memory: read_file/write_file and load() see the files
// written in this session (the session file itself is session.ray).
import { Session } from "./host/repl_core.mjs";
import { against } from "./host/wasmhost.mjs";
import { repoReader } from "./github/repo_reader.js";

let session = null;
const files = new Map();
// (the schema is the page's, saved apart from the session's files)
const SCHEMA = "descriptor_set.binpb";
const SESSION_FILES = new Set(["session.ray", "session.wasm", SCHEMA]);

function toBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
const fromBase64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
let inRepo = null; // reads the repository's files (repo_reader.js), if a file is open
let busy = Promise.resolve();
const post = (m) => postMessage(m);
let drawn = "", charted = "[]", events = [];
let deaf = false; // (a move was refused: no more of them until another input)
function draw(moved = false) {
  let svg = "", charts = [], now = events;
  try {
    if (session) ({ svg, charts } = session.drawn());
    if (!moved) now = session?.events() ?? [];
  } catch {}
  if (!moved) deaf = false;
  if (svg !== drawn || now.join() !== events.join()) post({ type: "draw", svg: (drawn = svg), events: (events = now) });
  const text = JSON.stringify(charts);
  if (text !== charted) {
    charted = text;
    post({ type: "charts", charts });
  }
}
// (the journal is long after many moves: saved once they pause)
let moving = false, saving = null;
function save() {
  clearTimeout(saving);
  saving = null;
  const saved = {};
  for (const [p, data] of files) if (!SESSION_FILES.has(p)) saved[p] = toBase64(data);
  post({ type: "journal", journal: { ...session.journal(), files: saved } });
}

async function compiled(name, response) {
  const res = await response;
  if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
  return WebAssembly.compile(await res.arrayBuffer());
}

async function init(flags, journal, schema, file, tools) {
  // (at its own path, which load()'s paths are relative to)
  const sessionPath = file?.path ?? "session.ray";
  SESSION_FILES.add(sessionPath);
  if (file) inRepo = repoReader(file.from);
  if (schema) files.set(SCHEMA, schema);
  // (the type checker, typecheck/main.ray compiled: awaited last, as what
  // is typed first needs it, but no session opened does)
  let checker = null, checkerError = null;
  const checkerThere = (tools ? Promise.resolve(tools.checker) : compiled("typecheck.wasm", fetch("typecheck.wasm")))
    .then((m) => (checker = m), (e) => (checkerError = e));
  let compiler, sessionModule, base;
  try {
    // (the site's programs are compiled against its base)
    [compiler, sessionModule, base] = await Promise.all([
      tools ? tools.compiler : compiled("compiler.wasm", fetch("compiler.wasm")),
      compiled("session.wasm", fetch("session.wasm")),
      compiled("base.wasm", fetch("base.wasm")),
    ]);
    against(sessionModule, base);
    if (tools) base = tools.base;
    else against(compiler, base);
  } catch (e) {
    post({
      type: "fatal",
      text: `Can't load the compiler: ${e.message}\n` +
        "raisin needs WebAssembly GC and exceptions (Chrome/Edge 137+, Firefox 131+, Safari 18.4+).\n",
    });
    return;
  }
  session = new Session({
    session: sessionModule,
    compiler,
    base,
    dialectFlags: flags,
    // every input is type checked before it runs (.check on), as in the
    // terminal REPL; .check defs checks only those that define a function,
    // .check off none
    checking: true,
    descriptorSet: schema ? SCHEMA : undefined,
    web: true,
    sessionPath,
    wasmPath: "session.wasm",
    readFile(p) {
      const f = files.get(p.replace(/^\.\//, "")) ?? inRepo?.(p);
      if (!f) throw new Error(`${p}: no such file`);
      return f;
    },
    writeFile: (p, data) => files.set(p.replace(/^\.\//, ""), data.slice()),
    out: (text) => text && post({ type: "out", text }),
    err: (text) => text && post({ type: "err", text }),
    checker() {
      if (checkerError) throw checkerError;
      return tools || !checker ? checker : against(checker, base);
    },
    onChange() {
      if (!moving) return save();
      clearTimeout(saving);
      saving = setTimeout(save, 300);
    },
  });
  if (journal) {
    let error;
    try {
      for (const [p, data] of Object.entries(journal.files ?? {})) files.set(p, fromBase64(data));
      error = session.restore(journal);
    } catch (e) {
      error = `${e.message}\n`;
    }
    post({ type: "restored", count: error ? 0 : journal.history.length, error });
  } else if (file) {
    let r;
    try {
      // (shapes are checked first: start in session/session.ray)
      if (file.inputs.some((c) => /^give\s/m.test(c.src ?? ""))) await checkerThere;
      r = session.start(file.inputs);
    } catch (e) {
      r = { ok: false, error: `${e.message}\n` };
    }
    post({ type: "started", error: r.ok ? null : r.error, transcript: r.transcript ?? [] });
  }
  draw();
  post({ type: "ready" });
  await checkerThere;
}

onmessage = ({ data: m }) => {
  if (m.type === "init") busy = busy.then(() => init(m.flags, m.journal, m.schema ?? null, m.file ?? null, m.tools ?? null));
  else if (m.type === "complete") {
    // (after the lines being run: it completes in the session they make)
    busy = busy.then(async () => {
      let r = { from: m.cursor, to: m.cursor, items: [] };
      try {
        if (session) r = session.complete(m.text, m.cursor, m.at ?? null);
      } catch {}
      post({ type: "completions", id: m.id, ...r });
    });
  }
  else if (m.type === "check") {
    // (after the lines being run: it checks in the session they make)
    busy = busy.then(async () => {
      let marks = null;
      try {
        if (session) marks = session.diagnose(m.text);
      } catch {}
      post({ type: "checked", id: m.id, marks });
    });
  }
  else if (m.type === "edit-file") busy = busy.then(() => inRepo?.edit(m.path, m.text));
  else if (m.type === "source") {
    busy = busy.then(() => post({ type: "source", num: m.num, src: session?.source(m.num) ?? null }));
  }
  else if (m.type === "edit") {
    busy = busy.then(async () => {
      let r = { ok: false, error: "the session isn't loaded\n" };
      try {
        if (session) r = session.edit(m.num, m.src);
      } catch (e) {
        r = { ok: false, error: `internal error: ${e.stack || e}\n` };
      }
      draw();
      post({ type: "edited", num: m.num, ...r });
    });
  }
  else if (m.type === "insert") {
    busy = busy.then(async () => {
      let r = { ok: false, error: "the session isn't loaded\n" };
      try {
        if (session) r = session.insert(m.num, m.src);
      } catch (e) {
        r = { ok: false, error: `internal error: ${e.stack || e}\n` };
      }
      draw();
      post({ type: "edited", num: m.num, key: m.key, ...r });
    });
  }
  else if (m.type === "move") {
    busy = busy.then(async () => {
      moving = true;
      try {
        if (session && !deaf) deaf = !session.point("move", m.x, m.y);
      } catch (e) {
        deaf = true;
        post({ type: "err", text: `internal error: ${e.stack || e}\n` });
      }
      moving = false;
      draw(true);
      post({ type: "moved" });
    });
  }
  else if (m.type === "line" || m.type === "click") {
    busy = busy.then(async () => {
      const click = m.type === "click";
      if (click) {
        // (not amid the lines of an input)
        const { buffer, indent } = session.status;
        if (buffer.length) return post({ type: "prompt", more: true, indent, accepted: null, src: null });
        m.line = `click: struct(x = ${m.x}, y = ${m.y})`;
      }
      let r = null;
      const edit = /^\s*\.edit(?:\s+(\S*))?\s*$/.exec(m.line);
      if (edit && session && session.status.buffer.length === 0) {
        // (opened in the page: nothing is echoed or run)
        const num = Number(edit[1]);
        const src = Number.isInteger(num) ? session.source(num) : null;
        if (src === null) {
          post({ type: "echo", text: ">>> " + m.line + "\n", marks: null });
          post({ type: "err", text: edit[1] ? `there is no input ${edit[1]} in the session (.history lists them)\n` : "usage: .edit N (the input's number, as .history shows it)\n" });
        } else post({ type: "source", num, src });
        post({ type: "prompt", more: false, indent: "", accepted: null, src: null });
        return;
      }
      const lastNum = session?.status.inputNum ?? 0;
      // echoed here, in order with the output of the lines before it
      // with the type errors of the input so far (Session.diagnose),
      // for the page to mark in the lines echoed
      let marks = null;
      try {
        if (session && !click) marks = session.diagnose(m.line);
      } catch {}
      post({ type: "echo", text: (session?.status.buffer.length ? "... " : ">>> ") + m.line + "\n", marks });
      if (m.line.trim() === ".reset" && session?.status.buffer.length === 0) post({ type: "reset" });
      try {
        if (click) session.point("click", m.x, m.y);
        else r = session ? session.feed(m.line) : null;
      } catch (e) {
        // (Safari's stack has no message)
        const stack = e.stack && !e.stack.includes(e.message) ? `${e}\n${e.stack}` : e.stack || e;
        post({ type: "err", text: `internal error: ${stack}\n` });
      }
      if (r !== "more") draw();
      if (r === "quit") post({ type: "out", text: "(nothing to quit in a web page: .reset starts over)\n" });
      const now = session?.status;
      const accepted = r !== "more" && now && now.last > lastNum ? now.last : null;
      // (and the input as the session holds it, which may differ from what
      // was typed: `x` is held as `print(x)`; the page shows that)
      // (an input refused: its number, for insert)
      const refused = r !== "more" && !accepted && now && now.inputNum > lastNum ? now.inputNum : null;
      post({ type: "prompt", more: r === "more", indent: now?.indent ?? "", accepted, src: accepted ? session.source(accepted) : null, refused });
    });
  }
};
