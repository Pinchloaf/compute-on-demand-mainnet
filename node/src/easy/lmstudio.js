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

/** Probe one URL. ok / models / authRequired / reason; never returns the API key. */
export async function probe(url, apiKey, { probeFn = BK.probeLmStudio } = {}) {
  const r = await probeFn({ enabled: true, url, ...(apiKey ? { apiKey } : {}) }, {}).catch((e) => ({ ok: false, reason: e.message }));
  const reason = r.reason || null;
  const authRequired = !!(reason && /requires an API key|HTTP 401|HTTP 403/.test(reason));
  const offline = !!(reason && /ECONNREFUSED|fetch failed|timeout|aborted/i.test(reason));
  return { url, ok: !!r.ok, models: r.ok ? r.models : [], details: r.ok ? r.details || {} : {}, authRequired, offline, reason: r.ok ? null : authRequired ? "LM Studio asks for an API token (Developer > Server Settings > Require Authentication). Paste the token." : offline ? "No LM Studio server answering here." : reason };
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
  const rank = (r) => (r.ok ? 0 : r.authRequired ? 1 : !r.offline ? 2 : 3);
  const found = [...all].sort((a, b) => rank(a) - rank(b));
  const best = found[0];
  return {
    found,
    best: best && (best.ok || best.authRequired || !best.offline) ? best : null,
    hint: best && best.ok ? null : best && best.authRequired ? best.reason : best && !best.offline ? `LM Studio answered but: ${best.reason}` : "LM Studio's server is not running. In LM Studio open the Developer tab, load a chat model and click Start Server, then press Detect again.",
  };
}
