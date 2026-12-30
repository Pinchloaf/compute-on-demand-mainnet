// V-02 (FIX-PLAN lane N1): non-disputable jobs (provider without a dispute deposit, or disputable:false) cannot be
// challenged, so a provider that returns junk for them is paid at finalize with nothing to stop it. The buyer now audits
// them itself:
//  - every non-disputable result gets free plausibility checks (empty / looping / refusal-only text, wrong shape);
//  - a sample (25% of a provider's first 20 audited jobs, then 5%) gets a deep check: deterministic tools
//    (run_cpu_task) are recomputed locally and must match exactly;
//  - failures lower the provider in this buyer's ranking (price x penalty) and, after 3 failures that are more than half
//    of its audited jobs, exclude it locally. The run_job output carries "audit" so the agent / owner can rate_job it.
// Stats persist next to the buyer's other state (buyer-state.json) when a file is given.
import { createRequire } from "node:module";
import fs from "node:fs";

const require = createRequire(import.meta.url);
const JOBS = require("../../worker/lib/jobs.cjs");
const S = require("../../hub/lib/safety.cjs");

export const AUDIT = { rateNew: Number(process.env.COD_AUDIT_RATE_NEW ?? 0.25), rateOld: Number(process.env.COD_AUDIT_RATE ?? 0.05), newJobs: 20, blockAfter: 3 };

/** Free checks on any result. Returns { ok, reason }. */
export function plausible(tool, args, result) {
  if (!result || typeof result !== "object") return { ok: false, reason: "no result object" };
  if (tool === "llm_chat") {
    const hasTools = S.validateToolCalls(result.tool_calls);
    const t = typeof result.text === "string" ? result.text.trim() : "";
    if (!t && !hasTools) return { ok: false, reason: "empty completion" };
    if (!t && hasTools) return { ok: true };
    const words = t.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length >= 40) {
      const uniq = new Set(words).size;
      if (uniq / words.length < 0.08) return { ok: false, reason: "degenerate repetition (" + uniq + " distinct words of " + words.length + ")" };
    }
    if (/^(?:lorem ipsum|as an ai(?: language model)?,? i (?:cannot|can't)|i (?:cannot|can't) (?:help|assist) with that\.?)$/i.test(t)) return { ok: false, reason: "placeholder / refusal-only text" };
    return { ok: true };
  }
  if (tool === "run_cpu_task") {
    if (result.type !== "json" || !result.value || typeof result.value !== "object") return { ok: false, reason: "run_cpu_task result is not JSON" };
    return { ok: true };
  }
  return { ok: true };
}
// Canonical JSON: object key order is not significant in a provider's result, so a correct
// value serialized with keys in a different order must not fail the audit. Arrays keep
// their order (it is significant); scalars use JSON.stringify.
function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object") return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
  return JSON.stringify(v);
}

/** Deep check (sampled). Returns { ok, reason, kind } or null when this tool has no deep check. */
export function deepCheck(tool, args, result) {
  if (tool === "run_cpu_task") {
    let want;
    try { want = JOBS.cpuTask(args.task, String(args.input ?? "")); } catch { return null; }
    const same = canonical(want) === canonical(result && result.value);
    return { ok: same, kind: "recompute", reason: same ? undefined : "recomputed " + args.task + " locally: the provider's answer is wrong" };
  }
  return null;
}

export class AuditBook {
  constructor({ file = null, rand = Math.random, rates = AUDIT } = {}) {
    Object.assign(this, { file, rand, rates });
    this.by = new Map(); // wallet -> { n, deep, fails, last }
    if (file) try { for (const [w, s] of Object.entries(JSON.parse(fs.readFileSync(file, "utf8")).audit || {})) this.by.set(w, s); } catch {}
  }
  get(w) {
    const k = String(w || "").toLowerCase();
    if (!this.by.has(k)) this.by.set(k, { n: 0, deep: 0, fails: 0, last: null });
    return this.by.get(k);
  }
  sample(w) {
    const s = this.get(w);
    return this.rand() < (s.n < this.rates.newJobs ? this.rates.rateNew : this.rates.rateOld);
  }
  /** Audit one non-disputable result. */
  check(w, tool, args, result) {
    const s = this.get(w);
    let r = plausible(tool, args, result);
    let kind = "plausibility";
    if (r.ok && this.sample(w)) {
      const d = deepCheck(tool, args, result);
      if (d) { r = d; kind = d.kind; s.deep++; }
    }
    s.n++;
    if (!r.ok) s.fails++;
    s.last = { at: new Date().toISOString(), ok: r.ok, reason: r.reason || null, kind };
    this.save();
    return { checked: kind, ok: r.ok, ...(r.reason ? { reason: r.reason } : {}), providerAudits: { jobs: s.n, failed: s.fails } };
  }
  /** A failure found outside check() (e.g. a hard validation failure on a non-disputable job). */
  fail(w, reason) {
    const s = this.get(w);
    s.n++;
    s.fails++;
    s.last = { at: new Date().toISOString(), ok: false, reason, kind: "validation" };
    this.save();
    return { checked: "validation", ok: false, reason, providerAudits: { jobs: s.n, failed: s.fails } };
  }
  /** Multiplier on the provider's price when ranking accepts (1 = no penalty; Infinity = excluded locally). */
  penalty(w) {
    const s = this.by.get(String(w || "").toLowerCase());
    if (!s || !s.fails) return 1;
    if (s.fails >= this.rates.blockAfter && s.fails / Math.max(1, s.n) > 0.5) return Infinity;
    return 1 + 0.5 * s.fails;
  }
  save() {
    if (!this.file) return;
    try {
      let doc = {};
      try { doc = JSON.parse(fs.readFileSync(this.file, "utf8")); } catch {}
      doc.audit = Object.fromEntries(this.by);
      fs.writeFileSync(this.file + ".tmp", JSON.stringify(doc), { mode: 0o600 });
      fs.renameSync(this.file + ".tmp", this.file);
    } catch {}
  }
}
