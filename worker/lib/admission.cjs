"use strict";
// Shared admission gate for every way work reaches this PC outside the hub daemon's poll loop
// (decentralized jobs, dispute re-runs). It applies the owner's effective policy (consent + control.json
// narrowing): paused, active hours, daily job count, daily GPU minutes, max concurrent jobs, idle-only.
// Capacity is reserved atomically: async probes (idle seconds, GPU load) run first, then every counter is
// re-checked and the slot taken with no await in between, so parallel requests can't all slip through.
// Daily counters persist in the worker home (admission-state.json) and include the hub daemon's own
// count (state.json), so a restart or the other path doesn't reset the owner's daily limits.
const C = require("./config.cjs");
const HW = require("./hardware.cjs");
const { inHours } = require("./daemon-hours.cjs");
const R = require("./resources.cjs"); // fix-ops-w1: live free RAM / VRAM
const GM = require("./gaming-mode.cjs");

const GPU_TYPES = new Set(["generate_image", "upscale_image", "remove_background", "llm_chat", "transcribe_audio"]);
// local calendar day, same as the hub daemon's state.json (worker/lib/daemon.cjs)
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

class AdmissionGate {
  constructor({ env = process.env, now = () => new Date(), idleProbe = null, gpuProbe = null, resourceProbe = null } = {}) {
    this.env = env;
    this.now = now;
    this.idleProbe = idleProbe || (() => HW.userIdleSeconds(env));
    this.gpuProbe = gpuProbe || (async () => HW.gpus(C.loadConfig(env).nvidiaSmi));
    this.running = new Map(); // ticket -> { tool, startedAt }
    this.seq = 0;
    this.state = this.#load();
    // fix-ops-w1 (Darren t253/t254): live free RAM / VRAM. check() uses the last reading (refreshed in the background when
    // older than 15 s) so bids reflect what fits now; admit() takes a fresh reading right before the job starts.
    this.resourceProbe = resourceProbe || (() => R.snapshot({ env, nvidiaSmi: C.loadConfig(env).nvidiaSmi }));
    this.res = null;
    this.resRefreshing = null;
    this.pending = []; // { ramGb, vramGb, at } of jobs admitted in the last 30 s (their memory may not show in a reading yet)
  }
  resourceSettings() {
    return R.settings(this.env, C.loadConfig(this.env));
  }
  /** Take a fresh reading of free RAM / VRAM (shared by concurrent callers). */
  async refreshResources() {
    if (!this.resRefreshing) {
      this.resRefreshing = Promise.resolve().then(() => this.resourceProbe()).then((s) => (this.res = s || null), () => this.res).finally(() => (this.resRefreshing = null));
    }
    return this.resRefreshing;
  }
  #pendingNow() {
    const cut = Date.now() - 30000;
    this.pending = this.pending.filter((p) => p.at >= cut && !p.done);
    return this.pending;
  }
  /** Synchronous resource check against the last reading (null = fits). Starts a background refresh when it is stale. */
  resourceReason(tool) {
    const set = this.resourceSettings();
    if (!set.enabled || !tool) return null;
    if (!this.res || Date.now() - this.res.at > 15000) this.refreshResources().catch(() => {});
    return R.fitJob(tool, this.res, set, this.#pendingNow());
  }
  /** What this PC can take right now: free RAM, free VRAM per GPU, and which of the tools fit (for offers / dashboards). */
  capacity(tools) {
    return R.capacity(tools, this.res, this.resourceSettings(), this.#pendingNow());
  }
  #load() {
    const s = C.read("admission-state.json", {}, this.env) || {};
    return s.day === today() ? { day: s.day, jobs: s.jobs || 0, gpuSeconds: s.gpuSeconds || 0 } : { day: today(), jobs: 0, gpuSeconds: 0 };
  }
  #save() {
    try { C.write("admission-state.json", this.state, this.env); } catch { /* read-only home: counters stay in memory */ }
  }
  #roll() {
    if (this.state.day !== today()) this.state = { day: today(), jobs: 0, gpuSeconds: 0 };
  }
  /** Jobs/GPU seconds used today on this PC: ours plus the hub daemon's (state.json). */
  usedToday() {
    this.#roll();
    const d = C.read("state.json", {}, this.env) || {};
    const daemon = d.day === today() ? { jobs: d.jobsToday || 0, gpu: d.gpuSecondsToday || 0 } : { jobs: 0, gpu: 0 };
    return { jobs: this.state.jobs + daemon.jobs, gpuSeconds: this.state.gpuSeconds + daemon.gpu };
  }
  /** Synchronous checks (no probes). Returns null when admissible, else the reason. */
  check(tool, reserved = 0) {
    const policy = C.effectivePolicy(this.env);
    if (!policy) return "no owner consent on this PC";
    const control = C.read("control.json", {}, this.env) || {};
    if (control.paused) return "paused by the owner";
    // Only a live pause counts: a gaming-state.json left behind by a crashed provider is ignored (see gamingPauseActive).
    // The detection reason names local processes, so buyers only ever see a generic "paused (gaming mode)".
    if (GM.gamingPauseActive(this.env)) return "paused (gaming mode)";
    if (tool && !policy.allowedJobTypes.includes(tool)) return `${tool} is not allowed by the owner`;
    if (!inHours(policy.activeHours, this.now())) return `outside active hours ${policy.activeHours}`;
    const used = this.usedToday();
    if (!(used.jobs < policy.maxJobsPerDay)) return "daily job limit reached";
    if (tool && GPU_TYPES.has(tool) && !(used.gpuSeconds / 60 < policy.maxGpuMinutesPerDay)) return "daily GPU-minutes limit reached";
    if (this.running.size + (reserved > 0 ? reserved : 0) >= policy.maxConcurrentJobs) return "busy (max concurrent jobs)";
    return this.resourceReason(tool);
  }
  /**
   * Reserve a slot for one job. Throws { code: "busy" | "policy" } when refused. Returns a ticket with
   * release() (call it in finally); the job is counted toward the daily limit when admitted.
   * `reserved` = slots promised to OTHER buyers (capacity holds, see ProviderNode.reserve): they count as busy.
   */
  async admit(tool, reserved = 0, { onTake } = {}) {
    // `reserved` may be a function, re-evaluated at every check: another admit can take its slot (and consume its
    // hold) while this one waits on the idle/GPU probes, and a hold that has become a running job must count once.
    const held = () => (typeof reserved === "function" ? reserved() : reserved);
    let reason = this.check(tool, held());
    if (!reason) {
      const policy = C.effectivePolicy(this.env);
      if (policy && policy.idleOnly) {
        const [secs, g] = await Promise.all([this.idleProbe().catch(() => null), this.running.size ? Promise.resolve(null) : this.gpuProbe().catch(() => null)]);
        if (secs != null && secs < policy.idleMinutes * 60) reason = `owner active (idle ${secs}s < ${policy.idleMinutes}m)`;
        else if (g && g.length && Math.max(...g.map((x) => x.utilPct)) > policy.maxGpuUtilPct) reason = "GPU busy";
      }
    }
    // fix-ops-w1: fresh RAM / VRAM reading right before the job starts (another app may have loaded a model since the bid)
    if (!reason && this.resourceSettings().enabled) await this.refreshResources().catch(() => {});
    // Re-check after the probes and take the slot synchronously.
    if (!reason) reason = this.check(tool, held());
    if (reason) throw Object.assign(new Error("not accepting: " + reason), { code: /busy/.test(reason) ? "busy" : "policy" });
    const ticket = ++this.seq;
    const startedAt = Date.now();
    this.running.set(ticket, { tool, startedAt });
    const need = this.resourceSettings().needs[tool] || { ramGb: 0, vramGb: 0 };
    const pend = { ramGb: need.ramGb, vramGb: need.vramGb, at: Date.now(), done: false };
    this.pending.push(pend);
    if (onTake) onTake(); // synchronous with taking the slot: the caller's hold turns into this running job
    this.state.jobs += 1;
    this.#save();
    let done = false;
    return {
      ticket,
      release: () => {
        if (done) return;
        done = true;
        pend.done = true;
        this.running.delete(ticket);
        if (GPU_TYPES.has(tool)) {
          this.#roll();
          this.state.gpuSeconds += (Date.now() - startedAt) / 1000;
          this.#save();
        }
      },
    };
  }
}

module.exports = { AdmissionGate, GPU_TYPES };
