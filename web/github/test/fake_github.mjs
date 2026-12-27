// fake_github.mjs — as much of GitHub's REST API as web/github/ uses, in
// memory, as an HTTP server. For the tests: what it does beyond that
// (rate limits, delays) only the real one knows.
import { createHash } from "node:crypto";
import { createServer } from "node:http";


export class FakeGitHub {
  /** format: the repositories' hash of a blob, "sha1" or "sha256" */
  constructor(format = "sha1") {
    this.blob = (data) => createHash(format).update(`blob ${data.length}\0`).update(data).digest("hex");
    this.users = new Map(); // token -> login
    this.repos = new Map(); // full name -> {default_branch, writers, branches: Map(name -> commit), parent}
    this.commits = new Map(); // sha -> {files: Map(path -> Buffer), message, parent}
    this.pulls = []; // {repo, number, state, merged, head: {repo, ref}, base, user, ...}
    this.comments = []; // review comments: {id, repo, pull, path, line, start_line, subject_type, body, user, in_reply_to_id, ...}
    this.requests = []; // "METHOD /path"
    this.down = false;
    this.lose = null; // the next write to a path with this is done, but not answered
    this.missing = new Set(); // commits that forks don't have
  }
  addRepo(name, writers, files = {}) {
    const sha = this.commit(null, new Map(Object.entries(files).map(([p, t]) => [p, Buffer.from(t)])), "start");
    this.repos.set(name, { default_branch: "main", writers: new Set(writers), branches: new Map([["main", sha]]), parent: null });
  }
  commit(parent, files, message) {
    const sha = createHash("sha1").update(`${this.commits.size} ${message}`).digest("hex");
    this.commits.set(sha, { files, message, parent });
    return sha;
  }
  // (a branch, or a commit: GitHub takes either)
  files(repo, branch) { return this.commits.get(this.repos.get(repo).branches.get(branch) ?? branch).files; }
  has(repo, ref) { return this.repos.get(repo).branches.has(ref) || this.commits.has(ref); }
  text(repo, branch, path) { return this.files(repo, branch).get(path)?.toString() ?? null; }
  put(repo, branch, path, data, message) {
    const r = this.repos.get(repo);
    const parent = r.branches.get(branch);
    r.branches.set(branch, this.commit(parent, new Map(this.commits.get(parent).files).set(path, Buffer.from(data)), message));
  }
  log(repo, branch) {
    const out = [];
    for (let c = this.commits.get(this.repos.get(repo).branches.get(branch)); c; c = this.commits.get(c.parent)) out.push(c.message);
    return out;
  }

