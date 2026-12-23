// test_panel.js — what the pages say of tests: a test's result, on the page
// of each of its files, and those of all the tests in a directory. They run
// on the files as they are here, with the changes that are, or will be, in
// the pull request.
import { changedPaths, files, pageOf } from "../github/github.js";
import { button, el } from "./dom.js";
import { ABOUT, filesOf } from "./tests.js";

const MARK = { pass: "✓", fail: "✗", unknown: "?" };
const SAYS = { pass: "passes", fail: "fails", unknown: "can't tell" };
export const badge = (state, text = SAYS[state] ?? "") => el("span", { className: `badge ${state}`, textContent: `${MARK[state] ?? "…"} ${text}` });

const linksTo = (paths) => paths.flatMap((p, i) => [i ? ", " : "", el("a", { href: pageOf(p), textContent: p })]);

// What the tests are run with: the changes here.
function including(ran) {
  const changed = changedPaths();
  if (!changed.length && !ran?.changed.length) return "";
  const e = el("p", { className: "note including" });
  if (changed.length) e.append("with the changes to ", ...linksTo(changed));
  else e.append("with this branch's files");
  if (ran?.changed.length) e.append(`; raisin itself was compiled with ${ran.changed.length === 1 ? "that" : "those"} to ${ran.changed.join(", ")}`);
  if (changed.some((p) => /^host\/.*\.(go|mjs)$/.test(p))) e.append(el("strong", { textContent: "; but not those in host/, which only test.sh runs" }));
  return e;
}

/** The lines that differ: [[" " | "-" | "+" | "…", line]], - being want's. */
export function diffLines(want, got) {
  const a = want.split("\n"), b = got.split("\n");
  let from = 0, end = 0;
  while (from < a.length && from < b.length && a[from] === b[from]) from++;
  while (end < a.length - from && end < b.length - from && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const x = a.slice(from, a.length - end), y = b.slice(from, b.length - end);
  const out = a.slice(0, from).map((l) => [" ", l]);
  if (x.length * y.length > 4e6) out.push(...x.map((l) => ["-", l]), ...y.map((l) => ["+", l]));
  else {
    // the longest common subsequence
    const w = y.length + 1, len = new Uint32Array((x.length + 1) * w);
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) len[i * w + j] = x[i] === y[j] ? len[(i + 1) * w + j + 1] + 1 : Math.max(len[(i + 1) * w + j], len[i * w + j + 1]);
    let i = 0, j = 0;
    while (i < x.length || j < y.length) {
      if (i < x.length && j < y.length && x[i] === y[j]) { out.push([" ", x[i++]]); j++; }
      else if (i < x.length && (j === y.length || len[(i + 1) * w + j] >= len[i * w + j + 1])) out.push(["-", x[i++]]);
      else out.push(["+", y[j++]]);
    }
  }
  out.push(...a.slice(a.length - end).map((l) => [" ", l]));
  // (three lines around each)
  const near = new Set(out.flatMap(([k], i) => (k === " " ? [] : [-3, -2, -1, 0, 1, 2, 3].map((d) => i + d))));
  const shown = [];
  out.forEach((l, i) => {
    if (near.has(i)) shown.push(l);
    else if (shown.at(-1)?.[0] !== "…") shown.push(["…", ""]);
  });
  return shown;
}

const KINDS = { "-": "want", "+": "got", "…": "note", " ": "" };
export function showDiff({ title, want, got, path }, exists = () => false) {
  const pre = el("pre", { className: "diff" });
  if (want === null) pre.append(el("span", { className: "err", textContent: got }));
  else for (const [k, line] of diffLines(want, got)) pre.append(el("span", { className: KINDS[k], textContent: `${k} ${line}\n` }));
  return el("div", {}, el("p", {}, el("strong", { textContent: title }), ...(want === null ? [] : [" ", el("span", { className: "note" }, "(", el("span", { className: "want", textContent: "- expected" }), ", ", el("span", { className: "got", textContent: "+ got" }), ")")])),
    pre,
    path && exists(path) ? button("expect this instead", `Change ${path} to what the program printed`, () => files.edit(path, got)) : "");
}

