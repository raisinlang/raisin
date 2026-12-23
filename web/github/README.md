# Saving the web REPL's sessions on GitHub

**save on GitHub…** at the top of the [REPL](https://raisinlang.github.io/raisin/)
asks for a GitHub token, and nothing else. From then on the session is a file
of its own, `repl/<a random name>.ray`, in a draft pull request to
raisinlang/raisin. The first save makes both; each later one is a commit to
the same file, 8 seconds after the last change (or a minute after the first),
when the page is left, or with "save now".

- What was entered before signing in is in it too.
- The page's URL names the file (`?file=`), as the pull request's link back
  does. Without it, the page goes on with the last file; **new** starts
  another.
- Someone else's file, or a merged one, can be opened and run by anyone; what
  a user changes there goes in a new file, with a pull request of its own.
- Once the pull request is merged or closed, nothing more is saved in it: the
  page offers to go on in a new one.
- If the file changed on GitHub meanwhile, nothing is overwritten: the header
  offers either version.
- What isn't saved yet is kept in the browser.

`config.js` has the repository, branch and directory. tests/typecheck_all.sh
leaves `repl/` out: what is merged there needn't type check.

## The token

The dialog links to GitHub's page for either, filled in:

- For who can write to raisinlang/raisin: a fine-grained token for that
  repository alone, with Contents and Pull requests (write). GitHub's page
  can't be given the repository, so that is chosen there. The branch
  (`repl/<login>/<name>`) is in the repository.
- For anyone else: a classic token with `public_repo`, which can write to all
  of the user's public repositories. Fine-grained ones can't contribute to a
  repository one isn't a member of. The branch is in a fork of the user's.

It is kept in the page's memory (`auth.js`), and in the tab's sessionStorage
only between one page and the next; "stay signed in" keeps it in localStorage,
which every page on raisinlang.github.io can read. The session's program is
Wasm and can't reach it.

A "Sign in with GitHub" button, if wanted later, would be a GitHub App
installed on raisinlang/raisin only: the user grants nothing on their own
repositories, and a small server with the app's key makes the branch and the
pull request (a static page can't hold the key, and one who can't write to
the repository has no rights there that the app could use).

## The file

An ordinary program (`file.js`): the session's code as the session holds it,
so `x` is `print(x)`, and `xs.append(3)` is `_1 = xs.append(3) ?? 0` (at the
top level a program may not have it as a statement). New values of reactive
variables, which a program gets as input, are comments that only the REPL
reads:

    qty: 3
    total: 10 * qty
    #>>> qty: 5

A file that is opened keeps its comments and blank lines. One that doesn't run
opens as text, with the error, and stays as it is on GitHub until it runs.
`.reset` empties the session, but an empty session isn't saved over the file.
`load()` and `read_file()` read the repository's files, relative to the file.

Not saved: files that the session writes (`write_file`), inputs that were
refused, comments typed alone, and the options at the top of the page. An input
that uses `_`, the last value, doesn't run when the file is opened elsewhere.

## Here

    github.js       the page: header, dialogs; what web/repl.js calls
    file.js         a session as a file's text, and back; names
    saver.js        when to commit, the branch, the pull request, conflicts
    api.js auth.js  GitHub's REST API; the token
    repo_reader.js  the repository's files, in the REPL's worker
    config.js       where the files go
    test/           file_test.mjs and saver_test.mjs (test.sh runs them);
                    browser_test.mjs, the built site in Chromium

Outside: `Session.start` in host/repl_core.mjs, the calls in web/repl.js and
web/repl_worker.js, the `#github` line in web/index.html.
