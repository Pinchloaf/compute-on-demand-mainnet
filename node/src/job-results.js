// Persist run_job outcomes so a client MCP timeout cannot lose a paid result.
// In-memory plus COD_NODE_HOME/results/<id>.json, keyed by runId, jobId, and bidId.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const DEFAULT_WAIT_SEC = 45; // under typical MCP client timeouts (~60s, LM Studio included)
export const MAX_WAIT_SEC = 600;

export function newRunId() {
  return "r" + crypto.randomBytes(8).toString("hex");
}

export function waitMsOf(a, fallback = DEFAULT_WAIT_SEC) {
  const n = a && a.wait_sec != null && a.wait_sec !== "" ? Number(a.wait_sec) : fallback;
  if (!Number.isFinite(n)) return fallback * 1000;
  return Math.min(MAX_WAIT_SEC, Math.max(0, n)) * 1000;
}

const jsonReplacer = (k, v) => (typeof v === "bigint" ? v.toString() : v);

export function safeResultId(id) {
  const s = String(id ?? "").trim();
  if (!s || s.length > 128 || s.includes("..") || s.includes("/") || s.includes("\\")) return null;
  return /^[A-Za-z0-9._-]+$/.test(s) ? s : null;
}

export class ResultStore {
  constructor(nodeHome) {
    this.dir = path.join(nodeHome, "results");
    this.mem = new Map();
  }

  #readDisk(id) {
    const safe = safeResultId(id);
    if (!safe) return null;
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, safe + ".json"), "utf8"));
    } catch {
      return null;
    }
  }

  get(id) {
    if (id == null || id === "") return null;
    const key = String(id);
    const cached = this.mem.get(key) || null;
    const disk = this.#readDisk(key);
    if (disk) {
      // Another ResultStore in this process (or a later writer) may have finished the job.
      if (!cached || (disk.updatedAt || 0) >= (cached.updatedAt || 0)) {
        this.#index(disk);
        return disk;
      }
    }
    return cached;
  }

  /** Records of escrowed jobs that have not reached a final state (Paid / Refunded / Resolved / Challenged), newest first. */
  listOpen(max = 200) {
    let files = [];
    try {
      files = fs.readdirSync(this.dir).filter((f) => f.endsWith(".json"));
    } catch {
      return [];
    }
    const out = new Map();
    for (const f of files) {
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(this.dir, f), "utf8"));
        if (rec && rec.jobId != null && rec.jobId !== "" && !["Paid", "Refunded", "Resolved", "Challenged", "Committed", "unfilled"].includes(rec.status)) out.set(String(rec.jobId), rec);
      } catch {}
    }
    return [...out.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, max);
  }

  put(partial) {
    const prev =
      (partial.runId && (this.get(partial.runId) || this.mem.get(partial.runId))) ||
      (partial.jobId != null && (this.get(String(partial.jobId)) || this.mem.get(String(partial.jobId)))) ||
      (partial.bidId && (this.get(partial.bidId) || this.mem.get(partial.bidId))) ||
      {};
    const rec = { ...prev, ...partial, updatedAt: Date.now() };
    if (!rec.startedAt) rec.startedAt = Date.now();
    this.#index(rec);
    this.#write(rec);
    return rec;
  }

  #index(rec) {
    if (rec.runId) this.mem.set(rec.runId, rec);
    if (rec.jobId != null && rec.jobId !== "") this.mem.set(String(rec.jobId), rec);
    if (rec.bidId) this.mem.set(rec.bidId, rec);
  }

  #write(rec) {
    fs.mkdirSync(this.dir, { recursive: true });
    const ids = [rec.runId, rec.jobId, rec.bidId].map(safeResultId).filter(Boolean);
    const body = JSON.stringify(rec, jsonReplacer);
    const seen = new Set();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const dest = path.join(this.dir, id + ".json");
      const tmp = dest + ".tmp";
      fs.writeFileSync(tmp, body, { mode: 0o600 });
      fs.renameSync(tmp, dest);
      try {
        fs.chmodSync(dest, 0o600);
      } catch {
        /* best-effort on Windows */
      }
    }
  }
}

/**
 * Wait up to waitMs for promise. If it finishes first, return { timedOut:false, value }
 * (rejects if the promise rejects first). If the timer wins, return { timedOut:true, value: snapshot() }
 * and leave the promise running.
 */
export async function waitFor(promise, waitMs, snapshot = () => ({ status: "running" })) {
  // Background work that fails after we've returned must never become an unhandled rejection (that exits
  // the node). Callers store the error (job_result reads it); here it only needs a handler, on every path.
  Promise.resolve(promise).catch(() => {});
  const snap = () => snapshot();
  if (waitMs <= 0) return { timedOut: true, value: snap() };
  let timer;
  try {
    return await Promise.race([
      Promise.resolve(promise).then((value) => ({ timedOut: false, value })),
      new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          try { resolve({ timedOut: true, value: snap() }); }
          catch (e) { reject(e); }
        }, waitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export const RUNNING_NOTE =
  "Job still running. Call job_result with this runId, jobId, or bidId to get the result when it finishes. Do not start another run_job for the same prompt or you may pay twice. The result is saved even if the client MCP call times out.";
