// github.js — the REPL's page over a file on GitHub: signing in, opening or
// creating a file, and what the header shows. web/repl.js calls the
// functions exported here; README.md has the whole picture.
//
// The open file is the page's URL (?repo=&branch=&file=), so each tab has
// its own, a reload keeps it and it can be linked. What repl.js saves of
// the session (journal, screen, ...) is then under that file's own prefix
// in localStorage, next to this module's state of it (saver.js).
import { Api } from "./api.js";
import { canSignIn, currentToken, finishSignIn, setToken, signIn } from "./auth.js";
import { config } from "./config.js";
import { fileOfUrl, goodPath, idOf, joinFile, parseRepo, splitFile, urlOfFile } from "./file.js";
import { Conflict, Saver } from "./saver.js";

const STORE = "raisin-repl:";
const file = fileOfUrl(location.href);
const prefixOf = (f) => `github:${idOf(f)}:`;

/** What repl.js puts before the names it saves the session under. */
export const prefix = file ? prefixOf(file) : "";

const read = (key) => { try { return JSON.parse(localStorage.getItem(STORE + key)); } catch { return null; } };
const store = (key, value) => {
  try {
    if (value === null) localStorage.removeItem(STORE + key);
    else localStorage.setItem(STORE + key, JSON.stringify(value));
  } catch {}
};

let repl = null; // repl.js: {write(text, class), clear(), restart()}
let user = null; // the login of who is signed in, once GitHub said
let api = new Api(currentToken());
let saver = null; // the file's (null: none is open)
let gaps = new Map(); // of the file as the session has it (file.js)
let held = null; // why the file's text isn't running (the session is empty, and not saved)
let notes = []; // what to say once the session has started (null: it has)
let fresh = false; // the text came from GitHub as it is

// ---- the session (called by repl.js)

/**
 * Before the session starts: finish signing in, fetch the file. Afterwards
 * toRun() says what to run.
 */
export async function open(hooks) {
  repl = hooks;
  show();
  const user = findUser();
  if (file) {
    await user;
    await openFile();
    if (!saver) flush();
    show();
  } else user.then(() => { flush(); show(); }); // (the session needn't wait)
}

async function findUser() {
  let failed = null;
  try {
    await finishSignIn();
  } catch (e) {
    failed = `signing in to GitHub failed: ${e.message}`;
  }
  api = new Api(currentToken());
  if (currentToken()) {
    try {
      user = (await api.user()).login;
    } catch (e) {
      if (e.status === 401) signOut();
      failed = e.message;
    }
  }
  if (failed) say(failed, "err");
}

async function openFile() {
  const kept = read(prefix + "file");
  const state = kept && typeof kept.text === "string" ? kept
    : { text: "", saved: null, sha: null, baseSha: null, mode: null, work: null, pull: null, crlf: false };
  // (how to save it, as chosen in the dialog)
  if (read("github-choice")?.id === idOf(file)) state.mode = read("github-choice").mode;
  store("github-choice", null);
  const s = new Saver({ api, login: user, file, state, say, onState: () => { keep(s); show(); } });
  let theirs;
  try {
    if (state.pull) {
      const { state: is, merged } = await api.pull(file.repo, state.pull.number);
      if (is !== "open") {
        say(`pull request #${state.pull.number} was ${merged ? "merged" : "closed"}`);
        Object.assign(state, { work: null, pull: null, mode: merged ? state.mode : null });
        if (!merged && s.dirty) state.sha = state.baseSha;
      }
    }
    if (user && !state.work && state.mode !== "direct") await s.findWork();
    const at = state.work ?? { repo: file.repo, branch: file.ref };
    theirs = await api.read(at.repo, at.branch, file.path);
    if (theirs === null && state.work) {
      // (its branch is gone, merged most likely)
      Object.assign(state, { work: null, pull: null });
      theirs = await api.read(file.repo, file.ref, file.path);
    }
    // (GitHub says 404 for what one may not see, too)
    if (theirs === null && (await api.branch(file.repo, file.ref)) === null && (await api.repo(file.repo)).size > 0) throw new Error(`there is no branch ${file.ref}`);
  } catch (e) {
    if (e.status === 404) e.message = `GitHub shows no such repository${user ? "" : " (a private one: sign in)"}`;
    say(`can't open ${file.path} of ${file.repo}: ${e.message}`, "err");
    if (!kept) return; // (no file is open then: a session of its own, not saved)
    say("going on with the copy in this browser");
    theirs = undefined;
  }
  saver = s;
  s.paused = true; // until it runs
  if (theirs === undefined) return;
  const same = (theirs?.sha ?? null) === state.sha;
  if (!kept || (!same && !s.dirty)) {
    // as it is on GitHub (new: empty)
    store(prefix + "journal", null);
    repl.clear();
    const text = (theirs?.text ?? "").replace(/\r\n/g, "\n");
    Object.assign(state, { text, saved: theirs ? text : null, sha: theirs?.sha ?? null, crlf: /\r\n/.test(theirs?.text ?? "") });
    if (!state.work) state.baseSha = state.sha;
    fresh = theirs !== null;
    if (!theirs) say(`${file.path} is a new file: what you enter goes in it`);
  } else if (!same) {
    if (theirs && theirs.text.replace(/\r\n/g, "\n") === state.text) Object.assign(state, { sha: theirs.sha, saved: state.text });
    else s.error = new Conflict(file.path, theirs?.sha ?? null);
  }
  prune();
  keep(s);
}

