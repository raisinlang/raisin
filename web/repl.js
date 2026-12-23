// repl.js — the browser REPL's page: a terminal over web/repl_worker.js.
//
// The session is saved in localStorage as a journal of the inputs accepted
// (host/repl_core.mjs's Session.journal()), with the dialect, the screen
// and the ↑/↓ history: reloading the page (or Stop) restores it, by
// replaying the journal. .reset clears it (not the screen, nor the ↑/↓
// history), as does a change of dialect.
// (Several tabs share it: the last input saved wins.)
// A protobuf schema (a FileDescriptorSet, "Schema…") is saved apart from
// the session: .reset keeps it; loading or removing one replays the
// session with it.
// An earlier input can be edited: clicking it (or .edit N) opens it in a
// text box in its place; running that replaces the input and replays the
// session (Session.edit in host/repl_core.mjs), and the screen is redrawn
// as the session would look typed in from the start: each input, then what
// it prints now. An input the session refused (a def with type errors,
// say) opens the same way; fixed, it is added in its place, and the session
// replayed the same way (Session.insert).
// .serve NAME opens an example site (examples/NAME/) in a new tab, served
// by this browser: bin/raisinserve's serve/serve.ray and the program, run
// by a service worker (web/serve_sw.js; NOTES.md, "Serving in a browser"),
// with the site's data kept in the browser (IndexedDB).
// Signed in to GitHub (web/github/), the session is a file's, in a pull
// request: it is saved there as it changes, and may start by running it.
import { needsMore, nextIndent, pastedInput } from "./host/repl_core.mjs";
import * as github from "./github/github.js";

const $ = (id) => document.getElementById(id);
const out = $("out"), input = $("input"), promptEl = $("prompt"), status = $("status");
const term = $("term"), edit = input.parentElement, marksEl = $("marks"), tip = $("tip");

// ---- saved state (all optional: storage may be unavailable or full)

const KEY = "raisin-repl:" + github.prefix; // (each GitHub file open has its own)
function load(name) {
  try {
    return JSON.parse(localStorage.getItem(KEY + name));
  } catch {
    return null;
  }
}
function save(name, value) {
  try {
    if (value === null) localStorage.removeItem(KEY + name);
    else localStorage.setItem(KEY + name, JSON.stringify(value));
  } catch {}
}
function saveScreen() {
  // the last 200,000 characters
  let n = 0, at = screen.length;
  while (at > 0 && n + screen[at - 1][1].length <= 200000) n += screen[--at][1].length;
  screen.splice(0, at);
  save("screen", screen);
  save("lines", history.slice(-500));
}
// Ctrl-L: also the screen saved
function clearScreen() {
  editor = null;
  out.textContent = "";
  screen.length = 0;
  clearTimeout(saveTimer);
  saveScreen();
}
let saveTimer = null;
const saveScreenSoon = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveScreen, 300);
};
// (and right away when the page goes: a reload within 300 ms)
addEventListener("pagehide", () => {
  clearTimeout(saveTimer);
  saveScreen();
});

let worker = null;
let pending = 0; // lines sent, not yet answered with a prompt
let loading = false; // the worker is loading the compiler, restoring the session
const history = Array.isArray(load("lines")) ? load("lines") : [];
let histAt = history.length;
// what is on the screen: [class, text, marks, num] (marks: of an echoed
// line with type errors, or null; num: of an echoed line, the input it is
// part of, once the session has kept it)
const screen = [];

// Show text in el, the characters [from, to) of each of marks ([{from,
// to, message, warning}]) as a type error (or, warning: true, a warning,
// in a softer color), which says its message when pointed at.
function render(el, text, marks) {
  el.textContent = "";
  let at = 0;
  for (const m of [...marks].sort((a, b) => a.from - b.from || b.to - a.to)) {
    const from = Math.max(at, m.from), to = Math.min(m.to, text.length);
    if (from >= to) {
      // (inside the one before: its message too)
      if (el.lastChild?.dataset && !el.lastChild.dataset.message.includes(m.message)) el.lastChild.dataset.message += "\n\n" + m.message;
      continue;
    }
    el.append(text.slice(at, from));
    const span = document.createElement("span");
    span.className = m.warning ? "twarn" : "terr";
    span.dataset.message = m.message;
    span.textContent = text.slice(from, to);
    el.append(span);
    at = to;
  }
  el.append(text.slice(at));
}

function write(text, cls = "", keep = true, marks = null, num = null) {
  const span = document.createElement("span");
  if (cls) span.className = cls;
  if (marks?.length) render(span, text, marks);
  else span.textContent = text;
  // (a text box opened at the end, by .edit, stays last)
  if (editor?.dataset.at === "end") out.insertBefore(span, editor);
  else out.append(span);
  term.scrollTop = term.scrollHeight;
  const entry = marks?.length ? [cls, text, marks] : [cls, text];
  if (num !== null) setNum(span, entry, num);
  if (keep) {
    screen.push(entry);
    saveScreenSoon();
  }
  return { span, entry };
}

// ---- type errors (Session.diagnose in host/repl_core.mjs, by the type
// checker): marked in the lines of the input being typed, those entered
// (echoed) and the one in the input field, which is checked when typing
// pauses. The message shows when the pointer is on a mark.

const PROMPT = 4; // the length of ">>> " and "... ", before an echoed line
let echoes = []; // the lines echoed of the input being typed: what write() returned
let checkTimer = null;
let checking = null; // the check requested: {id, text}
let checkId = 0;

