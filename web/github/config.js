// config.js — where the sessions go, and how the page talks to GitHub.
// Nothing here is secret.
export const config = {
  repo: "raisinlang/raisin", // the pull requests are to this repository's
  base: "main", // ... branch
  dir: "repl", // each adds one file here, <a random name>.ray
  api: "https://api.github.com",
  web: "https://github.com",
};
