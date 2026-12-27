// github.js — the REPL's page, saving to GitHub: signing in is all a user
// does; the session is then a file of its own in a pull request (saver.js,
// config.js). web/repl.js calls the functions exported here; README.md has
// the whole picture.
//
// The page's URL names the file (?file=), so each tab has its own, a reload
// keeps it and it can be linked. What repl.js saves of the session (journal,
// screen, ...) is then under that file's own prefix in localStorage, next to
// this module's state of it (saver.js). Signed out, and with no file in the
// URL, the session is as it always was, in this browser only.
//
// The pages that show the repository's files (web/pages/) use this too: such
// a page has no session, but the same pull request, of the files changed.
// (ofFile below: what differs then.) Such a page can also show the files
// of any pull request, with its review comments (?pull=, "reviewing" below).
import { Api } from "./api.js";
import { currentToken, setToken } from "./auth.js";
import { config } from "./config.js";
import { find } from "./definitions.js";
import { inFile, joinFile, nameOfUrl, newName, splitFile, urlOfName, urlOfPage } from "./file.js";
import { branchOf, Conflict, findPull, pathOf, Saver } from "./saver.js";
import { SiteFiles } from "./site_files.js";
import { caretAt, onFollow, Viewer } from "./viewer.js";

const ofFile = document.body.classList.contains("page"); // this is a page of web/pages/
const STORE = "raisin-repl:";
const LAST = "github-last"; // the user's file open last
const EDITS = "github-edits"; // files changed with no session's file open (saver.js's state.files)
const NAMES = ["file", "journal", "screen", "lines", "schema"];
const prefixOf = (name) => `github:${name}:`;

const read = (key) => { try { return JSON.parse(localStorage.getItem(STORE + key)); } catch { return null; } };
const store = (key, value) => {
  try {
    if (value === null) localStorage.removeItem(STORE + key);
    else localStorage.setItem(STORE + key, JSON.stringify(value));
  } catch {}
};
const blank = (name) => ({ name, text: "", saved: null, origin: null, sha: null, work: null, pull: null, over: null, files: {} });

// The file of this page: the URL's. Signed in with none there: a new one for
// the session so far, or the last one, or a new one.
let resumed = false;
function pickFile() {
  let named = nameOfUrl(location.href);
  if (!ofFile && named !== null && PULL.test(named)) named = null; // (not the REPL's)
  if (named !== null || currentToken() === null) return named;
  let name = null;
  // (as repl.js saves it; a file's page leaves it there, unpublished)
  const session = ofFile ? null : read("journal");
  const files = read(EDITS) ?? {};
  if (session?.journal?.history?.length || Object.keys(files).length) {
    name = newName();
    store(prefixOf(name) + "file", { ...blank(name), text: joinFile(session?.journal?.history ?? []), files });
    store(EDITS, null);
    for (const n of ofFile ? [] : NAMES.slice(1)) {
      store(prefixOf(name) + n, read(n));
      if (n !== "schema") store(n, null);
    }
  } else {
    name = read(LAST);
    resumed = name !== null;
    name ??= newName();
  }
  history.replaceState(null, "", urlOfName(location.href, name));
  return name;
}
const PULL = /^pull-(\d+)$/; // (file.js's name for ?pull=)
const file = pickFile();
// The pull request whose files a page shows (?pull=): its number, or null.
// Changes go in it, if the user can write to its branch (else in one of
// their own, as for someone else's file).
const reviewing = Number(PULL.exec(file ?? "")?.[1] ?? 0) || null;

/** What repl.js puts before the names it saves the session under. */
export const prefix = file ? prefixOf(file) : "";

// repl.js: {write(text, class), clear(), restart(), fileEdited(path, text)},
// text being null for a file that is as in the repository again;
// a file's page: {write, fileEdited, update()}, the last after any change of the state
let repl = null;
let user = null; // the login of who is signed in, once GitHub said
let api = new Api(currentToken());
let saver = null; // the file's (null: none is open)
let gaps = new Map(); // of the file as the session has it (file.js)
let held = null; // why the file's text isn't running (the session is empty, and not saved)
let notes = []; // what to say once the session has started (null: it has)
let fresh = false; // the text came from GitHub as it is
let viewed = null; // {repo, branch} of someone else's pull request, that the URL names (a file's page)
let viewedPull = null; // ... {number, url}
let reviewed = null; // {number, url} of the pull request reviewing names, once read

