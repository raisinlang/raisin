// comments.js — the review comments of the pull request that a Markdown
// file's page is in (github.js's review), each thread by what it is about:
// to read, answer, and change or delete one's own. Text selected (in the
// rendered file, or in a block of code) can have a new one; the file too.
// All of it is GitHub's (../github/review.js); README.md has how.
import { config } from "../github/config.js";
import { clip, lineMap, Review, touched } from "../github/review.js";
import DOMPurify from "./vendor/purify.es.mjs";
import { button, el } from "./dom.js";

const lf = (s) => s.replace(/\r\n?/g, "\n");
const lines = ({ from, to }) => (from === to ? `line ${to}` : `lines ${from}–${to}`);
const when = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * The part of the file (render()'s units) that a line is in: the innermost
 * that has it, else the last before it.
 */
export function unitAt(units, line) {
  let best = null;
  for (const u of units) {
    if (u.from > line) break;
    if (u.to >= line || !best || (!best.item && best.to < line)) best = u;
  }
  return best ?? units[0] ?? null;
}
/** ... that a node of the page is in. */
export function unitOf(units, node) {
  let best = null;
  for (const u of units) {
    if (u.marker !== node && !(u.marker.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
    if (!u.item || u.marker.parentElement.contains(node)) best = u;
  }
  return best;
}

export class Comments {
  /**
   * github: github.js's exports; path: the file's; text(): its text here;
   * blocks(): the page's blocks of code (render()'s, with their textareas).
   */
  constructor({ github, path, text, blocks }) {
    Object.assign(this, { github, path, text, blocks });
    this.review = null; // a loaded Review, or null
    this.shown = null; // {article, units, text}: the file as rendered
    this.hidden = false;
    this.error = null;
    this.reloaded = null; // (the text that was reloaded for)
    this.element = el("span", { className: "comments-bar" });
    this.add = el("button", { type: "button", className: "comment-add", hidden: true, textContent: "comment" });
    // (pressing it would take the selection away)
    this.add.addEventListener("pointerdown", (e) => e.preventDefault());
    this.add.addEventListener("click", () => this.selected && this.write(this.selected));
    const moved = () => this.select();
    document.addEventListener("selectionchange", moved);
    for (const type of ["pointerup", "keyup", "select"]) document.addEventListener(type, moved, true);
  }

  /** Read the pull request's comments, and show them. */
  async load() {
    const pull = this.github.review.pull();
    if (!pull) {
      this.review = null;
      return this.show();
    }
    try {
      const api = this.github.review.api;
      const p = await api().pull(config.repo, pull.number);
      const head = p.head.repo?.full_name;
      this.review = await new Review({
        api, repo: config.repo, pull: p, path: this.path,
        text: async () => (head ? lf((await this.github.review.at(head, p.head.sha, this.path))?.text ?? "") : ""),
      }).load();
      this.error = null;
    } catch (e) {
      this.error = `can't read the comments of pull request #${pull.number}: ${e.message}`;
    }
    this.show();
  }

  /** The file was rendered (Guide.show): article and units are render()'s; null: it is shown as text. */
  place(article, units) {
    this.shown = article && { article, units, text: this.text() };
    if (article) article.parentElement?.append(this.add);
    else this.add.remove();
    this.show();
  }

  /** Changes were saved, perhaps: the pull request's head is then another. */
  update() {
    const r = this.review, now = this.text();
    // (not over a comment being written)
    if (r && now !== r.text && now !== this.reloaded && this.github.files.isSaved(this.path) && !this.shown?.article.querySelector(".comment-form textarea")?.value) {
      this.reloaded = now;
      this.load();
    }
  }

  show() {
    const r = this.review;
    const count = r ? r.threads.reduce((n, t) => n + t.comments.length, 0) : 0;
    this.element.replaceChildren(...(this.error ? [el("span", { className: "err", textContent: this.error })]
      : !r || (!r.changed && !count && !this.github.review.canChange()) ? []
      : [el("a", { href: `${r.pull.html_url}/files`, target: "_blank", rel: "noopener", textContent: `${count} comment${count === 1 ? "" : "s"}`, title: `In pull request #${r.pull.number}` }),
        ...(count ? [button(this.hidden ? "show" : "hide", "Show or hide the comments", () => { this.hidden = !this.hidden; this.show(); })] : []),
        ...(r.changed ? [button("comment on the file", "A comment on the whole file (select text to comment on it)", () => this.write(null))] : []),
        button("↻", "Read the comments again", () => this.load(), { ariaLabel: "Read the comments again" })]));
    if (!this.shown) return;
    const { article } = this.shown;
    for (const old of article.querySelectorAll(".thread, .comments-file, .comments-old, .comment-form")) old.remove();
    article.classList.toggle("comments-hidden", this.hidden);
    if (!r) return this.select();
    const map = lineMap(r.text, this.shown.text);
    const top = el("section", { className: "comments-file", ariaLabel: "comments on the file" });
    const old = el("section", { className: "comments-old", ariaLabel: "comments on earlier versions" }, el("h3", { textContent: "On earlier versions of the file" }));
    for (const t of r.threads) {
      if (t.file) top.append(this.thread(t, "on the file"));
      else if (t.outdated) old.append(this.thread(t, `${lines({ from: t.comments[0].original_start_line ?? t.comments[0].original_line, to: t.comments[0].original_line })} then`));
      else this.put(this.thread(t, lines({ from: t.from, to: t.line })), map.toNow(t.line));
    }
    if (top.childElementCount) article.prepend(top);
    if (old.childElementCount > 1) article.append(old);
    this.select();
  }

  // Put a thread, or a form, after the part of the file that has a line.
  put(box, line) {
    const { article, units } = this.shown;
    const u = unitAt(units, line);
    if (!u) return article.append(box);
    if (u.item) return u.marker.parentElement.append(box);
    const next = units.slice(units.indexOf(u) + 1).find((v) => !v.item);
    if (next) next.marker.before(box);
    else article.append(box);
  }

  thread(t, where) {
    const box = el("aside", { className: "thread" }, el("p", { className: "where", textContent: where }));
    for (const c of t.comments) box.append(this.comment(c));
    if (this.github.review.user()) {
      const answer = button("reply", "Answer in this thread", () => {
        answer.replaceWith(this.form("Reply", "", (body) => this.review.reply(t, body), () => this.show()));
      });
      box.append(el("div", { className: "bar" }, answer));
    }
    return box;
  }

  comment(c) {
    const body = el("div", { className: "body markdown" });
    body.append(DOMPurify.sanitize(c.body_html ?? "", { RETURN_DOM_FRAGMENT: true, FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "dialog"], FORBID_ATTR: ["style", "id", "name", "class"] }));
    for (const a of body.querySelectorAll("a[href]")) Object.assign(a, { target: "_blank", rel: "noopener" });
    if (!body.childNodes.length) body.textContent = c.body ?? "";
    const mine = c.user?.login && c.user.login === this.github.review.user();
    const box = el("div", { className: "comment" });
    const head = el("div", { className: "who" }, el("strong", { textContent: c.user?.login ?? "?" }), " ",
      el("a", { href: c.html_url, target: "_blank", rel: "noopener", className: "note", textContent: when(c.created_at) + (c.updated_at && c.updated_at !== c.created_at ? " (edited)" : "") }));
    if (mine) {
      head.append(
        button("edit", "Change this comment", () => body.replaceWith(this.form("Save", c.body ?? "", (text) => this.review.edit(c, text), () => this.show()))),
        button("delete", "Delete this comment, on GitHub", async () => {
          if (!confirm("Delete this comment?")) return;
          await this.act(() => this.review.remove(c), head);
        }));
    }
    box.append(head, body);
    return box;
  }

  // A text field for a comment: send(body) is what it does; cancel().
  form(verb, text, send, cancel) {
    const area = el("textarea", { value: text, rows: 4, ariaLabel: "comment", placeholder: "Markdown, as on GitHub" });
    const go = button(verb, "Ctrl+Enter", async () => {
      if (!area.value.trim()) return area.focus();
      go.disabled = true;
      if (!(await this.act(() => send(area.value), box))) go.disabled = false;
    });
    area.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        go.click();
      } else if (e.key === "Escape") cancel();
    });
    const box = el("div", { className: "comment-form" }, area, el("div", { className: "bar" }, go, button("Cancel", "", cancel)));
    queueMicrotask(() => area.focus());
    return box;
  }

  // Do something on GitHub, then show the comments as they are there; an
  // error goes in box. Whether it was done.
  async act(what, box) {
    try {
      await what();
    } catch (e) {
      if (box.isConnected) {
        box.querySelector(".err")?.remove();
        box.append(el("p", { className: "err", textContent: `not done: ${e.message}` }));
      } else {
        // (the page was rendered again meanwhile)
        this.error = `not done: ${e.message}`;
        this.show();
      }
      return false;
    }
    await this.load();
    return true;
  }

  // A new thread, on lines (null: the file).
  write(at) {
    if (!this.github.review.user()) return document.getElementById("github-open")?.click();
    if (!this.review || (at && !at.lines)) return;
    this.hide();
    getSelection()?.removeAllRanges();
    const send = async (body) => {
      if (!at?.touch) return this.review.add(body, at?.lines ?? null);
      // (as the pull request has it: so is the change)
      const now = await this.github.files.read(this.path);
      if (now === null || lf(now) !== this.review.text) throw new Error("the file changed in the pull request meanwhile: reload the page");
      return this.review.addChanged(body, at.lines, () => this.github.review.change(this.path, touched(now, at.touch)));
    };
    const form = this.form("Comment", "", send, () => this.show());
    form.prepend(el("p", { className: "where", textContent: !at ? "On the file" : `On ${lines(at.lines)}${at.touch ? ` (GitHub takes it once the pull request changes something near: a space at the end of line ${at.touch}, committed as you comment)` : ""}` }));
    if (at) this.put(form, at.here);
    else this.shown.article.prepend(form);
  }

  // The selection moved: what a new comment would be on, and the button
  // for it by the selection.
  select() {
    const can = this.shown && (this.review?.changed || this.github.review.canChange()) && !this.hidden;
    const at = can ? this.selection() : null;
    clearTimeout(this.hiding);
    if (!at) {
      // (a tap on the button may take the selection away before the tap
      // gets there, as on an iPhone: the button stays a moment)
      if (can && this.selected && !this.add.hidden) this.hiding = setTimeout(() => this.hide(), 1000);
      else this.hide();
      return;
    }
    this.selected = at;
    this.add.hidden = false;
    const r = this.review, user = this.github.review.user();
    let why = null; // [the button's words, its title]
    let title = null;
    if (!user) why = null;
    else if (lf(this.text()) !== r.text) {
      why = this.github.files.isEdited(this.path) ? ["comment once your change is saved", `The file here has changes that pull request #${r.pull.number} doesn't have (yet): a comment goes on its lines as they are there`]
        : ["reload to comment", `Pull request #${r.pull.number} has changed since the page was opened: reload it to comment`];
    } else {
      at.lines = clip(at.from, at.to, r.ranges);
      // (elsewhere: once a change is there, if the user may make one)
      const touch = at.lines ? null : this.touchLine(at.to);
      if (touch && this.github.review.canChange()) {
        Object.assign(at, { lines: { from: Math.max(at.from, touch - 3), to: at.to }, touch });
        title = `GitHub takes comments only near the pull request's changes: saving this one first commits a space at the end of line ${touch}`;
      } else if (!at.lines) why = ["no comments here: not changed in the pull request", "GitHub takes comments only on the lines that the pull request changes, and a few around them"];
    }
    // (the reason is in the words too: a touch screen shows no title)
    Object.assign(this.add, { disabled: why !== null, textContent: !user ? "sign in to comment" : why?.[0] ?? "comment", title: !user ? "Sign in (save on GitHub…) to comment" : why?.[1] ?? title ?? `Comment on ${lines(at.lines)}` });
    // (below the selection's end, where a touch screen has the handle to drag
    // it by: further down there)
    const box = this.shown.article.parentElement.getBoundingClientRect();
    const touch = globalThis.matchMedia?.("(pointer: coarse)").matches;
    this.add.style.top = `${at.rect.bottom - box.top + (touch ? 28 : 4)}px`;
    this.add.style.left = `${Math.max(0, Math.min(at.rect.right - box.left - (touch ? 40 : 70), box.width - this.add.offsetWidth - 4))}px`;
  }
  // The line to change so that GitHub takes a comment on line (touched()),
  // or null: the line, or for one in a block of code its closing ``` if that
  // is near; not one of a block of what a program prints (```text), where a
  // space would be a change.
  touchLine(line) {
    const b = this.blocks().find((b) => b.at && line > b.at.start && line <= b.at.start + b.at.count);
    if (!b) return line;
    const fence = b.at.start + b.at.count + 1;
    if (b.fenced && fence - line <= 3) return fence;
    return b.lang === "text" ? null : line;
  }

  hide() {
    clearTimeout(this.hiding);
    this.selected = null;
    this.add.hidden = true;
  }


  // {from, to, here (the line to put a form after), rect} of what is
  // selected in the file (in its lines as rendered), or null.
  selection() {
    const { article, units } = this.shown;
    const ta = document.activeElement;
    const b = ta?.tagName === "TEXTAREA" && article.contains(ta) && this.blocks().find((b) => b.textarea === ta);
    if (b) {
      if (!b.at || ta.selectionStart === ta.selectionEnd) return null;
      const lineOf = (i) => b.at.start + ta.value.slice(0, i).split("\n").length;
      const to = lineOf(ta.selectionEnd - (ta.value[ta.selectionEnd - 1] === "\n" ? 1 : 0));
      return { from: lineOf(ta.selectionStart), to, here: to, rect: ta.getBoundingClientRect() };
    }
    const s = getSelection();
    if (!s || s.isCollapsed || !s.rangeCount || !article.contains(s.anchorNode) || !article.contains(s.focusNode)) return null;
    // (not in a comment)
    const ours = (n) => (n.nodeType === Node.ELEMENT_NODE ? n : n.parentElement)?.closest(".thread, .comment-form, .comments-file, .comments-old");
    if (ours(s.anchorNode) || ours(s.focusNode)) return null;
    const a = unitOf(units, s.anchorNode), z = unitOf(units, s.focusNode);
    if (!a || !z) return null;
    const range = s.getRangeAt(0);
    const rects = range.getClientRects?.() ?? [];
    const rect = rects.length ? rects[rects.length - 1] : range.getBoundingClientRect?.() ?? article.getBoundingClientRect();
    return { from: Math.min(a.from, z.from), to: Math.max(a.to, z.to), here: Math.max(a.to, z.to), rect };
  }
}