/** A test, on the page of path. exists(path): is there such a file? */
export class TestPanel {
  constructor({ test, path, pool, exists, onResult = () => {} }) {
    Object.assign(this, { test, path, pool, exists, onResult });
    this.head = el("div", { className: "bar" });
    this.body = el("div", { className: "results" });
    this.element = el("section", { className: "tests", ariaLabel: "test" }, this.head,
      el("p", { className: "note" }, `A test: ${ABOUT[test.kind]}.`, ...this.links()), this.body);
    this.timer = null;
  }
  links() {
    const others = filesOf(this.test, this.exists).filter((p) => p !== this.path);
    return others.length ? [" Its other files: ", ...linksTo(others), "."] : [];
  }
  show(state, text, ...more) {
    this.head.replaceChildren(el("strong", { textContent: this.test.src }), badge(state, text), ...more);
    this.element.dataset.state = state;
  }

  async run() {
    clearTimeout(this.timer);
    this.timer = null;
    const say = (text) => this.show("running", text || "running…", button("Stop", "", () => { this.pool.stop(); this.show("stopped", "stopped", this.again()); }));
    say("starting…");
    let r = null, ran;
    try {
      ran = await this.pool.run([this.test], { result: (_, result) => (r = result), say });
      if (ran === null) return;
    } catch (e) {
      r = { state: "fail", note: "", diffs: [{ title: "The test can't be run", want: null, got: e.message }] };
    }
    if (this.timer) return; // (the files changed meanwhile: again soon)
    this.show(r.state, undefined, r.note, this.again());
    this.body.replaceChildren(including(ran), ...r.diffs.map((d) => showDiff(d, this.exists)));
    this.onResult(r);
  }
  again() { return button("run again", "", () => this.run()); }
  /** The files changed: run it again, once typing pauses. */
  changed() {
    clearTimeout(this.timer);
    this.show("running", "changed…");
    this.timer = setTimeout(() => this.run(), 800);
  }
}

/** All of the tests in a directory. row(src): called with each result, to show it in the list. */
export class TestsPanel {
  constructor({ tests, pool, onResult }) {
    Object.assign(this, { tests, pool, onResult });
    this.head = el("div", { className: "bar" }, this.start(`Run ${tests.length === 1 ? "the test" : `the ${tests.length} tests`} here`));
    this.with = el("div");
    this.body = el("ul", { className: "results" });
    this.element = el("section", { className: "tests", ariaLabel: "tests" }, this.head, this.with, this.body);
    this.done = false;
  }
  start(text) { return button(text, "", () => this.run(), { className: "run" }); }

  async run() {
    const count = { pass: 0, fail: 0, unknown: 0 };
    const stop = button("Stop", "", () => { this.pool.stop(); show(`stopped after ${n()} of ${this.tests.length}`); });
    const n = () => count.pass + count.fail + count.unknown;
    const show = (text, running = false) => {
      this.head.replaceChildren(...Object.entries(count).filter(([, k]) => k).map(([state, k]) => badge(state, `${k} ${{ pass: "pass", fail: "fail", unknown: "can't be run here" }[state]}`)), text, running ? stop : this.start("run again"));
      this.element.dataset.state = running ? "running" : count.fail ? "fail" : "pass";
    };
    this.done = false;
    this.body.replaceChildren();
    this.with.replaceChildren();
    show("starting…", true);
    try {
      const ran = await this.pool.run(this.tests, {
        say: (text) => show(text || "running…", true),
        result: (test, r) => {
          count[r.state]++;
          this.onResult(test, r);
          show(`${n()} of ${this.tests.length}`, true);
          if (r.state !== "pass") this.body.append(el("li", {}, badge(r.state, ""), el("a", { href: pageOf(test.src), textContent: test.src }), ` ${r.note}`));
        },
      });
      if (ran === null) return;
      this.with.replaceChildren(including(ran));
      show("");
      this.done = true;
    } catch (e) {
      show("");
      this.element.dataset.state = "fail";
      this.with.replaceChildren(el("pre", { className: "err", textContent: e.message }));
    }
  }
  changed() {
    if (this.done) this.head.append(el("span", { className: "note", textContent: "(files changed since)" }));
    this.done = false;
  }
}
