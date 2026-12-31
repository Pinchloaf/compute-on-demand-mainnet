// Multi-job batches: many pieces, one budget, per-piece escrow, redo on failure, optional replicate-k consensus.
//
// A batch is a durable record (<home>/batches/<batchId>.json) that is rewritten after every state change, so a
// restarted buyer resumes it (BatchRunner.resumeAll): in-flight escrows are picked up again (the provider is
// asked for the result it already committed, or run is re-sent if it never arrived), pending refunds and
// disputes keep being settled, and finished pieces are never paid twice.
//
// Every piece attempt is a normal Buyer.runJob (own bid, own escrow). The batch adds:
//  - budget:  spent (escrows not yet refunded) + reserved (max bid of attempts in flight) never exceeds budgetUsd;
//  - redo:    an attempt that fails (no delivery -> refund after the deadline, challenged/invalid, empty, no
//             offers) is reposted excluding the provider that failed it, up to maxRetries redos per piece;
//             a provider with `strikeLimit` failures in the batch is skipped for every piece;
//  - spread:  among accepted offers, effective price x (1 + spreadWeight x pieces the provider already has);
//  - replicate k: k escrows with k distinct providers; the majority answer wins; agreeing jobs are released,
//             dissenters are challenged (deterministic tools) or left unreleased for the agent to judge.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { QualityPrefs } from "./quality.js";

export const BATCH = { maxPieces: 200, defaultConcurrency: 3, maxConcurrency: 8, defaultRetries: 2, maxRetries: 5, maxReplicate: 5, strikeLimit: 2, spreadWeight: 0.25, maxWaitSec: 55 };
const DETERMINISTIC = new Set(["run_cpu_task"]); // a dissenting replica of these can be proven wrong by a verifier re-run
const r6 = (x) => Math.round(x * 1e6) / 1e6;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sleepUnref = (ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); }); // background settling must not keep a process alive
const lc = (x) => String(x || "").toLowerCase();
const err = (m, code) => Object.assign(new Error(m), { code });
export const newBatchId = () => "b" + crypto.randomBytes(8).toString("hex");
export const safeBatchId = (id) => (/^b[0-9a-f]{16}$/.test(String(id || "")) ? String(id) : null);
export const resultDigest = (result) => crypto.createHash("sha256").update(JSON.stringify(result)).digest("hex");
const jsonReplacer = (k, v) => (typeof v === "bigint" ? v.toString() : v);

export function isEmptyResult(result) {
  if (result == null) return true;
  if (result.type === "text") {
    if (Array.isArray(result.tool_calls) && result.tool_calls.length > 0) return false;
    return !String(result.text ?? "").trim();
  }
  if (result.type === "json") return result.value == null;
  return false;
}
const OK_STATES = new Set(["paid", "committed"]); // attempt produced a usable result
/** USDC an attempt still has out: locked escrow not yet refunded (a won dispute returns it). */
export const attemptSpend = (a) => (a.jobId ? Math.max(0, r6((a.priceUsd || 0) - (a.refundedUsd || 0))) : 0);

export function normalizeSpec(a = {}) {
  const pieces = Array.isArray(a.pieces) ? a.pieces : null;
  if (!pieces || !pieces.length) throw err("pieces must be a non-empty array of { tool, args }", "bad_batch");
  if (pieces.length > BATCH.maxPieces) throw err(`at most ${BATCH.maxPieces} pieces per batch`, "bad_batch");
  const budgetUsd = Number(a.budget_usd ?? a.budgetUsd);
  if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) throw err("budget_usd (total, in USDC) is required and must be > 0", "bad_batch");
  const num = (v, d, lo, hi) => (v == null || v === "" ? d : Math.min(hi, Math.max(lo, Math.floor(Number(v)) || lo)));
  const maxPer = a.max_per_piece_usd ?? a.maxPerPieceUsd;
  if (maxPer != null && !(Number(maxPer) > 0)) throw err("max_per_piece_usd must be > 0", "bad_batch");
  const replicate = num(a.replicate, 1, 1, BATCH.maxReplicate);
  return {
    budgetUsd, maxPerPieceUsd: maxPer != null ? Number(maxPer) : null,
    concurrency: num(a.concurrency, BATCH.defaultConcurrency, 1, BATCH.maxConcurrency),
    maxRetries: num(a.max_retries ?? a.maxRetries, BATCH.defaultRetries, 0, BATCH.maxRetries),
    replicate, spread: a.spread !== false, trustedOnly: !!(a.trusted_only ?? a.trustedOnly), disputable: (a.disputable ?? null) == null ? null : a.disputable !== false, release: a.release !== false,
    requireEncryption: (a.require_encryption ?? a.requireEncryption ?? null) == null ? null : (a.require_encryption ?? a.requireEncryption) !== false, confidentialOnly: !!(a.confidential_only ?? a.confidentialOnly), private: !!a.private,
    ttlSec: a.ttl_sec ?? a.ttlSec ?? null, deadlineSec: a.deadline_sec ?? a.deadlineSec ?? null,
    quality: { minStars: a.min_stars ?? a.minStars ?? null, strict: a.strict == null ? null : !!a.strict, block: [].concat(a.block || []) },
    pieces: pieces.map((p, i) => {
      if (!p || typeof p.tool !== "string" || !p.tool) throw err(`piece ${i}: tool is required`, "bad_batch");
      const rep = p.replicate != null ? num(p.replicate, replicate, 1, BATCH.maxReplicate) : replicate;
      if (p.max_price_usd != null && !(Number(p.max_price_usd) > 0)) throw err(`piece ${i}: max_price_usd must be > 0`, "bad_batch");
      return { tool: p.tool, args: p.args && typeof p.args === "object" ? p.args : {}, want: p.want || {}, replicate: rep, maxPerPieceUsd: p.max_price_usd != null ? Number(p.max_price_usd) : null };
    }),
  };
}