// Mark what the checker found in the input, marks: [{line, from, to,
// message}], the last line being `typed` (the input field's, or null: all
// were entered); or null if it can't tell (the input doesn't parse yet):
// then the lines entered keep their marks. ([] clears them: a mark made
// while the input was incomplete goes once it is right.)
function mark(marks, typed) {
  const of = (n) => (marks ?? []).filter((m) => m.line === n);
  if (marks !== null) {
    echoes.forEach(({ span, entry }, n) => {
      const text = entry[1];
      entry[2] = of(n).map((m) => ({ from: m.from + PROMPT, to: m.to + PROMPT, message: m.message, ...(m.warning ? { warning: true } : {}) }));
      if (!entry[2].length) entry[2] = null;
      render(span, text, entry[2] ?? []);
    });
    saveScreenSoon();
  }
  if (typed === null) return;
  const mine = of(echoes.length);
  edit.classList.toggle("marked", mine.length > 0);
  render(marksEl, typed, mine);
  marksEl.scrollLeft = input.scrollLeft;
}
// The input field changed: its marks are of the text before; check again
// once typing pauses.
function edited() {
  clearTimeout(checkTimer);
  checking = null;
  hideTip();
  edit.classList.remove("marked");
  marksEl.textContent = "";
  if (input.value.trim() === "") return;
  checkTimer = setTimeout(() => {
    if (!worker || loading || pending > 0) return; // (a prompt checks again)
    checking = { id: ++checkId, text: input.value };
    worker.postMessage({ type: "check", ...checking });
  }, 200);
}
input.addEventListener("input", edited);
input.addEventListener("scroll", () => (marksEl.scrollLeft = input.scrollLeft));

function showTip(el) {
  if (tip.textContent !== el.dataset.message) tip.textContent = el.dataset.message;
  tip.classList.toggle("warn", el.classList.contains("twarn"));
  tip.style.display = "block";
  // below the mark, or above it at the bottom of the window
  const r = el.getBoundingClientRect(), t = tip.getBoundingClientRect();
  tip.style.left = `${Math.max(8, Math.min(r.left, innerWidth - t.width - 8))}px`;
  tip.style.top = `${r.bottom + 6 + t.height > innerHeight ? Math.max(8, r.top - 6 - t.height) : r.bottom + 6}px`;
}
function hideTip() {
  tip.style.display = "none";
}
out.addEventListener("pointerover", (e) => {
  const el = e.target.closest?.(".terr, .twarn");
  if (el) showTip(el);
  else hideTip();
});
out.addEventListener("pointerleave", hideTip);
// (the marks of the input field are under the pointer, but not its target)
input.addEventListener("pointermove", (e) => {
  const el = [...marksEl.querySelectorAll(".terr, .twarn")].find((s) => {
    const r = s.getBoundingClientRect();
    return e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom;
  });
  if (el) showTip(el);
  else hideTip();
});
input.addEventListener("pointerleave", hideTip);
term.addEventListener("scroll", hideTip);

function setBusy() {
  if (!loading) status.textContent = pending > 0 ? "running…" : "";
  $("stop").disabled = pending === 0 && !loading;
}

// ---- the protobuf schema: {name, files: [.proto names], data: base64}

const toBase64 = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};
const fromBase64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// The names of the .proto files in the FileDescriptorSet bytes (field 1,
// each a FileDescriptorProto whose field 1 is its name); throws if they
// aren't one.
function protoFiles(bytes) {
  const bad = () => { throw new Error("not a binary FileDescriptorSet"); };
  const varint = (b, i) => {
    let v = 0, mul = 1;
    for (let k = 0; k < 10; k++) {
      if (i >= b.length) bad();
      const c = b[i++];
      v += (c & 127) * mul;
      mul *= 128;
      if (c < 128) return [v, i];
    }
    bad();
  };
  const fields = (b) => {
    const out = [];
    for (let i = 0; i < b.length;) {
      let tag, n;
      [tag, i] = varint(b, i);
      const wt = tag % 8;
      if (wt === 0) [, i] = varint(b, i);
      else if (wt === 1) i += 8;
      else if (wt === 5) i += 4;
      else if (wt === 2) {
        [n, i] = varint(b, i);
        if (i + n > b.length) bad();
        out.push([Math.floor(tag / 8), b.subarray(i, i + n)]);
        i += n;
      } else bad();
      if (i > b.length) bad();
    }
    return out;
  };
  const names = [];
  for (const [num, file] of fields(bytes)) {
    if (num !== 1) bad();
    const name = fields(file).find(([n]) => n === 1);
    if (!name) bad();
    names.push(new TextDecoder().decode(name[1]));
  }
  if (!names.length) bad();
  return names;
}

let schema = load("schema");
if (!schema || typeof schema.data !== "string" || !Array.isArray(schema.files)) schema = null;
function showSchema() {
  $("schema-name").textContent = schema ? schema.files.join(", ") : "";
  $("schema-name").title = schema ? `${schema.name}: proto.file("${schema.files[0]}"), ...` : "";
  $("schema-clear").hidden = !schema;
}

function flags() {
  // (a toggle may stand for several options; None is contagious unless
  // --starlarkcompat, in the compiler itself)
  return [...document.querySelectorAll("input[data-flag]")].filter((c) => c.checked).flatMap((c) => c.dataset.flag.split(" "));
}

