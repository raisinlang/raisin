// viewer.js — a file of the repository beside the terminal: opened by
// control-clicking what refers to it (definitions.js), at the line that it
// is about, and changed there (github.js saves that in the pull request).
import { find } from "./definitions.js";

const el = (tag, props = {}, ...children) => {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
};

// ---- control-click (on a Mac also command-click; there control-click is
// the right button's, which asks for the context menu)

const MAC = /^Mac/.test(navigator.platform);

/** Call follow(event) when what is in element is control-clicked. */
export function onFollow(element, follow) {
  let menuAt = -Infinity; // (Firefox sends a click after the menu's event)
  const go = (e) => {
    if (e.target.closest?.("a, button")) return;
    e.preventDefault();
    e.stopPropagation();
    follow(e);
  };
  element.addEventListener("click", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.button === 0 && e.timeStamp - menuAt > 500) go(e);
  }, true);
  element.addEventListener("contextmenu", (e) => {
    if (!MAC || !e.ctrlKey) return;
    menuAt = e.timeStamp;
    go(e);
  }, true);
}
// (the pointer shows that a click would follow)
const held = (e) => document.body.classList.toggle("following", e.type !== "blur" && (e.ctrlKey || e.metaKey));
for (const type of ["keydown", "keyup", "pointermove", "blur"]) addEventListener(type, held);

/** Where in its text the pointer is: {node, offset}, node being a text node or a text field; or null. */
export function caretAt(e) {
  const p = document.caretPositionFromPoint?.(e.clientX, e.clientY);
  const field = e.target.closest?.("input, textarea");
  if (field) return { node: field, offset: p?.offsetNode === field ? p.offset : field.selectionStart };
  if (p) return { node: p.offsetNode, offset: p.offset };
  const r = document.caretRangeFromPoint?.(e.clientX, e.clientY);
  return r ? { node: r.startContainer, offset: r.startOffset } : null;
}

// ---- the file

export class Viewer {
  /**
   * files: github.js's (read, list, edit, revert, status, url, ...).
   * place(box): puts it in the page. leave(to): if given, this shows one file
   * only (its page, web/pages/): called to go to a place in another.
   */
  constructor(files, { place, leave = null }) {
    Object.assign(this, { files, place, leave });
    this.path = null; // of the file shown, if any
    this.crlf = false; // whether its lines end so (a text field's never do)
    this.back = []; // the places before: {path, offset, length, top}
    this.asked = 0; // the last go()
    this.build();
  }