// ---- the session (called by repl.js)

/**
 * Before the session starts: fetch the file. Afterwards toRun() says what to
 * run.
 */
export async function open(hooks) {
  repl = hooks;
  show();
  const known = findUser();
  if (file) {
    await known;
    await openFile();
    show();
  } else known.then(() => { flush(); show(); }); // (the session needn't wait)
}

async function findUser() {
  if (!currentToken()) return;
  try {
    user = (await api.user()).login;
  } catch (e) {
    if (e.status === 401) signOut();
    say(e.message, "err");
  }
}

async function openFile() {
  let kept = read(prefix + "file");
  // (a copy of someone's file, not changed: as it is now, and perhaps theirs is the user's)
  if (kept && kept.origin !== null && !kept.work && !Object.keys(kept.files ?? {}).length && kept.text === kept.origin) kept = null;
  const state = kept && typeof kept.text === "string" ? kept : blank(file);
  saver = new Saver({ api, login: user, state, say, page: urlOfName(location.href, state.name), onState: () => { keep(); if (saver) show(); } });
  saver.paused = true; // until it runs
  try {
    if (reviewing) {
      await openPull(state);
      prune();
      keep();
      return;
    }
    // where the file is: its pull request, or merged
    let pull = null;
    if (state.pull) {
      const p = await api.pull(config.repo, state.pull.number);
      if (p.state !== "open") state.over = p.merged ? "merged" : "closed";
      else pull = { ...state.pull, ...state.work };
    } else if (!state.work) pull = await findPull(api, state.name);
    if (pull && state.work) await refreshFiles(state);
    if (ofFile && pull && !state.work && pull.branch !== branchOf(user, state.name)) {
      viewed = { repo: pull.repo, branch: pull.branch };
      viewedPull = { number: pull.number, url: pull.url };
    }
    if (state.over && resumed && !saver.dirty) return startNew(); // (nothing to go on with)
    const at = pull ?? state.work;
    const theirs = state.over ? null : await api.read(at?.repo ?? config.repo, at?.branch ?? config.base, pathOf(state.name));
    if (state.over) {
      // (as it is in this browser)
    } else if (!theirs) {
      // (a pull request of files changed only: the session is not in it yet)
      if (pull !== null && user !== null && pull.branch === branchOf(user, state.name)) {
        state.work ??= { repo: pull.repo, branch: pull.branch };
        state.pull ??= { number: pull.number, url: pull.url };
      }
      if (!kept && !ofFile) say("a new file: what you enter goes in it");
    } else {
      const text = theirs.text.replace(/\r\n/g, "\n");
      const mine = pull !== null && user !== null && pull.branch === branchOf(user, state.name);
      if (mine && !state.work) Object.assign(state, { work: { repo: pull.repo, branch: pull.branch }, pull: { number: pull.number, url: pull.url } });
      if (!kept || (theirs.sha !== state.sha && !saver.sessionDirty && state.work)) {
        store(prefix + "journal", null);
        repl.clear?.();
        Object.assign(state, { text });
        if (mine) Object.assign(state, { saved: text, sha: theirs.sha });
        else {
          // someone else's, or merged: changes go in a new file
          Object.assign(state, { name: newName(), origin: text });
          saver.page = urlOfName(location.href, state.name);
        }
        fresh = true;
      } else if (state.work && theirs.sha !== state.sha) {
        if (text === state.text) Object.assign(state, { sha: theirs.sha, saved: text });
        else saver.error = new Conflict(theirs.sha);
      }
    }
  } catch (e) {
    say(reviewing ? `can't read pull request #${reviewing}: ${e.message}` : `can't read the file on GitHub: ${e.message}`, "err");
    if (kept && !ofFile) say("going on with the copy in this browser");
    else {
      saver = null; // (a session of its own, not saved)
      flush();
      return;
    }
  }
  prune();
  keep();
}

