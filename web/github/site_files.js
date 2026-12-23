// site_files.js — the repository's files for the pages that show them
// (web/pages/). GitHub answers only 60 requests an hour to one who isn't
// signed in, and a test may read dozens of files; so web/build.mjs
// publishes them with the site, under files/, with files.json saying which
// there are and git's hash of each. A pull request's branch is asked for the
// same list: only a file that differs there is read from GitHub.
import { config } from "./config.js";

const same = (at, b) => at.repo === b.repo && at.branch === b.branch;
const MAIN = { repo: config.repo, branch: config.base };

export class SiteFiles {
  /** api(): the Api to ask (the user may sign out). */
  constructor(api) {
    this.api = api;
    this.site = null; // a promise of the site's: Map(path -> hash)
    this.trees = new Map(); // "repo:branch" -> a promise of the same of a branch
    this.url = new URL("files/", document.baseURI).href;
  }

  published() {
    return (this.site ??= fetch("files.json").then((r) => (r.ok ? r.json() : {})).catch(() => ({})).then((all) => new Map(Object.entries(all))));
  }
  /** Map(path -> hash) of the files at {repo, branch}; main's are those published. */
  tree(at) {
    if (same(at, MAIN)) return this.published();
    const key = `${at.repo}:${at.branch}`;
    if (!this.trees.has(key)) {
      const p = this.api().tree(at.repo, at.branch);
      this.trees.set(key, p);
      p.catch(() => this.trees.delete(key));
    }
    return this.trees.get(key);
  }

  /** {text, sha} of a file, or null. */
  async fetch(at, path) {
    const sha = (await this.tree(at)).get(path);
    if (sha !== undefined && (await this.published()).get(path) === sha) {
      const r = await fetch(this.url + path.split("/").map(encodeURIComponent).join("/"));
      if (r.ok) {
        try {
          return { text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await r.arrayBuffer()), sha };
        } catch {
          throw new Error("it is not a text file");
        }
      }
    }
    // (main may have files that the site was published before)
    return sha === undefined && !same(at, MAIN) ? null : this.api().read(at.repo, at.branch, path);
  }

  /** What repo_reader.js needs to read them so: {url, same: the paths published as they are there, all: every path}. */
  async forReader(at) {
    const [tree, site] = await Promise.all([this.tree(at), this.published()]);
    return { url: this.url, same: [...tree.keys()].filter((p) => site.get(p) === tree.get(p)), all: [...tree.keys()] };
  }

  /**
   * The files matching pattern that aren't as published, given edits (path ->
   * text): {changed: [path], key: a string that is the same for the same files}.
   */
  async changes(at, edits, pattern) {
    const [tree, site] = await Promise.all([this.tree(at), this.published()]);
    const now = new Map([...tree].filter(([p]) => pattern.test(p)));
    for (const [p, text] of Object.entries(edits)) if (pattern.test(p)) now.set(p, await gitHash(text, [...site.values()][0]?.length ?? 40));
    const changed = [...now.keys()].filter((p) => now.get(p) !== site.get(p));
    for (const p of site.keys()) if (pattern.test(p) && !now.has(p)) changed.push(p);
    return { changed: changed.sort(), key: await gitHash([...now].sort().join("\n"), 40) };
  }
}

/** Git's hash of a file, of 40 digits (SHA-1) or 64 (SHA-256: the repository's own choice). */
export async function gitHash(text, digits) {
  const data = new TextEncoder().encode(text);
  const head = new TextEncoder().encode(`blob ${data.length}\0`);
  const all = new Uint8Array(head.length + data.length);
  all.set(head);
  all.set(data, head.length);
  const hash = await crypto.subtle.digest(digits === 64 ? "SHA-256" : "SHA-1", all);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
