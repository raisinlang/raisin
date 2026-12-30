// What runs programs in the tests: node host/run.mjs, or what RAISIN says
// (bin/raisin: host/zig), as a command and its arguments, from anywhere.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const said = process.env.RAISIN || "node host/run.mjs"; // (what the .sh tests set it to)
export const RAISIN = said.split(" ").map((x) => (x.includes("/") ? resolve(ROOT, x) : x));