// Any pull request's files (reviewing), as they are at its head: so are the
// lines of its comments. A user who can write to its branch saves there.
async function openPull(state) {
  const p = await api.pull(config.repo, reviewing);
  if (!p.head.repo) throw new Error(`the branch of pull request #${reviewing} is gone`);
  const head = { repo: p.head.repo.full_name, branch: p.head.ref };
  viewed = { repo: head.repo, branch: p.head.sha }; // (there after the branch is deleted)
  reviewed = { number: p.number, url: p.html_url };
  // (decided again: the user may have signed out, or the pull request ended)
  if (state.work && state.work.repo === head.repo && state.work.branch === head.branch) Object.assign(state, { work: null, pull: null, over: null });
  if (state.work) {
    // (the user's own pull request, for those who can't write to this one's)
  } else if (p.state !== "open") state.over = p.merged ? "merged" : "closed";
  else if (user !== null && (await api.repo(head.repo)).permissions?.push) Object.assign(state, { work: head, pull: reviewed });
  if (state.work) await refreshFiles(state);
}

// The files changed, and saved, as they are now in the pull request.
async function refreshFiles(state) {
  for (const [path, f] of Object.entries(state.files)) {
    if (f.text !== f.saved) continue; // (a conflict, if any, shows when it is saved)
    const now = await api.read(state.work.repo, state.work.branch, path);
    if (now) Object.assign(f, { text: now.text, saved: now.text, sha: now.sha });
    else delete state.files[path];
  }
}

function keep() {
  if (!saver) return;
  store(prefix + "file", { ...saver.state, at: Date.now(), saves: user !== null });
  if (user) store(LAST, file);
}

// The sessions of files kept in this browser: those saved on GitHub go,
// but for the last ten.
function prune() {
  const done = [];
  for (let i = 0; i < localStorage.length; i++) {
    const m = /^raisin-repl:(github:.*:)file$/.exec(localStorage.key(i));
    const s = m && m[1] !== prefix ? read(m[1] + "file") : null;
    if (s && (s.text === s.saved || s.text === s.origin || s.text === "") && !Object.values(s.files ?? {}).some((f) => f.text !== f.saved)) done.push([s.at ?? 0, m[1]]);
  }
  for (const [, p] of done.sort((a, b) => b[0] - a[0]).slice(10)) for (const n of NAMES) store(p + n, null);
}

/**
 * What a session with no journal runs, for the worker: {path, inputs, from
 * (the repository, for repo_reader.js)}; null if no file is open.
 */
export function toRun() {
  if (!saver) return null;
  let inputs = [];
  if (held === null) {
    try {
      const f = splitFile(saver.state.text);
      inputs = f.inputs;
      gaps = new Map(f.gaps.map((g, i) => [i + 1, g]));
    } catch (e) {
      hold(`the file can't be read as a session: ${e.message}\n`);
    }
  }
  const at = saver.state.work ?? { repo: config.repo, branch: config.base };
  return { path: pathOf(saver.state.name), inputs, from: from(at) };
}
const from = (at) => ({ repo: at.repo, ref: at.branch, api: config.api, token: currentToken(), edits: editedTexts() });
const editedTexts = () => Object.fromEntries(Object.entries(edited()).map(([p, f]) => [p, f.text]));

/** For a file's page: how a worker reads the files as they are here (repo_reader.js). */
export const source = async () => ({ ...from(branchNow()), site: await site.forReader(branchNow()) });
/** ... which of the files matching pattern aren't as the site was built from (site_files.js). */
export const changes = (pattern) => site.changes(branchNow(), editedTexts(), pattern);
/** ... the paths of the files changed here. */
export const changedPaths = () => Object.keys(edited()).sort();
/** The page of a file, with the same pull request. */
export const pageOf = (path, hash = "") => urlOfPage(document.baseURI, path, file, hash);

/** Whether a journal saved is the file's text (else the text is run). */
export function hasJournal(journal) {
  if (!saver) return true;
  if (held !== null) return false;
  gaps = new Map(saver.state.gaps ?? []);
  try {
    return joinFile(journal.history, gaps) === saver.state.text;
  } catch {
    return false;
  }
}