function start(note) {
  if (worker) worker.terminate();
  closeEditor();
  pending = 0;
  echoes = [];
  promptEl.textContent = ">>> ";
  if (note) write(note, "note");
  const saved = load("journal");
  const journal = saved && JSON.stringify(saved.flags) === JSON.stringify(flags()) && github.hasJournal(saved.journal) ? saved.journal : null;
  entered = journal?.history ?? [];
  loading = true;
  status.textContent = journal ? "restoring the session…" : "loading the compiler…";
  input.disabled = true;
  worker = new Worker("repl_worker.js", { type: "module" });
  worker.onmessage = ({ data: m }) => {
    if (m.type === "ready") {
      loading = false;
      setBusy();
      input.disabled = github.isHeld();
      // (not on a touch screen, where focus raises the keyboard and hides
      // the controls before anything is tapped)
      if (!matchMedia("(pointer: coarse)").matches) input.focus();
    } else if (m.type === "restored") {
      if (m.error && github.toRun()) {
        // (the file's text is run instead)
        save("journal", null);
        start();
      } else if (m.error) {
        write(`(the saved session no longer runs, so it was dropped:)\n${m.error}`, "err");
        startOver();
      } else if (m.count) {
        write(`(restored ${m.count} input${m.count === 1 ? "" : "s"}; .history lists them, .reset starts over)\n`, "note");
      }
      if (!m.error) github.running();
    } else if (m.type === "started") {
      // (a file's text was run)
      if (github.isHeld()) return;
      if (m.error) github.hold(m.error);
      else {
        if (m.transcript.length) showTranscript(m.transcript);
        github.running();
      }
    } else if (m.type === "journal") {
      save("journal", m.journal.history.length ? { flags: flags(), journal: m.journal } : null);
      entered = m.journal.history;
      github.changed(m.journal);
    } else if (m.type === "reset") forgetInputs();
    else if (m.type === "completions") completed(m);
    else if (m.type === "checked") {
      // (not if the line changed since, or was entered)
      if (checking && m.id === checking.id && input.value === checking.text && pending === 0) mark(m.marks, input.value);
    } else if (m.type === "echo") {
      echoes.push(write(m.text, "echo"));
      mark(m.marks ?? null, null);
    }
    else if (m.type === "out") {
      const { span } = write(m.text);
      // .help taller than the terminal (a phone's): show it from its start
      if (m.text.startsWith("Starlark REPL on")) {
        const r = span.getBoundingClientRect();
        if (r.height > term.clientHeight - 40) term.scrollTop += r.top - term.getBoundingClientRect().top - 12;
      }
    }
    else if (m.type === "err") write(m.text, "err");
    else if (m.type === "source") {
      if (m.src === null) write(`(input ${m.num} is no longer in the session)\n`, "err", false);
      else openEditor(m.num, m.src);
    } else if (m.type === "edited") {
      pending--;
      setBusy();
      editDone(m);
    } else if (m.type === "fatal") {
      write(m.text, "err");
      loading = false;
      setBusy();
    } else if (m.type === "prompt") {
      pending--;
      if (!m.more) {
        // (the lines of an input the session kept can be edited)
        if (m.accepted) {
          if (m.src) showHeld(m.src);
          for (const { span, entry } of echoes) setNum(span, entry, m.accepted);
          saveScreenSoon();
        } else if (refusable(echoes)) {
          // (an input the session didn't keep can be edited and run again)
          // (with its number, where it goes in the session once fixed)
          const key = `r${m.refused ?? ""}_${Date.now().toString(36)}${++refusedCount}`;
          for (const { span, entry } of echoes) setRefused(span, entry, key);
          saveScreenSoon();
        }
        echoes = []; // the next line starts another input
      }
      if (pending === 0) {
        promptEl.textContent = m.more ? "... " : ">>> ";
        // a "..." line starts at the block's indent (Session.indent()),
        // unless something was typed meanwhile; backspace removes it
        if (m.indent && input.value === "") input.value = m.indent;
        edited(); // (what was typed meanwhile is checked now)
      }
      setBusy();
    }
  };
  worker.onerror = (e) => {
    write(`worker error: ${e.message}\n`, "err");
    loading = false;
    setBusy();
  };
  worker.postMessage({ type: "init", flags: flags(), journal, schema: schema ? fromBase64(schema.data) : null, file: github.toRun() });
  setBusy();
}

// A line typed (or an example's): .serve here, else to the worker.
function enter(line) {
  const serve = /^\s*\.serve(?:\s+(\S+))?\s*$/.exec(line);
  if (serve && pending === 0 && promptEl.textContent === ">>> ") openSite(line, serve[1]);
  else send(line);
}

// ---- .serve NAME: an example site, run by this browser (web/serve_sw.js)

let siteNames = ["spa", "order", "payment", "tasks"]; // (apps/index.json says, once fetched)
fetch("apps/index.json").then((r) => (r.ok ? r.json() : null)).then((names) => names && (siteNames = names)).catch(() => {});

function openSite(line, name) {
  write(">>> " + line.trim() + "\n", "echo");
  if (!name || !siteNames.includes(name)) {
    write(`${name ? `there is no site ${name}. ` : ""}usage: .serve NAME, one of ${siteNames.join(", ")}: examples/NAME/ as a web site, ` +
      "served by this browser (bin/raisinserve's serve.ray and the program, in a service worker), in a new tab; " +
      "its data is kept in this browser (serve/NAME/.reset forgets it)\n", name ? "err" : "note");
    return;
  }
  const url = new URL(`serve/${name}/`, location.href).href;
  // (Enter, or a click: the browser lets a page open a tab then)
  const opened = window.open(url, "_blank");
  const { span } = write(`${opened ? "opened" : "open"} examples/${name}/ as a site: `, "note");
  const a = document.createElement("a");
  a.href = url;
  a.target = "_blank";
  a.textContent = url;
  span.append(a, "\n");
  screen[screen.length - 1][1] += url + "\n"; // (as saved: text)
  saveScreenSoon();
}

