// config.js — how the page talks to GitHub. Nothing here is secret: the
// OAuth app's client secret is only in the relay (relay/worker.js).
//
// With clientId and relay both set, the page offers "Sign in with GitHub";
// until then, signing in is by pasting an access token (README.md).
export const config = {
  clientId: "", // the OAuth app's client ID
  relay: "", // the URL of relay/worker.js, as deployed
  api: "https://api.github.com",
  web: "https://github.com",
};
