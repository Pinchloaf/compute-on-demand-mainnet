// fix-ops-w1 lane R (V-03): judge-bench regression on committed fixtures (40 prompts per run, CPU only, no model needed).
// Pins today's measured behaviour of verify.judge() so a change to THRESHOLDS that lets substitutes through, or starts failing
// honest cross-hardware re-runs, shows up here. Full numbers: node/scripts/judge-bench/thresholds.json + README.
import test from "node:test";
import assert from "node:assert";
import path from "node:path";
import { fileURLToPath } from "node:url";
const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "../scripts/judge-bench/fixtures");

test("V-03 bench: judge() passes the honest CPU re-run far more often than a Q2_K or 0.5B substitute (fixtures)", async () => {
  const { load, pairResult } = await import("../scripts/judge-bench/score.mjs");
  const ref = load("q15_cuda", FIX), honest = pairResult(ref, load("q15_z640cpu", FIX));
  const q2k = pairResult(ref, load("q15-Q2K_cuda", FIX)), small = pairResult(ref, load("q05_boxcpu", FIX));
  assert.equal(honest.n, 40);
  assert.ok(honest.rate >= 0.85, "honest " + honest.rate);
  assert.ok(q2k.rate <= 0.35, "Q2_K substitute " + q2k.rate);
  assert.ok(small.rate <= 0.5, "0.5B substitute " + small.rate);
  const hit = (r) => r.rows.filter((x) => x.prefix >= 80 || x.identical).length / r.n;
  assert.ok(hit(honest) >= 0.6 && hit(q2k) <= 0.15 && hit(small) <= 0.15, "80-char identical prefix separates honest from substitutes");
});
test("V-03 bench: a 20-job window separates honest (91.5%/job) from the best substitute (43.5%/job) with < 1% error each way", async () => {
  const { windowRule } = await import("../scripts/judge-bench/score.mjs");
  const w = windowRule(20, 0.915, 0.435);
  assert.ok(w.falseFlag < 0.01 && w.miss < 0.01, JSON.stringify(w));
  const one = windowRule(1, 0.915, 0.435);
  assert.ok(one.worst > 0.05, "a single job cannot meet the target");
});