/** The inputs accepted changed. */
export function changed(journal) {
  if (!saver || held !== null) return;
  if (!journal.history.length) gaps = new Map(); // (.reset: the numbers start again)
  const text = joinFile(journal.history, gaps);
  if (fresh) saver.state[saver.state.origin === null ? "saved" : "origin"] = text; // (but for blanks: nothing to save)
  fresh = false;
  saver.state.text = text;
  saver.state.gaps = [...gaps];
  saver.touch();
}

/** The file's text doesn't run (error: why): the user can change it as text. */
export function hold(error) {
  held = error;
  try { held = inFile(error, splitFile(saver.state.text).inputs, gaps); } catch {} // (it can't be split)
  saver.paused = true;
  saver.touch(); // (files changed are saved all the same)
  flush();
  show();
  if (!textDialog.open) editText();
}
export const isHeld = () => held !== null;
/** Try to run the text again as it is (the options changed). */
export function retry() { held = null; }

// ---- the repository's files, opened from the session (viewer.js)

const looseEdits = read(EDITS) ?? {};
const edited = () => saver?.state.files ?? looseEdits;
// where they are read: the session's branch, once made
const branchNow = () => (reviewing && viewed) || (saver?.state.work ?? viewed ?? { repo: config.repo, branch: config.base });
const site = new SiteFiles(() => api); // (for a file's page)
const fetched = new Map(); // "branch:path" -> a promise of {text, sha}, or null
let listed = null; // a promise of all paths

export const files = {
  async fetch(path) {
    const { repo, branch } = branchNow();
    const key = `${repo}:${branch}:${path}`;
    if (!fetched.has(key)) {
      const p = ofFile ? site.fetch({ repo, branch }, path) : api.read(repo, branch, path);
      fetched.set(key, p);
      p.catch(() => fetched.delete(key)); // (to be tried again)
    }
    return fetched.get(key);
  },
  /** A file's text, as changed here; null if there is none. */
  async read(path) { return edited()[path]?.text ?? (await files.fetch(path))?.text ?? null; },
  list() {
    if (ofFile) return site.tree(branchNow()).then((t) => [...t.keys()]);
    if (!listed) (listed = api.paths(config.repo, config.base)).catch(() => (listed = null));
    return listed;
  },
  async exists(path) { return (await files.list()).includes(path); },
  /** The user changed a file (that was read before). */
  async edit(path, text) {
    const all = edited();
    if (!all[path]) {
      const { text: saved, sha } = await files.fetch(path);
      all[path] ??= { text: saved, saved, sha, base: sha };
    }
    all[path].text = text;
    // (never saved, and as it was again)
    if (all[path].sha === all[path].base && text === all[path].saved) delete all[path];
    changedFile(path);
  },
  /** Back to how the file is in the repository; its text. */
  async revert(path) {
    const f = edited()[path];
    if (f && f.sha === f.base) { // (never saved; the file may have changed since)
      delete edited()[path];
      changedFile(path);
      return (await files.read(path)) ?? undefined;
    }
    const main = { repo: config.repo, branch: config.base };
    const text = (await (ofFile ? site.fetch(main, path) : api.read(main.repo, main.branch, path)))?.text;
    if (text !== undefined) await files.edit(path, text);
    return text;
  },
  /** What became of the changes: [text, link, class]. */
  status(path) {
    const f = edited()[path];
    const pull = saver?.state.pull;
    if (!f) return [!user ? "changes made here can go in a pull request, once signed in" : reviewing && pull?.number === reviewing ? `changes made here go in pull request #${pull.number}` : "changes made here go in your pull request", null, ""];
    if (saver?.state.over) return [`changed; the pull request was ${saver.state.over}`, pull.url, "err"];
    if (f.text === f.saved) return [pull ? `changed, in pull request #${pull.number}` : "changed, and saved", pull?.url ?? null, ""];
    if (saver?.error) return [`changed, not saved: ${saver.error.message}`, null, "err"];
    if (!user) return ["changed, in this browser only: sign in (\"save on GitHub…\") to put it in a pull request", null, ""];
    return [saver?.running ? "changed; saving…" : "changed; saved in a few seconds", null, ""];
  },
  isEdited: (path) => path in edited(),
  /** ... and saved as it is here. */
  isSaved: (path) => path in edited() && edited()[path].text === edited()[path].saved,
  /** Its own page here (web/pages/). */
  page: (path, line) => pageOf(path, line ? `L${line}` : ""),
  /** Its page on GitHub. */
  url(path, line) {
    const { repo, branch } = reviewing || edited()[path]?.sha !== edited()[path]?.base ? branchNow() : { repo: config.repo, branch: config.base };
    return `${config.web}/${repo}/blob/${branch}/${path}${line ? `${/\.md$/i.test(path) ? "?plain=1" : ""}#L${line}` : ""}`;
  },
};
function changedFile(path) {
  if (saver) saver.touch(); // (which shows it)
  else {
    store(EDITS, Object.keys(looseEdits).length ? looseEdits : null);
    show();
  }
  repl.fileEdited(path, edited()[path]?.text ?? null);
}
const viewer = ofFile ? null : new Viewer(files, { place: (box) => document.getElementById("term").after(box) });
export { caretAt, onFollow };

