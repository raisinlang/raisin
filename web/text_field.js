// text_field.js — typing in the text fields that hold code: the REPL's
// (web/repl.js) and those of the pages that show files (web/pages/).
import { nextIndent } from "./host/repl_core.mjs";

// Replace a text field's text from..to with text, the cursor after it, as
// typing it would: undo (Ctrl-Z) then takes it back, and what was typed
// before it too. (setRangeText leaves it out of the browser's undo history,
// which then stops there: undoing after Enter in an input's text box, say.)
// execCommand acts on the focused field; elsewhere (or where it isn't
// supported) setRangeText.
export function typeText(field, text, from, to) {
  if (document.activeElement === field && typeof document.execCommand === "function") {
    field.setSelectionRange(from, to);
    try {
      if (text === "" ? from === to || document.execCommand("delete") : document.execCommand("insertText", false, text)) return;
    } catch {}
  }
  field.setRangeText(text, from, to, "end");
}

/**
 * A text box (a textarea) of code: as high as its text, and with the keys for
 * it: Enter indents as the block is there (as "..." lines are), Tab completes,
 * Shift-Tab dedents, Ctrl- or Shift-Enter runs. Returns fit(), to call when
 * its text was changed otherwise.
 */
export function codeBox(ta, { run, complete, escape = null }) {
  const fit = () => {
    ta.style.height = "auto";
    ta.style.height = `${ta.scrollHeight + 2}px`;
  };
  ta.addEventListener("input", fit);
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey || e.shiftKey)) {
      e.preventDefault();
      run();
    } else if (e.key === "Enter" && !e.altKey) {
      // a new line, indented as the block is there (with spaces, if the text is)
      e.preventDefault();
      const at = ta.selectionStart;
      const indent = nextIndent(ta.value.slice(0, at));
      typeText(ta, "\n" + (/^ {2,}\S/m.test(ta.value) ? indent.replace(/\t/g, "    ") : indent), at, ta.selectionEnd);
      fit();
    } else if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) {
      // complete the name, field or method before the cursor (at the start
      // of a line: indent it), or with Shift dedent the line
      e.preventDefault();
      const at = ta.selectionStart, start = ta.value.lastIndexOf("\n", at - 1) + 1;
      if (!e.shiftKey) complete(fit);
      else {
        const lead = /^(\t| {1,4})/.exec(ta.value.slice(start));
        if (lead) typeText(ta, "", start, start + lead[0].length);
        fit();
      }
    } else if (e.key === "Escape" && escape) {
      e.preventDefault();
      escape();
    }
  });
  return fit;
}

/** Tab completion in text fields, by a session (Session.complete). */
export class Completion {
  /** ask({id, text, cursor, at}): ask the session's worker, whose answer goes to answered(). */
  constructor(ask) {
    this.ask = ask;
    this.asked = null; // {id, field, value, offset, done, list, there}
  }

  /**
   * Complete the name before field's cursor. done(): the text changed.
   * list(text): show these candidates ("": none). num: complete as in the
   * session before that input, with field's lines above the cursor's as the
   * block it is in (Session.complete's `at`), or null. there(): whether the
   * answer is still wanted.
   */
  start(field, { done, list, num = null, there = () => true }) {
    const text = field.value, cursor = field.selectionStart ?? text.length;
    const start = text.lastIndexOf("\n", cursor - 1) + 1; // of the cursor's line
    if (/^\s*$/.test(text.slice(start, cursor))) {
      // at the start of a line Tab indents (a block's lines), with a tab as
      // the indentation that "..." lines start with, or with spaces as the text's
      typeText(field, /^ {2,}\S/m.test(text) ? "    " : "\t", cursor, field.selectionEnd ?? cursor);
      done();
      return;
    }
    const end = text.indexOf("\n", cursor);
    const req = { id: (this.asked?.id ?? 0) + 1, text: text.slice(start, end < 0 ? text.length : end), cursor: cursor - start };
    if (num !== null) req.at = { num, lines: start ? text.slice(0, start - 1).split("\n") : [] };
    this.asked = { id: req.id, field, value: text, offset: start, done, list, there };
    this.ask(req);
  }

  /** The answer: {id, from, to, items}. */
  answered(m) {
    const { asked } = this;
    // (not if the text changed since)
    if (!asked || m.id !== asked.id || asked.field.value !== asked.value || !asked.there()) return;
    const { field, offset, done, list } = asked;
    list("");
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
    list(detailed
      ? m.items.map((it) => `  ${it.label ?? it.name}${it.detail ? (it.label ? " " : ": ") + it.detail : ""}\n`).join("")
      : "  " + m.items.map((it) => it.label ?? it.name).join("  ") + "\n");
  }
}