// (the worker echoes the line when it gets to it)
function send(line) {
  pending++;
  setBusy();
  worker.postMessage({ type: "line", line });
}

// Replace a text field's text from..to with text, the cursor after it, as
// typing it would: undo (Ctrl-Z) then takes it back, and what was typed
// before it too. (setRangeText leaves it out of the browser's undo history,
// which then stops there: undoing after Enter in an input's text box, say.)
// execCommand acts on the focused field; elsewhere (or where it isn't
// supported) setRangeText.
function typeText(field, text, from, to) {
  if (document.activeElement === field && typeof document.execCommand === "function") {
    field.setSelectionRange(from, to);
    try {
      if (text === "" ? from === to || document.execCommand("delete") : document.execCommand("insertText", false, text)) return;
    } catch {}
  }
  field.setRangeText(text, from, to, "end");
}

// ---- Tab completion: the worker asks the session (Session.complete in
// host/repl_core.mjs: after a "." the fields and methods that the type
// checker finds for the expression before it, else the names in scope).
// One candidate is inserted; of several, what they have in common, and if
// that adds nothing they are listed (with their types, if few).

// In the text box of an earlier input being edited (openEditor) Tab
// completes too, in the session as it was before that input, with the
// lines above the cursor's as the block it is in; the candidates are
// listed under the box.

let asked = null; // the completion requested: {id, field, text, cursor, editor?, list?}
// field: the input or the editor's text box. done(): after it changes.
function complete(field = input, done = edited, editorBox = null) {
  if (!worker || loading) return;
  const text = field.value, cursor = field.selectionStart ?? text.length;
  const start = text.lastIndexOf("\n", cursor - 1) + 1; // of the cursor's line
  if (/^\s*$/.test(text.slice(start, cursor))) {
    // at the start of a line Tab indents (a block's lines), with a tab as
    // the indentation that "..." lines start with
    typeText(field, "\t", cursor, field.selectionEnd ?? cursor);
    done();
    return;
  }
  const req = { id: (asked?.id ?? 0) + 1, text: text.slice(start, text.indexOf("\n", cursor) < 0 ? text.length : text.indexOf("\n", cursor)), cursor: cursor - start };
  // (a refused input's box: in the session as it is now)
  if (editorBox) req.at = { num: editorBox.dataset.refused ? Number.MAX_SAFE_INTEGER : Number(editorBox.dataset.num), lines: start ? text.slice(0, start - 1).split("\n") : [] };
  asked = { ...req, field, value: text, offset: start, done, editorBox };
  worker.postMessage({ type: "complete", ...req });
}
function completed(m) {
  // (not if the text changed since, or the text box is gone)
  if (!asked || m.id !== asked.id || asked.field.value !== asked.value || (asked.editorBox && asked.editorBox !== editor)) return;
  const { field, offset, done, editorBox } = asked;
  const listed = editorBox?.querySelector(".editor-list");
  if (listed) listed.textContent = "";
  if (m.items.length === 0) return;
  const names = m.items.map((it) => it.name);
  let common = names[0];
  for (const n of names) while (!n.startsWith(common)) common = common.slice(0, -1);
  if (common.length > m.to - m.from) {
    typeText(field, common, offset + m.from, offset + m.to);
    done();
    return;
  }
  const detailed = m.items.length <= 12 && m.items.some((it) => it.detail);
  const list = detailed
    ? m.items.map((it) => `  ${it.label ?? it.name}${it.detail ? (it.label ? " " : ": ") + it.detail : ""}\n`).join("")
    : "  " + m.items.map((it) => it.label ?? it.name).join("  ") + "\n";
  if (listed) listed.textContent = list;
  else write(list, "note", false);
}
$("tab").addEventListener("pointerdown", (e) => e.preventDefault()); // keep the input's focus and cursor
$("tab").addEventListener("click", () => {
  // (in the text box of an earlier input, if that has the focus)
  const ta = editor?.querySelector("textarea");
  if (ta && document.activeElement === ta) ta.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
  else {
    complete();
    input.focus();
  }
});
// Clear: as Ctrl-L (the screen; the session is kept), without taking the
// focus from the input (on a phone, the keyboard stays up)
$("clear").addEventListener("pointerdown", (e) => e.preventDefault());
$("clear").addEventListener("click", () => {
  clearScreen();
  input.focus();
});

input.addEventListener("keydown", (e) => {
  if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
    e.preventDefault();
    complete();
  } else if (e.key === "Enter") {
    e.preventDefault();
    const line = input.value;
    input.value = "";
    if (line.trim() !== "" && history[history.length - 1] !== line) history.push(line);
    histAt = history.length;
    edited();
    enter(line);
  } else if (e.key === "ArrowUp" && histAt > 0) {
    e.preventDefault();
    input.value = history[--histAt];
    edited();
  } else if (e.key === "ArrowDown") {
    e.preventDefault();
    histAt = Math.min(history.length, histAt + 1);
    input.value = history[histAt] ?? "";
    edited();
  } else if (e.key === "l" && e.ctrlKey) {
    e.preventDefault();
    clearScreen();
  }
});

