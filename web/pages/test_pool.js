// test_pool.js — the page's side of test_worker.js: the compiler and the
// type checker as the files are now, and several workers to run tests.
import { changes, source } from "../github/github.js";

// What compiler/main.ray and typecheck/main.ray are compiled from.
const SOURCES = /^(compiler|lib|typecheck)\/.*\.ray$/;
const LONGEST = 60000; // ms, for one test

const newWorker = () => new Worker(new URL("test_worker.js", import.meta.url), { type: "module" });

export class Tools {
  constructor() {
    this.stock = null; // a promise of the site's: {compiler, checker, base, own: base, name}
    this.built = null; // {key, promise}: made from the changes
  }

  /** The site's compiler and type checker. */
  published() {
    const get = async (url) => {
      const r = await fetch(url);
      if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
      return { module: await WebAssembly.compile(await r.arrayBuffer()), url: r.url };
    };
    return (this.stock ??= Promise.all([get("compiler.wasm"), get("typecheck.wasm"), get("base.wasm")]).then(
      ([compiler, checker, base]) => ({ compiler: compiler.module, checker: checker.module, base: base.module, own: base.module, name: new URL(compiler.url).search.slice(1) })));
  }

  /**
   * What a worker needs to run programs with the files as they are now:
   * {from (repo_reader.js), modules: {compiler, checker, base}, or null: the
   * site's do, changed: the sources of theirs that were changed}.
   * say(text): what is going on.
   */
  async ready(say = () => {}) {
    const [from, { changed, key }] = await Promise.all([source(), changes(SOURCES)]);
    if (!changed.length) return { from, modules: null, changed };
    const { compiler, own, name } = await this.published();
    if (this.built?.key !== key) {
      this.built?.worker.terminate();
      const worker = newWorker();
      const promise = new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => (data.error ? reject(new Error(`raisin itself doesn't compile with these changes:\n${data.error}`)) : resolve(data));
        worker.onerror = (e) => reject(new Error(e.message || "the worker failed"));
      }).finally(() => worker.terminate());
      this.built = { key, promise, worker };
      worker.postMessage({ type: "build", from, compiler, own, name: `${name}&${key}` });
    }
    say("compiling raisin itself with the changes…");
    return { from, modules: await this.built.promise, changed };
  }
}

export class TestPool {
  constructor(tools) {
    this.tools = tools;
    this.workers = new Set();
    this.run_ = null; // the run() going on
  }

  /** Drop what is running. */
  stop() {
    for (const w of this.workers) w.terminate();
    this.workers.clear();
    this.run_?.end();
    this.run_ = null;
  }

  /**
   * Run tests (tests.js's testOf()), instead of any running: result(test,
   * result) for each when it is done; say(text). A promise of {changed} (the
   * compiler's sources changed) when all are done, or null if stopped.
   */
  async run(tests, { result, say = () => {} }) {
    this.stop();
    const run = (this.run_ = { end: () => {} });
    const { from, modules, changed } = await this.tools.ready(say);
    const { compiler, checker, base, own } = modules ?? (await this.tools.published());
    if (this.run_ !== run) return null;
    say("");
    const queue = [...tests];
    let left = queue.length;
    if (left) {
      await new Promise((resolve) => {
        run.end = resolve;
        const startOne = () => {
          const w = newWorker();
          this.workers.add(w);
          w.postMessage({ type: "start", from, compiler, checker, base, own });
          let test = null, timer = null;
          const next = () => {
            test = queue.shift() ?? null;
            if (test === null) {
              w.terminate();
              this.workers.delete(w);
              return;
            }
            timer = setTimeout(() => done({ state: "fail", note: `it didn't end in ${LONGEST / 1000} seconds`, diffs: [] }, true), LONGEST);
            w.postMessage({ type: "run", test });
          };
          const done = (r, broken = false) => {
            clearTimeout(timer);
            if (this.run_ !== run) return;
            result(test, r);
            if (--left === 0) resolve();
            if (broken) {
              w.terminate();
              this.workers.delete(w);
              if (queue.length) startOne();
            } else next();
          };
          w.onmessage = ({ data }) => done(data.result);
          w.onerror = (e) => done({ state: "unknown", note: `not run: ${e.message || "the worker failed"}`, diffs: [] }, true);
          next();
        };
        const n = Math.min(queue.length, 6, Math.max(1, (navigator.hardwareConcurrency ?? 4) - 1));
        for (let i = 0; i < n; i++) startOne();
      });
    }
    if (this.run_ !== run) return null;
    this.run_ = null;
    return { changed };
  }
}
