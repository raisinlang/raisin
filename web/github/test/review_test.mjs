// A file's review comments in a pull request (web/github/review.js, api.js)
// against fake_github.mjs.
//   node web/github/test/review_test.mjs
import assert from "node:assert/strict";
import { Api } from "../api.js";
import { config } from "../config.js";
import { clip, hunks, lineMap, Review, threadsOf, touched } from "../review.js";
import { FakeGitHub } from "./fake_github.mjs";

// ---- the lines that a diff shows
assert.deepEqual(hunks("@@ -0,0 +1,3 @@\n+a\n+b\n+c"), [{ from: 1, to: 3 }]);
assert.deepEqual(hunks("@@ -4,7 +4,8 @@ ## Heading\n x\n@@ -30 +31 @@\n-y\n+z\n@@ -40,2 +41,0 @@\n-gone"), [{ from: 4, to: 11 }, { from: 31, to: 31 }]);
assert.deepEqual(hunks(undefined), []); // (GitHub has none for a large diff)
const ranges = [{ from: 4, to: 11 }, { from: 31, to: 40 }];
assert.deepEqual(clip(2, 6, ranges), { from: 4, to: 6 });
assert.deepEqual(clip(9, 35, ranges), { from: 31, to: 35 }); // (in one: the last)
assert.equal(clip(12, 30, ranges), null);

// ---- threads
const c = (id, more) => ({ id, path: "a.md", created_at: `2026-01-01T00:00:0${id % 10}Z`, line: 3, ...more });
const ts = threadsOf([c(5, { in_reply_to_id: 1 }), c(1, { start_line: 2 }), c(2, { path: "b.md" }), c(3, { line: null, original_line: 9 }), c(4, { subject_type: "file", line: null })], "a.md");
assert.deepEqual(ts.map((t) => [t.id, t.comments.map((c) => c.id), t.from, t.line, t.file, t.outdated]),
  [[1, [1, 5], 2, 3, false, false], [3, [3], null, null, false, true], [4, [4], null, null, true, false]]);
// (the first comment deleted: the thread is the replies')
assert.deepEqual(threadsOf([c(6, { in_reply_to_id: 1 }), c(7, { in_reply_to_id: 1 })], "a.md").map((t) => [t.id, t.line]), [[1, 3]]);

// ---- lines of the file here and as in the pull request
{
  const m = lineMap("a\nb\nc\nd\ne", "a\nB\nB2\nc\nd\ne");
  assert.deepEqual([1, 2, 3, 4, 5].map(m.toNow), [1, 3, 4, 5, 6]);
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(m.toOld), [1, null, null, 3, 4, 5]);
  assert.equal(m.same, false);
  const same = lineMap("a\nb", "a\nb");
  assert.deepEqual([same.same, same.toNow(2), same.toOld(2)], [true, 2, 2]);
  assert.deepEqual([1, 2, 3].map(lineMap("a\nb\nc", "a\nc").toNow), [1, 1, 2]);
}

// ---- a change that lets GitHub take a comment: one that shows nothing
assert.equal(touched("a\nb\nc", 2), "a\nb \nc");
assert.equal(touched("a\nb \nc", 2), "a\nb\nc"); // (one space: taken away)
assert.equal(touched("a\nhard break  \nc", 2), "a\nhard break   \nc"); // (still a line break)
assert.equal(touched("a\r\nb\r\n", 2), "a\r\nb \r\n");

// ---- against GitHub
const hub = new FakeGitHub();
const { repo } = config;
hub.users.set("T-ann", "ann").set("T-bob", "bob");
const doc = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
hub.addRepo(repo, ["ann"], { "old.md": doc(30), "same.md": "x\n" });
const base = await hub.listen();
const ann = new Api("T-ann", base), bob = new Api("T-bob", base), nobody = new Api(null, base);

// a pull request that adds a file and changes one
const tip = hub.repos.get(repo).branches.get("main");
await ann.createBranch(repo, "claude/doc", tip);
hub.put(repo, "claude/doc", "new.md", doc(5), "add new.md");
hub.put(repo, "claude/doc", "old.md", doc(30).replace("line 20\n", "line twenty\n"), "change old.md");
const { number } = await ann.createPull(repo, { title: "Docs", head: "claude/doc", base: "main", body: "" });
const pull = await nobody.pull(repo, number);
assert.equal(pull.head.sha, hub.repos.get(repo).branches.get("claude/doc"));

