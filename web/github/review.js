// review.js — a file's review comments in a pull request, as GitHub keeps
// them: where each thread is in the file, and which lines can have a new
// one. No page here: web/pages/comments.js shows them, test/review_test.mjs
// runs this against fake_github.mjs.
//
// GitHub puts a comment on lines of the pull request's diff (line, and
// start_line for several), as the file is at the pull request's head; it
// takes a new one only on lines that the diff shows (hunks: those changed
// and a few around them), or on the file as a whole (subject_type "file").
// One whose lines are gone in a later commit has line null ("outdated").
// Elsewhere, a page may first commit a change there that shows nothing (a
// space at a line's end: touched() below), if the user can write to the
// pull request's branch.

/**
 * The ranges of lines (of the file as changed, from 1) that a file's diff
 * (GitHub's patch) shows: [{from, to}], in order.
 */
export function hunks(patch) {
  const out = [];
  for (const m of (patch ?? "").matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const from = Number(m[1]), count = m[2] === undefined ? 1 : Number(m[2]);
    if (count > 0) out.push({ from, to: from + count - 1 });
  }
  return out;
}

/**
 * Lines [from, to] as a range that can have a comment: the part of them in
 * one hunk (the last that has any), or null.
 */
export function clip(from, to, ranges) {
  for (let i = ranges.length - 1; i >= 0; i--) {
    const h = ranges[i];
    if (h.from <= to && from <= h.to) return { from: Math.max(from, h.from), to: Math.min(to, h.to) };
  }
  return null;
}

/**
 * A file's comments as threads, the oldest first: [{id (the first
 * comment's, which replies go to), comments, line, from (its first line),
 * file (on the file as a whole), outdated}].
 */
export function threadsOf(comments, path) {
  const byId = new Map();
  for (const c of comments.filter((c) => c.path === path).sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id - b.id))) {
    const key = c.in_reply_to_id ?? c.id;
    if (!byId.has(key)) byId.set(key, []);
    byId.get(key).push(c);
  }
  return [...byId].map(([id, cs]) => {
    // (its first comment, which has the place; or, that one deleted, the next)
    const first = cs.find((c) => c.id === id) ?? cs[0];
    const file = first.subject_type === "file";
    return { id, comments: cs, file, line: file ? null : first.line ?? null, from: file ? null : first.start_line ?? first.line ?? null, outdated: !file && first.line == null };
  });
}

/**
 * Lines of one text and another, the same but for a part in the middle
 * (what was changed here): old -> now and back, from 1. A line of the part
 * changed is, now, the last of what is there instead; and back, null.
 */
export function lineMap(old, now) {
  const a = old.split("\n"), b = now.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const shift = b.length - a.length;
  return {
    same: old === now,
    toNow: (l) => (l <= head ? l : l > a.length - tail ? l + shift : Math.max(1, b.length - tail)),
    toOld: (l) => (l <= head ? l : l > b.length - tail ? l - shift : null),
  };
}

/**
 * The file's text with a change at line (from 1) that doesn't show in
 * Markdown, nor in a program: a space at the end, or one taken away if it
 * is there alone (two or more are a line break: one more there).
 */
export function touched(text, line) {
  const lines = text.split("\n");
  const l = lines[line - 1], cr = l.endsWith("\r") ? "\r" : "", bare = cr ? l.slice(0, -1) : l;
  lines[line - 1] = (/[^ ] $/.test(bare) ? bare.slice(0, -1) : `${bare} `) + cr;
  return lines.join("\n");
}

/**
 * A file's review in a pull request, from GitHub. api(): the Api to ask
 * (api.js; the user may sign out); repo: the pull request's repository;
 * pull: GitHub's ({number, head: {sha}, ...}); text(): a promise of the
 * file's text at the head.
 */
export class Review {
  constructor({ api, repo, pull, path, text }) {
    Object.assign(this, { api, repo, pull, path });
    this.headText = text;
    this.file = null; // the file in the pull request's diff, or null: not changed there
    this.ranges = []; // hunks(), of lines that can have a comment
    this.threads = [];
  }

  /** Read the file's diff and comments, and its text at the head. */
  async load() {
    const [files, comments, text] = await Promise.all([this.api().pullFiles(this.repo, this.pull.number), this.api().reviewComments(this.repo, this.pull.number), this.headText()]);
    this.file = files.find((f) => f.filename === this.path) ?? null;
    this.ranges = hunks(this.file?.patch);
    this.text = text ?? "";
    this.threads = threadsOf(comments, this.path);
    return this;
  }
  get changed() { return this.file !== null; }

  /** A new thread: on lines {from, to} (of the head's text), or on the file (lines null). */
  add(body, lines) {
    const at = { body, commit_id: this.pull.head.sha, path: this.path };
    if (!lines) return this.api().addComment(this.repo, this.pull.number, { ...at, subject_type: "file" });
    return this.api().addComment(this.repo, this.pull.number, { ...at, line: lines.to, side: "RIGHT", ...(lines.from < lines.to ? { start_line: lines.from, start_side: "RIGHT" } : {}) });
  }
  /**
   * ... on lines that the diff doesn't show: change() first commits a change
   * near them (README.md, "Comments"), a promise of whether it did; then the
   * thread is on the lines of the head with it, when GitHub has it.
   */
  async addChanged(body, lines, change, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
    if (!(await change())) throw new Error("the change that lets GitHub take the comment wasn't saved");
    const { repo, ref } = { repo: this.pull.head.repo.full_name, ref: this.pull.head.ref };
    const head = await this.api().head(repo, ref);
    // (GitHub takes a moment to see the commit in the pull request)
    for (let i = 0; ; i++) {
      const p = await this.api().pull(this.repo, this.pull.number);
      if (p.head.sha === head) {
        this.pull = p;
        const f = (await this.api().pullFiles(this.repo, p.number)).find((f) => f.filename === this.path);
        const at = clip(lines.from, lines.to, hunks(f?.patch));
        if (at) {
          try {
            return await this.add(body, at);
          } catch (e) {
            if (e.status !== 422 || i >= 5) throw e;
          }
        }
      }
      if (i >= 5) throw new Error("GitHub doesn't show the change in the pull request yet: try again in a minute");
      await wait(1000 * (i + 1));
    }
  }
  reply(thread, body) { return this.api().reply(this.repo, this.pull.number, thread.id, body); }
  edit(comment, body) { return this.api().editComment(this.repo, comment.id, body); }
  remove(comment) { return this.api().deleteComment(this.repo, comment.id); }
}