// Pasting several lines types each of them. Of text copied from a REPL
// session (lines with the ">>> " prompt) those are the lines typed there,
// without their prompts, and not what the REPL printed (pastedInput in
// host/repl_core.mjs).
input.addEventListener("paste", (e) => {
  const text = e.clipboardData.getData("text");
  const typed = pastedInput(text);
  if (typed === text && !text.includes("\n")) return;
  e.preventDefault();
  if (!typed.includes("\n")) {
    typeText(input, typed, input.selectionStart, input.selectionEnd);
    edited();
    return;
  }
  // (lines pasted have their own indentation: not after the block's)
  const lines = ((input.value.trim() === "" ? "" : input.value) + typed).split("\n");
  input.value = lines.pop();
  edited();
  for (const line of lines) send(line);
});

// A click in the terminal focuses the input line, unless it selected text.
// On a touch screen, only a short tap does: a long press may start
// selecting the output to copy (iOS ends it with a click), and focusing the
// input would drop that selection.
let pointer = { type: "mouse", at: 0 };
term.addEventListener("pointerdown", (e) => (pointer = { type: e.pointerType, at: e.timeStamp }));
term.addEventListener("click", (e) => {
  if (e.target.closest?.(".editor")) return;
  if (getSelection().toString()) return;
  if (pointer.type !== "mouse" && e.timeStamp - pointer.at > 400) return;
  // an earlier input: edit it
  const typed = e.target.closest?.("#out [data-num]");
  if (typed && worker && !loading) {
    worker.postMessage({ type: "source", num: Number(typed.dataset.num) });
    return;
  }
  // one that was refused: edit it, to run it again
  const refused = e.target.closest?.("#out [data-refused]");
  if (refused && worker && !loading) {
    openEditor(null, refusedSource(refused.dataset.refused), refused.dataset.refused);
    return;
  }
  input.focus();
});

// Typing shows the end of the session: focusing the input scrolls the
// terminal to the bottom, after the controls hide (on a touch screen) and
// as the on-screen keyboard comes up.
const bottom = () => (term.scrollTop = term.scrollHeight);
input.addEventListener("focus", () => {
  requestAnimationFrame(bottom);
  setTimeout(bottom, 400); // (the keyboard's animation)
});
window.visualViewport?.addEventListener("resize", () => {
  if (document.activeElement === input) bottom();
});

// iOS zooms the page in to focus a text field with text under 16px (the
// input's is 14px), and leaves it zoomed. maximum-scale stops that; iOS
// still lets the user zoom by pinching.
if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) {
  const vp = document.querySelector('meta[name="viewport"]');
  vp.content += ", maximum-scale=1";
}

// Stop: the input running is dropped (it isn't in the journal); stopping
// the restore drops the saved session
$("stop").addEventListener("click", () => {
  if (loading && github.toRun()) {
    save("journal", null);
    github.hold("(stopped)\n");
    start();
  } else if (loading && load("journal")) {
    startOver();
    start("\n(stopped restoring; the session starts over)\n");
  } else start("\n(stopped)\n");
});
for (const c of document.querySelectorAll("input[data-flag]")) {
  c.addEventListener("change", () => {
    startOver();
    github.retry(); // (a file that didn't run may now)
    start(`\n(dialect: ${flags().join(" ") || "default"}; the session starts over)\n`);
  });
}
$("schema").addEventListener("click", () => $("schema-file").click());
$("schema-file").addEventListener("change", async () => {
  const f = $("schema-file").files[0];
  $("schema-file").value = "";
  if (!f) return;
  const bytes = new Uint8Array(await f.arrayBuffer());
  let files;
  try {
    files = protoFiles(bytes);
  } catch (e) {
    write(`(${f.name}: ${e.message}; make one with protoc --include_imports --descriptor_set_out=set.binpb x.proto)\n`, "err");
    return;
  }
  schema = { name: f.name, files, data: toBase64(bytes) };
  save("schema", schema);
  showSchema();
  start(`\n(schema ${f.name}: ${files.join(", ")}; proto.file(\"${files[0]}\") opens one; the session is replayed with it)\n`);
});
$("schema-clear").addEventListener("click", () => {
  schema = null;
  save("schema", null);
  showSchema();
  start("\n(schema removed; the session is replayed without it)\n");
});
showSchema();
for (const b of document.querySelectorAll("[data-example]")) {
  b.addEventListener("click", () => {
    // (no focus to the input: on a phone that would raise the keyboard
    // over the example's output)
    for (const line of b.dataset.example.split("\n")) enter(line);
  });
}

// ---- editing an earlier input (Session.edit): the lines of an input the
// session kept carry its number (data-num, and in the screen saved);
// clicking one, or .edit N, opens it in a text box in its place (or at the
// end, if it is no longer on the screen). Running it replaces the input
// and replays the session; if the session then fails (the input, or one
// after it that depended on the old version), the box says why and
// nothing changes.

let editor = null; // the text box open, if any (a div.editor in #out)

// The lines echoed of the input just accepted, as the session holds it
// (src): when that isn't what was typed (an expression with no effect, `x`,
// is held as `print(x)`), they show it instead, its extra lines in the
// last one.
function showHeld(src) {
  const lines = src.replace(/\s+$/, "").split("\n").map((l, i) => (i ? "... " : ">>> ") + l + "\n");
  const typed = echoes.map(({ entry }) => entry[1]).join("");
  if (!echoes.length || lines.length < echoes.length || lines.join("") === typed) return;
  echoes.forEach(({ span, entry }, i) => {
    const text = i < echoes.length - 1 ? lines[i] : lines.slice(i).join("");
    span.textContent = text;
    entry.length = 2;
    entry[1] = text;
  });
}

