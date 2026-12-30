// session_text.js — the functions of the REPL's session (session/text.ray)
// that a page needs at once, as text is typed or pasted: text.needsMore,
// text.nextIndent and text.pastedInput. Until session.wasm is there (ready),
// or if this browser can't run it (the REPL's worker says so), they leave
// the text as it is.
import { sessionText } from "./host/repl_core.mjs";
import { against } from "./host/wasmhost.mjs";

export let text = {
  needsMore: () => false,
  nextIndent: () => "",
  pastedInput: (t) => t.replace(/\r\n?/g, "\n"),
};
export const ready = (async () => {
  try {
    const [session, base] = await Promise.all([new URL("session.wasm", import.meta.url), new URL("base.wasm", import.meta.url)].map(async (url) => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return WebAssembly.compile(await res.arrayBuffer());
    }));
    text = sessionText(against(session, base));
  } catch {}
})();
