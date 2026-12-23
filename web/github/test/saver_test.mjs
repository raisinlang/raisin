// Saving to GitHub (web/github/saver.js, api.js) against fake_github.mjs,
// and the sign-in relay. node web/github/test/saver_test.mjs
import assert from "node:assert/strict";
import { Api } from "../api.js";
import relay from "../relay/worker.js";
import { Conflict, Saver, Stopped } from "../saver.js";
import { FakeGitHub } from "./fake_github.mjs";

const hub = new FakeGitHub();
hub.users.set("T-ann", "ann").set("T-bob", "bob");
hub.addRepo("ann/r", ["ann"], { "a.ray": "x = 1\n", "crlf.ray": "x = 1\r\ny = 2\r\n" });
const base = await hub.listen();

// The file opened as github.js does it, by who
async function opened(who, path, mode, repo = "ann/r") {
  const api = new Api(`T-${who}`, base);
  const said = [];
  const state = { text: "", saved: null, sha: null, baseSha: null, mode, work: null, pull: null, crlf: false };
  const s = new Saver({ api, login: who, file: { repo, ref: "main", path }, state, say: (t) => said.push(t), wait: async () => {} });
  if (mode !== "direct") await s.findWork();
  const f = await api.read(state.work?.repo ?? repo, state.work?.branch ?? "main", path);
  Object.assign(state, { text: (f?.text ?? "").replace(/\r\n/g, "\n"), sha: f?.sha ?? null, crlf: f?.text.includes("\r\n") ?? false });
  state.saved = f ? state.text : null;
  if (!state.work) state.baseSha = state.sha;
  return Object.assign(s, { said });
}
const change = (s, text) => { s.state.text = text; return s.save(); };

// directly: a commit each time, a new file too, line ends kept
{
  const s = await opened("ann", "a.ray", "direct");
  assert.equal(await change(s, "x = 2\n"), true);
  assert.equal(await change(s, "x = 3 # é\n"), true);
  assert.equal(hub.text("ann/r", "main", "a.ray"), "x = 3 # é\n");
  assert.deepEqual(hub.log("ann/r", "main"), ["Edit a.ray in the raisin REPL", "Edit a.ray in the raisin REPL", "start"]);
  const n = await opened("ann", "dir/new one.ray", "direct");
  assert.equal(await change(n, "n = 1\n"), true);
  assert.equal(hub.text("ann/r", "main", "dir/new one.ray"), "n = 1\n");
  const c = await opened("ann", "crlf.ray", "direct");
  assert.equal(await change(c, "x = 1\ny = 3\n"), true);
  assert.equal(hub.text("ann/r", "main", "crlf.ray"), "x = 1\r\ny = 3\r\n");
}

// not before a way is chosen, nor when paused, nor an empty session
{
  const s = await opened("ann", "a.ray", null);
  const n = hub.requests.length;
  assert.equal(await change(s, "no\n"), false);
  s.state.mode = "direct";
  s.paused = true;
  assert.equal(await s.save(), false);
  s.paused = false;
  assert.equal(await change(s, ""), false);
  assert.equal(hub.requests.length, n);
}

// changed on GitHub meanwhile: nothing is lost until the user says
{
  const s = await opened("ann", "a.ray", "direct");
  hub.put("ann/r", "main", "a.ray", "theirs\n", "someone");
  assert.equal(await change(s, "mine\n"), false);
  assert.ok(s.error instanceof Conflict);
  assert.equal(hub.text("ann/r", "main", "a.ray"), "theirs\n");
  assert.equal(await s.overwrite(), true);
  assert.equal(hub.text("ann/r", "main", "a.ray"), "mine\n");
  // but if it is the same text (an answer that got lost), all is well
  hub.put("ann/r", "main", "a.ray", "same\n", "someone");
  assert.equal(await change(s, "same\n"), true);
}

// GitHub away: tried again
{
  const s = await opened("ann", "a.ray", "direct");
  hub.down = true;
  assert.equal(await change(s, "later\n"), false);
  assert.ok(s.timer !== null);
  hub.down = false;
  assert.equal(await s.save(), true);
}

