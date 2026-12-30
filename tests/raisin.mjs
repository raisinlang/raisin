// What runs programs in the tests: bin/raisin, or what RAISIN says
// (another build of it, say), as a command and its arguments, from anywhere.
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const said = process.env.RAISIN || "bin/raisin"; // (what the .sh tests set it to)
export const RAISIN = said.split(" ").map((x) => (x.includes("/") ? resolve(ROOT, x) : x));
