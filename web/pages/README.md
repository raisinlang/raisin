# The repository's files as pages that run

https://raisinlang.github.io/raisin/ followed by a file's path shows that
file of this repository, to read, run and change:

- [README.md](https://raisinlang.github.io/raisin/README.md),
  [ON.md](https://raisinlang.github.io/raisin/ON.md): Markdown is rendered,
  with each block of code in a text box, which **Run** (or Ctrl+Enter) runs.
  The shapes that it gives are drawn
  ([Drawing in the web REPL](https://raisinlang.github.io/raisin/EXTENSIONS.md#drawing-in-the-web-repl)).
  It then has a prompt to go on from, as in the REPL. All code is taken for
  Raisin, but for blocks marked `text`. **source** shows the file as text.
- [tests/cast_test.ray](https://raisinlang.github.io/raisin/tests/cast_test.ray):
  any other text file is in an editor; a program runs beside it. `#L10` goes
  to a line.
- [tests](https://raisinlang.github.io/raisin/tests), or
  [no path](https://raisinlang.github.io/raisin/404.html) (all files): a
  directory is a list, which can run the tests in it.

Control-click, tab completion, the token and the pull request are the REPL's
([web/github/](../github/README.md)). Changes go in a pull request of their
own or in the session's: `?file=` in the URL names it, and is kept from page
to page. Open tabs share what is changed. Before signing in, changes stay in
the browser.

## A pull request's files, and its comments

`?pull=236` shows the files as pull request #236 has them (at its last
commit), kept from page to page like `?file=`: so a design in a pull request
can be read here as it will be. A change made here goes in that pull request,
if the user can write to its branch, or else in one of their own.

The page of a Markdown file in a pull request (that one, or the session's)
has its review comments, the same as GitHub's: each thread after what it is
about (the paragraph, list item or block of code that has its last line),
those on the whole file at the top, and those on lines that a later commit
changed ("outdated") at the end. Signed in, one can answer a thread, and
change or delete one's own comments. Text selected, in the rendered file or
in a block of code, can have a new comment ("comment" by the selection), on
its lines; "comment on the file", on the file. (The button stays a moment
after the selection goes, since on a phone tapping it can take the
selection away first; and where it can't comment, it says why.) GitHub takes a comment only
on lines that the pull request's diff shows (those changed, and three around
them: all of a new file's), and on the file as it is there: not while the
file here has changes that aren't saved in it. Elsewhere, for one who can
write to the pull request's branch, the comment goes on the selection's last
lines once a change is there: as the comment is saved, a space at the end of
its last line (or one taken away, if it ends in one) is committed first
(`touched()` in review.js). In a block of code it is on the closing ``` if
that is three lines away or less, or else on the line itself, but for a
block of what a program prints (```text), where a space would count. Resolving a thread is
GitHub's alone (its REST API can't). Reading them is three or four of the 60
requests an hour that GitHub answers without signing in.

`comments.js` shows them; `../github/review.js` is what GitHub has (where
each thread is, which lines can have one), and `../github/test/review_test.mjs`
tests it against the fake GitHub.

## Tests

The page of a test says whether it passes: a test itself, its expected
output, or ON.md (whose examples `tests/guide.mjs` checks). It is run again
at each change, in this tab or another. It runs in the browser on the files
as the pull request has them, with what isn't saved yet. If `compiler/`,
`lib/` or `typecheck/` changed, the compiler and the type checker are first
compiled from the changed sources (some 10 seconds, once per change), so a
change to a builtin shows which tests it breaks. What was used is listed
under the result. "expect this instead" puts what the test printed in its
expected file.

A test is what a script of test.sh takes for one, and passes by the same
rule (`ABOUT` in `tests.js`): `tests/*_test.ray`, `tests/extensions/`, `frp/`,
`types/`, `compile/`, `errors/`, `compile_errors/` and ON.md.

Beside the file are the individual tests in it, each with its result; the
one that the cursor is in is highlighted, and clicking one goes to it. What
counts as one depends on the kind of test (`cases.js`):

- `tests/*_test.ray`: each check, i.e. each call of a function that adds to
  the list `failures`, such as `check_eq`. One in a loop is a test each time;
  the cursor in a string finds the one named after it.
- A program with expected output: each statement that prints, and for a
  reactive program each variable, with its changes. The error that ends it,
  if any, is one too.
- Types: each definition, or each error expected.
- ON.md: its examples have their results by them.

On the page of the expected output, the cursor finds the test that a line is
of. In a list of a directory's tests, a file counts as one.

Limits:

- Changes to JavaScript and Zig (`host/`, `web/`), and to the REPL's session
  (`session/`, `system/`), have no effect: the page
  runs those it was published with. Neither do other kinds of tests
  (`serve`, `grpc`, `rollback`, ... of test.sh) run here.
- `tests/errors/stack_overflow.ray` says "can't tell": it needs a
  deeper stack than a browser gives. So does `tests/compile/time_basic.ray` where the time isn't UTC.
- **Run** uses the REPL's dialect and its files in memory. It differs from
  the test's own run where a test has options.

## How a path gets here

GitHub Pages answers a path that it has no file for with `404.html`, which
`web/build.mjs` makes from `page.html`. The page takes the file's path from
the URL. (So the HTTP status is 404, which a browser doesn't mind, but search
engines skip the pages.) Where the site has a file of its own at a path of
the repository (`host/*.mjs`), links use `404.html?path=host/changes.mjs`. So can
any path, with a server that has no such 404 page:

    node web/build.mjs && python3 -m http.server -d out/site
    # http://localhost:8000/404.html?path=ON.md

GitHub answers 60 requests an hour without a token, too few for a test. So
the site has a copy of the repository's files (`files/`; not those that start
with a dot), with git's hash of each in `files.json`. For a pull request, the
page asks GitHub for the branch's hashes, and only for the files that differ
(`web/github/site_files.js`).

A pull request can be someone else's, and hold any HTML in its Markdown while
this page has a token: DOMPurify lets only harmless HTML through.

## Here

    page.html page.css page.js   the page
    markdown.js      Markdown to HTML, and where its code (and each part) is in the file
    comments.js      a pull request's review comments, by what they are about
    runner.js        runs a program, with a prompt (web/repl_worker.js)
    tests.js         what is a test, and whether it passes
    cases.js         the individual tests in a file, and where they are
    test_worker.js   ... in a worker; compiles the changed compiler
    test_pool.js     the workers, and which compiler they use
    test_panel.js    the results
    dom.js           two helpers
    vendor/          marked 18.4.4 (MIT) and DOMPurify 3.5.2 (Apache 2.0 or
                     MPL 2.0), as published on npm, with their licenses
    test/            tests_test.mjs: the repository's tests, run by tests.js
                     in Node (test.sh and pages.yml run some of them);
                     browser_test.mjs: the built site in Chromium, with a
                     fake GitHub (needs Playwright; test.sh doesn't run it)

Shared with the REPL: `web/text_field.js` (typing, completion), `web/drawing.js` (shapes), `web/charts.js` (charts),
`web/theme.css`, `web/repl_worker.js` and all of `web/github/`.