const keep = (s) => store(prefix + "file", { ...s.state, at: Date.now() });

// The sessions of files kept in this browser: those saved on GitHub go,
// but for the last ten.
function prune() {
  const done = [];
  for (let i = 0; i < localStorage.length; i++) {
    const m = /^raisin-repl:(github:.*:)file$/.exec(localStorage.key(i));
    const s = m && m[1] !== prefix ? read(m[1] + "file") : null;
    if (s && s.text === s.saved) done.push([s.at ?? 0, m[1]]);
  }
  for (const [, p] of done.sort((a, b) => b[0] - a[0]).slice(10)) {
    for (const name of ["file", "journal", "screen", "lines", "schema"]) store(p + name, null);
  }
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
  const at = saver.state.work ?? { repo: file.repo, branch: file.ref };
  return { path: file.path, inputs, from: { repo: at.repo, ref: at.branch, api: config.api, token: currentToken() } };
}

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
  if (fresh) saver.state.saved = text; // (but for blanks: nothing to save)
  fresh = false;
  saver.state.text = text;
  saver.state.gaps = [...gaps];
  saver.touch();
}

// A message about the session's inputs (as splitFile numbers them), with
// their positions as lines of the file.
function inFile(message) {
  let inputs;
  try { ({ inputs } = splitFile(saver.state.text)); } catch { return message; }
  const starts = [];
  let line = 1;
  inputs.forEach((c, i) => {
    line += gaps.get(i + 1) ?? 0;
    starts.push(line);
    line += c.snapshot !== undefined ? 1 : c.src.split("\n").length;
  });
  return message.replace(/<input (\d+)>:(\d+)/g, (all, n, l) => (starts[n - 1] ? `line ${starts[n - 1] + Number(l) - 1}` : all));
}

/** The file's text doesn't run (error: why): the user can change it as text. */
export function hold(error) {
  held = inFile(error);
  saver.paused = true;
  flush();
  show();
  if (!textDialog.open) editText();
}
export const isHeld = () => held !== null;
/** Try to run the text again as it is (the options changed). */
export function retry() { held = null; }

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
  if (held !== null) return ["not running", held];
  if (saver.state.text === "" && saver.state.saved) return ["not saved: the session is empty", "it is saved again once something is in it"];
  const e = saver.error;
  if (saver.running) return ["saving…", ""];
  if (e) return [`not saved: ${e.message}`, ""];
  if (!saver.dirty) return ["saved", ""];
  if (!user) return ["not saved: sign in to save it", "it is kept in this browser"];
  if (!saver.state.mode) return ["not saved: choose how", "it is kept in this browser"];
  return ["unsaved changes", "they are saved in a few seconds"];
}

function show() {
  bar.textContent = "";
  if (!saver) {
    bar.append(button("GitHub…", "Work on a file of a GitHub repository: the session is saved there", openDialog, { id: "github-open" }));
    if (user) bar.append(el("span", { textContent: user }));
    return;
  }
  const { state } = saver;
  const at = state.work ?? { repo: file.repo, branch: file.ref };
  const [text, title] = status();
  bar.append(
    link(`${config.web}/${state.sha ? `${at.repo}/blob/${at.branch}/${file.path}` : at.repo}`, `${file.repo}/${file.path}`),
    ...(state.mode === "direct" ? [el("span", { textContent: `on ${file.ref}` })] : []),
    ...(state.pull ? [link(state.pull.url, `pull request #${state.pull.number}`)] : []),
    el("span", { id: "github-status", className: saver.error || held !== null ? "err" : "", textContent: text, title }),
  );
  if (saver.error instanceof Conflict) {
    bar.append(
      button("use GitHub's", "Drop this session's changes and load the file as it is on GitHub", () => {
        store(prefix + "file", null);
        store("github-choice", { id: idOf(file), mode: state.mode }); // (saved as before)
        saver = null; // (nothing is kept as the page goes)
        location.reload();
      }),
      button("keep mine", "Replace the file on GitHub with this session's", () => saver.overwrite()),
    );
  } else if (saver.dirty && user && held === null) {
    if (saver.state.mode) bar.append(button("save now", "Commit now", () => saver.save(), { disabled: saver.running !== null }));
    else {
      bar.append(
        button("save directly", `Commit to ${file.ref} as the session changes`, () => saver.choose("direct")),
        button("in a pull request", "Commit to a branch with a pull request", () => saver.choose("pr")),
      );
    }
  }
  bar.append(
    button("text…", "The whole file as text", editText),
    button("GitHub…", "Open another file, or sign in or out", openDialog, { id: "github-open" }),
    button("close", "Back to the session without a file (this one stays on GitHub, and in this browser until it is saved)", async () => {
      if (saver.dirty) await saver.save();
      location.href = urlOfFile(location.href, null);
    }),
  );
}