  build() {
    const button = (text, title, onclick) => el("button", { type: "button", textContent: text, title, onclick });
    this.backButton = button("←", "Back to where you were", () => this.goBack());
    this.name = el("input", { id: "viewer-path", spellcheck: false, autocomplete: "off", ariaLabel: "the file's path; another opens that one", title: "Type a path to open another file" });
    this.names = el("datalist", { id: "viewer-paths" });
    this.name.setAttribute("list", "viewer-paths");
    this.onGitHub = el("a", { target: "_blank", rel: "noopener", textContent: "GitHub", title: "This line on GitHub" });
    this.onPage = el("a", { target: "_blank", textContent: "page", title: "This file on a page of its own" });
    this.revertButton = button("revert", "Undo all changes to this file", () => this.revert());
    this.status = el("div", { id: "viewer-status" });
    this.numbers = el("pre", { id: "viewer-numbers", ariaHidden: "true" });
    this.band = el("div", { id: "viewer-band" });
    this.area = el("textarea", { id: "viewer-text", spellcheck: false, autocomplete: "off", ariaLabel: "the file's text", wrap: "off" });
    this.area.setAttribute("autocapitalize", "off");
    this.box = el("section", { id: "viewer", hidden: true, ariaLabel: "a file of the repository" },
      el("div", { className: "bar" }, ...(this.leave ? [] : [this.backButton]), this.name, this.names, this.onGitHub,
        ...(this.leave ? [this.revertButton] : [this.onPage, this.revertButton, button("✕", "Close (Esc)", () => this.close())])),
      this.status,
      el("div", { id: "viewer-body" }, this.numbers, el("div", { id: "viewer-code" }, this.band, this.area)));
    this.place(this.box);

    this.area.addEventListener("scroll", () => this.scrolled());
    this.area.addEventListener("input", () => {
      this.number();
      this.save();
    });
    this.area.addEventListener("keydown", (e) => {
      if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        document.execCommand("insertText", false, /^ {2,}\S/m.test(this.area.value) ? "    " : "\t");
      }
    });
    this.box.addEventListener("keydown", (e) => { if (e.key === "Escape" && !this.leave) this.close(); });
    this.name.addEventListener("focus", async () => {
      if (this.names.children.length) return;
      const paths = await this.files.list().catch(() => []);
      this.names.replaceChildren(...paths.map((value) => el("option", { value })));
    });
    this.name.addEventListener("change", async () => {
      const path = this.name.value.trim().replace(/^\/+/, "");
      if (path && path !== this.path) await this.go({ path, offset: 0, length: 0 });
    });
    onFollow(this.area, async (e) => {
      const { offset } = caretAt(e);
      this.area.setSelectionRange(offset, offset);
      const text = this.area.value, { path } = this;
      let to;
      try {
        to = await find(this.files, path, text, offset);
      } catch (e) {
        return this.say(e.message, "err");
      }
      if (this.path !== path) return;
      if (!to) return this.say("nothing found that this refers to");
      await this.go(to, offset);
    });
  }

  /** Show a place: {path, offset, length}, or {url}, which opens apart. */
  async go(to, from = this.area.selectionStart) {
    if (to.url) {
      window.open(to.url, "_blank", "noopener");
      return;
    }
    if (this.leave && this.path && to.path !== this.path) return this.leave(to);
    const before = this.path && { path: this.path, offset: from, length: 0, top: this.area.scrollTop };
    if (await this.show(to) && before) this.back.push(before);
    this.update();
  }
  async goBack() {
    const to = this.back.pop();
    if (to) await this.show(to);
    this.update();
  }

  // Whether it could be shown.
  async show({ path, offset, length, top = null }) {
    const asked = ++this.asked;
    let text;
    try {
      text = await this.files.read(path);
    } catch (e) {
      text = null;
      this.box.hidden = false;
      this.say(`can't open ${path}: ${e.message}`, "err");
      return false;
    }
    if (asked !== this.asked) return false; // (another was asked for meanwhile)
    this.box.hidden = false;
    if (text === null) {
      this.name.value = this.path ?? "";
      this.say(`there is no file ${path}`, "err");
      return false;
    }
    // (offsets are those of the text as it is in the file)
    const lf = (s) => s.replace(/\r\n?/g, "\n");
    const start = lf(text.slice(0, offset)).length;
    if (path !== this.path) this.fill(path, text);
    this.line = this.area.value.slice(0, start).split("\n").length;
    this.area.focus({ preventScroll: true });
    this.area.setSelectionRange(start, start + length);
    this.area.scrollLeft = 0;
    this.area.scrollTop = top ?? (this.line - 1) * this.lineHeight() - this.area.clientHeight / 3;
    this.scrolled();
    this.said = null;
    this.update();
    return true;
  }

  fill(path, text) {
    this.path = path;
    this.crlf = /\r\n/.test(text);
    this.area.value = text;
    this.line = 0;
    this.number();
  }
  /** The file's text was changed elsewhere. */
  reload(path, text) {
    if (path !== this.path) return;
    const at = this.area.selectionStart, top = this.area.scrollTop;
    this.fill(path, text);
    this.area.setSelectionRange(at, at);
    this.area.scrollTop = top;
    this.scrolled();
  }

  lineHeight() { return parseFloat(getComputedStyle(this.area).lineHeight); }
  number() {
    const n = this.area.value.split("\n").length;
    if (n === this.count) return;
    this.count = n;
    this.numbers.textContent = Array.from({ length: n }, (_, i) => i + 1).join("\n") + "\n\n\n";
  }
  scrolled() {
    this.numbers.scrollTop = this.area.scrollTop;
    this.band.hidden = !this.line;
    this.band.style.transform = `translateY(${(this.line - 1) * this.lineHeight() - this.area.scrollTop}px)`;
  }

  async save() {
    this.line = 0; // (the lines move)
    this.scrolled();
    this.said = null;
    const { path } = this;
    try {
      await this.files.edit(path, this.crlf ? this.area.value.replace(/\n/g, "\r\n") : this.area.value);
    } catch (e) {
      this.say(`not kept: ${e.message}`, "err");
    }
    this.update();
  }
  async revert() {
    const { path } = this;
    try {
      const text = await this.files.revert(path);
      if (text !== undefined) this.reload(path, text);
    } catch (e) {
      this.say(e.message, "err");
    }
    this.update();
  }

  say(text, cls = "") {
    this.said = [text, null, cls];
    this.update();
  }
  /** Show the state of its changes. */
  update() {
    if (this.box.hidden) return;
    const [text, href, cls] = this.said ?? (this.path ? this.files.status(this.path) : ["", null, ""]);
    this.status.className = cls;
    this.status.replaceChildren(href ? el("a", { href, target: "_blank", rel: "noopener", textContent: text }) : text);
    this.backButton.disabled = !this.back.length;
    if (!this.path) return;
    if (document.activeElement !== this.name) this.name.value = this.path;
    this.onGitHub.href = this.files.url(this.path, this.line);
    this.onPage.href = this.files.page(this.path, this.line);
    this.revertButton.hidden = !this.files.isEdited(this.path);
  }
  close() {
    this.box.hidden = true;
    this.back = [];
    document.getElementById("input").focus();
  }
}
