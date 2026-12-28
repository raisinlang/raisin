// releasefile.mjs — PROGRAM.release, beside a program (shop.release beside
// shop.ray): what its last release defines (typecheck/definitions.ray), for
// checking the next one where there is no journal of it, as on another
// machine (EXTENSIONS.md, "Checking a release"). It is written when a release
// begins, and is to be committed with the program.
//
// A line of JSON {release: 1, path, marks, inputs, modules, sent: the variables
// that are sent to other systems}, then one for each definition, so that a
// diff shows what changed.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { definitionsOf } from "./check.mjs";
import { compare, located } from "./compare.mjs";
import { sourceReader } from "./recording.mjs";

/** The program as it was written, of the one that serve/serve.ray made of it to run. */
export const written = (file) => {
  const own = file.replace(/\.serve\.ray$/, ".ray");
  return existsSync(own) ? own : file;
};
export const releaseFile = (file) => written(file).replace(/\.(ray|star)$/, "") + ".release";

// (positions, and how many parentheses there were, mean nothing here; a field
// that is called `at` does: its type is an object, or a string)
const LEFT_OUT = new Set(["at", "paren", "oppos"]);
const json = (x) => JSON.stringify(x, (k, v) => (LEFT_OUT.has(k) && (Array.isArray(v) || typeof v === "boolean") ? undefined : v));

function encode(data, sent) {
  const dir = dirname(resolve(data.path));
  const at = (p) => relative(dir, resolve(p));
  const { defs, inputs, marks } = data;
  const modules = Object.fromEntries(Object.entries(data.modules).map(([p, m]) => [at(p),
    { ...m, loads: Object.fromEntries(Object.entries(m.loads).map(([n, [q, name]]) => [n, [at(q), name]])) }]));
  return [json({ release: 1, path: at(data.path), sent, marks, inputs, modules }), ...defs.map(json)].join("\n") + "\n";
}

const names = (publishes) => [...new Set((publishes ?? []).map((p) => p.split(":")[0]))].sort();

/** Write it for release rel (release.mjs's), which has begun. warn(text): if it can't be. */
export function writeReleaseFile(rel, warn) {
  if (!rel.sources) return;
  const at = (p) => resolve(rel.cwd ?? ".", p);
  const program = at(rel.site?.program ?? rel.sources.file);
  const options = rel.sources.options.map((o) => o.replace(/^(--(?:form|descriptor_set)=)(.*)$/s, (_, k, p) => k + at(p)));
  try {
    putReleaseFile(program, encode(definitionsOf(program, options, sourceReader(rel)), names(rel.publishes)));
  } catch (e) {
    warn(`${releaseFile(program)}, which the next release is checked with, can't be written: ${e.message}\n`);
  }
}

/** ... for the program at file, as it is now. */
export function writeReleaseFileOf(file, options) {
  const data = definitionsOf(file, options);
  const defs = data.defs.map((d) => d.node.name);
  const sent = new Set([...methods(options, defs), ...(readReleaseFile(file)?.sent ?? []).filter((n) => defs.includes(n))]);
  putReleaseFile(file, encode(data, [...sent].sort()));
}

// The methods called and served among the names defs, as serve/grpc.ray finds
// them: those are sent to other systems.
const methods = (options, defs) => (options.some((o) => o.startsWith("--descriptor_set=")) ? defs.filter((n) => /_(call|response)$/.test(n)) : []);

function putReleaseFile(program, text) {
  const file = releaseFile(program);
  if (existsSync(file) && readFileSync(file, "utf8") === text) return;
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

/** The release beside the program at file: {data: as definitionsOf()'s, sent}, or null. */
export function readReleaseFile(file) {
  const path = releaseFile(file);
  let lines;
  try {
    lines = readFileSync(path, "utf8").trimEnd().split("\n");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  let head, defs;
  try {
    [head, ...defs] = lines.map((l) => JSON.parse(l));
  } catch {
    head = null;
  }
  if (head?.release !== 1) throw new Error(`${path} isn't what this version of raisin writes when a release begins: remove it, or write it again with host/typecheck.mjs --write_release`);
  return { data: { ...head, defs }, sent: head.sent };
}

/**
 * Can the program at file, checked with options, be released after the one
 * beside it? mode: "releasable" or "safe". publishes: what it sends
 * (--publishes's). recursion: is it compiled with --recursion? Returns
 * {errors: null, or the text that says why not, warnings: the text that says
 * what of the state the upgrade to it would drop, a definition that is gone
 * with what it held (or "")}.
 */
export function checkRelease(file, options, mode, publishes = [], recursion = false) {
  const last = readReleaseFile(file);
  if (!last) return { errors: null, warnings: "" };
  const program = written(file);
  const next = definitionsOf(program, options);
  const sent = new Set([...last.sent, ...names(publishes), ...methods(options, next.defs.map((d) => d.node.name))]);
  const { errors, lost } = compare(last.data, next, sent, { recursion, safe: mode === "safe" });
  const warnings = lost.map((n) => `${located(program, { ...n, text: `warning: ${n.text}, which the next upgrade drops` })}\n`).join("");
  if (errors.length === 0) return { errors: null, warnings };
  return { errors: `${errors.map((e) => located(program, e)).join("\n")}\n${program} ${mode === "safe" ? "isn't a safe release" : "can't be released"} after the one that ${releaseFile(file)} holds (--mode=play runs it all the same)\n`, warnings };
}
