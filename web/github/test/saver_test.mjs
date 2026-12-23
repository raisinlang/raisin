// Saving to GitHub (web/github/saver.js, api.js) against fake_github.mjs.
//   node web/github/test/saver_test.mjs
import assert from "node:assert/strict";
import { Api } from "../api.js";
import { config } from "../config.js";
import { Conflict, findPull, pathOf, Saver } from "../saver.js";
import { FakeGitHub } from "./fake_github.mjs";

const hub = new FakeGitHub();
const { repo } = config;
hub.users.set("T-ann", "ann").set("T-bob", "bob");
hub.addRepo(repo, ["ann"], { "README.md": "hi\n" });
const base = await hub.listen();

const make = (who, name) => {
  const state = { name, text: "", saved: null, origin: null, sha: null, work: null, pull: null, over: null };
  return new Saver({ api: new Api(who && `T-${who}`, base), login: who, state, page: `https://repl.example/?file=${name}`, wait: async () => {} });
};
const change = (s, text) => { s.state.text = text; return s.save(); };
const on = (s) => hub.text(s.state.work.repo, s.state.work.branch, pathOf(s.state.name));

// by one who may write to the repository: a branch there, one pull request
{
  const s = make("ann", "aaa");
  assert.equal(await change(s, "x = 1 # é\n"), true);
  assert.equal(await change(s, "x = 2\n"), true);
  assert.equal(hub.pulls.length, 1);
  const p = hub.pulls[0];
  assert.deepEqual([p.repo, p.base, p.draft, p.head], [repo, "main", true, { repo, ref: "repl/ann/aaa" }]);
  assert.equal(on(s), "x = 2\n");
  assert.deepEqual(hub.log(repo, "repl/ann/aaa"), ["Edit repl/aaa.ray in the web REPL", "Add repl/aaa.ray in the web REPL", "start"]);
  assert.equal(hub.text(repo, "main", "repl/aaa.ray"), null);
  assert.deepEqual(await findPull(new Api(null, base), "aaa"), { number: 1, url: s.state.pull.url, repo, branch: "repl/ann/aaa" });
  assert.equal(await findPull(new Api(null, base), "aa"), null);

  // merged, or closed: nothing more goes there; a new file and pull request
  hub.close(1, true);
  assert.equal(await change(s, "x = 3\n"), false);
  assert.equal(s.state.over, "merged");
  assert.equal(hub.text(repo, "main", "repl/aaa.ray"), "x = 2\n");
  s.renew("bbb");
  assert.equal(await s.save(), true);
  assert.equal(hub.pulls.length, 2);
  assert.equal(hub.text(repo, "repl/ann/bbb", "repl/bbb.ray"), "x = 3\n");
  hub.close(2);
  assert.equal(await change(s, "x = 4\n"), false);
  assert.equal(s.state.over, "closed");
}

// by one who may not: from a fork; an old one hasn't the latest commit
for (const old of [false, true]) {
  const s = make("bob", old ? "ddd" : "ccc");
  if (old) hub.missing.add(hub.repos.get(repo).branches.get("main"));
  assert.equal(await change(s, "y = 1\n"), true);
  assert.deepEqual(hub.pulls.at(-1).head, { repo: "bob/raisin", ref: `repl/bob/${s.state.name}` });
  assert.equal(hub.pulls.at(-1).repo, repo);
  assert.equal(on(s), "y = 1\n");
  if (!old) hub.put(repo, "main", "README.md", "newer\n", "newer");
}
hub.missing.clear();

// not when signed out, paused, empty, or a copy that isn't changed
{
  const n = hub.requests.length;
  assert.equal(await change(make(null, "eee"), "x\n"), false);
  const s = make("ann", "eee");
  s.paused = true;
  assert.equal(await change(s, "x\n"), false);
  s.paused = false;
  assert.equal(await change(s, ""), false);
  s.state.origin = "theirs\n";
  assert.equal(await change(s, "theirs\n"), true);
  assert.equal(hub.requests.length, n);
  assert.equal(await change(s, "theirs\nmine\n"), true);
  assert.equal(on(s), "theirs\nmine\n");
}

// changed on GitHub meanwhile: nothing is lost until the user says
{
  const s = make("ann", "fff");
  await change(s, "1\n");
  hub.put(repo, "repl/ann/fff", "repl/fff.ray", "theirs\n", "someone");
  assert.equal(await change(s, "mine\n"), false);
  assert.ok(s.error instanceof Conflict);
  assert.equal(on(s), "theirs\n");
  assert.equal(await s.overwrite(), true);
  assert.equal(on(s), "mine\n");
  // but if it is the same text (an answer that got lost), all is well
  hub.put(repo, "repl/ann/fff", "repl/fff.ray", "same\n", "someone");
  assert.equal(await change(s, "same\n"), true);
}

// the page went after any step of the first save: taken up again
for (const lost of ["/git/refs", "/contents/", "/pulls"]) {
  const s = make("ann", `lost${lost.replace(/\W/g, "")}`);
  const before = hub.pulls.length;
  hub.lose = lost;
  assert.equal(await change(s, "z\n"), false, lost);
  clearTimeout(s.timer);
  assert.equal(await s.save(), true, lost);
  assert.equal(on(s), "z\n");
  assert.ok(s.state.pull.number > before);
  assert.equal(hub.pulls.length, before + 1, lost);
}

// GitHub away: tried again
{
  const s = make("ann", "ggg");
  hub.down = true;
  assert.equal(await change(s, "later\n"), false);
  assert.ok(s.timer !== null);
  hub.down = false;
  assert.equal(await s.save(), true);
}
hub.stop();
console.log("github saving: ok");
process.exit(0);
