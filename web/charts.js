// charts.js — the charts that a session gives (`give a chart:`; EXTENSIONS.md,
// "Charts in the web REPL"), as Vega-Altair's are drawn: Vega-Lite's
// specifications, which Vega draws. It is fetched when there is first a chart. The
// REPL's page (repl.js) and those of the repository's files (pages/runner.js) show it.

const script = (src) => new Promise((resolve, reject) => {
  const s = document.createElement("script");
  s.onload = resolve;
  s.onerror = () => reject(new Error(`can't load ${src}`));
  s.src = src;
  document.head.append(s);
});

let loaded = null;
const vega = () => (loaded ??= load().catch((e) => {
  loaded = null; // (fetched again the next time)
  throw e;
}));
async function load() {
  for (const f of ["vega", "vega-lite", "vega-embed"]) await script(new URL(`./vendor/vega/${f}.min.js`, import.meta.url).href);
}

/** Draws spec in element: what ends it. */
async function draw(element, spec) {
  await vega();
  const chart = await globalThis.vegaEmbed(element, spec, { mode: "vega-lite", actions: false });
  return () => chart.finalize();
}

export class Charts {
  constructor() {
    this.element = document.createElement("div");
    this.element.className = "charts";
    this.element.hidden = true;
    this.wanted = null; // the last that show() was given, until it is drawn
    this.drawing = false;
    this.ends = []; // of those drawn
  }

  /** Draws specs, a list of Vega-Lite specifications, in place of what was. */
  async show(specs) {
    this.wanted = specs;
    if (this.drawing) return; // (drawn next, or what came after it)
    this.drawing = true;
    while (this.wanted) {
      const now = this.wanted;
      this.wanted = null;
      const ends = [];
      const drawn = await Promise.all(now.map(async (spec) => {
        const el = document.createElement("div");
        try {
          if (!spec.data.values.length) el.textContent = "(a chart without data)";
          else ends.push(await draw(el, spec));
        } catch (e) {
          el.textContent = `can't draw the chart: ${e.message}`;
        }
        return el;
      }));
      for (const end of this.ends) end();
      this.ends = ends;
      this.element.replaceChildren(...drawn);
      this.element.hidden = drawn.length === 0;
    }
    this.drawing = false;
  }
}