  // {status, body, type}
  answer(method, url, token, body, accept) {
    const path = decodeURIComponent(url.pathname);
    const no = (status, message) => ({ status, body: { message } });
    if (token !== null && !this.users.has(token)) return no(401, "Bad credentials");
    const me = token === null ? null : this.users.get(token);
    const repoOf = (name) => {
      const r = this.repos.get(name);
      return { full_name: name, default_branch: r.default_branch, size: 1, permissions: { push: r.writers.has(me) } };
    };
    if (path === "/user") return me ? { status: 200, body: { login: me } } : no(401, "Requires authentication");
    const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path);
    const repo = m && this.repos.get(m[1]);
    if (!repo) return no(404, "Not Found");
    const rest = m[2] ?? "";
    if (method !== "GET" && !me) return no(401, "Requires authentication");
    const may = repo.writers.has(me);
    let x;
    if (rest === "") return { status: 200, body: repoOf(m[1]) };
    if ((x = /^\/git\/ref\/heads\/(.+)$/.exec(rest))) return repo.branches.has(x[1]) ? { status: 200, body: { object: { sha: repo.branches.get(x[1]) } } } : no(404, "Not Found");
    if ((x = /^\/git\/trees\/(.+)$/.exec(rest))) {
      if (!this.has(m[1], x[1])) return no(404, "Not Found");
      return { status: 200, body: { truncated: false, tree: [...this.files(m[1], x[1])].map(([path, data]) => ({ path, type: "blob", sha: this.blob(data) })) } };
    }
    if (rest === "/git/refs" && method === "POST") {
      if (!may) return no(404, "Not Found");
      const name = body.ref.slice("refs/heads/".length);
      if (repo.branches.has(name)) return no(422, "Reference already exists");
      if (!this.commits.has(body.sha) || (repo.parent && this.missing.has(body.sha))) return no(422, "Object does not exist");
      repo.branches.set(name, body.sha);
      return { status: 201, body: {} };
    }
    if (rest === "/forks" && method === "POST") {
      const name = `${me}/${m[1].split("/")[1]}`;
      if (!this.repos.has(name)) this.repos.set(name, { ...repo, writers: new Set([me]), branches: new Map(repo.branches), parent: m[1] });
      return { status: 202, body: repoOf(name) };
    }
    if ((x = /^\/contents\/(.+)$/.exec(rest))) {
      const branch = method === "GET" ? url.searchParams.get("ref") : body.branch;
      if (method === "GET" ? !this.has(m[1], branch) : !repo.branches.has(branch)) return no(404, `No commit found for the ref ${branch}`);
      const data = this.files(m[1], branch).get(x[1]);
      if (method === "GET") {
        if (!data) return no(404, "Not Found");
        if (accept.includes("raw")) return { status: 200, body: data, type: "application/vnd.github.raw+json" };
        return { status: 200, body: { type: "file", encoding: "base64", sha: this.blob(data), content: data.toString("base64").replace(/.{60}/g, "$&\n") } };
      }
      if (!may) return no(404, "Not Found");
      if (data && !body.sha) return no(422, `Invalid request.\n\n"sha" wasn't supplied.`);
      if (data && this.blob(data) !== body.sha) return no(409, `${x[1]} does not match ${body.sha}`);
      const now = Buffer.from(body.content, "base64");
      this.put(m[1], branch, x[1], now, body.message);
      return { status: data ? 200 : 201, body: { content: { sha: this.blob(now) } } };
    }
    const pullOf = (p) => ({ number: p.number, state: p.state, merged: p.merged, html_url: `https://github.com/${p.repo}/pull/${p.number}`, user: { login: p.user },
      head: { ref: p.head.ref, sha: this.repos.get(p.head.repo)?.branches.get(p.head.ref) ?? null, repo: this.repos.has(p.head.repo) ? { full_name: p.head.repo } : null }, base: { ref: p.base } });
    if (rest === "/pulls" && method === "GET") {
      return { status: 200, body: this.pulls.filter((p) => p.repo === m[1] && p.state === "open" && p.base === url.searchParams.get("base")).map(pullOf) };
    }
    if (rest === "/pulls" && method === "POST") {
      const [owner, ref] = body.head.includes(":") ? body.head.split(":") : [null, body.head];
      if (this.pulls.some((p) => p.repo === m[1] && p.state === "open" && p.head.ref === ref)) return no(422, "Validation Failed: A pull request already exists");
      const p = { repo: m[1], number: this.pulls.length + 1, state: "open", merged: false, user: me, base: body.base, title: body.title, draft: body.draft === true,
        head: { repo: owner ? `${owner}/${m[1].split("/")[1]}` : m[1], ref } };
      this.pulls.push(p);
      return { status: 201, body: pullOf(p) };
    }
    if ((x = /^\/pulls\/(\d+)$/.exec(rest))) return { status: 200, body: pullOf(this.pulls.find((p) => p.repo === m[1] && p.number === Number(x[1]))) };
    // review comments, and the diff that they are on
    const page = (all) => {
      const n = Number(url.searchParams.get("per_page") ?? 30), at = Number(url.searchParams.get("page") ?? 1);
      return { status: 200, body: all.slice((at - 1) * n, at * n) };
    };
    const pull = (x = /^\/pulls\/(\d+)\//.exec(rest)) && this.pulls.find((p) => p.repo === m[1] && p.number === Number(x[1]));
    if (pull && rest.endsWith("/files") && method === "GET") return page(this.diff(pull));
    const commentOf = (c) => ({ ...c, html_url: `https://github.com/${m[1]}/pull/${c.pull}#discussion_r${c.id}`, user: { login: c.user }, body_html: `<p>${c.body.replace(/[<&]/g, (ch) => (ch === "<" ? "&lt;" : "&amp;"))}</p>` });
    if (pull && rest.endsWith("/comments") && method === "GET") return page(this.comments.filter((c) => c.repo === m[1] && c.pull === pull.number).map(commentOf));
    const add = (c) => {
      const now = new Date(Date.UTC(2026, 0, 1, 0, 0, this.comments.length)).toISOString();
      const made = { id: 1000 + this.comments.length, repo: m[1], pull: pull.number, user: me, created_at: now, updated_at: now, ...c };
      this.comments.push(made);
      return { status: 201, body: commentOf(made) };
    };
    if (pull && rest.endsWith("/comments") && method === "POST") {
      const f = this.diff(pull).find((f) => f.filename === body.path);
      if (!f) return no(422, "Validation Failed: path could not be resolved");
      if (body.commit_id !== this.repos.get(pull.head.repo).branches.get(pull.head.ref)) return no(422, "Validation Failed: commit_id is not part of the pull request");
      if (body.subject_type === "file") return add({ path: body.path, subject_type: "file", line: null, body: body.body });
      const h = [...f.patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+),(\d+) @@/gm)].map((h) => [Number(h[1]), Number(h[1]) + Number(h[2]) - 1]);
      const from = body.start_line ?? body.line;
      if (body.side !== "RIGHT" || !h.some(([a, z]) => a <= from && body.line <= z)) return no(422, "Validation Failed: pull_request_review_thread.line must be part of the diff");
      return add({ path: body.path, subject_type: "line", line: body.line, start_line: body.start_line ?? null, original_line: body.line, original_start_line: body.start_line ?? null, side: "RIGHT", commit_id: body.commit_id, body: body.body });
    }
    if (pull && (x = /\/comments\/(\d+)\/replies$/.exec(rest)) && method === "POST") {
      const to = this.comments.find((c) => c.id === Number(x[1]) && c.pull === pull.number);
      if (!to || to.in_reply_to_id) return no(404, "Not Found");
      const { id, created_at, updated_at, body: _, user, ...where } = to;
      return add({ ...where, in_reply_to_id: to.id, body: body.body });
    }
    if ((x = /^\/pulls\/comments\/(\d+)$/.exec(rest)) && (method === "PATCH" || method === "DELETE")) {
      const c = this.comments.find((c) => c.repo === m[1] && c.id === Number(x[1]));
      if (!c) return no(404, "Not Found");
      if (c.user !== me) return no(403, "Must have admin rights to Repository.");
      if (method === "DELETE") {
        this.comments.splice(this.comments.indexOf(c), 1);
        return { status: 204, body: null };
      }
      Object.assign(c, { body: body.body, updated_at: new Date(Date.UTC(2026, 0, 2)).toISOString() });
      return { status: 200, body: commentOf(c) };
    }
    return no(404, `(fake) ${method} ${path}`);
  }

  /**
   * A pull request's files as GitHub lists them, with a patch each: one hunk
   * (GitHub's may be several), from the first line changed to the last, and
   * three more around.
   */
  diff(p) {
    const base = this.files(p.repo, p.base), head = this.files(p.head.repo, p.head.ref);
    const out = [];
    for (const path of new Set([...base.keys(), ...head.keys()])) {
      const a = base.get(path)?.toString(), b = head.get(path)?.toString();
      if (a === b) continue;
      const lines = (t) => (t === undefined || t === "" ? [] : t.replace(/\n$/, "").split("\n"));
      const x = lines(a), y = lines(b);
      let s = 0;
      while (s < x.length && s < y.length && x[s] === y[s]) s++;
      let e = 0;
      while (e < x.length - s && e < y.length - s && x[x.length - 1 - e] === y[y.length - 1 - e]) e++;
      const from = Math.max(0, s - 3), toX = Math.min(x.length, x.length - e + 3), toY = Math.min(y.length, y.length - e + 3);
      const at = (n, k) => (k === 0 ? n : n + 1);
      const patch = [`@@ -${at(from, toX - from)},${toX - from} +${at(from, toY - from)},${toY - from} @@`,
        ...x.slice(from, s).map((l) => ` ${l}`), ...x.slice(s, x.length - e).map((l) => `-${l}`), ...y.slice(s, y.length - e).map((l) => `+${l}`), ...y.slice(y.length - e, toY).map((l) => ` ${l}`)].join("\n");
      out.push({ filename: path, status: a === undefined ? "added" : b === undefined ? "removed" : "modified", sha: b === undefined ? null : this.blob(Buffer.from(b)), patch });
    }
    return out.sort((f, g) => (f.filename < g.filename ? -1 : 1));
  }

  /** Close (or merge, squashed) a pull request, as someone on GitHub would. */
  close(number, merge = false) {
    const p = this.pulls.find((p) => p.number === number);
    Object.assign(p, { state: "closed", merged: merge });
    if (merge) for (const [path, data] of this.files(p.head.repo, p.head.ref)) {
      if (this.text(p.repo, p.base, path) !== data.toString()) this.put(p.repo, p.base, path, data, `merge #${number}`);
    }
  }

  /** Listen: a promise of the server's URL. */
  listen() {
    this.server = createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c)).on("end", () => {
        const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, content-type, x-github-api-version, accept", "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE" };
        if (req.method === "OPTIONS") return res.writeHead(204, cors).end();
        this.requests.push(`${req.method} ${req.url}`);
        if (this.down) return res.writeHead(503, cors).end("{}");
        const url = new URL(req.url, "http://localhost");
        const text = Buffer.concat(chunks).toString();
        const a = this.answer(req.method, url, /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? null, text ? JSON.parse(text) : null, req.headers.accept ?? "");
        if (this.lose && req.method !== "GET" && url.pathname.includes(this.lose)) {
          this.lose = null;
          return res.destroy();
        }
        res.writeHead(a.status, { ...cors, "Content-Type": a.type ?? "application/json" }).end(Buffer.isBuffer(a.body) ? a.body : JSON.stringify(a.body));
      });
    });
    return new Promise((resolve) => this.server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${this.server.address().port}`)));
  }
  stop() { this.server.closeAllConnections(); this.server.close(); }
}
