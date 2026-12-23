// saver.js — keeps one file on GitHub the same as the session's text: a
// commit a little after the text last changed, on the file's branch itself
// ("direct") or on a branch of its own with a pull request ("pr").
// No page here: github.js shows the state, test/saver_test.mjs runs it.
import { idOf } from "./file.js";

export const QUIET = 8000; // ms after the last change
export const LONGEST = 60000; // ... but no later than this after the first

/** The file on GitHub isn't the one the session started from. */
export class Conflict extends Error {
  constructor(path, theirs) {
    super(`${path} changed on GitHub meanwhile`);
    this.theirs = theirs; // its blob's sha there, or null
  }
}
/** Saving can't go on until the user chooses how. */
export class Stopped extends Error {}

const toCrlf = (text, crlf) => (crlf ? text.replace(/\n/g, "\r\n") : text);

export class Saver {
  /**
   * file: {repo, ref, path}; state (saved by onState, JSON-able):
   *   text   the session's text now
   *   saved  its text at the last commit or load (null: not on GitHub yet)
   *   sha    the blob it has there, on the branch it is saved to
   *   baseSha  ... on the file's own branch, when it was read there
   *   mode   "direct", "pr", or null: not saving until one is chosen
   *   work   {repo, branch}: the pull request's branch, once made
   *   pull   {number, url}
   *   crlf   the file's lines end in \r\n
   * onState(): after the state changes. say(text): news for the user.
   */
  constructor({ api, login, file, state, onState = () => {}, say = () => {}, wait }) {
    Object.assign(this, { api, login, file, state, onState, say, wait });
    this.running = null; // the save going on
    this.paused = false; // the text isn't known to run: it stays here
    this.error = null; // why the last one failed
    this.timer = null;
    this.since = null; // when the text first differed
  }

  get dirty() { return this.state.text !== this.state.saved; }