export class BatchStore {
  constructor(dir) {
    this.dir = dir;
  }
  file(id) {
    const s = safeBatchId(id);
    return s ? path.join(this.dir, s + ".json") : null;
  }
  read(id) {
    const f = this.file(id);
    try {
      return f ? JSON.parse(fs.readFileSync(f, "utf8")) : null;
    } catch {
      return null;
    }
  }
  write(b) {
    const f = this.file(b.batchId);
    fs.mkdirSync(this.dir, { recursive: true });
    const tmp = f + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(b, jsonReplacer), { mode: 0o600 });
    fs.renameSync(tmp, f);
  }
  list() {
    try {
      return fs.readdirSync(this.dir).filter((n) => /^b[0-9a-f]{16}\.json$/.test(n)).map((n) => this.read(n.slice(0, -5))).filter(Boolean).sort((a, b) => b.createdAt - a.createdAt);
    } catch {
      return [];
    }
  }
}

export class BatchRunner {
  constructor({ buyer, dir, log = () => {}, retryDelayMs = 3000, settleEveryMs = 4000, spreadWeight = BATCH.spreadWeight, strikeLimit = BATCH.strikeLimit }) {
    Object.assign(this, { buyer, log, retryDelayMs, settleEveryMs, spreadWeight, strikeLimit });
    this.store = new BatchStore(dir);
    this.live = new Map(); // batchId -> { rec, done: Promise, settling: Timer }
  }

