#!/usr/bin/env node
// V-03 judge bench (fix-ops-w1 lane R): does verify.judge() catch a provider that serves a smaller / lower-quant model than
// the job pins? Every pair compares a candidate run (the "provider") with a reference run of the claimed model (the
// verifier's re-run) on the same 200 deterministic prompts (temperature 0, seed 42, top_k 1, max_tokens 128).
//   node score.mjs [--out-dir out] [--json out/score.json] [--sweep]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { judge, THRESHOLDS, textSimilarity, contentOverlap } from "../../src/verify.js";
import { prompts } from "./prompts.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (k, d) => { const i = process.argv.indexOf("--" + k); return i > 0 ? process.argv[i + 1] : d; };
const dir = path.resolve(HERE, arg("out-dir", "out"));
const P = new Map(prompts().map((p) => [p.id, p]));

// claimed model -> reference run, honest re-runs (other hardware / backend), substitutes (what a cheating provider serves)
export const MATRIX = [
  { claimed: "qwen3-4b-instruct-2507 Q4_K_S", ref: "q3-4b_cuda",
    honest: ["q3-4b_z640cpu"],
    subs: [["q3-4b-Q2K_cuda", "same model, Q2_K requant (~1.6x smaller)"], ["q15_cuda", "qwen2.5-1.5b Q4_K_M (~2.3x smaller)"], ["q05_boxcpu", "qwen2.5-0.5b Q4_K_M (~6x smaller)"]] },
  { claimed: "qwen2.5-1.5b-instruct Q4_K_M", ref: "q15_cuda",
    honest: ["q15_z640cpu", "q15_boxcpu"],
    subs: [["q15-Q2K_cuda", "same model, Q2_K requant (~1.4x smaller)"], ["q05_boxcpu", "qwen2.5-0.5b Q4_K_M (~2.8x smaller)"]] },
];
export function load(label, from = dir) {
  const f = path.join(from, label + ".jsonl");
  if (!fs.existsSync(f)) return null;
  return new Map(fs.readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).map((r) => [r.id, r]));
}
export function args(p) { return { model: "pinned", messages: p.messages, temperature: 0, max_tokens: 128 }; }
export function pairResult(ref, cand, th = THRESHOLDS) {
  const byCat = {}; let n = 0, pass = 0; const fails = [], rows = [];
  for (const [id, c] of cand) {
    const r = ref.get(id), p = P.get(id);
    if (!r || !p) continue;
    const v = judge("llm_chat", args(p), { type: "text", text: c.text, finish_reason: c.finish_reason }, { type: "text", text: r.text }, th);
    n++; if (v.providerCorrect) pass++; else if (fails.length < 3) fails.push(id + ": " + v.detail);
    const k = byCat[p.cat] || (byCat[p.cat] = { n: 0, pass: 0 }); k.n++; if (v.providerCorrect) k.pass++;
    const ov = contentOverlap(c.text, r.text, p.messages.map((m) => m.content).join(" "));
    rows.push({ id, f1: ov.f1, cos: textSimilarity(c.text, r.text), identical: c.text === r.text, prefix: commonPrefix(c.text, r.text) });
  }
  return { n, pass, rate: n ? pass / n : null, byCat, fails, rows };
}
export function run(th = THRESHOLDS) {
  const out = [];
  for (const m of MATRIX) {
    const ref = load(m.ref); if (!ref) continue;
    for (const h of m.honest) { const c = load(h); if (c) out.push({ claimed: m.claimed, ref: m.ref, cand: h, kind: "honest", note: "same model, other hardware", ...pairResult(ref, c, th) }); }
    for (const [s, note] of m.subs) { const c = load(s); if (c) out.push({ claimed: m.claimed, ref: m.ref, cand: s, kind: "substitute", note, ...pairResult(ref, c, th) }); }
  }
  return out;
}