/**
 * Follow what is at offset of the session's text (control-click), or of
 * some printed text (printed: true): a file opens beside the terminal, a
 * link in another tab. A promise of {offset, length} if it leads to the
 * text itself, true if it was opened, false if nothing was found.
 */
export async function follow(text, offset, { printed = false } = {}) {
  const path = printed ? "output.txt" : saver ? pathOf(saver.state.name) : "session.ray";
  const to = await find(files, path, text, offset);
  if (!to) return false;
  if (to.path === path) return to;
  await viewer.go(to);
  return true;
}

/**
 * For a file's page, the review comments of the pull request that its files
 * are in (web/pages/comments.js, review.js): that pull request ({number,
 * url}, or null for none), and how to read GitHub.
 */
export const review = {
  pull: () => reviewed ?? saver?.state.pull ?? viewedPull,
  api: () => api,
  user: () => user,
  /** Whether a change to the files goes in that pull request (its branch is the user's to write to). */
  canChange: () => !!(user && saver?.state.work && saver.state.pull && !saver.state.over && saver.state.pull.number === review.pull()?.number),
  /** Make a change to a file there now: a promise of whether it was saved. */
  async change(path, text) {
    if (!review.canChange()) return false;
    await files.edit(path, text);
    return saver.save();
  },
  /** {text, sha} of a file at a commit, or null. */
  at: (repo, sha, path) => (ofFile ? site.fetch({ repo, branch: sha }, path) : api.read(repo, sha, path)),
};

// ---- the page

const el = (tag, props = {}, ...children) => {
  const e = document.createElement(tag);
  const { data, ...rest } = props;
  Object.assign(e, rest);
  Object.assign(e.dataset, data);
  e.append(...children);
  return e;
};
const button = (text, title, onclick, props = {}) => el("button", { type: "button", textContent: text, title, onclick, ...props });
const link = (href, text) => el("a", { href, target: "_blank", rel: "noopener", textContent: text });

function say(text, cls = "note") {
  if (notes) notes.push([text, cls]);
  else repl.write(`(${text})\n`, cls);
}
function flush() {
  const said = notes ?? [];
  notes = null;
  for (const n of said) say(...n);
}

document.head.append(el("link", { rel: "stylesheet", href: new URL("github.css", import.meta.url).href }));
const bar = document.getElementById("github");

function status() {
  const { state } = saver;
  if (held !== null) return ["not running", held];
  if (state.over) return [`the pull request was ${state.over}`, "nothing more is saved in it"];
  if (ofFile) {
    if (saver.running) return ["saving…", ""];
    if (saver.error) return [`not saved: ${saver.error.message}`, ""];
    if (!saver.changedFiles.length) return [Object.keys(state.files).length ? "saved" : "", ""];
    return user ? ["unsaved changes", "they are saved in a few seconds"] : ["not saved: sign in to save", "it is kept in this browser"];
  }
  if (state.text === "" && !Object.keys(state.files).length) return state.saved ? ["not saved: the session is empty", "it is saved again once something is in it"] : ["", ""];
  if (saver.running) return ["saving…", ""];
  if (saver.error) return [`not saved: ${saver.error.message}`, ""];
  if (state.text === "" && state.saved && !saver.changedFiles.length) return ["not saved: the session is empty", "it is saved again once something is in it"];
  if (!saver.dirty) return state.origin === null || state.saved !== null || Object.keys(state.files).length ? ["saved", ""] : ["changes go in a new pull request", ""];
  if (!user) return ["not saved: sign in to save it", "it is kept in this browser"];
  return ["unsaved changes", "they are saved in a few seconds"];
}

