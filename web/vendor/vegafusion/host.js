// host.js — what vegafusion-wasm 2.0.3 imports of the page (web/build.mjs has
// its module, vegafusion_wasm_bg.js, import this). The package on npm lacks
// this file of its own: the functions of a view are from vegafusion-wasm/js/vega_utils.js
// of https://github.com/vega/vegafusion, v2.0.3 (BSD-3-Clause, Copyright (c) VegaFusion
// contributors), without lodash, and without its change of Date.prototype.

// ---- the data: VegaFusion reads what is at a URL (data written in the
// chart it leaves to Vega), so the page's is at a made-up one
const tables = new Map();
let count = 0;
/** A URL at which VegaFusion finds rows, a list of objects, until drop(url). */
export function serve(rows) {
  const url = `https://raisin.invalid/${++count}.json`;
  tables.set(url, new TextEncoder().encode(JSON.stringify(rows)));
  return url;
}
export const drop = (url) => tables.delete(url);

export async function fetch(request) {
  const url = request.url ?? String(request), body = tables.get(url);
  if (!body) return globalThis.fetch(request);
  // (its reader of files insists on the length and the date)
  const headers = { "content-type": "application/json", "content-length": String(body.length), "last-modified": new Date(0).toUTCString() };
  return Object.defineProperty(new Response(body, { headers }), "url", { value: url });
}

export const embed = (...args) => globalThis.vegaEmbed(...args);
export const localTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
export function make_grpc_send_message_fn() {
  throw new Error("there is no VegaFusion server here");
}

// ---- a view's signals and data
// (scope may have group indices)
const runtime = (view, scope) => scope.reduce((r, i) => r.subcontext[i], view._runtime);
const signal = (view, name, scope) => runtime(view, scope).signals[name] ?? null;
const dataset = (view, name, scope) => runtime(view, scope).data[name];

export const setSignalValue = (view, name, scope, value) => void view.update(signal(view, name, scope), value);
export function setDataValue(view, name, scope, value) {
  const data = dataset(view, name, scope);
  data.modified = true;
  view.pulse(data.input, view.changeset().remove(() => true).insert(value));
}
function listen(view, name, op, handler, wait) {
  let timer = null;
  view.on(op, null, () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        handler(name, op.value);
      } catch (e) {
        view.error(e);
      }
    }, wait);
  });
  return view;
}
export const addSignalListener = (view, name, scope, handler, wait) => listen(view, name, signal(view, name, scope), handler, wait);
export const addDataListener = (view, name, scope, handler, wait) => listen(view, name, dataset(view, name, scope).values, handler, wait);
