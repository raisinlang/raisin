// worker.js — the one step of signing in that a static page can't do:
// exchanging GitHub's code for a token, which takes the OAuth app's secret.
// A Cloudflare Worker (any host of fetch handlers does); it stores and logs
// nothing. Settings: ALLOWED_ORIGINS and CLIENT_ID (wrangler.toml), and the
// secret CLIENT_SECRET. ../README.md says how to deploy it.
export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") ?? "";
    if (!(env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean).includes(origin)) return new Response("not allowed", { status: 403 });
    const headers = {
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "POST",
      "Access-Control-Allow-Headers": "Content-Type",
      "Cache-Control": "no-store",
      Vary: "Origin",
    };
    const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { ...headers, "Content-Type": "application/json" } });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (request.method !== "POST") return answer(405, { error: "POST only" });
    const q = await request.json().catch(() => null);
    for (const k of ["code", "code_verifier", "redirect_uri"]) {
      if (typeof q?.[k] !== "string" || q[k].length > 1000) return answer(400, { error: `no ${k}` });
    }
    const res = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        client_id: env.CLIENT_ID, client_secret: env.CLIENT_SECRET,
        code: q.code, code_verifier: q.code_verifier, redirect_uri: q.redirect_uri,
      }),
    });
    const r = await res.json().catch(() => ({}));
    return r.access_token
      ? answer(200, { access_token: r.access_token })
      : answer(400, { error: r.error ?? "GitHub refused", error_description: r.error_description });
  },
};