// ---- windowed verdict (per-job judging alone cannot meet honest >= 99% / substitute <= 5%; see README) ----
export const commonPrefix = (a, b) => { let i = 0; a = String(a); b = String(b); while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; };
function binomTail(n, p, kMin) { // P(X >= kMin), X ~ Bin(n, p)
  let s = 0, c = 1;
  for (let k = 0; k <= n; k++) { if (k > 0) c = (c * (n - k + 1)) / k; if (k >= kMin) s += c * p ** k * (1 - p) ** (n - k); }
  return s;
}
/** Best "flag the provider when fewer than t of the last n checked jobs pass" rule for a per-job pass probability of honest / substitute providers. */
export function windowRule(n, pHonest, pSub) {
  let best = null;
  for (let t = 0; t <= n; t++) {
    const falseFlag = 1 - binomTail(n, pHonest, t), miss = binomTail(n, pSub, t);
    const worst = Math.max(falseFlag, miss);
    if (!best || worst < best.worst) best = { n, t, falseFlag, miss, worst };
  }
  return best;
}
const pct = (x) => (x == null ? "-" : (100 * x).toFixed(1) + "%");
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const res = run();
  for (const r of res) {
    const ident = r.rows.filter((x) => x.identical).length;
    console.log([r.kind.padEnd(10), r.ref.padEnd(12), "<-", r.cand.padEnd(16), "judged correct", pct(r.rate).padStart(6), "(" + r.pass + "/" + r.n + ")", "identical text " + ident, Object.entries(r.byCat).map(([k, v]) => k + " " + v.pass + "/" + v.n).join(", ")].join(" "));
  }
  if (process.argv.includes("--sweep")) {
    console.log("\nsweep textContentF1Min (cosine min fixed " + THRESHOLDS.textCosineMin + "): honest worst / substitute best pass rate");
    for (const f of [0.4, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75, 0.8]) {
      const rr = run({ ...THRESHOLDS, textContentF1Min: f });
      const h = rr.filter((x) => x.kind === "honest"), s = rr.filter((x) => x.kind === "substitute");
      console.log("  F1 >= " + f.toFixed(2) + ": honest min " + pct(Math.min(...h.map((x) => x.rate))) + ", substitutes " + s.map((x) => x.cand + "@" + x.ref + " " + pct(x.rate)).join(", "));
    }
  }
  const MIN_N = Number(arg("min-n", 40)); // runs with fewer answers (e.g. an interrupted CPU run) are listed but not used for the aggregate
  const H = res.filter((x) => x.kind === "honest" && x.n >= MIN_N), S = res.filter((x) => x.kind === "substitute" && x.n >= MIN_N);
  const PREFIX = Number(arg("prefix-chars", 80));
  const hitRate = (r) => r.rows.filter((x) => x.prefix >= PREFIX || x.identical).length / r.rows.length;
  console.log("\naggregate over runs with >= " + MIN_N + " answers");
  const windows = [];
  let pH = null, pS = null, qH = null, qS = null;
  if (!H.length || !S.length) {
    console.log("insufficient data: need at least one honest run and one substitute run with >= " + MIN_N + " answers");
  } else {
    pH = Math.min(...H.map((x) => x.rate)); pS = Math.max(...S.map((x) => x.rate));
    qH = Math.min(...H.map(hitRate)); qS = Math.max(...S.map(hitRate));
    console.log("per job: judge() honest worst " + pct(pH) + ", substitute best " + pct(pS) + "; first " + PREFIX + " chars identical: honest worst " + pct(qH) + ", substitute best " + pct(qS));
    for (const n of [5, 10, 20]) {
      const a = windowRule(n, pH, pS), b = windowRule(n, qH, qS);
      windows.push({ n, judge: a, prefix: b });
      console.log("  window " + n + ": judge() flag if < " + a.t + " pass -> honest falsely flagged " + pct(a.falseFlag) + ", substitute missed " + pct(a.miss) + " | prefix flag if < " + b.t + " hits -> honest falsely flagged " + pct(b.falseFlag) + ", substitute missed " + pct(b.miss));
    }
  }
  for (const r of res) r.prefixHitRate = hitRate(r);
  const tj = arg("thresholds"); if (tj) fs.writeFileSync(path.resolve(HERE, tj), JSON.stringify({ note: "measured by node/scripts/judge-bench/score.mjs (fix-ops-w1 lane R); hand-off to lane N1 (verify.js / provider scoring). Per-job THRESHOLDS unchanged.", perJob: { thresholds: THRESHOLDS, honestWorst: pH, substituteBest: pS, prefixChars: PREFIX, prefixHonestWorst: qH, prefixSubstituteBest: qS }, windows, pairs: res.map((r) => ({ ref: r.ref, cand: r.cand, kind: r.kind, n: r.n, judgePass: r.rate, prefixHit: r.prefixHitRate })) }, null, 1) + "\n");
  const j = arg("json"); if (j) fs.writeFileSync(path.resolve(HERE, j), JSON.stringify(res.map(({ rows, ...x }) => x), null, 1));
}