// (the page is hidden, or going: what is unsaved is sent now)
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && saver && saver.timer !== null && !saver.running) saver.save();
});

// ---- the file as text

const textDialog = el("dialog", { className: "github", id: "github-text" });
document.body.append(textDialog);
let draft = null; // (text that didn't run)

function editText() {
  const area = el("textarea", { spellcheck: false, value: draft ?? saver.state.text, rows: 24, ariaLabel: "the file's text" });
  textDialog.replaceChildren(
    el("h2", { textContent: file.path }),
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

// ---- the dialog: signing in, which file

const dialog = el("dialog", { className: "github", id: "github-dialog" });
document.body.append(dialog);

function openDialog() {
  drawDialog();
  dialog.showModal();
}
function drawDialog(error = "") {
  const top = el("div", { className: "bar" }, el("h2", { textContent: "A file on GitHub" }), button("✕", "Close", () => dialog.close(), { ariaLabel: "Close" }));
  dialog.replaceChildren(top, ...(user ? fileForm() : signInForm()), el("p", { className: "err", id: "github-error", textContent: error }));
}
function fail(e) {
  document.getElementById("github-error").textContent = e.message;
}

function signOut() {
  setToken(null);
  user = null;
  api = new Api();
  if (saver) Object.assign(saver, { login: null, api });
}

function signInForm() {
  const keep = el("input", { type: "checkbox" });
  const keepLabel = el("label", { title: "The sign-in is then in this browser's storage, which other pages of this site can read" }, keep, " stay signed in on this browser");
  const secret = el("input", { type: "password", autocomplete: "off", placeholder: "github_pat_… or ghp_…", ariaLabel: "GitHub access token", id: "github-token" });
  const fine = `${config.web}/settings/personal-access-tokens/new?${new URLSearchParams({
    name: "raisin REPL", description: "Files edited in the raisin REPL", contents: "write", pull_requests: "write" })}`;
  const classic = `${config.web}/settings/tokens/new?${new URLSearchParams({ scopes: "public_repo", description: "raisin REPL" })}`;
  const byToken = el("form", { onsubmit: async (e) => {
    e.preventDefault();
    const value = secret.value.trim();
    if (!value) return;
    try {
      user = (await new Api(value).user()).login;
    } catch (e) {
      return fail(e.status === 401 ? new Error("GitHub doesn't know this token") : e);
    }
    setToken(value, keep.checked);
    api = new Api(value);
    signedIn();
  } },
    el("p", {}, "Make a token on GitHub, choosing the repositories it is for (",
      link(fine, "fine-grained"), "), or one for any public repository, which can also propose changes to other people's (",
      link(classic, "classic"), "), and paste it here:"),
    el("div", { className: "bar" }, secret, el("button", { textContent: "Sign in" })));
  if (!canSignIn()) return [el("p", { textContent: "Sign in to save the session in a repository as you go." }), byToken, keepLabel];
  const priv = el("input", { type: "checkbox" });
  return [
    el("p", { textContent: "Sign in to save the session in a repository as you go." }),
    el("div", { className: "bar" },
      button("Sign in with GitHub", "", () => signIn({ priv: priv.checked, keep: keep.checked }).catch(fail), { id: "github-signin" }),
      el("label", {}, priv, " private repositories too")),
    keepLabel,
    el("details", {}, el("summary", { textContent: "or use an access token" }), byToken),
  ];
}

function signedIn() {
  // (the file open is read again, with what the user may do)
  if (file) location.reload();
  else {
    show();
    drawDialog();
  }
}

function fileForm() {
  const repo = el("input", { value: file?.repo ?? "", placeholder: "owner/name, or a file's URL", required: true, id: "github-repo", autocomplete: "off" });
  const branch = el("input", { value: file?.ref ?? "", placeholder: "the default", id: "github-branch", autocomplete: "off" });
  const path = el("input", { placeholder: "dir/name.ray", required: true, id: "github-path", autocomplete: "off" });
  const repos = el("datalist", { id: "github-repos" }), paths = el("datalist", { id: "github-paths" });
  repo.setAttribute("list", repos.id);
  path.setAttribute("list", paths.id);
  const direct = el("input", { type: "radio", name: "mode", value: "direct", id: "github-direct" });
  const pr = el("input", { type: "radio", name: "mode", value: "pr", id: "github-pr", checked: true });
  const how = el("span", { className: "note" });
  const session = saver ? null : read("journal"); // (as repl.js saves it, its options too)
  const scratch = session?.journal?.history?.length ? joinFile(session.journal.history) : null;
  const take = el("input", { type: "checkbox", id: "github-take" });
  const go = el("button", { textContent: "Open or create", id: "github-go" });
  api.repos().then((list) => repos.append(...list.map((r) => el("option", { value: r.full_name })))).catch(() => {});

  // the repository typed: what the user may do there, and its files
  let looked = null, info = null, chosen = false;
  const look = async () => {
    const r = parseRepo(repo.value);
    if (!r) throw new Error("the repository is owner/name, or a URL on github.com");
    if (r.rest) {
      // (a branch's name may have slashes: the longest that there is)
      const names = await api.branches(r.repo, r.rest.split("/")[0]);
      const name = names.filter((n) => (r.rest + "/").startsWith(n + "/")).sort((a, b) => b.length - a.length)[0] ?? r.rest.split("/")[0];
      branch.value = name;
      path.value = r.rest.slice(name.length + 1);
    }
    repo.value = r.repo;
    const want = `${r.repo}:${branch.value}`;
    if (looked === want) return;
    const i = await api.repo(r.repo);
    const ref = branch.value.trim() || i.default_branch;
    const b = await api.branch(r.repo, ref);
    looked = want;
    info = { repo: i.full_name, ref, exists: b !== null, empty: i.size === 0 };
    const may = i.permissions?.push === true;
    direct.disabled = !may;
    if (!may) pr.checked = true;
    else if (!chosen) (b?.protected ? pr : direct).checked = true;
    how.textContent = may ? "" : "you can't write to this repository: the pull request comes from a fork of yours";
    api.files(r.repo, ref).then((list) => paths.replaceChildren(...list.filter((p) => p.endsWith(".ray")).slice(0, 2000).map((p) => el("option", { value: p })))).catch(() => {});
  };
  const looking = () => look().then(() => fail({ message: "" }), fail);
  repo.onchange = branch.onchange = looking;
  direct.onchange = pr.onchange = () => (chosen = true);
  if (repo.value) looking();

  const form = el("form", { onsubmit: async (e) => {
    e.preventDefault();
    go.disabled = true;
    try {
      await look();
      const f = { repo: info.repo, ref: info.ref, path: path.value.trim().replace(/^\/+/, "") };
      if (!goodPath(f.path)) throw new Error("the file is a path in the repository, like dir/name.ray");
      if (!info.exists && !info.empty) throw new Error(`${f.repo} has no branch ${f.ref}`);
      const mode = direct.checked ? "direct" : "pr";
      if (take.checked && scratch !== null) {
        if (read(prefixOf(f) + "file") || await api.read(f.repo, f.ref, f.path)) throw new Error(`${f.path} is there already: the session can only go in a new file`);
        store(prefixOf(f) + "file", { text: scratch, saved: null, sha: null, baseSha: null, mode, work: null, pull: null, crlf: false });
        store(prefixOf(f) + "journal", session);
      }
      store("github-choice", { id: idOf(f), mode });
      if (saver?.dirty) await saver.save();
      const url = urlOfFile(location.href, f);
      if (url === location.href) location.reload();
      else location.href = url;
    } catch (e) {
      go.disabled = false;
      fail(e);
    }
  } },
    el("label", { className: "field" }, "Repository", repo), repos,
    el("label", { className: "field" }, "Branch", branch),
    el("label", { className: "field" }, "File", path), paths,
    el("fieldset", {}, el("legend", { textContent: "Save" }),
      el("label", {}, direct, " directly on the branch"), el("label", {}, pr, " in a pull request"), how),
    ...(scratch === null ? [] : [el("label", {}, take, " a new file, starting with the session on the screen")]),
    el("div", { className: "bar" }, go, el("span", { className: "note", textContent: "a commit follows shortly after each change" })));
  return [
    el("div", { className: "bar" }, el("span", {}, "Signed in as ", el("b", { textContent: user })), button("Sign out", "", () => { signOut(); show(); drawDialog(); })),
    form,
  ];
}
