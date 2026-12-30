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

## Control-click

Control-clicking (on a Mac, also ⌘-clicking) a name in the session, in the
line being typed or in a file shows its definition. One in the session is
selected on the screen; one in the repository opens in a pane beside the
terminal, at its line. No sign-in is needed (GitHub answers 60 requests an
hour without one; a file is asked for once per page).

- A builtin or method: its def in lib/prelude.ray, or else the function in
  lib/ that writes its Wasm. `math.sqrt`: lib/math.ray's. A name from a
  `load()`: the file's that defines it.
- A path in a string or a comment, a markdown link (with its `#heading` or
  `#L10`), a relative link in HTML (`href`, `src`, `action`, ...; `/pick_time`
  is pick_time.html, as raisin serve has it), `$name` in a template (the
  program's next to it). A link to another site opens in a tab.
- The pane's path can be typed over to open any other file.

It reads the text, not types (`definitions.js`): `x.count` of an x it can't
tell to be a struct is the builtin method. Code in other languages isn't
followed, only the paths in it.

A file shown can be changed. Signed in, it is committed at its own path in
the session's pull request, so merging that changes the real file; signed
out, the change stays in the browser, and goes there after signing in.
"revert" undoes it. If the file changed in the pull request meanwhile, the
header offers either version. A session that load()s the file reads it as
changed from its next input on (which replays the session: what earlier
inputs print differently is printed again). The builtins that run are those
the site was built with: a change to lib/prelude.ray has no effect in the
REPL until it is merged and published.

## The repository's files as pages

The site also shows each of the repository's files at its own path
([web/pages/](../pages/README.md)), with the same header: what is changed
there goes in the same kind of pull request, but without a session's file.
"page" in the pane opens the file's. Tabs with the same pull request keep in
step (by the browser's storage): the one that is signed in saves for all. A page can also show the files of any pull request, with its
review comments: `?pull=N` in place of `?file=` (README.md there).

## The token

The dialog links to GitHub's page for a classic token with `public_repo`,
filled in, which works for everyone. It can write to all of the user's public
repositories; GitHub's narrower, fine-grained ones can't contribute to a
repository one isn't a member of. The branch (`repl/<login>/<name>`) is in
raisinlang/raisin if the user can write to it, else in a fork of theirs.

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

    take qty: 3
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
    review.js       a file's review comments in a pull request (web/pages/)
    definitions.js  what a name, link or path refers to
    viewer.js       the pane with a file of the repository
    api.js auth.js  GitHub's REST API; the token
    site_files.js   the repository's files as published with the site
    repo_reader.js  the repository's files, in the REPL's worker
    config.js       where the files go
    test/           file_test.mjs, saver_test.mjs, definitions_test.mjs and
                    review_test.mjs (test.sh runs them);
                    browser_test.mjs, the built site in Chromium

Outside: `start` in session/session.ray, the calls in web/repl.js and
web/repl_worker.js, the `#github` line in web/index.html; web/pages/page.js.