function setNum(span, entry, num) {
  span.dataset.num = num;
  span.classList.add("typed");
  entry[2] ??= null;
  entry[3] = num;
}

// Inputs the session refused (one with type errors, or one that failed):
// their echoed lines carry a key of their own (data-refused, and in the
// screen saved, entry[4]: "r" and the input's number, "_" and more to make
// it unique); clicking one opens it in a text box too, and running that
// adds it to the session in its place, after the inputs typed before it,
// as editing an input replaces it (Session.insert). (A key with no number,
// saved before keys had one: it is entered again as a new input.)
let refusedCount = 0;
function setRefused(span, entry, key) {
  span.dataset.refused = key;
  span.classList.add("typed");
  entry[2] ??= null;
  entry[3] ??= null;
  entry[4] = key;
}
// The session starts over (.reset, a change of dialect, a saved session
// dropped): the inputs on the screen stay there as text, but can't be edited
// any more (the new session gives out their numbers again).
function forgetInputs() {
  closeEditor();
  for (const el of out.querySelectorAll(".typed")) {
    delete el.dataset.num;
    delete el.dataset.refused;
    el.classList.remove("typed", "hover");
  }
  for (const entry of screen) entry.length = Math.min(entry.length, 3);
  saveScreenSoon();
}
// Drop the saved session, so that the next one starts over.
function startOver() {
  save("journal", null);
  forgetInputs();
}
// Whether the lines echoed of an input that wasn't kept are one to edit:
// not a command (".type x"), nor nothing.
function refusable(lines) {
  const first = lines[0]?.entry[1].slice(PROMPT) ?? "";
  return lines.length > 0 && !/^\s*\.[A-Za-z]/.test(first) && lines.some(({ entry }) => entry[1].slice(PROMPT).trim() !== "");
}
// The text of a refused input, from its echoed lines (without their
// prompts, and the empty line that ended a block).
function refusedSource(key) {
  return [...out.querySelectorAll(`[data-refused="${key}"]`)].map((el) => el.textContent)
    .join("").split("\n").map((l) => l.slice(PROMPT)).join("\n").replace(/\s+$/, "");
}
// The number a refused input had (where it goes once fixed), or null.
const refusedNum = (key) => Number(/^r(\d+)_/.exec(key)?.[1]) || null;
// The lines on the screen of the input that a text box edits.
const linesOf = (box) => out.querySelectorAll(box.dataset.refused ? `[data-refused="${box.dataset.refused}"]` : `[data-num="${box.dataset.num}"]`);

// (pointing at one line of an input shows all of its lines as one)
out.addEventListener("pointerover", (e) => {
  const typed = e.target.closest?.("#out [data-num], #out [data-refused]");
  const same = (el) => typed && (typed.dataset.num ? el.dataset.num === typed.dataset.num : el.dataset.refused === typed.dataset.refused);
  for (const el of out.querySelectorAll(".typed.hover")) if (!same(el)) el.classList.remove("hover");
  if (typed) for (const el of out.querySelectorAll(".typed")) if (same(el)) el.classList.add("hover");
});
out.addEventListener("pointerleave", () => {
  for (const el of out.querySelectorAll(".typed.hover")) el.classList.remove("hover");
});

function closeEditor() {
  if (!editor) return;
  for (const el of linesOf(editor)) el.hidden = false;
  editor.remove();
  editor = null;
}

// num: the input's number; or refused: the key of an input that was refused
function openEditor(num, src, refused = null) {
  closeEditor();
  const box = document.createElement("div");
  box.className = "editor";
  if (refused) box.dataset.refused = refused;
  else box.dataset.num = num;
  box.innerHTML = `<div class="editor-head"></div><textarea spellcheck="false" autocapitalize="off" autocomplete="off"></textarea>` +
    `<div class="editor-bar"><button class="run">Run</button><button class="cancel">Cancel</button><span class="editor-hint"></span></div><pre class="editor-list note"></pre><div class="editor-err err"></div>`;
  box.querySelector(".editor-head").textContent = refused ? "editing an input that wasn't run" : `editing input ${num}`;
  box.querySelector(".editor-hint").textContent = refused
    ? (refusedNum(refused) ? "Ctrl-Enter runs it in its place, then the inputs after it; Tab completes; Esc cancels" : "Ctrl-Enter runs it as a new input; Tab completes; Esc cancels")
    : "Ctrl-Enter runs it in place of the old one, then the inputs after it; Tab completes; Esc cancels; empty, it removes the input";
  const ta = box.querySelector("textarea");
  ta.value = src;
  ta.setAttribute("aria-label", refused ? "the input that wasn't run" : `input ${num}`);
  const lines = [...linesOf(box)];
  if (lines.length) {
    out.insertBefore(box, lines[0]);
    for (const el of lines) el.hidden = true;
  } else {
    box.dataset.at = "end";
    out.append(box);
  }
  editor = box;
  const fit = () => {
    ta.style.height = "auto";
    ta.style.height = `${ta.scrollHeight + 2}px`;
  };
  ta.addEventListener("input", fit);
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey || e.shiftKey)) {
      e.preventDefault();
      runEdit();
    } else if (e.key === "Enter" && !e.altKey) {
      // a new line, indented as the block is there (as "..." lines are)
      e.preventDefault();
      const at = ta.selectionStart;
      typeText(ta, "\n" + nextIndent(ta.value.slice(0, at)), at, ta.selectionEnd);
      fit();
    } else if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) {
      // complete the name, field or method before the cursor (at the start
      // of a line: indent it), or with Shift dedent the line
      e.preventDefault();
      const at = ta.selectionStart, start = ta.value.lastIndexOf("\n", at - 1) + 1;
      if (!e.shiftKey) complete(ta, fit, box);
      else {
        const lead = /^(\t| {1,4})/.exec(ta.value.slice(start));
        if (lead) typeText(ta, "", start, start + lead[0].length);
        fit();
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeEditor();
      input.focus();
    }
  });
  box.querySelector(".run").addEventListener("click", runEdit);
  box.querySelector(".cancel").addEventListener("click", () => closeEditor());
  requestAnimationFrame(() => {
    fit();
    box.scrollIntoView({ block: "nearest" });
    ta.focus();
  });
}

