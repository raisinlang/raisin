# Files on GitHub in the web REPL

**GitHub…** at the top of the [REPL](https://raisinlang.github.io/raisin/)
opens a `.ray` file of a repository, or creates one. The session is then the
file: it starts by running it, and as inputs are entered, edited or removed,
the file is committed, 8 seconds after the last change (or a minute after the
first), when the page is left, or with "save now".

- **directly**: to the file's branch, if you may write to it. If the branch
  turns out to take changes only by pull request, as below.
- **in a pull request**: to a branch `raisin-repl/<you>/<path>` with a draft
  pull request, in the repository or, if you can't write to it, a fork of
  yours. Opening the file again goes on in the same pull request while it is
  open. Merged, the next change starts another; closed, saving stops and asks.

If the file changed on GitHub meanwhile, nothing is overwritten: the header
says so and offers either version. What isn't saved yet is kept in the
browser. The page's URL names the file, so it can be shared: it opens for
anyone who can read the repository, and nothing is saved until they sign in
and choose how.

## The file

An ordinary program (`file.js`): the session's code as the session holds it,
so `x` is `print(x)`, and `xs.append(3)` is `_1 = xs.append(3) ?? 0` (at the
top level a program may not have it as a statement). New values of reactive
variables, which a program gets as input, are comments that only the REPL
reads:

    qty: 3
    total: 10 * qty
    #>>> qty: 5

A file that is opened keeps its comments and blank lines. **text…** shows it
all as text. A file that doesn't run opens that way, with the error, and stays
as it is on GitHub until it runs. `.reset` empties the session, but an empty
session isn't saved over the file.

`load()` and `read_file()` read the repository's files, relative to the file.

Not saved: files that the session writes (`write_file`), inputs that were
refused, comments typed alone, and the options at the top of the page. An input
that uses `_`, the last value, doesn't run when the file is opened elsewhere.
Files are at most 1 MB.

## Signing in

An access token pasted in the dialog always works. For the "Sign in with
GitHub" button, once:

1. Register an OAuth app: the organization's Settings > Developer settings >
   OAuth Apps > New
   (https://github.com/organizations/raisinlang/settings/applications/new).
   Homepage and callback URL: `https://raisinlang.github.io/raisin/`.
   (An OAuth app, since a GitHub App can't open pull requests on repositories
   it isn't installed on.) Generate a client secret.
2. Deploy `relay/worker.js`, which exchanges GitHub's code for a token (GitHub
   wants the secret for that, and doesn't answer browsers there). In
   Cloudflare: Workers > Create, paste the file, and under Settings >
   Variables add `ALLOWED_ORIGINS` = `https://raisinlang.github.io`,
   `CLIENT_ID`, and `CLIENT_SECRET` as a secret. Or, in `relay/`, with
   CLIENT_ID in `wrangler.toml`: `npx wrangler deploy`, then
   `npx wrangler secret put CLIENT_SECRET`.
3. Put the client ID and the worker's URL in `config.js` (neither is secret).

The token is kept in the page's memory (`auth.js`), and in the tab's
sessionStorage only between one page and the next; "stay signed in" keeps it
in localStorage, which every page on raisinlang.github.io can read. The
session's program is Wasm and can't reach it.

## Here

    github.js       the page: header, dialogs; what web/repl.js calls
    file.js         a session as a file's text, and back
    saver.js        when and where to commit: branches, pull requests, conflicts
    api.js auth.js  GitHub's REST API; signing in
    repo_reader.js  the repository's files, in the REPL's worker
    config.js       the OAuth app
    relay/          the sign-in's server side
    test/           file_test.mjs and saver_test.mjs (test.sh runs them);
                    browser_test.mjs, the built site in Chromium

Outside: `Session.start` in host/repl_core.mjs, the calls in web/repl.js and
web/repl_worker.js, the `#github` line in web/index.html.
