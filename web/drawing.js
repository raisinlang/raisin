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
const ORIGIN = '<rect width="1" height="1" fill="none"/>';

export class Drawing {
  constructor() {
    this.element = document.createElement("div");
    this.element.className = "drawing";
    this.element.hidden = true;
    this.canvas = null; // ThorVG's
    this.wanted = ""; // the last that show() was given
  }

  /** Draws svg, an SVG document ("": nothing), in place of what was. */
  async show(svg) {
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
        this.element.replaceChildren(el);
        this.canvas = new tvg.Canvas(el, { width: 1, height: 1 });
      }
      const picture = new tvg.Picture();
      picture.load(svg.replace("</svg>", `${ORIGIN}</svg>`), { type: "svg" });
      const { width, height } = picture.size();
      const fit = (n) => Math.min(MOST, Math.ceil(n) + MARGIN);
      this.canvas.remove();
      this.canvas.add(picture);
      this.canvas.resize(fit(width), fit(height)).update().render();
    } catch (e) {
      this.canvas = null;
      this.element.textContent = `can't draw: ${e.message}`;
    }
    this.element.hidden = false;
  }
}
