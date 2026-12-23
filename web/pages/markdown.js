// markdown.js — a Markdown file as HTML, by marked (vendor/), with its
// blocks of code apart: the page puts a text box in place of each.
import { slug } from "../github/definitions.js";
import DOMPurify from "./vendor/purify.es.mjs";
import { marked } from "./vendor/marked.esm.js";
import { el } from "./dom.js";

const FENCE = /^[\s>]*(?:[-*+]\s+|\d+[.)]\s+)*(```|~~~)/;

/**
 * Where a block's code is in the file's lines, from line `from` on: {start,
 * count, prefix}: its lines' numbers (from 0), and what comes before the
 * code on each (indentation, a quote's ">"); null if it can't be told.
 */
export function locate(lines, code, fenced, from) {
  const want = code.split("\n");
  const first = want.findIndex((l) => l.trim() !== "");
  if (first < 0) return null;
  for (let start = from; start + want.length <= lines.length; start++) {
    const line = lines[start + first];
    if (!line.endsWith(want[first])) continue;
    const prefix = line.slice(0, line.length - want[first].length);
    if (!/^[\s>]*$/.test(prefix) || (fenced ? !FENCE.test(lines[start - 1] ?? "") : !/ {4}|\t/.test(prefix))) continue;
    if (want.every((l, i) => (l.trim() === "" ? /^[\s>]*$/.test(lines[start + i]) : lines[start + i] === prefix + l))) return { start, count: want.length, prefix };
  }
  return null;
}

/**
 * {element, blocks}: the text's HTML, and its blocks of code, [{lang, code,
 * fenced, at (locate()'s), element (an empty one, in its place)}]. link(href)
 * gives the URL of a link in the file, or null for one that leads away from
 * the repository; image(src) that of a picture.
 */
export function render(text, { link, image }) {
  const blocks = [];
  const renderer = {
    code({ text, lang, codeBlockStyle }) {
      blocks.push({ lang: lang ?? "", code: text, fenced: codeBlockStyle !== "indented" });
      return `<div data-code="${blocks.length - 1}"></div>`;
    },
  };
  // (a page of someone else's pull request may hold any HTML, and this one
  // may have a GitHub token: only what is harmless is let through)
  marked.use({ renderer });
  const element = el("article", { className: "markdown" });
  element.append(DOMPurify.sanitize(marked.parse(text), {
    RETURN_DOM_FRAGMENT: true,
    FORBID_TAGS: ["style", "form", "input", "button", "textarea", "select", "dialog"],
    FORBID_ATTR: ["style", "id", "name", "class"],
  }));
  const lines = text.split("\n");
  let from = 0;
  blocks.forEach((b, i) => {
    b.at = locate(lines, b.code, b.fenced, from);
    if (b.at) from = b.at.start + b.at.count;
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
  return { element, blocks };
}
