// repo_reader.js — in the REPL's worker (web/repl_worker.js): the files of
// the repository that the open file is in, read as the session's program
// or a load() asks for them. The session reads files synchronously, which
// a worker's XMLHttpRequest can do. Each file is fetched once.
// from: {repo, ref, api, token, edits} (github.js's toRun()); edits: path ->
// text, the files changed in the page, read as they are there. (The page
// changes them later with the reader's edit().) The token stays in
// the worker's JavaScript: the program is Wasm, given only what it reads.
// from.site, if given (site_files.js's forReader()): which files there are,
// and which of them the site has too, so that GitHub needn't be asked.
export function repoReader(from) {
  const seen = new Map(); // path -> bytes, or null: there is none
  const edits = new Map(Object.entries(from.edits ?? {}));
  const all = from.site && new Set(from.site.all), published = new Set(from.site?.same);
  const read = (path) => {
    const parts = [];
    for (const s of path.split("/")) {
      if (s === "..") {
        if (!parts.length) return null; // outside the repository
        parts.pop();
      } else if (s !== "" && s !== ".") parts.push(s);
    }
    const key = parts.join("/");
    if (key === "") return null;
    if (edits.has(key)) return new TextEncoder().encode(edits.get(key));
    if (seen.has(key)) return seen.get(key);
    if (all && !all.has(key)) return null;
    const x = new XMLHttpRequest();
    const url = parts.map(encodeURIComponent).join("/"), here = published.has(key);
    x.open("GET", here ? from.site.url + url : `${from.api}/repos/${from.repo}/contents/${url}?ref=${encodeURIComponent(from.ref)}`, false);
    x.responseType = "arraybuffer";
    if (!here) x.setRequestHeader("Accept", "application/vnd.github.raw+json");
    if (from.token && !here) x.setRequestHeader("Authorization", `Bearer ${from.token}`);
    try {
      x.send();
    } catch {
      throw new Error(`${path}: ${here ? "the site" : "GitHub"} can't be reached`);
    }
    if (x.status !== 200 && x.status !== 404) throw new Error(`${path}: ${here ? "the site" : "GitHub"} answered HTTP ${x.status}`);
    // (a directory's listing is JSON of another type)
    const file = x.status === 200 && (here || /\braw\b/.test(x.getResponseHeader("Content-Type") ?? "raw"));
    seen.set(key, file ? new Uint8Array(x.response) : null);
    return seen.get(key);
  };
  /** A file's text changed (null: it is as on GitHub again). */
  read.edit = (path, text) => {
    seen.delete(path);
    if (text === null) edits.delete(path);
    else edits.set(path, text);
  };
  return read;
}
