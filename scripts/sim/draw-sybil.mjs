#!/usr/bin/env node
// C-02 (lane C, fix plan 2026-12-12): Sybil capture of the dispute-verifier pool, in units of the job amount A.
// Formulas from docs/verifier-economics.md (H1 as shipped): cover = 2A + 2b, b = 10% A, f = b / 2. The attacker is a
// buyer that challenges honest work with k verifier wallets among h honest ones (all eligible: staked, older than
// verifierMinAge, free stake >= cover). Draws are without replacement (V2 != V1, V3 != V1, V2), exactly as the contract.
// D1 launch guard: the arbiter (Safe) reviews flagged verdicts and overturns a false one with probability d inside the
// appeal window (also after a captured V2 agreed); every attacker verifier on the losing side loses its cover.
//   node scripts/sim/draw-sybil.mjs [--mc 200000]      prints the launch table (exact + Monte-Carlo check)
export const P = { b: 0.1, f: 0.05, cover: 2.2, q: 0.95 };

/** Exact expected gain per challenge for the attacking buyer. guard: arbiter detection probability d (0 = no guard). */
export function attackerEV(h, k, { d = 0, q = P.q, b = P.b, f = P.f, cover = P.cover } = {}) {
  const n = h + k;
  if (k <= 0) return -b;
  const win = 1 + f; // job free + V1's fee stays with the attacker
  const pV1 = k / n;
  const pV2 = n > 1 ? (k - 1) / (n - 1) : 0; // V2 attacker given V1 attacker
  const pV3 = n > 2 ? (k - 1) / (n - 2) : 0; // V3 attacker given V1 attacker, V2 honest
  // V1 attacker rules falsely. The arbiter catches it with probability d (before or after the appeal).
  const caughtNoV2 = win - cover; // only V1 slashed
  let evV1;
  {
    // no appeal: the verdict stands unless the arbiter catches it
    const noAppeal = d * caughtNoV2 + (1 - d) * win;
    // appeal: V2 attacker agrees (appeal fails, +b from the appeal bond) unless the arbiter overturns (V1 and V2 slashed)
    const v2Att = d * (win - 2 * cover) + (1 - d) * (win + b);
    // V2 honest: V3 attacker -> upheld (V2's slash goes to the protocol) unless the arbiter overturns; V3 honest -> overturned
    const v3Att = d * caughtNoV2 + (1 - d) * (win + b);
    const v2Hon = pV3 * v3Att + (1 - pV3) * caughtNoV2;
    const appeal = pV2 * v2Att + (1 - pV2) * v2Hon;
    evV1 = q * appeal + (1 - q) * noAppeal;
  }
  return pV1 * evV1 + (1 - pV1) * -b;
}

/** Monte-Carlo estimate of the same game (draw by draw), to check the closed form. */
export function attackerEVmc(h, k, { d = 0, q = P.q, b = P.b, f = P.f, cover = P.cover, runs = 100000, seed = 1 } = {}) {
  let s = seed >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
  const pick = (pool) => pool.splice(Math.floor(rnd() * pool.length), 1)[0];
  let tot = 0;
  for (let r = 0; r < runs; r++) {
    const pool = Array.from({ length: h + k }, (_, i) => i < k); // true = attacker
    if (!pick(pool)) { tot -= b; continue; }
    const win = 1 + f;
    const caught = rnd() < d;
    if (rnd() >= q) { tot += caught ? win - cover : win; continue; }
    const v2 = pick(pool);
    if (v2) { tot += caught ? win - 2 * cover : win + b; continue; }
    const v3 = pick(pool);
    tot += v3 && !caught ? win + b : win - cover;
  }
  return tot / runs;
}

/** Smallest attacker share p (infinite pool) at which the game breaks even without the guard. */
export function breakEvenShare(opts = {}) {
  let lo = 0, hi = 1;
  const ev = (p) => attackerEV(1e6 * (1 - p), 1e6 * p, opts);
  for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (ev(m) < 0) lo = m; else hi = m; }
  return lo;
}

