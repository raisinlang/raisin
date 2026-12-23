// api.js — the calls of GitHub's REST API that the page makes.
import { config } from "./config.js";

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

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

  // The JSON answer; missing: null for a 404 rather than an error.
  async call(method, path, body = undefined, { missing = false } = {}) {
    const text = body === undefined ? undefined : JSON.stringify(body);
    let res;
    try {
      res = await fetch(this.base + path, {
        method,
        cache: "no-store", // (GitHub's answers may be cached for a minute)
        // (a save goes on if the page is closed; browsers allow 64 KB)
        keepalive: text !== undefined && text.length < 60000,
        headers: {
          Accept: "application/vnd.github+json",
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
  repos() { return this.call("GET", "/user/repos?per_page=100&sort=pushed"); }
  branch(repo, name) { return this.call("GET", `/repos/${repo}/branches/${segments(name)}`, undefined, { missing: true }); }
  // The branches whose names start with prefix
  async branches(repo, prefix) {
    return (await this.call("GET", `/repos/${repo}/git/matching-refs/heads/${segments(prefix)}`)).map((r) => r.ref.slice("refs/heads/".length));
  }
  /** The paths of the files on a branch (as many as GitHub lists). */
  async files(repo, ref) {
    const t = await this.call("GET", `/repos/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`, undefined, { missing: true });
    return (t?.tree ?? []).filter((e) => e.type === "blob").map((e) => e.path);
  }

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
}
