// runner.js — runs a program of a page as a REPL session, under its text:
// what it prints, then a prompt, at which its reactive variables can be
// given values, or anything typed as in the REPL (whose worker runs it:
// web/repl_worker.js).
import { inFile, splitFile } from "../github/file.js";
import { Charts } from "../charts.js";
import { Drawing } from "../drawing.js";
import { ready, text as typing } from "../session_text.js";
import { Completion } from "../text_field.js";
import { button, el } from "./dom.js";
import { flagsOf } from "./tests.js";

export class Runner {
  /**
   * path: the file that the program is, or is in (load()s are relative to
   * it). tools: test_pool.js's, for the files and the compiler as they are
   * with the changes made here. text(): the program now.
   */
  constructor({ path, tools, text }) {
    Object.assign(this, { path, tools, text });
    this.worker = null;
    this.pending = 0; // lines sent, not yet answered
    this.history = [];
    this.at = 0;
    this.runButton = button("Run", "Run it (Ctrl-Enter in the text)", () => this.run(), { className: "run" });
    this.stopButton = button("Stop", "Stop it", () => this.stop("(stopped)\n"), { hidden: true });
    this.status = el("span", { className: "note" });
    this.bar = el("div", { className: "bar" }, this.runButton, this.stopButton, this.status);
    this.out = el("pre", { className: "out" });
    this.prompt = el("span", { className: "prompt", textContent: ">>> " });
    this.input = el("input", { spellcheck: false, autocomplete: "off", ariaLabel: "type here as in the REPL", placeholder: "type here as in the REPL" });
    this.input.setAttribute("autocapitalize", "off");
    this.line = el("div", { className: "line", hidden: true }, this.prompt, this.input);
    this.charts = new Charts();
    this.drawing = new Drawing((m) => {
      if (!this.worker) return;
      if (m.type === "click") this.pending++;
      this.worker.postMessage(m);
    }); // (the shapes that it gives)
    this.term = el("div", { className: "term", hidden: true }, this.drawing.element, this.charts.element, this.out, this.line);
    this.completion = new Completion((req) => this.worker?.postMessage({ type: "complete", ...req }));
    this.input.addEventListener("keydown", (e) => this.key(e));
    this.input.addEventListener("paste", (e) => {
      const typed = typing.pastedInput(e.clipboardData.getData("text"));
      if (!typed.includes("\n")) return;
      e.preventDefault();
      const lines = (this.input.value + typed).split("\n");
      this.input.value = lines.pop();
      for (const l of lines) this.send(l);
    });
  }

  write(text, cls = "") {
    if (!text) return;
    this.term.hidden = false;
    this.out.append(el("span", { className: cls, textContent: text }));
    this.term.scrollTop = this.term.scrollHeight;
  }
  busy(what) {
    this.status.textContent = what;
    this.stopButton.hidden = !what;
  }

  /** Run the program from its start. */
  async run() {
    await ready;
    const text = this.text();
    // (copied from a REPL session: typed again)
    const typed = typing.pastedInput(text);
    if (typed !== text.replace(/\r\n?/g, "\n")) {
      await this.start("");
      const lines = typed.replace(/\n$/, "").split("\n");
      for (const l of lines) this.send(l);
      if (typing.needsMore(typed.trimEnd())) this.send("");
    } else await this.start(text);
  }

  // A session of text's inputs.
  async start(text) {
    this.stop();
    const run = (this.running = {}); // (not another's, started meanwhile)
    this.out.textContent = "";
    this.drawing.show("");
    this.charts.show([]);
    this.line.hidden = true;
    let inputs = [], gaps = [];
    this.busy("starting…");
    try {
      ({ inputs, gaps } = splitFile(text));
      const { from, modules } = await this.tools.ready((what) => this.running === run && this.busy(what));
      if (this.running !== run) return;
      const worker = (this.worker = new Worker("repl_worker.js", { type: "module" }));
      this.busy("running…");
      const where = (message) => inFile(message, inputs, new Map(gaps.map((g, i) => [i + 1, g])));
      await new Promise((resolve) => {
        worker.onmessage = ({ data: m }) => {
          if (m.type === "started") {
            if (m.error) this.write(where(m.error), "err");
            for (const { src, out } of m.transcript) {
              if (inputs.some((c) => c.update && c.src === src)) this.write(`>>> ${src}\n`, "echo");
              this.write(out);
            }
            this.term.hidden = false;
          } else if (m.type === "ready") {
            this.line.hidden = false;
            this.busy(this.pending ? "running…" : "");
            resolve();
          } else this.answered(m, where);
        };
        worker.onerror = (e) => {
          this.stop();
          this.write(`${e.message || "the worker failed"}\n`, "err");
          resolve();
        };
        this.give = resolve; // (if it is stopped)
        worker.postMessage({ type: "init", flags: flagsOf(this.path, text), journal: null, schema: null, file: { path: this.path.replace(/\.md$/, ".ray"), inputs, from }, tools: modules });
      });
    } catch (e) {
      if (this.running !== run) return;
      this.stop();
      this.write(`${e.message.trimEnd()}\n`, "err");
    }
  }

  // What the worker says once the program has run (web/repl_worker.js).
  answered(m, where) {
    if (m.type === "draw") {
      this.term.hidden = false;
      this.drawing.show(m.svg, m.events);
    } else if (m.type === "charts") {
      this.term.hidden = false;
      this.charts.show(m.charts);
    } else if (m.type === "moved") this.drawing.moved();
    else if (m.type === "out") this.write(m.text);
    else if (m.type === "err" || m.type === "fatal") this.write(where(m.text), "err");
    else if (m.type === "echo") this.write(m.text, "echo");
    else if (m.type === "completions") this.completion.answered(m);
    else if (m.type === "prompt") {
      this.pending--;
      this.prompt.textContent = m.more ? "... " : ">>> ";
      if (m.indent && this.input.value === "") this.input.value = m.indent;
      if (this.pending === 0) this.busy("");
    }
  }

  send(line) {
    if (!this.worker) return;
    this.pending++;
    this.busy("running…");
    this.worker.postMessage({ type: "line", line });
  }

  key(e) {
    const { input, history } = this;
    if (e.key === "Enter") {
      e.preventDefault();
      if (input.value.trim() !== "") history.push(input.value);
      this.at = history.length;
      this.send(input.value);
      input.value = "";
    } else if (e.key === "Tab" && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && input.value !== "") {
      e.preventDefault();
      this.completion.start(input, { done: () => {}, list: (text) => this.write(text, "note") });
    } else if (e.key === "ArrowUp" && this.at > 0) {
      e.preventDefault();
      input.value = history[--this.at];
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      this.at = Math.min(history.length, this.at + 1);
      input.value = history[this.at] ?? "";
    }
  }

  /** Complete in the program's text box, ta, from its text above the cursor. */
  async complete(ta, done) {
    const list = (text) => { if (text) this.write(text, "note"); };
    if (!this.worker) await this.start("");
    this.completion.start(ta, { done, list, num: 0 }); // (not the session's own: the same program)
  }

  stop(why = "") {
    const was = this.worker;
    this.worker?.terminate();
    this.worker = null;
    this.running = null;
    this.pending = 0;
    this.line.hidden = true;
    this.prompt.textContent = ">>> ";
    this.busy("");
    this.give?.();
    this.give = null;
    if (was) this.write(why, "note");
  }
}