  // ---------------------------------------------------------------- public API
  start(input) {
    const spec = normalizeSpec(input);
    this.buyer.wallet.authorizeSpend(Math.min(spec.budgetUsd, spec.maxPerPieceUsd ?? spec.budgetUsd)); // fail early on the owner's caps
    const rec = {
      batchId: newBatchId(), label: input.label ? String(input.label).slice(0, 80) : undefined, createdAt: Date.now(), status: "running", resumes: 0,
      spec: { ...spec, pieces: undefined, pieceCount: spec.pieces.length },
      pieces: spec.pieces.map((p, index) => ({ index, tool: p.tool, args: p.args, want: p.want, maxPerPieceUsd: p.maxPerPieceUsd, replicate: p.replicate, status: "pending", excluded: [], slots: Array.from({ length: p.replicate }, (_, r) => ({ r, status: "pending", retries: 0, attempts: [] })) })),
      strikes: {}, events: [],
    };
    this.#event(rec, `batch started: ${rec.pieces.length} pieces, budget $${spec.budgetUsd}`);
    this.#save(rec);
    this.#launch(rec);
    return this.get(rec.batchId);
  }
  resumeAll() {
    const out = [];
    for (const rec of this.store.list()) {
      if (this.live.has(rec.batchId)) continue;
      if (rec.status === "running" || this.#pendingSettle(rec)) {
        rec.resumes = (rec.resumes || 0) + 1;
        if (rec.status === "running") this.#event(rec, "buyer restarted: resuming");
        this.#launch(rec, { resume: true });
        out.push(rec.batchId);
      }
    }
    return out;
  }
  /** Resume one batch from disk if it was running when the process died (called by batch_result). */
  adopt(batchId) {
    if (this.live.has(batchId)) return true;
    const rec = this.store.read(batchId);
    if (rec && (rec.status === "running" || this.#pendingSettle(rec))) {
      rec.resumes = (rec.resumes || 0) + 1;
      this.#launch(rec, { resume: true });
      return true;
    }
    return false;
  }
  async wait(batchId, ms) {
    const l = this.live.get(batchId);
    if (!l || ms <= 0) return;
    let t;
    await Promise.race([l.done, new Promise((r) => (t = setTimeout(r, Math.min(ms, BATCH.maxWaitSec * 1000))))]);
    clearTimeout(t);
  }
  cancel(batchId) {
    const l = this.live.get(batchId);
    const rec = l ? l.rec : this.store.read(batchId);
    if (!rec) throw err("unknown batch", "unknown_batch");
    if (rec.status !== "running") return this.get(batchId);
    rec.cancelRequested = true;
    for (const p of rec.pieces) for (const s of p.slots) if (s.status === "pending") s.status = "cancelled";
    this.#event(rec, "cancel requested: pieces not started are cancelled; escrows already locked finish or refund");
    this.#save(rec);
    return this.get(batchId);
  }
  list() {
    return this.store.list().map((r) => this.#summary(this.live.get(r.batchId)?.rec || r, { pieces: false }));
  }
  /** Summary of a batch; per-piece text capped at maxChars. { piece, full } returns one piece's raw result. */
  get(batchId, { maxChars = 4000, includeResults = true, piece = null, full = false } = {}) {
    const l = this.live.get(batchId);
    const rec = l ? l.rec : this.store.read(batchId);
    if (!rec) return { status: "unknown", batchId, note: "No stored batch with this id." };
    const s = this.#summary(rec, { maxChars, includeResults });
    if (piece != null) {
      const p = rec.pieces[Number(piece)];
      if (!p) throw err(`no piece ${piece}`, "bad_piece");
      const showFull = !!full && includeResults;
      return { batchId, piece: Number(piece), status: p.status, result: includeResults ? (showFull ? p.result : renderResult(p.result, maxChars)) : undefined, detail: showFull ? p : previewPiece(p, maxChars, includeResults) };
    }
    return s;
  }

  // ---------------------------------------------------------------- accounting
  #spent(rec) {
    let t = 0;
    for (const p of rec.pieces) for (const s of p.slots) for (const a of s.attempts) t += attemptSpend(a);
    return r6(t);
  }
  #reserved(rec) {
    let t = 0;
    for (const p of rec.pieces) for (const s of p.slots) for (const a of s.attempts) if (!a.jobId && (a.state === "bidding" || a.state === "picked")) t += a.bidMaxUsd || 0;
    return r6(t);
  }
  #pendingSettle(rec) {
    return rec.pieces.some((p) => p.slots.some((s) => s.attempts.some((a) => a.settle && !a.settled)));
  }
  #load(rec, wallet) {
    let n = 0;
    for (const p of rec.pieces) for (const s of p.slots) for (const a of s.attempts) if (lc(a.wallet) === lc(wallet) && (a.state === "picked" || a.state === "funded" || OK_STATES.has(a.state))) n++;
    return n;
  }
  #summary(rec, { maxChars = 4000, includeResults = true, pieces = true } = {}) {
    const c = { total: rec.pieces.length, done: 0, failed: 0, running: 0, pending: 0, cancelled: 0 };
    for (const p of rec.pieces) c[p.status] = (c[p.status] || 0) + 1;
    const spent = this.#spent(rec), reserved = this.#reserved(rec);
    let refunded = 0, attempts = 0, redos = 0, pendingSettlements = 0;
    for (const p of rec.pieces) for (const s of p.slots) {
      redos += Math.max(0, s.attempts.filter((a) => a.state !== "abandoned").length - 1);
      for (const a of s.attempts) { attempts++; refunded += a.refundedUsd || 0; if (a.settle && !a.settled) pendingSettlements++; }
    }
    const out = {
      batchId: rec.batchId, label: rec.label, status: rec.status, createdAt: rec.createdAt, finishedAt: rec.finishedAt, resumes: rec.resumes || 0,
      progress: c, attempts, redos, pendingSettlements,
      budget: { totalUsd: rec.spec.budgetUsd, spentUsd: spent, reservedUsd: reserved, remainingUsd: r6(rec.spec.budgetUsd - spent - reserved), refundedUsd: r6(refunded), maxPerPieceUsd: rec.spec.maxPerPieceUsd },
      strikes: rec.strikes, events: rec.events.slice(-12),
    };
    if (rec.status === "running") out.note = "Batch is still running; call batch_result with this batchId again. It keeps running in the background and survives a restart; do not start the same batch again (you would pay twice).";
    else if (out.pendingSettlements) out.note = `${out.pendingSettlements} escrow(s) from failed attempts are still being refunded / settled in the background; spentUsd drops when they return.`;
    if (pieces) {
      out.pieces = rec.pieces.map((p) => {
        const paid = p.slots.flatMap((s) => s.attempts).filter((a) => a.state === "paid");
        return { index: p.index, tool: p.tool, status: p.status, replicate: p.replicate > 1 ? p.replicate : undefined, attempts: p.slots.reduce((n, s) => n + s.attempts.length, 0), providers: [...new Set(p.slots.flatMap((s) => s.attempts).filter((a) => a.wallet && a.jobId).map((a) => a.wallet))], paidFrom: paid.map((a) => ({ jobId: a.jobId, wallet: a.wallet, priceUsd: a.priceUsd })), reason: p.reason, consensus: p.consensus, ...(includeResults && p.status === "done" ? { result: renderResult(p.result, maxChars) } : {}) };
      });
      if (includeResults) out.results = rec.pieces.map((p) => (p.status === "done" ? renderResult(p.result, maxChars) : null));
    }
    return out;
  }

  // ---------------------------------------------------------------- persistence / events
  #save(rec) {
    rec.updatedAt = Date.now();
    this.store.write(rec);
  }
  #event(rec, msg) {
    rec.events.push({ t: Date.now(), msg });
    if (rec.events.length > 200) rec.events.splice(0, rec.events.length - 200);
    this.log(`[batch ${rec.batchId}] ${msg}`);
  }

  // ---------------------------------------------------------------- driver
  #launch(rec, { resume = false } = {}) {
    const l = { rec, settling: null };
    l.done = new Promise((r) => (l.resolveDone = r)); // resolves when every piece is final (refund / dispute settling continues after)
    this.live.set(rec.batchId, l);
    this.#drive(rec, resume).catch((e) => { this.#event(rec, "driver error: " + (e.stack || e.message)); }).finally(() => l.resolveDone());
    return l;
  }
  async #drive(rec, resume) {
    const l = this.live.get(rec.batchId);
    // attempts that were only bidding when the process died locked nothing: abandon them
    for (const p of rec.pieces) for (const s of p.slots) for (const a of s.attempts) if (a.state === "bidding" || a.state === "picked") { if (!a.jobId) { a.state = "abandoned"; a.endedAt = Date.now(); } else a.state = "funded"; }
    for (const p of rec.pieces) if (p.status === "done" && p.replicate > 1) p.finishing = this.#payConsensus(rec, p); // finish a consensus payout the old process did not
    this.#save(rec);
    l.settling = setInterval(() => this.#settle(rec).catch((e) => this.log("[batch] settle: " + e.message)), this.settleEveryMs);
    if (l.settling.unref) l.settling.unref();
    const queue = [];
    for (const p of rec.pieces) for (const s of p.slots) if (s.status === "pending" || s.status === "running") queue.push([p, s]);
    queue.sort((x, y) => (y[1].attempts.some((a) => a.state === "funded") - x[1].attempts.some((a) => a.state === "funded")) || x[0].index - y[0].index || x[1].r - y[1].r); // in-flight escrows first
    const worker = async () => {
      for (;;) {
        const item = queue.shift();
        if (!item) return;
        const [p, s] = item;
        if (s.status === "cancelled") { this.#maybeFinishPiece(rec, p); continue; }
        try { await this.#runSlot(rec, p, s); } catch (e) { s.status = "failed"; s.reason = "internal: " + e.message; this.#event(rec, `piece ${p.index}.${s.r}: internal error ${e.message}`); }
        this.#maybeFinishPiece(rec, p);
        this.#save(rec);
      }
    };
    await Promise.all(Array.from({ length: Math.min(rec.spec.concurrency, queue.length || 1) }, worker));
    for (const p of rec.pieces) this.#maybeFinishPiece(rec, p);
    if (rec.status === "running") {
      const done = rec.pieces.filter((p) => p.status === "done").length;
      rec.status = rec.cancelRequested ? "cancelled" : done === rec.pieces.length ? "done" : done > 0 ? "partial" : "failed";
      rec.finishedAt = Date.now();
      this.#event(rec, `batch ${rec.status}: ${done}/${rec.pieces.length} pieces done, spent $${this.#spent(rec)} of $${rec.spec.budgetUsd}`);
      this.#save(rec);
    }
    l.resolveDone();
    // keep settling refunds / disputes of failed attempts, then stop
    const until = Date.now() + 15 * 60 * 1000;
    while (this.#pendingSettle(rec) && Date.now() < until) await sleepUnref(this.settleEveryMs);
    await this.#settle(rec).catch(() => {});
    clearInterval(l.settling);
    this.live.set(rec.batchId, { rec, done: Promise.resolve(), settling: null, finished: true }); // keep the in-memory record
  }

  #excludedFor(rec, p, slot) {
    const ex = new Set(p.excluded.map(lc));
    for (const [w, n] of Object.entries(rec.strikes)) if (n >= this.strikeLimit) ex.add(lc(w));
    for (const s of p.slots) if (s !== slot) for (const a of s.attempts) if (a.wallet && (OK_STATES.has(a.state) || a.state === "funded" || a.state === "picked")) ex.add(lc(a.wallet)); // replicas use distinct providers
    return ex;
  }
  /** Reserve the budget for one attempt and create it, with no await between the check and the reservation. */
  async #bidBudget(rec, p, s) {
    const b = this.buyer;
    for (let waited = 0; ; waited += 1000) {
      if (rec.cancelRequested) return null;
      const avail = r6(rec.spec.budgetUsd - this.#spent(rec) - this.#reserved(rec));
      const cap = p.maxPerPieceUsd ?? rec.spec.maxPerPieceUsd ?? r6(b.book.quote(p.tool, p.args, { trustedOnly: rec.spec.trustedOnly, model: (p.args && p.args.model) || (p.want && p.want.model) || null }).suggestedUsd * 1.5);
      if (avail > 0 && (avail >= cap || this.#reserved(rec) === 0 || waited > 30000)) {
        const att = { n: s.attempts.filter((a) => a.state !== "abandoned").length + 1, state: "bidding", bidMaxUsd: Math.min(cap, avail), capUsd: cap, budgetLimited: avail < cap, startedAt: Date.now() };
        s.attempts.push(att); // reserved from here on
        return att;
      }
      if (avail <= 0 && this.#reserved(rec) === 0) return null;
      await sleep(1000); // other attempts hold part of the budget: they may free it
    }
  }
  #settlementsOpen(rec) {
    return rec.pieces.some((q) => q.slots.some((x) => x.attempts.some((a) => a.settle && !a.settled && a.jobId)));
  }
  #prefs(rec) {
    const q = rec.spec.quality || {};
    const prefs = new QualityPrefs(null);
    const g = this.buyer.prefs.get();
    prefs.set({ minStars: q.minStars ?? g.minStars, strict: q.strict ?? g.strict, block: [...g.blocklist, ...(q.block || [])] });
    return prefs;
  }
  async #runSlot(rec, p, s) {
    s.status = "running";
    if (p.status === "pending") p.status = "running";
    for (;;) {
      if (rec.cancelRequested) { s.status = "cancelled"; return; }
      let att = s.attempts.find((a) => a.state === "funded" && a.jobId);
      let out, resumed = false;
      if (att) {
        resumed = true;
        this.#event(rec, `piece ${p.index}.${s.r}: picking up escrow #${att.jobId} after restart`);
        out = await this.#resumeAttempt(rec, p, att);
      } else {
        att = await this.#bidBudget(rec, p, s);
        if (rec.cancelRequested) { s.status = "cancelled"; return; }
        if (!att) { s.status = "failed"; s.reason = "budget_exhausted"; this.#event(rec, `piece ${p.index}.${s.r}: budget exhausted`); return; }
        this.#save(rec);
        out = await this.#attempt(rec, p, s, att, att.bidMaxUsd);
      }
      // Our own money is tied up in a dispute bond / unsettled escrow that is on its way back: wait for it instead
      // of failing the piece for lack of funds (e.g. several dissenters challenged at once, each bond $0.01+).
      if (out && out.status === "exception" && !att.jobId && !rec.cancelRequested && INSUFFICIENT.test(String(out.error)) && this.#settlementsOpen(rec) && (s.fundWaits || 0) < 3) {
        s.fundWaits = (s.fundWaits || 0) + 1;
        s.attempts.splice(s.attempts.indexOf(att), 1);
        this.#event(rec, `piece ${p.index}.${s.r}: not enough free USDC while dispute bonds / escrows are settling; waiting (${s.fundWaits}/3)`);
        for (let i = 0; i < 90 && this.#settlementsOpen(rec) && !rec.cancelRequested; i++) await sleep(1000);
        this.#save(rec);
        continue;
      }
      const verdict = this.#classify(rec, p, s, att, out);
      this.#save(rec);
      if (verdict === "ok") { s.status = "done"; return; }
      if (verdict === "terminal") { s.status = "failed"; return; }
      // redo
      if (s.retries >= rec.spec.maxRetries) { s.status = "failed"; s.reason = `retries_exhausted (${att.state}${att.reason ? ": " + att.reason : att.error ? ": " + att.error : ""})`; this.#event(rec, `piece ${p.index}.${s.r}: ${s.reason}`); return; }
      s.retries++;
      this.#event(rec, `piece ${p.index}.${s.r}: attempt ${att.n} ${att.state}${att.struck ? " (" + att.wallet.slice(0, 8) + " excluded)" : ""}; redo ${s.retries}/${rec.spec.maxRetries}`);
      if (att.state === "unfilled" || att.state === "error") await sleep(this.retryDelayMs);
    }
  }
  async #attempt(rec, p, s, att, bid) {
    const exclude = this.#excludedFor(rec, p, s);
    const spec = rec.spec;
    const pick = (accepts) => {
      const usable = accepts.filter((a) => !this.#excludedFor(rec, p, s).has(lc(a.wallet)));
      if (!usable.length) return null;
      if (spec.spread) {
        usable.sort((x, y) => {
          const tier = (a) => (a.meetsMin === false ? 0 : 1);
          return (tier(y) - tier(x)) || (x.effectiveUsd * (1 + this.spreadWeight * this.#load(rec, x.wallet)) - y.effectiveUsd * (1 + this.spreadWeight * this.#load(rec, y.wallet)));
        });
      }
      const a = usable[0];
      att.wallet = a.wallet; att.peerId = a.peerId; att.state = "picked"; att.priceUsd = a.priceUsd; att.pickedAt = Date.now(); // registered synchronously: concurrent pieces see it
      att.alternatives = accepts.length;
      return a;
    };
    try {
      return await this.buyer.runJob(p.tool, p.args, {
        maxPriceUsd: bid, trustedOnly: spec.trustedOnly, ...(spec.disputable != null ? { disputable: spec.disputable } : {}), ttlSec: spec.ttlSec || undefined, release: spec.release && p.replicate === 1, want: p.want || {}, deadlineSec: spec.deadlineSec || undefined,
        ...(spec.requireEncryption != null ? { requireEncryption: spec.requireEncryption } : {}), ...(spec.confidentialOnly ? { confidentialOnly: true } : {}), ...(spec.private ? { private: true } : {}),
        collectMs: spec.spread ? 3500 : undefined, exclude, pick, prefs: this.#prefs(rec), retries: 0, // the batch has its own redo / exclusion logic
        onUpdate: (info) => {
          if (info.bidId && !att.bidId) att.bidId = info.bidId;
          if (info.status === "Funded" && info.jobId && info.quote && !att.jobId) {
            att.jobId = String(info.jobId); att.state = "funded"; att.peer = info.peer; att.quote = info.quote; att.priceUsd = info.quote.priceUsd; att.deadline = info.deadline; att.wallet = info.quote.wallet; att.fundedAt = Date.now();
            this.#save(rec);
          }
        },
      });
    } catch (e) {
      // an escrow may exist (e.g. the result was bad and the challenge failed): record what the chain says
      const j = att.jobId ? await this.buyer.jobStatus(att.jobId).catch(() => null) : null;
      return { status: "exception", error: e.message, code: e.code, onchain: j && j.status };
    }
  }
  async #resumeAttempt(rec, p, att) {
    try {
      this.buyer.adoptJob(att.jobId, att.peer, att.quote);
      const j = await this.buyer.jobStatus(att.jobId);
      if (j.status === "Refunded") return { status: "Refunded", jobId: att.jobId };
      if (j.status === "Paid" || j.status === "Committed") {
        const f = await this.buyer.fetchResult(att.jobId);
        const empty = isEmptyResult(f.result);
        if (j.status === "Paid") return { status: empty ? "Committed" : "Paid", jobId: att.jobId, result: f.result, resultHash: f.resultHash, warning: empty ? "empty_result" : undefined, provider: { wallet: att.wallet } };
        if (empty) return { status: "Committed", warning: "empty_result", jobId: att.jobId, result: f.result };
        return await this.buyer.deliver(att.peer, { ...att.quote, deadlineSec: 600 }, att.jobId, { release: rec.spec.release && p.replicate === 1, deadline: att.deadline, resume: true });
      }
      if (j.status === "Challenged" || j.status === "Resolved") return { status: "Challenged", jobId: att.jobId, reason: "was in dispute when the buyer restarted" };
      return await this.buyer.deliver(att.peer, { ...att.quote, deadlineSec: 600 }, att.jobId, { release: rec.spec.release && p.replicate === 1, deadline: att.deadline, resume: true });
    } catch (e) {
      return { status: "exception", error: e.message, code: e.code, jobId: att.jobId };
    }
  }

  /** Turn a runJob outcome into attempt state; returns "ok" | "redo" | "terminal". */
  #classify(rec, p, s, att, out) {
    att.endedAt = Date.now();
    const strike = (why) => {
      if (att.wallet) {
        att.struck = true;
        rec.strikes[att.wallet] = (rec.strikes[att.wallet] || 0) + 1;
        if (!p.excluded.map(lc).includes(lc(att.wallet))) p.excluded.push(att.wallet);
        this.#event(rec, `provider ${att.wallet.slice(0, 8)} failed piece ${p.index}.${s.r} (${why}); strikes ${rec.strikes[att.wallet]}`);
      }
    };
    const pending = (kind) => { att.settle = kind; att.settled = false; };
    if (out.jobId && !att.jobId) att.jobId = String(out.jobId);
    if (out.provider && out.provider.wallet) att.wallet = out.provider.wallet;
    if (out.receipt && out.receipt.priceUsd != null) att.priceUsd = out.receipt.priceUsd;
    switch (out.status) {
      case "Paid":
        if (isEmptyResult(out.result)) { att.state = "empty"; att.reason = "empty result"; strike("empty result"); return "redo"; }
        att.state = "paid"; att.txs = out.receipt && out.receipt.txs;
        return this.#adopt(s, att, out, true);
      case "Committed":
        if (out.code === "result_too_large") { att.state = "too_large"; s.reason = "result_too_large: " + out.error; return "terminal"; }
        if (out.warning === "empty_result" || isEmptyResult(out.result)) { att.state = "empty"; att.reason = "empty result (not released)"; strike("empty result"); return "redo"; }
        att.state = "committed";
        return this.#adopt(s, att, out, false);
      case "Challenged":
        att.state = "challenged"; att.reason = out.reason; pending("dispute"); strike("challenged: " + (out.reason || "")); return "redo";
      case "Refunded":
        att.state = "refunded"; att.refundedUsd = att.priceUsd; att.settled = true; strike("refunded"); return "redo";
      case "Funded":
        att.state = "no_delivery"; att.error = out.error; pending("refund"); strike("no delivery"); return "redo";
      case "unfilled":
        att.state = "unfilled"; att.reason = out.reason; att.dropped = out.dropped;
        if (out.declines?.length) att.declines = out.declines;
        if (att.budgetLimited) { s.reason = `budget_exhausted (only $${att.bidMaxUsd} of the budget was left and no provider accepted that)`; return "terminal"; }
        return "redo";
      case "exception":
        att.error = out.error; att.code = out.code;
        if (out.code === "spend_cap") { att.state = "error"; s.reason = "spend_cap: " + out.error; return "terminal"; }
        if (!att.jobId && INSUFFICIENT.test(String(out.error))) { att.state = "error"; s.reason = "insufficient_funds: the wallet cannot lock the escrow (" + String(out.error).slice(0, 90) + ")"; return "terminal"; }
        att.state = "error";
        if (att.jobId && out.onchain === "Committed") { att.state = "committed_bad"; att.reason = "result rejected but the challenge could not be posted"; pending("challenge"); strike("bad result, challenge failed: " + String(out.error).slice(0, 80)); } // keep retrying the challenge inside the dispute window
        else if (att.jobId) { att.state = "no_delivery"; pending("refund"); strike("error after lock: " + String(out.error).slice(0, 80)); } // an escrow exists: make sure it is refunded
        return "redo";
      default:
        att.state = "error"; att.error = "unexpected outcome " + out.status; return "redo";
    }
  }
  #adopt(s, att, out, released) {
    s.result = out.result; s.resultHash = resultDigest(out.result); s.jobId = att.jobId; s.wallet = att.wallet; s.priceUsd = att.priceUsd; s.released = released;
    return "ok";
  }

  /** All slots of a piece finished: single result, or replicate-k consensus. */
  #maybeFinishPiece(rec, p) {
    if (p.status === "done" || p.status === "failed" || p.status === "cancelled") return;
    if (p.slots.some((s) => s.status === "pending" || s.status === "running")) return;
    const okSlots = p.slots.filter((s) => s.status === "done");
    if (p.slots.every((s) => s.status === "cancelled")) {
      p.status = "cancelled";
      p.reason = "cancelled";
      return;
    }
    if (p.replicate === 1) {
      const s = p.slots[0];
      if (s.status === "done") { p.status = "done"; p.result = s.result; p.resultHash = s.resultHash; p.jobId = s.jobId; p.provider = s.wallet; p.priceUsd = s.priceUsd; }
      else { p.status = s.status === "cancelled" ? "cancelled" : "failed"; p.reason = s.reason || "failed"; }
      return;
    }
    const groups = new Map();
    for (const s of okSlots) { const g = groups.get(s.resultHash) || []; g.push(s); groups.set(s.resultHash, g); }
    const best = [...groups.values()].sort((a, b) => b.length - a.length)[0] || [];
    const info = { k: p.replicate, answered: okSlots.length, agree: best.length, groups: [...groups.values()].map((g) => ({ n: g.length, providers: g.map((x) => x.wallet) })) };
    if (best.length * 2 <= p.replicate) {
      p.status = "failed"; p.reason = `no_consensus (${okSlots.length}/${p.replicate} answered, largest agreeing group ${best.length})`; p.consensus = info;
      this.#event(rec, `piece ${p.index}: ${p.reason}`);
      return;
    }
    p.consensus = info;
    p.status = "done"; p.result = best[0].result; p.resultHash = best[0].resultHash; p.jobId = best[0].jobId; p.provider = best[0].wallet; p.priceUsd = r6(best.reduce((n, x) => n + (x.priceUsd || 0), 0));
    const dissent = okSlots.filter((x) => x.resultHash !== p.resultHash);
    info.dissent = dissent.map((x) => ({ jobId: x.jobId, wallet: x.wallet }));
    this.#event(rec, `piece ${p.index}: consensus ${best.length}/${p.replicate}${dissent.length ? `, ${dissent.length} dissenting` : ""}`);
    p.finishing = this.#payConsensus(rec, p);
  }
  /** Release the agreeing jobs, challenge deterministic dissenters, leave other dissenters unreleased. Idempotent (resume re-runs it). */
  async #payConsensus(rec, p) {
    const attOf = (x) => p.slots[x.r].attempts.find((q) => q.jobId === x.jobId);
    const done = p.slots.filter((x) => x.status === "done");
    try {
      for (const x of done.filter((y) => y.resultHash === p.resultHash)) {
        if (!rec.spec.release || x.released) continue;
        const t = await this.buyer.gas.release(x.jobId);
        x.released = true;
        const a = attOf(x);
        if (a) { a.state = "paid"; a.txs = { release: t.hash }; }
        this.#save(rec);
      }
      for (const x of done.filter((y) => y.resultHash !== p.resultHash)) {
        const a = attOf(x);
        if (!a || a.state !== "committed" || a.settle || a.note) continue;
        if (DETERMINISTIC.has(p.tool)) {
          const ch = await this.buyer.challenge(x.jobId, { reason: "dissenting_deterministic_replica", objective: true });
          a.state = "challenged"; a.settle = "dispute"; a.settled = false; a.bondUsd = ch.bondUsd;
          rec.strikes[x.wallet] = (rec.strikes[x.wallet] || 0) + 1;
          this.#event(rec, `piece ${p.index}: challenged dissenting #${x.jobId} (${String(x.wallet).slice(0, 8)})`);
        } else a.note = "dissenting replica, not released; challenge_job if its answer is wrong";
        this.#save(rec);
      }
    } catch (e) { this.#event(rec, `piece ${p.index}: consensus payout error: ${e.message}`); }
  }

  /** Background: refund no-delivery escrows after their deadline, record dispute outcomes. */
  async #settle(rec) {
    let changed = false;
    for (const p of rec.pieces) for (const s of p.slots) for (const a of s.attempts) {
      if (!a.settle || a.settled || !a.jobId) continue;
      try {
        if (a.settle === "refund") {
          const j = await this.buyer.jobStatus(a.jobId);
          if (j.status === "Refunded") { a.refundedUsd = a.priceUsd; a.settled = true; a.state = "refunded"; changed = true; continue; }
          if (j.status !== "Funded") { a.settled = true; a.state = "late_" + String(j.status).toLowerCase(); a.note = "provider committed after we moved on; it is paid at finalize unless disputed"; changed = true; continue; }
          const head = await this.buyer.chain.getBlock("latest");
          if (head.timestamp > (a.deadline || j.deadline)) {
            const r = await this.buyer.refund(a.jobId);
            a.refundedUsd = r.refundedUsd; a.refundTx = r.tx; a.settled = true; a.state = "refunded"; changed = true;
            this.#event(rec, `refunded escrow #${a.jobId} ($${r.refundedUsd}) from ${String(a.wallet).slice(0, 8)}`);
          }
        } else if (a.settle === "challenge") {
          const j = await this.buyer.jobStatus(a.jobId);
          if (j.status !== "Committed") { a.settled = true; a.state = "late_" + String(j.status).toLowerCase(); changed = true; }
          else if (j.challengeWindowEnds && (await this.buyer.chain.getBlock("latest")).timestamp > j.challengeWindowEnds) { a.settled = true; a.state = "unrecovered"; a.note = "challenge window ended without a verifier; the provider is paid at finalize"; changed = true; this.#event(rec, `escrow #${a.jobId}: could not be challenged in time (${a.settleError || "no verifier"}); provider will be paid`); }
          else {
            const ch = await this.buyer.challenge(a.jobId, { reason: "result_rejected", objective: true }).catch((e) => { a.settleError = String(e.shortMessage || e.message).slice(0, 120); return null; });
            if (ch) { a.settle = "dispute"; a.settled = false; a.state = "challenged"; a.bondUsd = ch.bondUsd; delete a.settleError; changed = true; this.#event(rec, `challenge on #${a.jobId} posted after retry`); }
          }
        } else if (a.settle === "dispute") {
          const o = await this.buyer.challengeOutcome(a.jobId, { timeoutMs: 1 }).catch(() => null);
          if (o && o.outcome && o.outcome !== "pending") {
            a.refundedUsd = o.toBuyerUsd; a.disputeOutcome = o.outcome; a.settled = true; a.state = "resolved"; changed = true;
            this.#event(rec, `dispute on #${a.jobId} resolved: ${o.outcome}, $${o.toBuyerUsd} back to the buyer`);
          } else {
            const j = await this.buyer.jobStatus(a.jobId).catch(() => null);
            if (j && j.status === "Challenged" && j.verifyDeadline && (await this.buyer.chain.getBlock("latest")).timestamp > j.verifyDeadline) { await this.buyer.verifierTimeout(a.jobId).catch(() => {}); }
          }
        }
      } catch (e) { a.settleError = e.message; }
    }
    if (changed) this.#save(rec);
  }
}

const INSUFFICIENT = /transferFrom failed|insufficient (funds|balance|allowance|usdc)|exceeds balance/i;
function clipChars(t, maxChars) {
  if (t.length <= maxChars) return t;
  let n = maxChars;
  const c = t.charCodeAt(n - 1);
  if (c >= 0xd800 && c <= 0xdbff) n -= 1; // do not split a surrogate pair
  return t.slice(0, n);
}
function previewPiece(p, maxChars, includeResults) {
  const slots = (p.slots || []).map((s) => {
    const { result, ...rest } = s;
    return includeResults && result != null ? { ...rest, result: renderResult(result, maxChars) } : rest;
  });
  const { result, ...rest } = p;
  return includeResults && result != null ? { ...rest, slots, result: renderResult(result, maxChars) } : { ...rest, slots };
}
export function renderResult(result, maxChars = 4000) {
  if (result == null) return null;
  if (result.type === "text") { const t = String(result.text ?? ""); return t.length > maxChars ? clipChars(t, maxChars) + `… [${t.length} chars; batch_result piece=<index> full=true for all]` : t; }
  if (result.type === "json") { const t = JSON.stringify(result.value); return t.length > maxChars ? { truncated: true, preview: clipChars(t, maxChars) } : result.value; }
  return { type: result.type, note: "binary result; use batch_result with piece=<index> full=true", bytes: result.base64 ? Buffer.byteLength(result.base64, "base64") : undefined };
}
