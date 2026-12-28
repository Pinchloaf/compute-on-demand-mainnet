// Find LM Studio's local server: probe the usual ports (1234 = LM Studio's default, 1235 = a common second choice)
// plus a URL the user typed, and list the chat models that are LOADED (the same rule the seller uses, L-24).
import { BK } from "../shared.js";

export const DEFAULT_PORTS = [1234, 1235];

function normUrl(u) {
  const s = String(u || "").trim();
  if (!s) return null;
  const url = new URL(/^https?:\/\//i.test(s) ? s : `http://${s}`);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) throw Object.assign(new Error("LM Studio must run on this PC (127.0.0.1 / localhost)"), { code: "not_local" });
  return url.origin;
}

/** Probe one URL. ok / models / authRequired / compatible / reason; never returns the API key. */
export async function probe(url, apiKey, { probeFn = BK.probeLmStudio } = {}) {
  const r = await probeFn({ enabled: true, url, ...(apiKey ? { apiKey } : {}) }, {}).catch((e) => ({ ok: false, reason: e.message }));
  const reason = r.reason || null;
  const authRequired = !!(reason && /requires an API key|HTTP 401|HTTP 403/.test(reason));
  const offline = !!(reason && /ECONNREFUSED|fetch failed|timeout|aborted/i.test(reason));
  // compatible: a 2xx OpenAI/Ollama catalog (including an empty list) or a recognized empty/unloaded catalog.
  const compatible = !!(r.compatible || r.ok || (!offline && !authRequired && reason && /no chat model loaded/i.test(reason)));
  return { url, ok: !!r.ok, compatible, models: r.ok ? r.models : [], details: r.ok ? r.details || {} : {}, authRequired, offline, reason: r.ok ? null : authRequired ? "LM Studio asks for an API token (Developer > Server Settings > Require Authentication). Paste the token." : offline ? "No LM Studio server answering here." : reason };
}

/** Probe the default ports and an optional user URL; the best answer comes first. */
export async function detect({ url, apiKey, ports = DEFAULT_PORTS, probeFn } = {}) {
  const cand = [];
  const u = url ? normUrl(url) : null;
  if (u) cand.push(u);
  for (const p of ports) {
    const x = `http://127.0.0.1:${p}`;
    if (!cand.includes(x)) cand.push(x);
  }
  const all = await Promise.all(cand.map((c) => probe(c, apiKey, { probeFn })));
  const present = (r) => r.ok || r.authRequired || r.compatible;
  const rank = (r) => (r.ok ? 0 : r.authRequired ? 1 : r.compatible ? 2 : 3);
  const found = [...all].sort((a, b) => rank(a) - rank(b));
  const best = found[0];
  return {
    found,
    best: best && present(best) ? best : null,
    hint: best && best.ok ? null : best && best.authRequired ? best.reason : best && best.compatible ? `LM Studio answered but: ${best.reason}` : "LM Studio's server is not running. In LM Studio open the Developer tab, load a chat model and click Start Server, then reload this page.",
  };
}