function runEdit() {
  if (!editor || !worker || loading || editor.classList.contains("running")) return;
  const num = refusedNum(editor.dataset.refused);
  if (editor.dataset.refused && !num) {
    // a refused input with no number: typed again, as a new input
    const src = editor.querySelector("textarea").value.replace(/\s+$/, "");
    if (promptEl.textContent === "... ") {
      editor.querySelector(".editor-err").textContent = "an input is being typed: finish it first\n";
      return;
    }
    closeEditor();
    if (src.trim() === "") return;
    for (const line of src.split("\n")) send(line);
    if (needsMore(src)) send(""); // (the empty line that ends a block)
    if (!matchMedia("(pointer: coarse)").matches) input.focus();
    return;
  }
  editor.classList.add("running");
  editor.querySelector(".run").disabled = true;
  editor.querySelector(".editor-err").textContent = "";
  pending++;
  setBusy();
  const src = editor.querySelector("textarea").value;
  if (editor.dataset.refused) worker.postMessage({ type: "insert", num, key: editor.dataset.refused, src });
  else worker.postMessage({ type: "edit", num: Number(editor.dataset.num), src });
}

// The answer to runEdit (edit, or insert: m.key is the refused input's): the
// session as it is now, input by input
// (Session.transcript), replaces the screen; or why not, in the text box.
function editDone(m) {
  if (!m.ok) {
    if (editor && (m.key ? editor.dataset.refused === m.key : Number(editor.dataset.num) === m.num)) {
      editor.classList.remove("running");
      editor.querySelector(".run").disabled = false;
      editor.querySelector(".editor-err").textContent = m.error;
      editor.querySelector("textarea").focus();
    } else write(m.error, "err");
    return;
  }
  showTranscript(m.transcript);
  const gone = !m.transcript.some((t) => t.num === m.num);
  write(`(input ${m.num} ${m.key ? "added in its place" : gone ? "removed" : "changed"}; the session was replayed, and is shown as it runs now)\n`, "note");
  if (!gone) out.querySelector(`[data-num="${m.num}"]`)?.scrollIntoView({ block: "nearest" });
  if (!matchMedia("(pointer: coarse)").matches) input.focus();
}

