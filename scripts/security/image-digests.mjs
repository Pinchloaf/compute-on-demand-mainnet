#!/usr/bin/env node
// D-06 (fix-ops-w1): do the approved image tags still point at the digests hosting.cjs pins? Weekly CI runs this; drift means
// upstream pushed a new image under the tag (routine rebuild or a compromise): review it (trivy job) and bump the pin by hand.
//   node scripts/security/image-digests.mjs   (exit 1 on drift or lookup failure)
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const { APPROVED_IMAGES } = require(path.join(ROOT, "worker/lib/hosting.cjs"));

export function hubUrl(name) {
  const [repo, tag] = name.split(":");
  return "https://hub.docker.com/v2/repositories/" + (repo.includes("/") ? repo : "library/" + repo) + "/tags/" + tag;
}
/** [{ image, pinned, current, ok, error? }] for every approved image; fetchJson(url) -> parsed body. */
export async function check(fetchJson, images = APPROVED_IMAGES) {
  const out = [];
  for (const [image, e] of Object.entries(images)) {
    try {
      const j = await fetchJson(hubUrl(image));
      out.push({ image, pinned: e.digest, current: j && j.digest, ok: !!(j && j.digest) && j.digest === e.digest });
    } catch (err) { out.push({ image, pinned: e.digest, current: null, ok: false, error: String(err.message || err) }); }
  }
  return out;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = await check(async (u) => { const r = await fetch(u, { signal: AbortSignal.timeout(20000) }); if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); });
  for (const r of res) console.log((r.ok ? "ok    " : "DRIFT ") + r.image + " pinned " + r.pinned + (r.ok ? "" : " now " + (r.current || r.error)));
  process.exit(res.every((r) => r.ok) ? 0 : 1);
}
