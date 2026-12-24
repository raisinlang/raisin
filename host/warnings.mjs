// warnings.mjs — the type checker's warnings, for what runs a program that
// passes with some (host/check.mjs; EXTENSIONS.md, "Warnings").
// (No Node here: web/pages/tests.js runs it in a browser too.)
/**
 * The warnings in out, what the checker printed with --print: the comments
 * after its header's, without the "# ". "" if there are none.
 */
export function warningsIn(out) {
  const found = [];
  for (const l of out.split("\n")) {
    if (!l.startsWith("#")) break;
    if (found.length || /^# \S+:\d+:\d+: warning: /.test(l)) found.push(l.slice(2) + "\n");
  }
  return found.join("");
}
