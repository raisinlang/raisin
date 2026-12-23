// saver.js — keeps one file on GitHub the same as the session's text: a new
// file of config.js's repository, on a branch of its own with a pull
// request, both made at the first save; then a commit a little after the
// text last changed. One file, one branch, one pull request.
// No page here: github.js shows the state, test/saver_test.mjs runs it.
import { config } from "./config.js";

export const QUIET = 8000; // ms after the last change
export const LONGEST = 60000; // ... but no later than this after the first

/** The file on GitHub isn't the one the session started from. */
export class Conflict extends Error {
  constructor(theirs) {
    super("the file changed on GitHub meanwhile");
    this.theirs = theirs; // its blob's sha there, or null
  }
}

export const pathOf = (name) => `${config.dir}/${name}.ray`;
export const branchOf = (login, name) => `repl/${login}/${name}`;

/** The open pull request for a file, anyone's: {number, url, repo, branch}, or null. */
export async function findPull(api, name) {
  const p = (await api.openPulls(config.repo, config.base)).find((p) => p.head.repo && new RegExp(`^repl/[^/]+/${name}$`).test(p.head.ref));
  return p ? { number: p.number, url: p.html_url, repo: p.head.repo.full_name, branch: p.head.ref } : null;
}

export class Saver {
  /**
   * state (saved by onState, JSON-able):
   *   name   the file's
   *   text   the session's text now
   *   saved  its text at the last commit or load (null: not on GitHub yet)
   *   origin the text it was copied from (someone else's file), or null:
   *          not saved while it is only that
   *   sha    the blob it has on its branch, or null
   *   work   {repo, branch}: its branch, once made
   *   pull   {number, url}, once made
   *   over   "merged" or "closed", if the pull request is
   * onState(): after the state changes. say(text): news for the user.
   * page: the REPL's URL for the file, for the pull request.
   */
  constructor({ api, login, state, page = "", onState = () => {}, say = () => {}, wait }) {
    Object.assign(this, { api, login, state, page, onState, say, wait });
    this.running = null; // the save going on
    this.paused = false; // the text isn't known to run: it stays here
    this.error = null; // why the last one failed
    this.timer = null;
    this.since = null; // when the text first differed
  }

  get dirty() { return this.state.text !== this.state.saved && this.state.text !== this.state.origin; }
  // (an empty session isn't saved over a file: .reset, then thinking again)
  get due() { return this.dirty && this.login !== null && !this.paused && !this.state.over && this.state.text !== ""; }

  /** The session's text changed: save it soon. */
  touch() {
    clearTimeout(this.timer);
    this.timer = null;
    if (!this.dirty) this.since = null;
    else if (this.due && !(this.error instanceof Conflict)) {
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
      while (this.due) {
        const { text } = this.state;
        if (!(await this.commit(text))) break;
        this.state.saved = text;
        this.error = null;
        this.since = null;
        this.onState();
      }
      // (made even if a commit before went without: the page was closed)
      if (this.state.work && this.state.sha && !this.state.pull && this.login !== null) await this.openPull();
      this.error = null;
      return !this.dirty;
    } catch (e) {
      this.error = e;
      // (GitHub away, say: again in a while)
      if (e.status === 0 || e.status >= 500) this.timer = setTimeout(() => this.save(), 30000);
      return false;
    }
  }

  // Commit text; false if the pull request is over.
  async commit(text) {
    const { api, state } = this;
    const path = pathOf(state.name);
    if (state.pull) {
      const p = await api.pull(config.repo, state.pull.number);
      if (p.state !== "open") {
        state.over = p.merged ? "merged" : "closed";
        return false;
      }
    }
    if (!state.work) await this.makeBranch();
    try {
      state.sha = await api.write(state.work.repo, state.work.branch, path, text, state.sha, `${state.sha ? "Edit" : "Add"} ${path} in the web REPL`);
    } catch (e) {
      if (e.status === 403 || e.status === 404) throw this.refused(e);
      if (e.status !== 409 && e.status !== 422) throw e;
      const now = await api.read(state.work.repo, state.work.branch, path);
      if (now?.text === text) state.sha = now.sha; // (it was saved: the answer was lost)
      else if ((now?.sha ?? null) !== state.sha) throw new Conflict(now?.sha ?? null);
      else throw e;
    }
    this.onState();
    if (!state.pull) await this.openPull();
    return true;
  }

  refused(e) {
    return new Error(`GitHub doesn't let this sign-in do that (${e.message}): sign in again with another token`);
  }

  // The file's branch, in the repository or, for one who can't write to it,
  // in a fork of theirs.
  async makeBranch() {
    const { api, state } = this;
    const { repo, base } = config;
    const branch = branchOf(this.login, state.name);
    try {
      const tip = await api.head(repo, base);
      const fork = (await api.repo(repo)).permissions?.push ? null : await api.fork(repo, this.wait);
      const to = fork ? fork.full_name : repo;
      const make = async (from) => {
        try {
          await api.createBranch(to, branch, from);
          return true;
        } catch (e) {
          // (made before, the answer lost: the name is this file's alone)
          if (e.status === 422 && /already exists/i.test(e.message)) return true;
          if (e.status !== 422 || !fork) throw e;
          return false;
        }
      };
      // (a fork made long ago may not have the commit: from its own then)
      if (!(await make(tip)) && !(await make(await api.head(to, fork.default_branch)))) throw new Error(`can't make a branch in ${to}`);
      state.work = { repo: to, branch };
    } catch (e) {
      throw e.status === 403 || e.status === 404 ? this.refused(e) : e;
    }
    this.onState();
  }

  async openPull() {
    const { state } = this;
    const [owner] = state.work.repo.split("/");
    let p;
    try {
      p = await this.api.createPull(config.repo, {
        title: `REPL session ${state.name}`,
        head: state.work.repo === config.repo ? state.work.branch : `${owner}:${state.work.branch}`,
        base: config.base,
        body: `Written in the web REPL, which adds a commit as the session changes.${this.page ? ` [Open it there](${this.page}).` : ""}`,
      });
    } catch (e) {
      // (made before, the answer lost)
      const made = e.status === 422 ? await findPull(this.api, state.name) : null;
      if (!made) throw e.status === 403 || e.status === 404 ? this.refused(e) : e;
      p = { number: made.number, html_url: made.url };
    }
    state.pull = { number: p.number, url: p.html_url };
    this.say(`saving in pull request #${p.number}: ${p.html_url}`);
    this.onState();
  }

  /** After a Conflict: the session's text replaces what is on GitHub. */
  overwrite() {
    if (!(this.error instanceof Conflict)) return;
    this.state.sha = this.error.theirs;
    this.error = null;
    return this.save();
  }

  /** Go on in a new file, with a new pull request (when this one's is over). */
  renew(name) {
    Object.assign(this.state, { name, saved: null, origin: null, sha: null, work: null, pull: null, over: null });
    this.error = null;
    this.touch();
  }
}
