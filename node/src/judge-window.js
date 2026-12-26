// Steering 2026-12-12 (Darren): text-judge results are scored per provider over a ROLLING WINDOW, never one check at a time.
// The bench (node/scripts/judge-bench, thresholds.json) measured honest cross-hardware re-runs of the same model passing the
// per-job text judge only 91.5-97.5% of the time, so one failed comparison is noise, not proof. A provider is FLAGGED (and
// only then ruled wrong / ranked down) when, in this node's own recent checks of it:
//   - fewer than 15 of its last 20 text-judge checks passed, or
//   - fewer than 4 of its last 10 results matched the re-run on the first 80 characters (greedy decoding at temperature 0
//     gives the same opening on honest hardware; a substituted or quantised model almost never does).
// The numbers come from thresholds.json (windows[n=20].judge.t, windows[n=10].prefix.t, perJob.prefixChars).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const THRESHOLDS_FILE = path.join(HERE, "..", "scripts", "judge-bench", "thresholds.json");

/** Window rules from thresholds.json (falls back to the measured values if the file is missing). */
export function loadWindowRules(file = THRESHOLDS_FILE) {
  const rules = { judgeN: 20, judgeMin: 15, prefixN: 10, prefixMin: 4, prefixChars: 80 };
  try {
    const t = JSON.parse(fs.readFileSync(file, "utf8"));
    const w20 = (t.windows || []).find((w) => w.n === 20);
    const w10 = (t.windows || []).find((w) => w.n === 10);
    if (w20 && w20.judge && Number.isInteger(w20.judge.t)) rules.judgeMin = w20.judge.t;
    if (w10 && w10.prefix && Number.isInteger(w10.prefix.t)) rules.prefixMin = w10.prefix.t;
    if (t.perJob && Number.isInteger(t.perJob.prefixChars)) rules.prefixChars = t.perJob.prefixChars;
  } catch {}
  return rules;
}

const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
/** Do the two answers open with the same first N characters (whitespace-normalised)? */
export function prefixMatch(a, b, chars = 80) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  const n = Math.min(chars, x.length, y.length);
  if (n < Math.min(chars, 16)) return x === y; // very short answers: whole text
  return x.slice(0, n) === y.slice(0, n);
}

export class JudgeWindow {
  constructor({ file = null, rules = loadWindowRules() } = {}) {
    this.file = file;
    this.rules = rules;
    this.by = new Map(); // wallet -> { judge: [0|1...], prefix: [0|1...] }
    if (file) try { for (const [w, s] of Object.entries(JSON.parse(fs.readFileSync(file, "utf8")).windows || {})) this.by.set(w, { judge: (s.judge || []).slice(-rules.judgeN), prefix: (s.prefix || []).slice(-rules.prefixN) }); } catch {}
  }
  #get(w) {
    const k = String(w || "").toLowerCase();
    if (!this.by.has(k)) this.by.set(k, { judge: [], prefix: [] });
    return this.by.get(k);
  }
  /** Record one text comparison. */
  record(w, { judgePass, prefixHit }) {
    const s = this.#get(w);
    s.judge.push(judgePass ? 1 : 0);
    s.prefix.push(prefixHit ? 1 : 0);
    if (s.judge.length > this.rules.judgeN) s.judge.splice(0, s.judge.length - this.rules.judgeN);
    if (s.prefix.length > this.rules.prefixN) s.prefix.splice(0, s.prefix.length - this.rules.prefixN);
    this.save();
    return this.status(w);
  }
  /** { judge: {n, pass}, prefix: {n, hit}, flagged, reasons }. A window counts only once it is full. */
  status(w) {
    const s = this.by.get(String(w || "").toLowerCase()) || { judge: [], prefix: [] };
    const r = this.rules;
    const pass = s.judge.reduce((a, x) => a + x, 0), hit = s.prefix.reduce((a, x) => a + x, 0);
    const reasons = [];
    if (s.judge.length >= r.judgeN && pass < r.judgeMin) reasons.push(pass + " of the last " + r.judgeN + " text-judge checks passed (needs " + r.judgeMin + ")");
    if (s.prefix.length >= r.prefixN && hit < r.prefixMin) reasons.push(hit + " of the last " + r.prefixN + " answers matched the re-run on the first " + r.prefixChars + " characters (needs " + r.prefixMin + ")");
    return { judge: { n: s.judge.length, pass }, prefix: { n: s.prefix.length, hit }, flagged: reasons.length > 0, reasons };
  }
  save() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.file + ".tmp", JSON.stringify({ v: 1, windows: Object.fromEntries(this.by) }), { mode: 0o600 });
      fs.renameSync(this.file + ".tmp", this.file);
    } catch {}
  }
}

/** Is this verdict a text-similarity judgement (the only kind the window softens)? Empty / missing / wrong-model results
 *  are objective and stay as they are. */
export function isTextJudgement(v) {
  return !!v && v.method === "content-overlap" && v.verifiable === true && !/^empty or non-text/.test(String(v.detail || ""));
}

/**
 * Apply the window to one verdict on a provider's text result. Records the check, and turns a failed similarity check
 * into "not penalised" unless the provider's window is flagged. Returns the (possibly changed) verdict with a window note.
 */
export function applyTextWindow(win, wallet, verdict, providedText, mineText) {
  if (!win || !isTextJudgement(verdict)) return verdict;
  const st = win.record(wallet, { judgePass: !!verdict.providerCorrect, prefixHit: prefixMatch(providedText, mineText, win.rules.prefixChars) });
  const note = "window: " + st.judge.pass + "/" + st.judge.n + " judge passes, " + st.prefix.hit + "/" + st.prefix.n + " prefix matches";
  if (verdict.providerCorrect) return { ...verdict, window: st, detail: verdict.detail + "; " + note };
  if (st.flagged) return { ...verdict, window: st, detail: verdict.detail + "; provider flagged by its rolling window: " + st.reasons.join("; ") };
  return { ...verdict, providerCorrect: true, softened: true, window: st, detail: verdict.detail + "; a single failed text-judge check is not penalised (" + note + ")" };
}