function show() {
  bar.textContent = "";
  if (saver) {
    const { state } = saver;
    const [text, title] = status();
    if (reviewed && state.pull?.number !== reviewed.number) bar.append(link(reviewed.url, `reviewing pull request #${reviewed.number}`));
    if (state.pull) bar.append(link(state.pull.url, `pull request #${state.pull.number}`));
    bar.append(el("span", { id: "github-status", className: saver.error || held !== null ? "err" : "", textContent: text, title }));
    if (saver.error instanceof Conflict) {
      bar.append(
        saver.error.path ? button("use GitHub's", `Drop the changes made here to ${saver.error.path}`, () => useTheirs(saver.error.path))
        : button("use GitHub's", "Drop this session's changes and load the file as it is on GitHub", () => {
          // (the files changed stay)
          if (Object.keys(state.files).length) store(prefix + "file", { ...state, saved: state.text });
          else store(prefix + "file", null);
          saver = null; // (nothing is kept as the page goes)
          location.reload();
        }),
        button("keep mine", saver.error.path ? `Replace ${saver.error.path} on GitHub with what it is here` : "Replace the file on GitHub with this session's", () => saver.overwrite()),
      );
    } else if (state.over && user && !reviewing) {
      bar.append(button("go on in a new one", "Save this session in a new file, with a pull request of its own", () => {
        const name = newName();
        saver.page = urlOfName(location.href, name);
        saver.renew(name);
      }));
    } else if (saver.due) bar.append(button("save now", "Commit now", () => saver.save(), { disabled: saver.running !== null }));
    if (held !== null) bar.append(button("text…", "The file as text", editText));
    if (!ofFile || (state.pull && !reviewing)) bar.append(button("new", ofFile ? "Put changes in a new pull request from now on (this one stays as it is)" : "Start another session, in a new file (this one stays in its pull request)", async () => {
      if (saver.due) await saver.save();
      startNew();
    }));
  } else if (Object.keys(looseEdits).length) {
    bar.append(el("span", { id: "github-status", textContent: `${Object.keys(looseEdits).join(", ")} changed: sign in to put it in a pull request`, title: "it is kept in this browser" }));
  }
  viewer?.update();
  repl.update?.();
  if (user) bar.append(button("sign out", `Signed in to GitHub as ${user}`, () => { signOut(); show(); }));
  else bar.append(button("save on GitHub…", ofFile ? "Sign in, and what you change is saved in a pull request as you go" : "Sign in, and the session is saved in a pull request as you go", openDialog, { id: "github-open" }));
}

// After a conflict over one of the repository's files.
async function useTheirs(path) {
  const { base } = saver.state.files[path];
  let now;
  try {
    now = await api.read(saver.state.work.repo, saver.state.work.branch, path);
  } catch (e) {
    return say(`can't read ${path}: ${e.message}`, "err");
  }
  if (now) saver.state.files[path] = { text: now.text, saved: now.text, sha: now.sha, base };
  else delete saver.state.files[path];
  saver.error = null;
  viewer?.reload(path, now?.text ?? "");
  changedFile(path);
}

function startNew() {
  store(LAST, null);
  saver = null; // (nothing more is kept as the page goes)
  location.href = urlOfName(location.href, currentToken() ? newName() : null);
}

// (the page is hidden, or going: what is unsaved is sent now)
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && saver && saver.timer !== null && !saver.running) saver.save();
});