// a pull request, by one who may write: a branch of the repository
{
  const s = await opened("ann", "a.ray", "pr");
  const before = hub.text("ann/r", "main", "a.ray");
  assert.equal(await change(s, "pr 1\n"), true);
  assert.equal(await change(s, "pr 2\n"), true);
  assert.equal(hub.pulls.length, 1);
  assert.deepEqual(hub.pulls[0].head, { repo: "ann/r", ref: "raisin-repl/ann/a.ray" });
  assert.equal(hub.pulls[0].draft, true);
  assert.equal(hub.text("ann/r", "main", "a.ray"), before);
  // found again elsewhere
  const t = await opened("ann", "a.ray", null);
  assert.equal(t.state.text, "pr 2\n");
  assert.equal(t.state.pull.number, 1);
  // merged: the next changes go in another
  hub.close(1, true);
  assert.equal(await change(t, "pr 3\n"), true);
  assert.equal(hub.pulls.length, 2);
  assert.equal(hub.pulls[1].head.ref, "raisin-repl/ann/a.ray-2");
  // closed: saving stops until the user chooses
  hub.close(2);
  assert.equal(await change(t, "pr 4\n"), false);
  assert.ok(t.error instanceof Stopped);
  assert.equal(t.state.mode, null);
  t.choose("pr");
  assert.equal(await t.save(), true);
  assert.equal(hub.pulls.length, 3);
  assert.equal(hub.text("ann/r", hub.pulls[2].head.ref, "a.ray"), "pr 4\n");
  hub.close(3);
}

// ... by one who may not: from a fork
{
  const s = await opened("bob", "a.ray", "pr");
  assert.equal(await change(s, "bob's\n"), true);
  assert.deepEqual(hub.pulls.at(-1).head, { repo: "bob/r", ref: "raisin-repl/bob/a.ray" });
  assert.equal(hub.pulls.at(-1).repo, "ann/r");
  assert.equal(hub.text("bob/r", "raisin-repl/bob/a.ray", "a.ray"), "bob's\n");
  assert.equal((await opened("bob", "a.ray", null)).state.text, "bob's\n");
  assert.equal((await opened("ann", "a.ray", null)).state.work, null); // (not ann's)
}

// a protected branch: a pull request instead
{
  hub.repos.get("ann/r").protected.add("main");
  const s = await opened("ann", "dir/new one.ray", "direct");
  assert.equal(await change(s, "n = 2\n"), true);
  assert.equal(s.state.mode, "pr");
  assert.match(s.said[0], /pull request instead/);
  assert.equal(hub.text("ann/r", "raisin-repl/ann/dir/new-one.ray", "dir/new one.ray"), "n = 2\n");
}
hub.stop();

// ---- the relay
{
  const env = { ALLOWED_ORIGINS: "https://a.example, https://b.example", CLIENT_ID: "id", CLIENT_SECRET: "hush" };
  const ask = (origin, body, method = "POST") => relay.fetch(new Request("https://relay.example/", { method, headers: { Origin: origin }, body: method === "POST" ? JSON.stringify(body) : undefined }), env);
  const good = { code: "c", code_verifier: "v", redirect_uri: "https://a.example/" };
  const real = globalThis.fetch;
  let sent = null;
  globalThis.fetch = async (url, init) => { sent = { url, body: JSON.parse(init.body) }; return Response.json(sent.body.code === "c" ? { access_token: "tok" } : { error: "bad_verification_code" }); };
  assert.equal((await ask("https://evil.example", good)).status, 403);
  assert.equal(sent, null);
  assert.equal((await ask("https://b.example", null, "OPTIONS")).headers.get("Access-Control-Allow-Origin"), "https://b.example");
  assert.equal((await ask("https://a.example", { code: "c" })).status, 400);
  const r = await ask("https://a.example", good);
  assert.deepEqual(await r.json(), { access_token: "tok" });
  assert.deepEqual(sent, { url: "https://github.com/login/oauth/access_token", body: { client_id: "id", client_secret: "hush", ...good } });
  assert.deepEqual(await (await ask("https://a.example", { ...good, code: "x" })).json(), { error: "bad_verification_code" });
  globalThis.fetch = real;
}
console.log("github saving: ok");
process.exit(0);
