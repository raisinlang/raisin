// page.js — the page of a file of the repository, at its path under the
// site's root (README.md here says how it gets there): Markdown rendered,
// its code in text boxes that run; Raisin in an editor, with what it does
// beside it; a directory as a list; and for tests, whether they pass. What
// is changed goes in a pull request, as in the REPL (web/github/).
import { find } from "../github/definitions.js";
import { pathOfPage } from "../github/file.js";
import * as github from "../github/github.js";
import { caretAt, onFollow, Viewer } from "../github/viewer.js";
import { config } from "../github/config.js";
import { codeBox } from "../text_field.js";
import { Comments } from "./comments.js";
import { button, el } from "./dom.js";
import { render } from "./markdown.js";
import { Runner } from "./runner.js";
import { badge, showDiff, TestPanel, TestsPanel } from "./test_panel.js";
import { TestPool, Tools } from "./test_pool.js";
import { testOf } from "./tests.js";

const { files, pageOf } = github;
const $ = (id) => document.getElementById(id);
const main = $("main");
const path = pathOfPage(document.baseURI, location.href);
const tools = new Tools(), pool = new TestPool(tools);
let paths = new Set(); // all of the repository's files
const exists = (p) => paths.has(p);
const dirOf = (p) => p.slice(0, p.lastIndexOf("/") + 1);
const lf = (s) => s.replace(/\r\n?/g, "\n");

// ---- the header

document.title = `${path || "files"} · raisin`;
const names = path === "" ? [] : path.split("/");
$("crumbs").append(el("a", { href: pageOf("404.html"), textContent: "files" }),
  ...names.flatMap((n, i) => [" / ", i === names.length - 1 ? el("strong", { textContent: n }) : el("a", { href: pageOf(names.slice(0, i + 1).join("/")), textContent: n })]));

const note = (text, cls = "note") => $("notes").append(el("p", { className: cls, textContent: text }));

let shown = null; // what the page shows: {edited(path, text), update()}, each optional
function update() {
  const changed = github.changedPaths();
  $("changed").replaceChildren(...(changed.length ? ["Changed here: ", ...changed.flatMap((p, i) => [i ? ", " : "", el("a", { href: pageOf(p), textContent: p })]), " · ", el("a", { href: pageOf("tests"), textContent: "run all tests with this" })] : []));
  shown?.update?.();
}

// Go to a place that something refers to (definitions.js).
async function go(to) {
  if (to.url) return window.open(to.url, "_blank", "noopener");
  const text = to.offset ? await files.read(to.path) : "";
  location.href = pageOf(to.path, text ? `L${text.slice(0, to.offset).split("\n").length}` : "");
}

// ---- a file as text

// onCursor(text, offset): the cursor moved, or the text changed.
function showText(text, side = [], onCursor = null) {
  const box = el("div", { id: "side" }, ...side);
  main.className = "text";
  const viewer = new Viewer(files, { place: (view) => main.replaceChildren(view, ...(side.length ? [box] : [])), leave: go });
  const toLine = () => {
    const line = Number(/^#L(\d+)/.exec(location.hash)?.[1] ?? 1);
    const offset = text.split("\n").slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
    return viewer.go({ path, offset, length: 0 });
  };
  addEventListener("hashchange", toLine);
  toLine();
  if (onCursor) {
    let was = null;
    const moved = () => {
      const { value, selectionStart: at } = viewer.area;
      if (was && was.value === value && was.at === at) return;
      was = { value, at };
      onCursor(value, at);
    };
    document.addEventListener("selectionchange", moved);
    // (not all browsers tell of a text field's own there)
    for (const type of ["keyup", "pointerup", "input", "focus"]) viewer.area.addEventListener(type, moved);
  }
  return {
    goTo: (line) => viewer.go({ path, offset: viewer.area.value.split("\n").slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0), length: 0 }),
    text: () => viewer.area.value,
    edited: (p, now) => viewer.path === p && lf(now) !== viewer.area.value && viewer.reload(p, now),
    update: () => viewer.update(),
  };
}

function showProgram(text) {
  const test = testOf(path, exists);
  const panel = test && new TestPanel({ test, path, pool, exists, goTo: (line) => view.goTo(line) });
  const runner = path.endsWith(".ray") ? new Runner({ path, tools, text: () => view.text() }) : null;
  const view = showText(text, [...(panel ? [panel.element] : []), ...(runner ? [el("section", { className: "runner", ariaLabel: "run" }, runner.bar, runner.term)] : [])], panel && ((now, at) => panel.cases.at(now, at)));
  if (runner) {
    main.querySelector("#viewer-text").addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      runner.run();
    });
  }
  panel?.run();
  return { ...view, edited: (p, now) => { view.edited(p, now); panel?.changed(); } };
}

// ---- Markdown

