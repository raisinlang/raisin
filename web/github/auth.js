// auth.js — signing in to GitHub, from a static page.
//
// Two ways: OAuth's web flow ("Sign in with GitHub"), with PKCE, whose last
// step (the code for a token) goes through relay/worker.js, since GitHub
// wants the app's secret there and doesn't answer browsers; or an access
// token the user makes on GitHub and pastes.
//
// Where the token is: in this module's memory. For a reload it is put in
// the tab's sessionStorage as the page goes, and taken out again as the
// next one starts: so a tab the page opens (.serve's sites, which would get
// a copy of the sessionStorage) doesn't get it. Only with "stay signed in"
// is it in localStorage, which any page of this origin can read.
import { config } from "./config.js";

const KEY = "raisin-repl:github-token";
const FLOW = "raisin-repl:github-signin";

let token = null;
let kept = false; // (in localStorage)
const get = (store, key) => { try { return store.getItem(key); } catch { return null; } };
const put = (store, key, value) => { try { value === null ? store.removeItem(key) : store.setItem(key, value); } catch {} };

function takeOut() {
  token ??= get(sessionStorage, KEY);
  put(sessionStorage, KEY, null);
}
takeOut();
if (token === null) {
  token = get(localStorage, KEY);
  kept = token !== null;
}
addEventListener("pagehide", () => { if (token && !kept) put(sessionStorage, KEY, token); });
addEventListener("pageshow", (e) => { if (e.persisted) takeOut(); });

export const currentToken = () => token;
export function setToken(value, keep = kept) {
  token = value;
  kept = value !== null && keep;
  put(localStorage, KEY, kept ? value : null);
  put(sessionStorage, KEY, null);
}

export const canSignIn = () => config.clientId !== "" && config.relay !== "";

const base64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)));
const here = () => location.origin + location.pathname;

/** Go to GitHub to sign in; it comes back to this page (finishSignIn). */
export async function signIn({ priv = false, keep = false } = {}) {
  const state = random(), verifier = random();
  put(sessionStorage, FLOW, JSON.stringify({ state, verifier, keep, back: location.href }));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  location.href = `${config.web}/login/oauth/authorize?` + new URLSearchParams({
    client_id: config.clientId, redirect_uri: here(), scope: priv ? "repo" : "public_repo",
    state, code_challenge: challenge, code_challenge_method: "S256",
  });
}

// Back from GitHub (?code=&state=, or ?error=): the page's own URL is put
// back right away, before anything reads it.
let answer = null;
{
  const q = new URLSearchParams(location.search);
  let flow = null;
  try { flow = JSON.parse(get(sessionStorage, FLOW)); } catch {}
  if (flow && q.has("state")) {
    put(sessionStorage, FLOW, null);
    history.replaceState(null, "", flow.back);
    answer = { flow, code: q.get("code"), state: q.get("state"), error: q.get("error_description") ?? q.get("error") };
  }
}

/** Finish signing in, if the page was opened by GitHub's answer; throws if it failed. */
export async function finishSignIn() {
  if (!answer) return;
  const { flow, code, state, error } = answer;
  answer = null;
  if (error) throw new Error(error);
  if (state !== flow.state || !code) throw new Error("the answer isn't to this page's request");
  let r;
  try {
    const res = await fetch(config.relay, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, code_verifier: flow.verifier, redirect_uri: here() }),
    });
    r = await res.json();
  } catch {
    throw new Error("the sign-in relay can't be reached");
  }
  if (!r.access_token) throw new Error(r.error_description ?? r.error ?? "no token");
  setToken(r.access_token, flow.keep);
}