// (saves, in what keep() stores: whether that tab is signed in)
// Another tab with the same pull request (a page of web/pages/, beside the
// REPL) changed its state: take over what it knows. The session is each
// REPL's own; a file's page only keeps it.
addEventListener("storage", (e) => {
  if (e.key !== STORE + (saver ? prefix + "file" : EDITS) || (e.newValue === null && saver)) return;
  const now = JSON.parse(e.newValue ?? "{}");
  if (saver && now.name !== saver.state.name) return;
  const theirs = saver ? now.files ?? {} : now, mine = edited();
  if (saver) for (const k of ofFile ? Object.keys(now).filter((k) => k !== "files") : ["work", "pull", "over"]) saver.state[k] = now[k];
  for (const path of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
    const before = mine[path]?.text;
    if (theirs[path]) mine[path] = Object.assign(mine[path] ?? {}, theirs[path]);
    else delete mine[path];
    if (mine[path]?.text === before) continue;
    if (mine[path]) viewer?.reload(path, mine[path].text);
    repl.fileEdited(path, mine[path]?.text ?? null);
  }
  // (that tab saves it, unless it isn't signed in, as each tab is by itself)
  if (saver && user && !now.saves) saver.touch();
  show();
});

// ---- the file as text

const textDialog = el("dialog", { className: "github", id: "github-text" });
document.body.append(textDialog);
let draft = null; // (text that didn't run)

function editText() {
  const area = el("textarea", { spellcheck: false, value: draft ?? saver.state.text, rows: 24, ariaLabel: "the file's text" });
  textDialog.replaceChildren(
    el("h2", { textContent: pathOf(saver.state.name) }),
    ...(held === null ? [] : [el("p", { textContent: "This doesn't run as a session (the file on GitHub is as it was). Change it here, or change the options at the top of the page:" }),
      el("pre", { className: "err", textContent: held })]),
    area,
    el("div", { className: "bar" },
      button("Run", "Start the session over with this text", () => {
        draft = area.value;
        held = null;
        saver.state.text = draft.replace(/\r\n?/g, "\n");
        saver.paused = true;
        keep(saver);
        fresh = false;
        store(prefix + "journal", null);
        textDialog.close();
        repl.restart();
      }, { className: "run" }),
      button("Cancel", "", () => textDialog.close())),
  );
  textDialog.showModal();
}
/** The session runs (the file's, if one is open). */
export function running() {
  flush();
  if (!saver) return;
  draft = null;
  saver.paused = false;
  saver.touch();
}

// ---- the dialog: signing in

const dialog = el("dialog", { className: "github", id: "github-dialog" });
document.body.append(dialog);

function openDialog() {
  const keep = el("input", { type: "checkbox" });
  // (not a password field, for which browsers offer the passwords they have
  // saved, whatever autocomplete says: a text field whose characters
  // github.css hides, where the browser can)
  const hides = CSS.supports("-webkit-text-security", "disc");
  const secret = el("input", { type: hides ? "text" : "password", autocomplete: "off", autocapitalize: "off", spellcheck: false,
    placeholder: "ghp_…", ariaLabel: "GitHub token", id: "github-token",
    data: { "1pIgnore": "true", lpignore: "true", bwignore: "true" } }); // (and password managers' own)
  secret.setAttribute("autocorrect", "off");
  const error = el("p", { className: "err", id: "github-error" });
  const make = `${config.web}/settings/tokens/new?${new URLSearchParams({ scopes: "public_repo", description: "raisin REPL" })}`;
  dialog.replaceChildren(
    el("div", { className: "bar" }, el("h2", { textContent: "Save on GitHub" }), button("✕", "Close", () => dialog.close(), { ariaLabel: "Close" })),
    el("p", {}, ofFile ? `What you change in the repository's files goes in a public pull request to ${config.repo}.` : `This session, and what you enter from then on, goes in a public pull request to ${config.repo}, as a new file.`),
    el("p", {}, link(make, "Make a token on GitHub"), ` (press "Generate token" at the end of its page) and paste it here. The token can write to all your public repositories.`),
    el("form", { onsubmit: async (e) => {
      e.preventDefault();
      const value = secret.value.trim();
      if (!value) return;
      try {
        await new Api(value).user();
      } catch (e) {
        error.textContent = e.status === 401 ? "GitHub doesn't know this token" : e.message;
        return;
      }
      setToken(value, keep.checked);
      location.reload();
    } },
      el("div", { className: "bar" }, secret, el("button", { textContent: "Sign in" })),
      el("label", { title: "The token is then in this browser's storage, which other pages of this site can read" }, keep, " stay signed in on this browser")),
    error);
  dialog.showModal();
}

function signOut() {
  setToken(null);
  user = null;
  api = new Api();
  if (saver) Object.assign(saver, { login: null, api });
}