class Guide {
  constructor(text) {
    this.fill(text);
    this.blocks = [];
    this.source = null; // the editor of the whole file, when that is shown
    this.status = el("span", { id: "file-status" });
    this.revert = button("revert", "Undo all changes to this file", async () => {
      const text = await files.revert(path).catch((e) => note(e.message, "err"));
      if (text !== undefined) this.show();
    });
    this.toggle = button("source", "The file as text, to change it", () => {
      if (location.hash) history.replaceState(null, "", location.href.replace(/#.*/, ""));
      this.show(this.source === null);
    });
    const test = testOf(path, exists);
    this.panel = test && new TestPanel({ test, path, pool, exists, onResult: (r) => { this.result = r; this.mark(); } });
    this.result = null;
    // (the pull request's review comments, by what they are about)
    this.comments = new Comments({ github, path, text: () => this.text, blocks: () => this.blocks });
    this.bar = el("div", { className: "bar", id: "file-bar" }, this.comments.element, this.toggle, el("a", { href: files.url(path), target: "_blank", rel: "noopener", textContent: "GitHub" }), this.revert, this.status);
    addEventListener("hashchange", () => { if (/^#L\d+$/.test(location.hash) && !this.source) this.show(true); });
    this.show(/^#L\d+$/.test(location.hash));
    this.panel?.run();
    this.comments.load();
  }
  fill(text) {
    this.crlf = text.includes("\r\n");
    this.text = lf(text);
  }

  show(source = false) {
    for (const b of this.blocks) b.runner?.stop();
    this.blocks = [];
    this.toggle.textContent = source ? "rendered" : "source";
    if (source) {
      this.source = showText(this.crlf ? this.text.replace(/\n/g, "\r\n") : this.text);
      main.prepend(this.bar);
      this.comments.place(null);
      return this.update();
    }
    this.source = null;
    const { element, blocks, units } = render(this.text, { link, image });
    this.blocks = blocks;
    // (```text: what a program is given, or prints; all else is taken for Raisin)
    for (const b of blocks) b.element.replaceWith(this.block(b, b.lang !== "text"));
    main.className = "guide";
    main.replaceChildren(this.bar, ...(this.panel ? [this.panel.element] : []), element);
    for (const b of blocks) b.fit();
    this.comments.place(element, units);
    this.mark();
    this.update();
    if (location.hash) document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
  }

  block(b, runs) {
    const ta = b.textarea = el("textarea", { value: b.code, rows: 1, spellcheck: false, readOnly: !b.at, wrap: "off", ariaLabel: runs ? "Raisin code" : "text", title: b.at ? "" : "This one can only be changed in the file's source" });
    ta.setAttribute("autocapitalize", "off");
    b.runner = runs ? new Runner({ path, tools, text: () => ta.value }) : null;
    b.fit = codeBox(ta, { run: () => b.runner?.run(), complete: (fit) => (b.runner ? b.runner.complete(ta, fit) : undefined) });
    ta.addEventListener("input", () => this.change(b, ta.value));
    b.marks = el("div", { className: "marks" });
    if (runs) {
      onFollow(ta, async (e) => {
        try {
          const to = await find(files, `${dirOf(path)}code.ray`, ta.value, caretAt(e).offset);
          if (to && to.path !== `${dirOf(path)}code.ray`) await go(to);
          else if (to) {
            ta.focus();
            ta.setSelectionRange(to.offset, to.offset + to.length);
          }
        } catch (e) {
          b.marks.replaceChildren(el("span", { className: "err", textContent: e.message }));
        }
      });
    }
    return el("div", { className: runs ? "code" : "code plain" }, ta, ...(runs ? [b.runner.bar, b.marks, b.runner.term] : [b.marks]));
  }

  // A block's code was changed: so is the file.
  async change(b, code) {
    // (it would end the block)
    if (b.fenced && /^\s*(```|~~~)/m.test(code)) return b.marks.replaceChildren(el("span", { className: "err", textContent: "not kept: a line with ``` ends the block (change the file's source instead)" }));
    const lines = this.text.split("\n"), now = code === "" ? [] : code.split("\n");
    lines.splice(b.at.start, b.at.count, ...now.map((l) => (l === "" ? "" : b.at.prefix + l)));
    for (const other of this.blocks) if (other.at && other.at.start > b.at.start) other.at.start += now.length - b.at.count;
    b.at.count = now.length;
    b.code = code;
    this.text = lines.join("\n");
    try {
      await files.edit(path, this.crlf ? this.text.replace(/\n/g, "\r\n") : this.text);
    } catch (e) {
      note(`not kept: ${e.message}`, "err");
    }
  }

  edited(p, now) {
    if (p === path && now !== null && lf(now) !== this.text) {
      this.fill(now);
      if (this.source) this.source.edited(p, now);
      else this.show();
    }
    this.panel?.changed();
  }

  // Each example's result (tests.js's checkGuide), by it.
  mark() {
    const checked = this.result?.blocks ?? [];
    let i = 0;
    for (const b of this.blocks) {
      const r = ["raisin", "text"].includes(b.lang) ? checked[i++] : null;
      // (not that of the text before a change)
      if (!r || r.body !== `${b.code}\n`) continue;
      const ok = !r.wrong.length;
      if (b.runner && ok) b.marks.replaceChildren();
      else b.marks.replaceChildren(badge(ok ? "pass" : "fail", ok ? `${r.events} event${r.events === 1 ? "" : "s"} as shown` : ""), ...r.wrong.map((d) => showDiff(d)));
    }
  }

  update() {
    if (this.source) this.source.update();
    this.comments.update();
    const [text, href, cls] = files.status(path);
    this.status.className = cls || "note";
    this.status.replaceChildren(href ? el("a", { href, target: "_blank", rel: "noopener", textContent: text }) : text);
    this.revert.hidden = !files.isEdited(path);
  }
}

// A link of the file: to the page here of a file of the repository (also if
// it is GitHub's page of it), or null.
function link(href) {
  const hub = `${config.web}/${config.repo}/`;
  const m = href.startsWith(hub) && /^(?:blob|tree)\/main\/([^?#]*)(?:\?[^#]*)?(?:#(.*))?$/.exec(href.slice(hub.length));
  if (m) return pageOf(decodeURIComponent(m[1]).replace(/\/$/, ""), m[2] ?? "");
  if (/^([a-z][a-z\d+.-]*:|\/\/)/i.test(href)) return null;
  const to = new URL(href, `http://x/${path}`);
  return pageOf(decodeURIComponent(to.pathname).replace(/^\/|\/$/g, ""), to.hash.slice(1));
}
const image = (src) => (/^([a-z][a-z\d+.-]*:|\/\/)/i.test(src) ? src : new URL(`files${new URL(src, `http://x/${path}`).pathname}`, document.baseURI).href);

// ---- a directory

function showDirectory() {
  const inside = [...paths].filter((p) => path === "" || p.startsWith(`${path}/`)).sort();
  const at = path === "" ? 0 : path.length + 1;
  const rows = new Map(); // name (a directory's with "/") -> {count, cell}
  for (const p of inside) {
    const rest = p.slice(at), slash = rest.indexOf("/");
    const name = slash < 0 ? rest : rest.slice(0, slash + 1);
    if (!rows.has(name)) rows.set(name, { count: { pass: 0, fail: 0, unknown: 0 }, cell: el("span") });
  }
  const tests = new Map();
  for (const p of inside) {
    const t = testOf(p, exists);
    if (t && t.src === p) tests.set(p, t);
  }
  const panel = tests.size ? new TestsPanel({
    tests: [...tests.values()],
    pool,
    onResult({ src }, r) {
      const rest = src.slice(at), slash = rest.indexOf("/");
      const row = rows.get(slash < 0 ? rest : rest.slice(0, slash + 1));
      if (slash < 0) return row.cell.replaceChildren(badge(r.state), ` ${r.state === "pass" ? "" : r.note}`);
      row.count[r.state]++;
      row.cell.replaceChildren(...Object.entries(row.count).filter(([, k]) => k).map(([state, k]) => badge(state, k)));
    },
  }) : null;
  const run = panel?.run.bind(panel);
  if (panel) {
    panel.run = () => {
      for (const row of rows.values()) {
        row.count = { pass: 0, fail: 0, unknown: 0 };
        row.cell.replaceChildren();
      }
      return run();
    };
  }
  main.className = "guide";
  main.replaceChildren(...(panel ? [panel.element] : []), el("ul", { className: "files" },
    ...[...rows].sort(([a], [b]) => b.endsWith("/") - a.endsWith("/") || (a < b ? -1 : 1))
      .map(([name, { cell }]) => el("li", {}, el("a", { href: pageOf((path ? `${path}/` : "") + name.replace(/\/$/, "")), textContent: name }), " ", cell))));
  return { edited: () => panel?.changed() };
}

// ---- start

// A file was changed, here or in another tab (text: null if it is as in the
// repository again).
async function fileEdited(p, text) {
  if (text === null && p === path) text = await files.read(p).catch(() => null);
  if (text !== null || p !== path) shown?.edited?.(p, text);
}

async function open() {
  await github.open({ write: (text, cls) => note(text.trim().replace(/^\((.*)\)$/s, "$1"), cls), fileEdited, update });
  try {
    paths = new Set(await files.list());
  } catch (e) {
    note(`can't list the repository's files: ${e.message}`, "err");
  }
  const isDirectory = path === "" || [...paths].some((p) => p.startsWith(`${path}/`));
  if (isDirectory) shown = showDirectory();
  else if (/\.(png|jpe?g|gif|webp|ico)$/i.test(path) && exists(path)) main.replaceChildren(el("img", { src: image(`/${path}`), alt: path }));
  else {
    let text;
    try {
      text = await files.read(path);
    } catch (e) {
      return main.replaceChildren(el("p", { className: "err" }, `can't show ${path}: ${e.message}. `, el("a", { href: files.url(path), textContent: "On GitHub" })));
    }
    if (text === null) return main.replaceChildren(el("p", {}, `There is no file ${path} in ${config.repo}. `, el("a", { href: pageOf("404.html"), textContent: "All files" }), " · ", el("a", { href: document.baseURI, textContent: "The REPL" })));
    paths.add(path); // (newer than the list)
    shown = path.endsWith(".md") ? new Guide(text) : showProgram(text);
  }
  update();
}
open();
