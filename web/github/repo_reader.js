// repo_reader.js — in the REPL's worker (web/repl_worker.js): the files of
// the repository that the open file is in, read as the session's program
// or a load() asks for them. The session reads files synchronously, which
// a worker's XMLHttpRequest can do. Each file is fetched once.
// from: {repo, ref, api, token} (github.js's reader()). The token stays in
// the worker's JavaScript: the program is Wasm, given only what it reads.
export function repoReader(from) {
  const seen = new Map(); // path -> bytes, or null: there is none
  return (path) => {
    const parts = [];
    for (const s of path.split("/")) {
      if (s === "..") {
        if (!parts.length) return null; // outside the repository
        parts.pop();
      } else if (s !== "" && s !== ".") parts.push(s);
    }
    const key = parts.join("/");
    if (key === "") return null;
    if (seen.has(key)) return seen.get(key);
    const x = new XMLHttpRequest();
    x.open("GET", `${from.api}/repos/${from.repo}/contents/${parts.map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(from.ref)}`, false);
    x.responseType = "arraybuffer";
    x.setRequestHeader("Accept", "application/vnd.github.raw+json");
    if (from.token) x.setRequestHeader("Authorization", `Bearer ${from.token}`);
    try {
      x.send();
    } catch {
      throw new Error(`${path}: GitHub can't be reached`);
    }
    if (x.status !== 200 && x.status !== 404) throw new Error(`${path}: GitHub answered HTTP ${x.status}`);
    // (a directory's listing is JSON of another type)
    const file = x.status === 200 && /\braw\b/.test(x.getResponseHeader("Content-Type") ?? "raw");
    seen.set(key, file ? new Uint8Array(x.response) : null);
    return seen.get(key);
  };
}