// The session as it is now, input by input (Session.transcript), replaces
// the screen.
function showTranscript(transcript) {
  closeEditor();
  clearScreen();
  for (const { num, src, out: printed } of transcript) {
    const lines = src.split("\n");
    // (a block ended with an empty line when it was typed)
    const block = /^[ \t]/.test(lines[lines.length - 1]) || (lines.length === 1 && lines[0].replace(/#.*$/, "").trimEnd().endsWith(":"));
    const text = lines.map((l, i) => (i ? "... " : ">>> ") + l + "\n").join("") + (block ? "... \n" : "");
    write(text, "echo", true, null, num);
    if (printed) write(printed);
  }
}

// ---- control-click: the definition of the name under the pointer (or the
// file that a load()'s path names, ...), found by web/github/definitions.js
// in the session's text; one in the session is selected on the screen, one
// in the repository opens beside the terminal.

let entered = []; // the session's inputs (Session.journal's history)

// The text on the screen of an input's lines (els), without the prompts, and
// where in it the caret is (at: {node, offset}, or null).
function typedText(els, at = null) {
  let raw = "", offset = null;
  for (const el of els) {
    if (at && el.contains(at.node)) {
      const r = document.createRange();
      r.setStart(el, 0);
      r.setEnd(at.node, at.offset);
      offset = raw.length + r.toString().length;
    }
    raw += el.textContent;
  }
  const lines = raw.replace(/\n$/, "").split("\n");
  if (offset !== null) {
    const before = raw.slice(0, offset).split("\n");
    offset = lines.slice(0, before.length - 1).reduce((n, l) => n + Math.max(0, l.length - PROMPT) + 1, 0) + Math.max(0, before.at(-1).length - PROMPT);
  }
  return { text: lines.map((l) => l.slice(PROMPT)).join("\n"), offset };
}

// Select [offset, offset + length) of an input's text on the screen.
function selectTyped(els, offset, length) {
  const { text } = typedText(els);
  const line = text.slice(0, offset).split("\n").length;
  let from = offset + line * PROMPT; // (as an offset of what is shown)
  for (const el of els) {
    if (from >= el.textContent.length) {
      from -= el.textContent.length;
      continue;
    }
    const r = document.createRange();
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let left = from, started = false;
    for (let t = walk.nextNode(); t; t = walk.nextNode()) {
      if (!started && left < t.length) { r.setStart(t, left); started = true; left += length; }
      if (started && left <= t.length) { r.setEnd(t, left); break; }
      left -= t.length;
    }
    el.scrollIntoView({ block: "nearest" });
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    return;
  }
}

github.onFollow(term, async (e) => {
  const at = github.caretAt(e);
  if (!at) return;
  // the session's text: its inputs, and the one pointed at as it is there
  const parts = entered.filter((c) => c.snapshot === undefined).map((c) => ({ num: c.num, text: c.typed ?? c.src }));
  const put = (part, before = Infinity) => {
    const i = parts.findIndex((p) => p.num >= before);
    if (i < 0) parts.push(part);
    else parts.splice(i, parts[i].num === before ? 1 : 0, part);
    return part;
  };
  const echoed = echoes.map(({ span }) => span);
  const box = at.node.closest?.(".editor");
  const el = (at.node.closest ? at.node : at.node.parentElement).closest("#out > span");
  let mine, offset; // the part that is pointed at, and where
  if (box) {
    const num = box.dataset.refused ? refusedNum(box.dataset.refused) : Number(box.dataset.num);
    mine = put({ field: at.node, num, text: at.node.value }, num ?? undefined);
    offset = at.offset;
  } else if (at.node === input) {
    const above = echoed.length ? typedText(echoed).text + "\n" : "";
    mine = put({ text: above + input.value, els: echoed });
    offset = above.length + at.offset;
  } else if (!el) return;
  else if (el.dataset.num || el.dataset.refused || echoed.includes(el)) {
    const els = el.dataset.num ? [...out.querySelectorAll(`[data-num="${el.dataset.num}"]`)]
      : el.dataset.refused ? [...out.querySelectorAll(`[data-refused="${el.dataset.refused}"]`)] : echoed;
    const typed = typedText(els, at);
    const num = Number(el.dataset.num) || refusedNum(el.dataset.refused);
    mine = put({ num, text: typed.text, els }, num || undefined);
    offset = typed.offset;
  }
  const say = (text) => { status.textContent = text; };
  try {
    if (!mine) {
      const r = document.createRange();
      r.setStart(el, 0);
      r.setEnd(at.node, at.offset);
      // (an input from before a .reset, or printed text)
      const old = el.classList.contains("echo") ? typedText([el], at) : null;
      if (!(await github.follow(old?.text ?? el.textContent, old?.offset ?? r.toString().length, { printed: !old }))) say("nothing found there");
      return;
    }
    let text = "";
    for (const p of parts) {
      p.from = text.length;
      text += p.text.replace(/\n+$/, "") + "\n";
    }
    const to = await github.follow(text, mine.from + offset);
    if (to === false) return say("no definition found");
    say("");
    if (to === true) return;
    const part = parts.findLast((p) => p.from <= to.offset);
    const from = to.offset - part.from;
    if (part.field) {
      part.field.focus();
      part.field.setSelectionRange(from, from + to.length);
      return;
    }
    const els = part.els ?? [...out.querySelectorAll(`[data-num="${part.num}"]`)];
    const shown = els.filter((s) => !s.hidden);
    if (shown.length && from < typedText(shown).text.length) selectTyped(shown, from, to.length);
    else if (part === mine) input.setSelectionRange(from - (part.text.length - input.value.length), from - (part.text.length - input.value.length) + to.length);
    else if (editor) say(`defined in input ${part.num}`); // (what is in the text box stays)
    else worker.postMessage({ type: "source", num: part.num }); // (cleared from the screen: in a text box)
  } catch (e) {
    say(e.message);
  }
});

// the previous visit: its dialect and screen
const saved = load("journal");
let dropped = [];
if (saved && Array.isArray(saved.flags)) {
  // (a session saved when the globalreassign toggle was that option alone
  // runs as well with --globalredefine, which the toggle now adds)
  for (const c of document.querySelectorAll("input[data-flag]")) c.checked = c.dataset.flag.split(" ").some((f) => saved.flags.includes(f));
  // (a session saved with an option no toggle offers any more, such as
  // --recursion, may not run without it: it starts over)
  // (--contagiousnone, once a toggle of its own and then the default the
  // REPL passed, is gone: a session saved with it runs as well without)
  const offered = new Set([...document.querySelectorAll("input[data-flag]")].flatMap((c) => c.dataset.flag.split(" ")).concat("--contagiousnone"));
  dropped = saved.flags.filter((f) => !offered.has(f));
  if (dropped.length) save("journal", null);
  else if (JSON.stringify(saved.flags) !== JSON.stringify(flags())) save("journal", { ...saved, flags: flags() });
}
const shown = load("screen");
if (Array.isArray(shown)) {
  for (const [cls, text, marks, num, refused] of shown) {
    if (typeof text !== "string") continue;
    const w = write(text, cls, true, Array.isArray(marks) ? marks : null, Number.isInteger(num) ? num : null);
    if (typeof refused === "string" && /^r\w+$/.test(refused)) setRefused(w.span, w.entry, refused);
  }
}
if (dropped.length) forgetInputs();
await github.open({ write, clear: clearScreen, restart: () => start(), fileEdited: (path, text) => worker?.postMessage({ type: "edit-file", path, text }) });
start(dropped.length ? `\n(the saved session used ${dropped.join(" ")}, which this REPL no longer offers; the session starts over)\n` : undefined);