const open = (api, path) => new Review({ api: () => api, repo, pull, path, text: async () => hub.text(repo, "claude/doc", path) }).load();
{
  const r = await open(nobody, "new.md");
  assert.equal(r.changed, true);
  assert.deepEqual(r.ranges, [{ from: 1, to: 5 }]);
  assert.equal(r.text, doc(5));
  assert.deepEqual(r.threads, []);
  const o = await open(nobody, "old.md");
  assert.deepEqual(o.ranges, [{ from: 17, to: 23 }]);
  const s = await open(nobody, "same.md");
  assert.deepEqual([s.changed, s.ranges], [false, []]);
}

// comments: on lines, on the file; answered, changed, deleted
{
  const r = await open(bob, "new.md");
  await r.add("Why *this*?", { from: 2, to: 4 });
  await r.add("one line", { from: 5, to: 5 });
  await r.add("All of it <b>", null);
  await assert.rejects(r.add("not shown", { from: 6, to: 6 }), /must be part of the diff/);
  await assert.rejects(open(bob, "old.md").then((o) => o.add("far", { from: 2, to: 2 })), /must be part of the diff/);
  await r.load();
  assert.deepEqual(r.threads.map((t) => [t.from, t.line, t.file, t.comments[0].body, t.comments[0].user.login]),
    [[2, 4, false, "Why *this*?", "bob"], [5, 5, false, "one line", "bob"], [null, null, true, "All of it <b>", "bob"]]);
  assert.equal(r.threads[2].comments[0].body_html, "<p>All of it &lt;b></p>");
  assert.deepEqual(hub.comments.slice(0, 2).map((c) => [c.line, c.start_line, c.side, c.commit_id]), [[4, 2, "RIGHT", pull.head.sha], [5, null, "RIGHT", pull.head.sha]]);

  const a = await open(ann, "new.md");
  await a.reply(a.threads[0], "Because.");
  await a.load();
  assert.deepEqual(a.threads[0].comments.map((c) => [c.user.login, c.body]), [["bob", "Why *this*?"], ["ann", "Because."]]);
  const mine = a.threads[0].comments[1];
  await a.edit(mine, "Because it is so.");
  await assert.rejects(a.edit(a.threads[0].comments[0], "mine now"), /admin rights/);
  await a.load();
  assert.equal(a.threads[0].comments[1].body, "Because it is so.");
  await a.remove(a.threads[0].comments[1]);
  await assert.rejects(nobody.deleteComment(repo, a.threads[1].id), { status: 401 });
  await a.load();
  assert.deepEqual(a.threads.map((t) => t.comments.length), [1, 1, 1]);
  // (in pages of 100)
  for (let i = 0; i < 120; i++) await r.add(`more ${i}`, null);
  assert.equal((await nobody.reviewComments(repo, number)).length, 123);
}
// far from the changes: a change first, then the comment
{
  const b = await open(ann, "old.md");
  const at = await ann.read(repo, "claude/doc", "old.md");
  let waited = 0;
  const made = await b.addChanged("far away", { from: 1, to: 2 }, async () => {
    await ann.write(repo, "claude/doc", "old.md", touched(at.text, 2), at.sha, "touch");
    return true;
  }, async () => waited++);
  assert.deepEqual([made.line, made.start_line, made.body], [2, 1, "far away"]);
  assert.equal(made.commit_id, hub.repos.get(repo).branches.get("claude/doc"));
  assert.equal(hub.text(repo, "claude/doc", "old.md").split("\n")[1], "line 2 ");
  await assert.rejects(b.addChanged("x", { from: 2, to: 2 }, async () => false), /wasn't saved/);
  // (nowhere near the change, still: GitHub doesn't take it)
  await assert.rejects(b.addChanged("x", { from: 27, to: 27 }, async () => true, async () => waited++), /doesn't show the change/);
}
console.log("review comments: ok");
hub.stop();