  /** The session's text changed (or the way to save it): save it soon. */
  touch() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty) this.since = null;
    // (an empty session isn't saved over a file: .reset, then thinking again)
    else if (this.state.mode && this.login && !this.paused && this.state.text !== "" && !(this.error instanceof Conflict)) {
      this.since ??= Date.now();
      const ms = Math.max(0, Math.min(QUIET, this.since + LONGEST - Date.now()));
      this.timer = setTimeout(() => this.save(), ms);
    }
    this.onState();
  }

  /** Save now, if there is something to: a promise of whether all is saved. */
  save() {
    clearTimeout(this.timer);
    this.timer = null;
    this.running ??= this.run().finally(() => {
      this.running = null;
      this.onState();
    });
    this.onState();
    return this.running;
  }

  async run() {
    try {
      while (this.dirty && !this.paused && this.state.mode && this.login && this.state.text !== "") {
        const { text } = this.state;
        await this.commit(text);
        this.state.saved = text;
        this.error = null;
        this.since = null;
        this.onState();
      }
      // (made even if a commit before went without: the page was closed)
      if (this.state.mode === "pr" && this.state.work && !this.state.pull && !this.dirty) await this.openPull();
      this.error = null;
      return !this.dirty;
    } catch (e) {
      this.error = e;
      if (e instanceof Stopped) this.state.mode = null;
      // (GitHub away, say: again in a while)
      else if (e.status === 0 || e.status >= 500) this.timer = setTimeout(() => this.save(), 30000);
      return false;
    }
  }

  async commit(text) {
    const { api, file, state } = this;
    if (state.mode === "pr") await this.ensureWork();
    const to = state.mode === "pr" ? state.work : { repo: file.repo, branch: file.ref };
    const content = toCrlf(text, state.crlf);
    try {
      state.sha = await api.write(to.repo, to.branch, file.path, content, state.sha,
        `${state.sha ? "Edit" : "Add"} ${file.path} in the raisin REPL`);
    } catch (e) {
      if (e.status === 404 || (e.status === 403 && !/protected|rule/i.test(e.message))) {
        throw new Error(`GitHub didn't let the page write to ${to.repo}: the sign-in may not cover it (${e.message})`);
      }
      if (![403, 409, 422].includes(e.status)) throw e;
      const now = await api.read(to.repo, to.branch, file.path);
      if (now && now.text === content) state.sha = now.sha; // (it was saved: the answer was lost)
      else if ((now?.sha ?? null) !== state.sha) throw new Conflict(file.path, now?.sha ?? null);
      else if (state.mode === "direct") {
        this.say(`${file.ref} of ${file.repo} doesn't take commits from you directly (${e.message}): saving in a pull request instead`);
        state.mode = "pr";
        state.baseSha = state.sha;
        return this.commit(text);
      } else throw e;
    }
    if (state.mode === "direct") state.baseSha = state.sha;
    this.onState();
    if (state.mode === "pr" && !state.pull) await this.openPull();
  }

  // The pull request's branches: raisin-repl/<login>/<path>, then -2, ...
  branchName(n) {
    const path = this.file.path.replace(/[^\w./-]+/g, "-").replace(/\.{2,}/g, ".").replace(/(^|\/)[.-]+/g, "$1").replace(/\.lock(?=\/|$)/g, "-lock").replace(/[./]+$/, "");
    return `raisin-repl/${this.login}/${path || "file"}${n > 1 ? `-${n}` : ""}`;
  }

  /** The user's open pull request for the file, made here before: put in the state. */
  async findWork() {
    const { api, file, state } = this;
    const mine = this.branchName(1);
    const p = (await api.openPulls(file.repo, file.ref)).find((p) =>
      p.head.repo && p.user?.login === this.login && (p.head.ref === mine || (p.head.ref.startsWith(mine + "-") && /^\d+$/.test(p.head.ref.slice(mine.length + 1)))));
    if (!p) return false;
    state.work = { repo: p.head.repo.full_name, branch: p.head.ref };
    state.pull = { number: p.number, url: p.html_url };
    state.mode = "pr";
    return true;
  }

  // A branch to commit to, whose pull request is open (or not made yet).
  async ensureWork() {
    const { api, file, state } = this;
    if (state.pull) {
      const p = await api.pull(file.repo, state.pull.number);
      if (p.state === "open") return;
      const { number } = state.pull;
      if (!p.merged) {
        // (its branch's file was never on the base)
        Object.assign(state, { work: null, pull: null, sha: state.baseSha });
        throw new Stopped(`pull request #${number} was closed`);
      }
      Object.assign(state, { work: null, pull: null });
      this.say(`pull request #${number} was merged: the changes since then go in a new one`);
    }
    if (state.work) return;
    const tip = await api.head(file.repo, file.ref);
    if (tip === null) throw new Error(`${file.repo} has no branch ${file.ref}`);
    // the file there must still be the one the session has changed
    // (or, a pull request merged, the one it was merged with)
    const base = await api.read(file.repo, file.ref, file.path);
    if ((base?.sha ?? null) !== state.sha) throw new Conflict(file.path, base?.sha ?? null);
    const info = await api.repo(file.repo);
    const fork = info.permissions?.push ? null : await api.fork(file.repo, this.wait);
    const repo = fork ? fork.full_name : file.repo;
    let from = tip;
    for (let n = 1; ; n++) {
      const branch = this.branchName(n);
      try {
        await api.createBranch(repo, branch, from);
        state.work = { repo, branch };
        break;
      } catch (e) {
        if (e.status !== 422) throw e;
        if (/already exists/i.test(e.message)) {
          if (n < 100) continue;
          throw e;
        }
        // (a fork made long ago may not have the commit: from its own then)
        const own = fork && from === tip ? await api.head(repo, fork.default_branch) : null;
        if (own === null || own === from) throw e;
        from = own;
        n--;
      }
    }
    state.baseSha = state.sha;
    if (from !== tip) state.sha = (await api.read(repo, state.work.branch, file.path))?.sha ?? null;
    this.onState();
  }

  async openPull() {
    const { api, file, state } = this;
    const [owner] = state.work.repo.split("/");
    const p = await api.createPull(file.repo, {
      title: `${state.baseSha ? "Edit" : "Add"} ${file.path}`,
      head: state.work.repo === file.repo ? state.work.branch : `${owner}:${state.work.branch}`,
      base: file.ref,
      body: "Written in the [raisin REPL](https://raisinlang.github.io/raisin/), which adds a commit as the session changes.",
    });
    state.pull = { number: p.number, url: p.html_url };
    this.say(`saving in pull request #${p.number}: ${p.html_url}`);
    this.onState();
  }

  /** How to save from now on: "direct" or "pr". */
  choose(mode) {
    const { state } = this;
    if (mode !== state.mode) {
      state.mode = mode;
      if (mode === "direct" && state.work) Object.assign(state, { work: null, pull: null, sha: state.baseSha });
    }
    this.error = null;
    this.touch();
  }

  /** After a Conflict: the session's text replaces what is on GitHub. */
  overwrite() {
    if (!(this.error instanceof Conflict)) return;
    this.state.sha = this.error.theirs;
    if (!this.state.work) this.state.baseSha = this.state.sha;
    this.error = null;
    return this.save();
  }

  get id() { return idOf(this.file); }
}
