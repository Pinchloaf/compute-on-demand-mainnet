"use strict";
// The background loop: heartbeat + long-poll the hub (outbound HTTPS only), run
// allowed jobs against local backends, upload results. Owner limits are checked
// before every poll.
const C = require("./config.cjs");
const GM = require("./gaming-mode.cjs");
const HW = require("./hardware.cjs");
const BK = require("./backends.cjs");
const { runJob } = require("./jobs.cjs");
const H = require("./hosting.cjs");
const PRIV = require("./privacy.cjs");

const GPU_TYPES = new Set(["generate_image", "upscale_image", "remove_background", "llm_chat", "transcribe_audio"]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function inHours(spec, d = new Date()) {
  const m = String(spec || "00:00-24:00").match(/^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/);
  if (!m) return true;
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  const t = d.getHours() * 60 + d.getMinutes();
  return start <= end ? t >= start && t < end : t >= start || t < end;
}
function today() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

class Worker {
  constructor({ env = process.env, log = console.log } = {}) {
    this.env = env;
    this.log = log;
    this.running = new Map();
    this.stopped = false;
    this.caps = null;
    this.capsAt = 0;
    this.state = C.read("state.json", {}, env) || {};
    if (this.state.day !== today()) Object.assign(this.state, { day: today(), jobsToday: 0, gpuSecondsToday: 0 });
    this.state.totals = this.state.totals || { ok: 0, failed: 0 };
    let runtime = null;
    try {
      runtime = H.pickRuntime(env);
    } catch (e) {
      runtime = { kind: "unavailable", detect: async () => ({ ok: false, kind: "unavailable", reason: e.message }) };
    }
    this.hosting = new H.HostingManager({ env, runtime, log, post: (p, b) => this.hubFetch(p, b, 60000) });
  }
  creds() {
    const c = C.read("credentials.json", null, this.env);
    if (!c || !c.providerToken) throw Error('Not registered. Run "cod-worker register" first.');
    return c;
  }
  save(extra = {}) {
    Object.assign(this.state, extra, { pid: process.pid, updatedAt: new Date().toISOString(), runningJobs: [...this.running.keys()] });
    C.write("state.json", this.state, this.env);
  }
  async refreshCaps(force = false) {
    if (!force && this.caps && Date.now() - this.capsAt < 60000) return this.caps;
    const config = C.loadConfig(this.env);
    const [hw, backends] = await Promise.all([HW.detect(config), BK.probeAll(config)]);
    this.caps = { ...hw, backends, runnable: BK.runnableTypes(backends) };
    this.capsAt = Date.now();
    return this.caps;
  }
  async check() {
    const policy = C.effectivePolicy(this.env);
    if (!policy) return { accepting: false, reason: "no owner consent", policy: null };
    const control = C.read("control.json", {}, this.env) || {};
    if (this.state.day !== today()) Object.assign(this.state, { day: today(), jobsToday: 0, gpuSecondsToday: 0 });
    const caps = await this.refreshCaps();
    const freeSlots = policy.maxConcurrentJobs - this.running.size;
    const base = { policy, caps, freeSlots };
    if (control.paused) return { ...base, accepting: false, reason: "paused" + (control.reason ? `: ${control.reason}` : "") };
    // Only a live pause counts: a gaming-state.json left behind by a crashed provider is ignored (see gamingPauseActive).
    // The detection reason names local processes, so buyers only ever see a generic "paused (gaming mode)".
    if (GM.gamingPauseActive(this.env)) return { ...base, accepting: false, reason: "paused (gaming mode)" };
    if (!inHours(policy.activeHours)) return { ...base, accepting: false, reason: `outside active hours ${policy.activeHours}` };
    // jobs this PC ran through the decentralized node today (worker/lib/admission.cjs) count too
    const node = C.read("admission-state.json", {}, this.env) || {};
    const nodeToday = node.day === today() ? { jobs: node.jobs || 0, gpu: node.gpuSeconds || 0 } : { jobs: 0, gpu: 0 };
    if (!(this.state.jobsToday + nodeToday.jobs < policy.maxJobsPerDay)) return { ...base, accepting: false, reason: "daily job limit reached" };
    if (!((this.state.gpuSecondsToday + nodeToday.gpu) / 60 < policy.maxGpuMinutesPerDay)) return { ...base, accepting: false, reason: "daily GPU-minutes limit reached" };
    if (this.hosting.gpuBusy() && policy.allowedJobTypes.every((t) => GPU_TYPES.has(t))) return { ...base, accepting: false, reason: "GPU leased to a hosting session" };
    if (freeSlots < 1) return { ...base, accepting: false, reason: "busy (max concurrent jobs)" };
    let idle = { userIdleSeconds: null, gpuUtilPct: null };
    if (policy.idleOnly) {
      const config = C.loadConfig(this.env);
      const [secs, g] = await Promise.all([HW.userIdleSeconds(this.env), this.running.size ? Promise.resolve(null) : HW.gpus(config.nvidiaSmi)]);
      idle = { userIdleSeconds: secs, gpuUtilPct: g && g.length ? Math.max(...g.map((x) => x.utilPct)) : null };
      if (secs != null && secs < policy.idleMinutes * 60) return { ...base, idle, accepting: false, reason: `owner active (idle ${secs}s < ${policy.idleMinutes}m)` };
      if (idle.gpuUtilPct != null && idle.gpuUtilPct > policy.maxGpuUtilPct) return { ...base, idle, accepting: false, reason: `GPU busy (${idle.gpuUtilPct}% > ${policy.maxGpuUtilPct}%)` };
    }
    return { ...base, idle, accepting: true, reason: null };
  }
  async hubFetch(p, body, timeoutMs = 35000) {
    const r = await fetch(C.hubBase(this.env) + p, {
      method: "POST",
      redirect: "error", // audit t346 #2: the provider token never follows a redirect to another server
      headers: { "content-type": "application/json", authorization: "Bearer " + this.creds().providerToken },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(Error(j.error || "hub HTTP " + r.status), { status: r.status });
    return j;
  }
  async pollOnce(wait = 20) {
    const st = await this.check();
    const caps = st.caps;
    let allowed = st.policy ? st.policy.allowedJobTypes.filter((t) => caps.runnable.includes(t)) : [];
    // fix-ops-w1: offer only job types that fit the PC's live free RAM / VRAM now (other apps may hold it); re-read every poll
    const R = require("./resources.cjs");
    const rset = R.settings(this.env, C.loadConfig(this.env));
    const snap = rset.enabled ? await R.snapshot({ env: this.env, nvidiaSmi: C.loadConfig(this.env).nvidiaSmi }).catch(() => null) : null;
    const capacity = R.capacity(allowed, snap, rset);
    const tooBig = allowed.filter((t) => !capacity.fits.includes(t));
    if (tooBig.length) allowed = capacity.fits;
    const status = {
      accepting: st.accepting, reason: st.reason, freeSlots: st.freeSlots, running: this.running.size, idle: st.idle,
      capacity: { freeRamGb: capacity.freeRamGb, gpus: (capacity.gpus || []).map(({ vendor, name, vramGb, vramFreeGb }) => ({ vendor, name, vramGb, vramFreeGb })), notFittingNow: tooBig },
      capabilities: { gpus: require("./hardware.cjs").advertisedGpus(snap && snap.gpus && snap.gpus.length ? snap.gpus : caps.gpus), // free VRAM, live reading first (steering 2026-12-12)
        cpu: caps.cpu, ramGb: caps.ramGb, backends: caps.backends, runnable: caps.runnable },
      policy: st.policy && { allowedJobTypes: this.hosting.gpuBusy() ? allowed.filter((t) => !GPU_TYPES.has(t)) : allowed, maxConcurrentJobs: st.policy.maxConcurrentJobs },
      hosting: await this.hosting.status(),
    };
    const hostingOn = status.hosting.enabledLocally && status.hosting.runtime.ok;
    const res = await this.hubFetch("/api/worker/v1/poll", { status, wait: st.accepting || hostingOn ? wait : 0 });
    if ((res.sessions && res.sessions.length) || (res.commands && res.commands.length)) await this.hosting.handle(res).catch((e) => this.log(`[hosting] ${e.message}`));
    this.save({ accepting: st.accepting, reason: st.reason, hub: res.control, lastPollAt: new Date().toISOString(), lastError: null, allowedNow: allowed });
    for (const job of res.jobs || []) this.start(job, st.policy, caps);
    return { status: st, jobs: res.jobs || [], control: res.control, hostingOn };
  }
  start(job, policy, caps) {
    const t0 = Date.now();
    const p = (async () => {
      let body;
      try {
        const result = await runJob(job, { config: C.loadConfig(this.env), caps, policy });
        body = { ok: true, result, metrics: { ms: Date.now() - t0 } };
      } catch (e) {
        body = { ok: false, error: String(e.message || e).slice(0, 300) };
      }
      const secs = (Date.now() - t0) / 1000;
      this.state.jobsToday += 1;
      if (GPU_TYPES.has(job.tool)) this.state.gpuSecondsToday += secs;
      this.state.totals[body.ok ? "ok" : "failed"] += 1;
      this.log(`[worker] ${job.id} ${job.tool} ${body.ok ? "ok" : "failed: " + body.error} (${Math.round(secs * 1000)}ms)`);
      try {
        const ack = await this.hubFetch(`/api/worker/v1/jobs/${job.id}/result`, body, 60000);
        if (!ack.accepted && body.ok) this.log(`[worker] hub rejected result for ${job.id}: ${ack.reason || ""}`);
      } catch (e) {
        this.log(`[worker] could not upload result for ${job.id}: ${e.message}`);
      }
    })().finally(() => {
      this.running.delete(job.id);
      this.save();
    });
    this.running.set(job.id, p);
    return p;
  }
  async idle() {
    await Promise.all([...this.running.values()]);
  }
  async loop() {
    let backoff = 2000;
    this.log(`[worker] started (pid ${process.pid}); hub ${C.loadConfig(this.env).hubUrl}`);
    try {
      const config = C.loadConfig(this.env);
      for (const w of PRIV.backendWarnings(config, await BK.probeAll(config))) this.log(`[worker] privacy warning: ${w}`);
    } catch {}
    while (!this.stopped) {
      try {
        const r = await this.pollOnce(Number(this.env.COD_WORKER_LONGPOLL_SEC) || 20);
        backoff = 2000;
        if ((!r.status.accepting || r.control.pausedByHub) && !r.hostingOn) await sleep(r.status.reason && r.status.reason.startsWith("busy") ? 500 : Number(this.env.COD_WORKER_IDLE_POLL_MS) || 5000);
      } catch (e) {
        this.save({ lastError: e.message, lastErrorAt: new Date().toISOString() });
        this.log(`[worker] hub error: ${e.message}; retrying in ${backoff / 1000}s`);
        if (e.status === 401) {
          this.log("[worker] provider token rejected; re-run cod-worker register");
          await sleep(60000);
        } else await sleep(backoff);
        backoff = Math.min(60000, backoff * 2);
      }
    }
    await this.idle();
    await this.hosting.close();
  }
  stop() {
    this.stopped = true;
  }
}

module.exports = { Worker, inHours };
