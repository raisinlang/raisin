// dom.js — making the pages' elements.
export function el(tag, props = {}, ...children) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}
export const button = (text, title, onclick, props = {}) => el("button", { type: "button", textContent: text, title, onclick, ...props });
