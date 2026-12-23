// test_panel.js — what the pages say of tests: a test's result, on the page
// of each of its files, and those of all the tests in a directory. They run
// on the files as they are here, with the changes that are, or will be, in
// the pull request.
import { changedPaths, files, pageOf } from "../github/github.js";
import { button, el } from "./dom.js";
import { align, casesAt } from "./cases.js";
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
  const out = align(want.split("\n"), got.split("\n"));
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

// The individual tests of a test (cases.js), on the page of path. goTo(line):
// put the cursor there.
class Cases {
  constructor({ path, goTo }) {
    Object.assign(this, { path, goTo });
    this.cases = [];
    this.head = el("p");
    this.list = el("ol", { className: "cases" });
    this.element = el("div", { hidden: true }, this.head, this.list);
    this.cursor = null; // {text, offset}
  }
  fill(cases) {
    this.cases = cases;
    this.element.hidden = !cases.length;
    const count = (state) => cases.filter((c) => c.state === state).length;
    this.head.replaceChildren(el("strong", { textContent: `${cases.length} test${cases.length === 1 ? "" : "s"} in it: ` }),
      ...["pass", "fail", "unknown"].filter(count).flatMap((state, i) => [i ? " " : "", badge(state, `${count(state)} ${{ pass: "pass", fail: "fail", unknown: "not run" }[state]}`)]));
    this.list.replaceChildren(...cases.map((c) => {
      const here = c.places.find((p) => p.path === this.path), there = here ?? c.places[0];
      const name = there ? el("a", { href: `${pageOf(there.path)}#L${there.from}`, textContent: c.name, title: here ? `line ${here.from}` : `${there.path}, line ${there.from}` }) : c.name;
      if (here && this.goTo) name.addEventListener("click", (e) => {
        if (e.ctrlKey || e.metaKey || e.shiftKey) return;
        e.preventDefault();
        this.goTo(here.from);
      });
      const text = (kind, sign) => (c[kind] ? [el("span", { className: kind, textContent: `${c[kind].split("\n").map((l) => `${sign} ${l}`).join("\n")}\n` })] : []);
      return el("li", { className: c.state }, badge(c.state, ""), name, " ", el("span", { className: "note", textContent: c.note }),
        ...(c.state === "fail" && (c.want || c.got) ? [el("pre", { className: "diff" }, ...text("want", "-"), ...text("got", "+"))] : []));
    }));
    this.mark(false);
  }
  /** The cursor moved. */
  at(text, offset) {
    this.cursor = { text, offset };
    this.mark(true);
  }
  mark(scroll) {
    const at = new Set(this.cursor ? casesAt(this.cases, this.path, this.cursor.text, this.cursor.offset) : []);
    [...this.list.children].forEach((li, i) => {
      if (at.has(i)) li.setAttribute("aria-current", "true");
      else li.removeAttribute("aria-current");
    });
    // (in the list alone: the page stays where it is)
    const first = this.list.querySelector("[aria-current]");
    if (!first || !scroll) return;
    const top = first.offsetTop - this.list.offsetTop, { scrollTop, clientHeight } = this.list;
    if (top < scrollTop || top + first.offsetHeight > scrollTop + clientHeight) this.list.scrollTop = top - clientHeight / 3;
  }
}

/**
 * A test, on the page of path. exists(path): is there such a file? goTo(line):
 * if given, the page has the file's text, and the tests in it are listed.
 */
export class TestPanel {
  constructor({ test, path, pool, exists, goTo = null, onResult = () => {} }) {
    Object.assign(this, { test: { ...test, detail: goTo !== null }, path, pool, exists, onResult });
    this.cases = new Cases({ path, goTo });
    this.head = el("div", { className: "bar" });
    this.body = el("div", { className: "results" });
    this.element = el("section", { className: "tests", ariaLabel: "test" }, this.head,
      el("p", { className: "note" }, `A test: ${ABOUT[test.kind]}.`, ...this.links()), this.cases.element, this.body);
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
    this.cases.fill(r.cases ?? []);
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
