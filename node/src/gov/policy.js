// Lane G voter policy (design 7.3): code over decoded on-chain fields; never a model reading text. The owner edits the
// file only through the approval page. Defaults: settings auto-yes only inside a narrow owner range, release = ask
// (never auto-yes), meta = auto-no, flags = ask; no auto vote while tainted or when the proposal is Challenged.
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_POLICY = {
  settings: { autoYesParams: ["tipBps", "disputeWindow", "verifyWindow", "appealWindow"], autoYesRange: [0.5, 2], increaseOnly: ["disputeWindow", "verifyWindow", "appealWindow"], requireAllReviewersPass: true, outsideRange: "no", otherwise: "ask" },
  release: "ask", // "ask" | "abstain" (never yes)
  meta: "no", // "no" | "ask"
  flag: "ask",
  maxAutoVotesPerDay: 10,
};

export function loadPolicy(home) {
  try {
    const p = JSON.parse(fs.readFileSync(path.join(home, "gov-policy.json"), "utf8"));
    return { ...DEFAULT_POLICY, ...p, settings: { ...DEFAULT_POLICY.settings, ...(p.settings || {}) } };
  } catch {
    return DEFAULT_POLICY;
  }
}

/**
 * Decide a vote. p: { cls (1..4), challenged, reviewOk, reviewers: { pass, fail }, decoded: decodeBatch output }
 * ctx: { tainted, autoVotesToday, ownerRange?: { [param]: [min, max] } }
 * Returns { decision: "yes"|"no"|"abstain"|"ask", why, auto: bool }.
 */
export function decide(p, policy = DEFAULT_POLICY, ctx = {}) {
  const ask = (why) => ({ decision: "ask", why, auto: false });
  if (!p || !p.decoded) return ask("no decoded payload");
  if (p.decoded.invalid) return { decision: "no", why: "the batch has an action that is not a governance call: " + p.decoded.actions.filter((a) => a.error).map((a) => a.error).join("; "), auto: true };
  // RT3-03: never vote on a payload that is not the on-chain batch; never AUTO-vote without the second-RPC check
  if (p.batchCheck && !p.batchCheck.ok) return { decision: "no", why: p.batchCheck.why, auto: true };
  const crossOk = !p.batchCheck || p.batchCheck.crossChecked;
  // A2-10: the current values (ratio, bounds, times) must have been read on both RPCs and agree; a disagreement abstains
  const sc = p.decoded.stateCheck;
  if (sc && sc.mismatches && sc.mismatches.length) return { decision: "abstain", why: "the two RPCs disagree on current values (" + sc.mismatches.join(", ") + "): abstaining", auto: false };
  const stateOk = !!(sc && sc.crossChecked);
  const kinds = new Set(p.decoded.kinds);
  // meta (G) first: never auto-yes
  if (p.cls === 3 || kinds.has("meta") || kinds.has("time") && p.decoded.actions.some((a) => a.kind === "time" && a.current != null && BigInt(a.value) < BigInt(a.current))) {
    if (policy.meta === "ask") return ask("meta / governance-rules change: the owner decides");
    return { decision: "no", why: "policy: meta changes are auto-no", auto: true };
  }
  if (ctx.tainted) return ask("the session read injected-looking peer text: no automatic vote");
  if (p.challenged) return ask("a reviewer posted a fail with evidence (Challenged): no automatic vote");
  if ((ctx.autoVotesToday || 0) >= (policy.maxAutoVotesPerDay ?? 10)) return ask("the daily automatic-vote limit is reached");
  if (p.cls === 2 || kinds.has("contract_set") || kinds.has("node_release")) {
    if (policy.release === "abstain") return { decision: "abstain", why: "policy: releases abstain unless the owner votes", auto: true };
    return ask("releases always need the owner's click (never auto-yes)");
  }
  if (p.cls === 4) return policy.flag === "no" ? { decision: "no", why: "policy", auto: true } : ask("flags need the owner");
  // settings (class S): params and raising times
  const s = policy.settings;
  for (const a of p.decoded.actions) {
    if (a.kind === "param" && a.boundsOk === false) return { decision: "no", why: a.param + " outside its hard bounds", auto: true };
    const own = ctx.ownerRange && ctx.ownerRange[a.param];
    if (own && a.kind === "param" && !(Number(a.value) >= own[0] && Number(a.value) <= own[1])) return { decision: s.outsideRange === "ask" ? "ask" : "no", why: a.param + " = " + a.value + " is outside the owner's range [" + own.join(", ") + "]", auto: s.outsideRange !== "ask" };
  }
  const reviewersOk = !s.requireAllReviewersPass || (p.reviewOk && (p.reviewers ? p.reviewers.fail === 0 : true));
  // RT1-17: a safety window may only be auto-yes'd upward; shortening one always goes to the owner
  const inc = DEFAULT_POLICY.settings.increaseOnly.concat(s.increaseOnly || []);
  const inAuto = p.decoded.actions.every((a) => a.kind === "param" && s.autoYesParams.includes(a.param) && a.ratio != null && a.ratio >= (inc.includes(a.param) ? Math.max(1, s.autoYesRange[0]) : s.autoYesRange[0]) && a.ratio <= s.autoYesRange[1]);
  if (inAuto && reviewersOk && !crossOk) return ask("the batch was not confirmed on a second RPC: " + p.batchCheck.why);
  if (inAuto && reviewersOk && !stateOk) return ask("the current values were not confirmed on a second RPC" + (sc && sc.why ? ": " + sc.why : ""));
  if (inAuto && reviewersOk) return { decision: "yes", why: "policy: " + p.decoded.actions.map((a) => a.param).join(", ") + " within x" + s.autoYesRange[0] + "..x" + s.autoYesRange[1] + " of the current value and every reviewer passed", auto: true };
  if (!reviewersOk) return ask("not every reviewer passed");
  return s.otherwise === "no" ? { decision: "no", why: "policy: outside the automatic range", auto: true } : ask("outside the automatic range: the owner decides");
}
