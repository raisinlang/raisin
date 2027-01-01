// drawing.js — the shapes that a session gives (`give a circle:`; EXTENSIONS.md,
// "Drawing in the web REPL"), drawn on a canvas by ThorVG, whose WebAssembly is
// fetched when there is first something to draw. The REPL's page (repl.js) and
// those of the repository's files (pages/runner.js) show it.

let engine = null;
const thorvg = () => (engine ??= import("./vendor/thorvg/webcanvas.esm.js").then(({ default: ThorVG }) => {
  const wasm = new URL("./vendor/thorvg/thorvg.wasm", import.meta.url).href;
  return ThorVG.init({ renderer: "sw", locateFile: () => wasm });
}).catch((e) => {
  engine = null; // (fetched again the next time)
  throw e;
}));

const MARGIN = 5, MOST = 4096; // (pixels)
// (not seen; so that the drawing has (0, 0) in it: without a size, an SVG's is what its shapes cover)
const ROOM = { width: 400, height: 300 }; // (at least, where the pointer gives events)
const EMPTY = '<svg xmlns="http://www.w3.org/2000/svg"></svg>';
const ORIGIN = '<rect width="1" height="1" fill="none"/>';

export class Drawing {
  /** point({type: "click" | "move", x, y}): the pointer did that, at x, y of a
   * drawing whose program takes it. After a move, the next comes once
   * moved() was called, and is the last there was. */
  constructor(point) {
    this.point = point;
    this.events = [];
    this.moving = false; // (a move is being answered)
    this.next = null; // (the move after it)
    this.element = document.createElement("div");
    this.element.className = "drawing";
    this.element.hidden = true;
    this.canvas = null; // ThorVG's
    this.wanted = ""; // the last that show() was given
  }

  pointer(type, e) {
    if (!this.events.includes(type)) return;
    const m = { type, x: Math.max(0, Math.round(e.offsetX)), y: Math.max(0, Math.round(e.offsetY)) };
    if (type !== "move") this.point(m);
    else if (this.moving) this.next = m;
    else {
      this.moving = true;
      this.point(m);
    }
  }

  moved() {
    const m = this.next;
    this.next = null;
    this.moving = m !== null && this.events.includes("move");
    if (this.moving) this.point(m);
  }

  /** Draws svg, an SVG document ("": nothing), in place of what was. events:
   * what of the pointer its program takes, "click" and "move". */
  async show(svg, events = []) {
    this.events = events;
    if (!events.includes("move")) {
      this.moving = false;
      this.next = null;
    }
    if (!svg && events.length) svg = EMPTY;
    this.wanted = svg;
    if (!svg) {
      this.element.hidden = true;
      return;
    }
    try {
      const tvg = await thorvg();
      if (this.wanted !== svg) return; // (another came meanwhile)
      if (!this.canvas) {
        const el = document.createElement("canvas");
        el.setAttribute("role", "img");
        el.setAttribute("aria-label", "drawing");
        el.addEventListener("click", (e) => this.pointer("click", e));
        el.addEventListener("pointermove", (e) => this.pointer("move", e));
        this.element.replaceChildren(el);
        this.canvas = new tvg.Canvas(el, { width: 1, height: 1 });
      }
      const picture = new tvg.Picture();
      picture.load(svg.replace("</svg>", `${ORIGIN}</svg>`), { type: "svg" });
      const { width, height } = picture.size();
      const fit = (n, least) => Math.min(MOST, Math.max(events.length ? least : 0, Math.ceil(n) + MARGIN));
      this.canvas.remove();
      this.canvas.add(picture);
      this.canvas.resize(fit(width, ROOM.width), fit(height, ROOM.height)).update().render();
    } catch (e) {
      this.canvas = null;
      this.element.textContent = `can't draw: ${e.message}`;
    }
    this.element.hidden = false;
  }
}