/** C-01: the bribe a first verifier needs to rule falsely (it loses its cover if caught), and what the briber can pay. */
export function bribe(pShare, { d = 0, q = P.q, b = P.b, f = P.f, cover = P.cover } = {}) {
  // caught: provider appeals and the honest V2 and V3 overturn, or the arbiter overturns
  const overturn = q * (1 - pShare) * (1 - pShare);
  const caught = overturn + (1 - overturn) * d;
  const v1Needs = caught * cover; // V1's fee f is paid either way, so the bribe must cover the expected slash
  // Money settled by the first verdict is never moved again: a briber-buyer keeps the refund (A, bond back) even when
  // the verdict is overturned later (V1's slashed cover compensates the provider). So it can pay up to A.
  const briberGain = 1;
  // p + epsilon panel bribe (V1 and an agreeing V2 bought): without the guard an agreeing V2 closes the appeal and
  // nobody is slashed; with the guard each bought verifier loses its cover with probability d.
  const panelNeeds = 2 * d * cover;
  return { caught, v1Needs, briberMax: briberGain, feasible: briberGain > v1Needs, panelNeeds, panelFeasible: briberGain > panelNeeds };
}

export const LAUNCH = { minAgeTestnet: "1 h", minAgePilot: "1 day", minAgeMainnet: ">= 7 days", perJobCapUsdc: 10 };

export function launchTable({ pools = [3, 5, 10, 25, 50], d = 1 } = {}) {
  const rows = [];
  for (const h of pools) {
    for (const k of [1, 2, 3, 4, 5]) {
      const share = k / (h + k);
      rows.push({ h, k, share, noGuard: attackerEV(h, k), guard: attackerEV(h, k, { d }), capital: k * P.cover });
    }
  }
  return rows;
}

if (import.meta.url === "file://" + process.argv[1]) {
  const a = process.argv.slice(2);
  const runs = Number(a[a.indexOf("--mc") + 1] || 0) || 200000;
  const pct = (x) => (100 * x).toFixed(1) + "%";
  const f = (x) => (x >= 0 ? "+" : "") + x.toFixed(3);
  console.log("break-even attacker share without the guard (infinite pool): " + pct(breakEvenShare()));
  console.log("| honest h | attacker k | share | EV no guard (A) | MC check | EV with guard d=1 (A) | stake at risk (A) |");
  console.log("|---|---|---|---|---|---|---|");
  for (const r of launchTable()) console.log("| " + r.h + " | " + r.k + " | " + pct(r.share) + " | " + f(r.noGuard) + " | " + f(attackerEVmc(r.h, r.k, { runs })) + " | " + f(r.guard) + " | " + r.capital.toFixed(1) + " |");
  console.log("\nC-01 bribe of the first verifier (units of A), provider auto-appeals with q = 0.95:");
  console.log("| attacker share of V2/V3 | P(caught) no guard | bribe V1 needs (break-even) | feasible (briber pays <= A) | guard d=0.5: V1 needs | guard d=1: V1 needs |");
  console.log("|---|---|---|---|---|---|");
  for (const p of [0.1, 0.2, 0.3, 0.4, 0.5]) {
    const x = bribe(p), g = bribe(p, { d: 0.5 }), g1 = bribe(p, { d: 1 });
    console.log("| " + pct(p) + " | " + pct(x.caught) + " | " + x.v1Needs.toFixed(2) + "A | " + (x.feasible ? "YES" : "no") + " | " + g.v1Needs.toFixed(2) + "A | " + g1.v1Needs.toFixed(2) + "A |");
  }
  console.log("panel bribe (V1 + agreeing V2): no guard " + bribe(0).panelNeeds.toFixed(2) + "A (nobody is slashed), guard d=0.5 " + bribe(0, { d: 0.5 }).panelNeeds.toFixed(2) + "A, d=1 " + bribe(0, { d: 1 }).panelNeeds.toFixed(2) + "A");
}
