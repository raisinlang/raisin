// charts.js — the charts that a session gives (`give a chart:`; EXTENSIONS.md,
// "Charts in the web REPL"), as Vega-Altair's are drawn: Vega-Lite's
// specifications, which Vega draws. From LARGE rows on, VegaFusion's WebAssembly
// prepares the data (bins, sums). Each is fetched when it is first needed. The
// REPL's page (repl.js) and those of the repository's files (pages/runner.js) show it.

const script = (src) => new Promise((resolve, reject) => {
  const s = document.createElement("script");
  s.onload = resolve;
  s.onerror = () => reject(new Error(`can't load ${src}`));
  s.src = src;
  document.head.append(s);
});

const at = (ref) => new URL(ref, import.meta.url).href;

/** load, done once; again the next time if it failed. */
function once(load) {
  let loaded = null;
  return () => (loaded ??= load().catch((e) => {
    loaded = null;
    throw e;
  }));
}
const vega = once(async () => {
  for (const f of ["vega", "vega-lite", "vega-embed"]) await script(at(`./vendor/vega/${f}.min.js`));
});
const vegaFusion = once(async () => {
  const wasm = fetch(new URL("./vendor/vegafusion/vegafusion.wasm", import.meta.url));
  const fusion = await import("./vendor/vegafusion/vegafusion.js");
  const host = await import("./vendor/vegafusion/host.js");
  const { instance } = await WebAssembly.instantiateStreaming(wasm, { "./vegafusion_wasm_bg.js": fusion });
  fusion.__wbg_set_wasm(instance.exports);
  instance.exports.__wbindgen_start();
  return { fusion, host };
});

const LARGE = 100000; // (rows; NOTES.md, "Charts", has what was measured)
const PATIENCE = 10000; // (ms: when VegaFusion fails inside, it doesn't answer)
const OPTIONS = { mode: "vega", actions: false };

const compiled = (spec, data) => globalThis.vegaLite.compile({ ...spec, data }).spec;

/** Draws spec in element: what ends it. */
async function draw(element, spec) {
  await vega();
  if (spec.data.values.length >= LARGE) {
    try {
      return await drawLarge(element, spec);
    } catch (e) {
      console.warn("VegaFusion can't draw this chart, so Vega does alone:", e);
      element.replaceChildren();
    }
  }
  const chart = await globalThis.vegaEmbed(element, compiled(spec, spec.data), OPTIONS);
  element.dataset.by = "vega";
  return () => chart.finalize();
}

async function drawLarge(element, spec) {
  const { fusion, host } = await vegaFusion();
  const url = host.serve(spec.data.values);
  let timer;
  try {
    const late = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error("no answer")), PATIENCE)));
    const chart = await Promise.race([late,
      fusion.vegaFusionEmbed(element, compiled(spec, { url, format: { type: "json" } }), { verbose: false, debounce_wait: 30, debounce_max_wait: 60, embed_opts: OPTIONS }, undefined)]);
    await chart.view().runAsync();
    element.dataset.by = "vegafusion";
    return () => chart.finalize();
  } finally {
    clearTimeout(timer);
    host.drop(url);
  }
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
