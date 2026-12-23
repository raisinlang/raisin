// auth.js — the GitHub token that the user signed in with.
//
// Where the token is: in this module's memory. For a reload it is put in
// the tab's sessionStorage as the page goes, and taken out again as the
// next one starts: so a tab the page opens (.serve's sites, which would get
// a copy of the sessionStorage) doesn't get it. Only with "stay signed in"
// is it in localStorage, which any page of this origin can read.
const KEY = "raisin-repl:github-token";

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
