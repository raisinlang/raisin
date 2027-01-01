// markdown.js — a Markdown file as HTML, by marked (vendor/), with its
// blocks of code apart: the page puts a text box in place of each.
import { slug } from "../github/definitions.js";
import DOMPurify from "./vendor/purify.es.mjs";
import { Marked } from "./vendor/marked.esm.js";
import { el } from "./dom.js";

const FENCE = /^[\s>]*(?:[-*+]\s+|\d+[.)]\s+)*(```|~~~)/;

const CLOSING = /^([\s>]*)(```|~~~)/;

/**
 * Where a block's code is in the file's lines, for a block that starts (with
 * its fence, if fenced) at line `from` or later: {start, count, prefix}: its
 * lines' numbers (from 0), and what comes before the code on each
 * (indentation, a quote's ">"); null if it can't be told. An empty block's
 * count can be 0.
 */
export function locate(lines, code, fenced, from) {
  const want = code.split("\n");
  const first = want.findIndex((l) => l.trim() !== "");
  if (first < 0) {
    // (nothing to look for but the fences, with only blank lines between)
    for (let start = from + 1; fenced && start < lines.length; start++) {
      if (!FENCE.test(lines[start - 1])) continue;
      let end = start;
      while (end < lines.length && /^[\s>]*$/.test(lines[end])) end++;
      const closing = CLOSING.exec(lines[end] ?? "");
      if (closing) return { start, count: end - start, prefix: closing[1] };
    }
    return null;
  }
  for (let start = from + (fenced ? 1 : 0); start + want.length <= lines.length; start++) {
    const line = lines[start + first];
    if (!line.endsWith(want[first])) continue;
    const prefix = line.slice(0, line.length - want[first].length);
    if (!/^[\s>]*$/.test(prefix) || (fenced ? !FENCE.test(lines[start - 1] ?? "") : !/ {4}|\t/.test(prefix))) continue;
    if (want.every((l, i) => (l.trim() === "" ? /^[\s>]*$/.test(lines[start + i]) : lines[start + i] === prefix + l))) return { start, count: want.length, prefix };
  }
  return null;
}

// (an instance of its own: the code goes in `blocks` as it is rendered)
const md = new Marked();
let blocks = null, line = 0; // (line: where the part of the file being rendered starts)
md.use({
  renderer: {
    code({ text, lang, codeBlockStyle }) {
      const fenced = codeBlockStyle !== "indented";
      // (marked adds a newline to a fenced block's text that ends in a blank line)
      blocks.push({ lang: lang ?? "", code: fenced ? text.replace(/\n$/, "") : text, fenced, line });
      return `<div data-code="${blocks.length - 1}"></div>`;
    },
  },
});

/**
 * {element, blocks, units}: the text's HTML; its blocks of code, [{lang,
 * code, fenced, at (locate()'s), element (an empty one, in its place)}];
 * and the lines that each part of it is of (for comments, comments.js):
 * [{from, to (from 1), marker (an empty element just before it, or in a
 * list's item at its start), item (whether it is a list's item)}], in order.
 * link(href) gives the URL of a link in the file, or null for one that
 * leads away from the repository; image(src) that of a picture.
 */
export function render(text, { link, image }) {
  blocks = [];
  const units = [];
  const key = Math.random().toString(36).slice(2);
  const starts = [0];
  for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) starts.push(i + 1);
  const lineAt = (offset) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const unit = (at, raw, item) => {
    const end = raw.replace(/\s+$/, "").length;
    if (!end) return "";
    units.push({ from: lineAt(at), to: lineAt(at + end - 1), item });
    return `<span data-unit="${key}-${units.length - 1}"></span>`;
  };
  // (each block's raw text is the file's, from where the one before ends)
  let at = 0, html = "";
  for (const t of md.lexer(text)) {
    if (t.type !== "space" && t.type !== "def") {
      html += unit(at, t.raw, false);
      if (t.type === "list") {
        let i = at;
        for (const item of t.items) {
          if (!text.startsWith(item.raw, i)) break;
          item.tokens.unshift({ type: "html", raw: "", text: unit(i, item.raw, true), block: false, pre: false });
          i += item.raw.length;
        }
      }
      line = lineAt(at) - 1;
      html += md.parser([t]);
    }
    at += t.raw.length;
  }
  // (a page of someone else's pull request may hold any HTML, and this one
  // may have a GitHub token: only what is harmless is let through)
  const element = el("article", { className: "markdown" });
  element.append(DOMPurify.sanitize(html, {
    RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "dialog"],
    FORBID_ATTR: ["style", "id", "name", "class"],
  }));
  for (const m of element.querySelectorAll("span[data-unit]")) {
    const [k, i] = m.dataset.unit.split("-");
    if (k === key && units[i]) units[i].marker = m;
    m.removeAttribute("data-unit");
  }
  const lines = text.split("\n");
  let from = 0;
  const found = blocks;
  found.forEach((b, i) => {
    b.at = locate(lines, b.code, b.fenced, Math.max(from, b.line));
    if (b.at) from = b.at.start + b.at.count + (b.fenced ? 1 : 0);
    b.element = element.querySelector(`[data-code="${i}"]`);
  });
  const used = new Map();
  for (const h of element.querySelectorAll("h1, h2, h3, h4, h5, h6")) {
    const s = slug(h.textContent), n = used.get(s) ?? 0;
    used.set(s, n + 1);
    h.id = n ? `${s}-${n}` : s;
  }
  for (const a of element.querySelectorAll("a[href]")) {
    const to = link(a.getAttribute("href"));
    if (to !== null) a.href = to;
    else Object.assign(a, { target: "_blank", rel: "noopener" });
  }
  for (const i of element.querySelectorAll("img[src]")) i.src = image(i.getAttribute("src"));
  return { element, blocks: found, units: units.filter((u) => u.marker) };
}
