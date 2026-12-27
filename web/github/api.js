// api.js — the calls of GitHub's REST API that the page makes.
import { config } from "./config.js";

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// (a comment's body both as Markdown and as GitHub renders it, body_html)
const FULL = "application/vnd.github.full+json";
const segments = (path) => path.split("/").map(encodeURIComponent).join("/");

export function encodeText(text) {
  const bytes = new TextEncoder().encode(text);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
function decodeText(base64) {
  const bytes = Uint8Array.from(atob(base64.replace(/\s/g, "")), (c) => c.charCodeAt(0));
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

export class Api {
  constructor(token = null, base = config.api) {
    this.token = token;
    this.base = base;
  }

  // The JSON answer; missing: null for a 404 rather than an error; accept:
  // the media type, for what else GitHub is to put in it.
  async call(method, path, body = undefined, { missing = false, accept = "application/vnd.github+json" } = {}) {
    const text = body === undefined ? undefined : JSON.stringify(body);
    let res;
    try {
      res = await fetch(this.base + path, {
        method,
        cache: "no-store", // (GitHub's answers may be cached for a minute)
        // (a save goes on if the page is closed; browsers allow 64 KB)
        keepalive: text !== undefined && text.length < 60000,
        headers: {
          Accept: accept,
          "X-GitHub-Api-Version": "2022-11-28",
          ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
          ...(text === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: text,
      });
    } catch {
      throw new ApiError(0, "GitHub can't be reached");
    }
    const data = res.status === 204 ? null : await res.json().catch(() => null);
    if (res.ok) return data;
    if (res.status === 404 && missing) return null;
    const details = (data?.errors ?? []).map((e) => (typeof e === "string" ? e : e.message ?? "")).filter(Boolean).join("; ");
    let message = `${data?.message ?? `HTTP ${res.status}`}${details ? `: ${details}` : ""}`;
    if (res.status === 401) message = "GitHub no longer accepts the sign-in: sign in again";
    else if (/rate limit/i.test(message)) message = `GitHub's rate limit is used up${this.token ? "" : " (it is much higher when signed in)"}`;
    throw new ApiError(res.status, message);
  }

  user() { return this.call("GET", "/user"); }
  repo(repo) { return this.call("GET", `/repos/${repo}`); }
  /** {text, sha} of a file on a branch, or null if there is none. */
  async read(repo, ref, path) {
    const f = await this.call("GET", `/repos/${repo}/contents/${segments(path)}?ref=${encodeURIComponent(ref)}`, undefined, { missing: true });
    if (f === null) return null;
    if (Array.isArray(f) || f.type !== "file") throw new ApiError(0, `${path} is not a file`);
    if (f.encoding !== "base64") throw new ApiError(0, `${path} is too large to edit here (over 1 MB)`);
    try {
      return { text: decodeText(f.content), sha: f.sha };
    } catch {
      throw new ApiError(0, `${path} is not a text file (UTF-8)`);
    }
  }
  /** All of the files on a branch: Map(path -> its blob's sha). */
  async tree(repo, branch) {
    const t = await this.call("GET", `/repos/${repo}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
    return new Map(t.tree.filter((f) => f.type === "blob").map((f) => [f.path, f.sha]));
  }
  /** ... their paths. */
  async paths(repo, branch) { return [...(await this.tree(repo, branch)).keys()]; }
  /** Commit a file's text to a branch; sha: the blob it replaces, or null. Its new blob's sha. */
  async write(repo, branch, path, text, sha, message) {
    const r = await this.call("PUT", `/repos/${repo}/contents/${segments(path)}`,
      { message, branch, content: encodeText(text), ...(sha ? { sha } : {}) });
    return r.content.sha;
  }

  async head(repo, branch) {
    return (await this.call("GET", `/repos/${repo}/git/ref/heads/${segments(branch)}`, undefined, { missing: true }))?.object.sha ?? null;
  }
  createBranch(repo, name, sha) { return this.call("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${name}`, sha }); }
  /** The user's fork of repo (made if there is none): "owner/name". */
  async fork(repo, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
    const f = await this.call("POST", `/repos/${repo}/forks`, { default_branch_only: false });
    // (made in the background: there once its branches are)
    for (let i = 0; i < 20; i++) {
      if ((await this.head(f.full_name, f.default_branch).catch(() => null)) !== null) return f;
      await wait(1000 + 500 * i);
    }
    throw new ApiError(0, `the fork ${f.full_name} isn't ready yet: try again in a minute`);
  }

  /** All of a list that GitHub answers in pages of 100. */
  async all(path, options) {
    const out = [];
    for (let page = 1; ; page++) {
      const items = await this.call("GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`, undefined, options);
      out.push(...items);
      if (items.length < 100) return out;
    }
  }

  pull(repo, number) { return this.call("GET", `/repos/${repo}/pulls/${number}`); }
  openPulls(repo, base) { return this.call("GET", `/repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=100&base=${encodeURIComponent(base)}`); }
  async createPull(repo, pull) {
    try {
      return await this.call("POST", `/repos/${repo}/pulls`, { ...pull, draft: true });
    } catch (e) {
      // (some private repositories have no drafts)
      if (e.status !== 422 || !/draft/i.test(e.message)) throw e;
      return this.call("POST", `/repos/${repo}/pulls`, pull);
    }
  }

  // A pull request's review comments (README.md, "Comments"): its files,
  // each with its diff (patch); its comments, each also as GitHub's HTML.
  pullFiles(repo, number) { return this.all(`/repos/${repo}/pulls/${number}/files`); }
  reviewComments(repo, number) { return this.all(`/repos/${repo}/pulls/${number}/comments?sort=created&direction=asc`, { accept: FULL }); }
  /** comment: {body, commit_id, path, and line, side, start_line?, start_side? or subject_type: "file"}. */
  addComment(repo, number, comment) { return this.call("POST", `/repos/${repo}/pulls/${number}/comments`, comment, { accept: FULL }); }
  reply(repo, number, to, body) { return this.call("POST", `/repos/${repo}/pulls/${number}/comments/${to}/replies`, { body }, { accept: FULL }); }
  editComment(repo, id, body) { return this.call("PATCH", `/repos/${repo}/pulls/comments/${id}`, { body }, { accept: FULL }); }
  deleteComment(repo, id) { return this.call("DELETE", `/repos/${repo}/pulls/comments/${id}`); }
}
