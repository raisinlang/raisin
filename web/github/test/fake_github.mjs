// fake_github.mjs — as much of GitHub's REST API as web/github/ uses, in
// memory, as an HTTP server. For the tests: what it does beyond that
// (rules, rate limits, delays) only the real one knows.
import { createHash } from "node:crypto";
import { createServer } from "node:http";

const sha1 = (type, data) => createHash("sha1").update(`${type} ${data.length}\0`).update(data).digest("hex");

export class FakeGitHub {
  constructor() {
    this.users = new Map(); // token -> login
    this.repos = new Map(); // full name -> {default_branch, writers, branches: Map(name -> commit), protected: Set, parent}
    this.commits = new Map(); // sha -> {files: Map(path -> Buffer), message, parent}
    this.pulls = []; // {repo, number, state, merged, head: {repo, ref}, base, user, ...}
    this.requests = []; // "METHOD /path"
    this.down = false;
  }
  addRepo(name, writers, files = {}) {
    const sha = this.commit(null, new Map(Object.entries(files).map(([p, t]) => [p, Buffer.from(t)])), "start");
    this.repos.set(name, { default_branch: "main", writers: new Set(writers), branches: new Map([["main", sha]]), protected: new Set(), parent: null });
  }
  commit(parent, files, message) {
    const sha = createHash("sha1").update(`${this.commits.size} ${message}`).digest("hex");
    this.commits.set(sha, { files, message, parent });
    return sha;
  }
  files(repo, branch) { return this.commits.get(this.repos.get(repo).branches.get(branch)).files; }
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
    if (path === "/user/repos") return { status: 200, body: [...this.repos.keys()].filter((n) => this.repos.get(n).writers.has(me)).map(repoOf) };
    const m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(path);
    const repo = m && this.repos.get(m[1]);
    if (!repo) return no(404, "Not Found");
    const rest = m[2] ?? "";
    if (method !== "GET" && !me) return no(401, "Requires authentication");
    const may = repo.writers.has(me);
    let x;
    if (rest === "") return { status: 200, body: repoOf(m[1]) };
    if ((x = /^\/branches\/(.+)$/.exec(rest))) return repo.branches.has(x[1]) ? { status: 200, body: { name: x[1], protected: repo.protected.has(x[1]) } } : no(404, "Branch not found");
    if ((x = /^\/git\/matching-refs\/heads\/(.*)$/.exec(rest))) return { status: 200, body: [...repo.branches.keys()].filter((b) => b.startsWith(x[1])).map((b) => ({ ref: `refs/heads/${b}` })) };
    if ((x = /^\/git\/ref\/heads\/(.+)$/.exec(rest))) return repo.branches.has(x[1]) ? { status: 200, body: { object: { sha: repo.branches.get(x[1]) } } } : no(404, "Not Found");
    if ((x = /^\/git\/trees\/(.+)$/.exec(rest))) return { status: 200, body: { tree: [...this.files(m[1], x[1]).keys()].map((p) => ({ path: p, type: "blob" })) } };
    if (rest === "/git/refs" && method === "POST") {
      if (!may) return no(404, "Not Found");
      const name = body.ref.slice("refs/heads/".length);
      if (repo.branches.has(name)) return no(422, "Reference already exists");
      if (!this.commits.has(body.sha)) return no(422, "Object does not exist");
      repo.branches.set(name, body.sha);
      return { status: 201, body: {} };
    }
    if (rest === "/forks" && method === "POST") {
      const name = `${me}/${m[1].split("/")[1]}`;
      if (!this.repos.has(name)) this.repos.set(name, { ...repo, writers: new Set([me]), branches: new Map(repo.branches), protected: new Set(), parent: m[1] });
      return { status: 202, body: repoOf(name) };
    }
    if ((x = /^\/contents\/(.+)$/.exec(rest))) {
      const branch = method === "GET" ? url.searchParams.get("ref") : body.branch;
      if (!repo.branches.has(branch)) return no(404, `No commit found for the ref ${branch}`);
      const data = this.files(m[1], branch).get(x[1]);
      if (method === "GET") {
        if (!data) return no(404, "Not Found");
        if (accept.includes("raw")) return { status: 200, body: data, type: "application/vnd.github.raw+json" };
        return { status: 200, body: { type: "file", encoding: "base64", sha: sha1("blob", data), content: data.toString("base64").replace(/.{60}/g, "$&\n") } };
      }
      if (!may) return no(404, "Not Found");
      if (repo.protected.has(branch)) return no(409, "Repository rule violations found: Changes must be made through a pull request.");
      if (data && !body.sha) return no(422, `Invalid request.\n\n"sha" wasn't supplied.`);
      if (data && sha1("blob", data) !== body.sha) return no(409, `${x[1]} does not match ${body.sha}`);
      const now = Buffer.from(body.content, "base64");
      this.put(m[1], branch, x[1], now, body.message);
      return { status: data ? 200 : 201, body: { content: { sha: sha1("blob", now) } } };
    }
    const pullOf = (p) => ({ number: p.number, state: p.state, merged: p.merged, html_url: `https://github.com/${p.repo}/pull/${p.number}`, user: { login: p.user },
      head: { ref: p.head.ref, repo: { full_name: p.head.repo } }, base: { ref: p.base } });
    if (rest === "/pulls" && method === "GET") {
      return { status: 200, body: this.pulls.filter((p) => p.repo === m[1] && p.state === "open" && p.base === url.searchParams.get("base")).map(pullOf) };
    }
    if (rest === "/pulls" && method === "POST") {
      const [owner, ref] = body.head.includes(":") ? body.head.split(":") : [null, body.head];
      const p = { repo: m[1], number: this.pulls.length + 1, state: "open", merged: false, user: me, base: body.base, title: body.title, draft: body.draft === true,
        head: { repo: owner ? `${owner}/${m[1].split("/")[1]}` : m[1], ref } };
      this.pulls.push(p);
      return { status: 201, body: pullOf(p) };
    }
    if ((x = /^\/pulls\/(\d+)$/.exec(rest))) return { status: 200, body: pullOf(this.pulls.find((p) => p.repo === m[1] && p.number === Number(x[1]))) };
    return no(404, `(fake) ${method} ${path}`);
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
        const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, content-type, x-github-api-version, accept", "Access-Control-Allow-Methods": "GET, POST, PUT" };
        if (req.method === "OPTIONS") return res.writeHead(204, cors).end();
        this.requests.push(`${req.method} ${req.url}`);
        if (this.down) return res.writeHead(503, cors).end("{}");
        const url = new URL(req.url, "http://localhost");
        const text = Buffer.concat(chunks).toString();
        const a = this.answer(req.method, url, /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1] ?? null, text ? JSON.parse(text) : null, req.headers.accept ?? "");
        res.writeHead(a.status, { ...cors, "Content-Type": a.type ?? "application/json" }).end(Buffer.isBuffer(a.body) ? a.body : JSON.stringify(a.body));
      });
    });
    return new Promise((resolve) => this.server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${this.server.address().port}`)));
  }
  stop() { this.server.closeAllConnections(); this.server.close(); }
}
