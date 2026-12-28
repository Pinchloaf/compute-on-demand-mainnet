"use strict";
// Agent hosting: renters rent a sandboxed container on a provider PC by the minute.
// - Providers opt in separately (hosting consent, off by default). Enabling needs the owner
//   passphrase, OR an owner-granted "agent autonomy" scope that includes hosting (then the
//   agent may enable it itself, clamped to the owner's autonomy ceiling).
// - Prepaid hold (escrow) from credits; billed per started minute from heartbeats; unused hold
//   refunded; tip + provider earnings like other jobs.
// - All traffic is relayed through the worker's outbound long-poll (no inbound ports).
const crypto = require("node:crypto");
const B = require("./billing.cjs");

const err = (msg, status = 400, extra = {}) => Object.assign(new Error(msg), { status, ...extra });
const pj = (s, d = null) => {
  try {
    return s == null ? d : JSON.parse(s);
  } catch {
    return d;
  }
};
const ABUSE = [
  { re: /\b(xmrig|xmr-stak|minerd|cpuminer|cgminer|bfgminer|ethminer|nbminer|t-rex|lolminer|gminer|phoenixminer|nanominer|srbminer|teamredminer)\b|stratum\+(tcp|ssl):\/\//i, reason: "crypto mining is not allowed" },
  { re: /\b(nmap|masscan|zmap|zgrab|hydra|medusa|sqlmap|nikto|hping3?)\b/i, reason: "network scanning / brute forcing is not allowed" },
  { re: /\b(sendmail|swaks|ssmtp|msmtp|mailx)\b|:25\b|smtp:\/\//i, reason: "sending email from sessions is not allowed" },
  { re: /--privileged|nsenter|\/var\/run\/docker\.sock|mount\s+-t|modprobe|insmod/i, reason: "privilege escalation attempts are not allowed" },
];
const DOMAIN = /^(\*\.)?([a-z0-9-]+\.)+[a-z]{2,}$/i;

class Hosting {
  constructor(hub) {
    this.hub = hub;
    this.db = hub.db;
    this.waiters = new Map();
    for (const col of ["hosting_json", "autonomy_json"]) {
      try {
        this.db.exec(`ALTER TABLE providers ADD COLUMN ${col} TEXT`);
      } catch {}
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS host_sessions (
        id TEXT PRIMARY KEY, renter_key_id TEXT NOT NULL, provider_id TEXT, spec_json TEXT NOT NULL, status TEXT NOT NULL,
        rate_micro INTEGER NOT NULL, hold_micro INTEGER NOT NULL, charged_micro INTEGER NOT NULL DEFAULT 0,
        minutes INTEGER NOT NULL, created INTEGER NOT NULL, started INTEGER, last_hb INTEGER, ended INTEGER,
        end_reason TEXT, stop_sent INTEGER NOT NULL DEFAULT 0, start_sent INTEGER NOT NULL DEFAULT 0,
        egress_json TEXT, usage_json TEXT, receipt_json TEXT);
      CREATE TABLE IF NOT EXISTS host_commands (
        id TEXT PRIMARY KEY, session_id TEXT NOT NULL, argv_json TEXT NOT NULL, summary TEXT, status TEXT NOT NULL,
        timeout_sec INTEGER NOT NULL, created INTEGER NOT NULL, finished INTEGER, exit_code INTEGER,
        out_bytes INTEGER, result_json TEXT);
      CREATE TABLE IF NOT EXISTS host_abuse (key_id TEXT NOT NULL, session_id TEXT, ts INTEGER NOT NULL, reason TEXT);`);
  }
  get P() {
    return this.hub.pricing.hosting;
  }
  now() {
    return this.hub.clock();
  }

  // ------------------------------------------------------------ provider consent + autonomy
  sanitizeHosting(h = {}, ceiling = null) {
    const L = this.P.limits;
    const num = (v, max, dflt) => Math.max(0, Math.min(max, Number.isFinite(Number(v)) ? Number(v) : dflt));
    const images = Object.keys(this.P.images);
    const nets = Object.keys(this.P.networkPolicies);
    let out = {
      enabled: h.enabled !== false,
      maxSessions: Math.round(num(h.maxSessions, 8, 1)),
      maxCpus: num(h.maxCpus, L.maxCpus, 2),
      maxRamGb: num(h.maxRamGb, L.maxRamGb, 4),
      maxGpus: Math.round(num(h.maxGpus, L.maxGpus, 0)),
      maxDiskGb: num(h.maxDiskGb, L.maxDiskGb, 10),
      allowedHours: validHours(h.allowedHours) ? h.allowedHours : "00:00-24:00",
      networkPolicies: Array.isArray(h.networkPolicies) ? h.networkPolicies.filter((n) => nets.includes(n)) : ["none"],
      allowedImages: Array.isArray(h.allowedImages) ? h.allowedImages.filter((i) => images.includes(i)) : images.filter((i) => !this.P.images[i].gpu),
    };
    if (!out.networkPolicies.includes("none")) out.networkPolicies.unshift("none");
    const clamped = [];
    if (ceiling) {
      for (const k of ["maxSessions", "maxCpus", "maxRamGb", "maxGpus", "maxDiskGb"]) {
        if (out[k] > ceiling[k]) {
          clamped.push(k);
          out[k] = ceiling[k];
        }
      }
      const keep = (k) => {
        const before = out[k].length;
        out[k] = out[k].filter((x) => ceiling[k].includes(x));
        if (out[k].length < before) clamped.push(k);
      };
      keep("networkPolicies");
      keep("allowedImages");
      if (ceiling.allowedHours !== "00:00-24:00" && out.allowedHours !== ceiling.allowedHours) {
        out.allowedHours = ceiling.allowedHours;
        clamped.push("allowedHours");
      }
    }
    return { hosting: out, clamped };
  }
  ownedProvider(key, providerId) {
    const p = this.hub.getProvider(providerId);
    if (!p || p.account_key_id !== key.id) throw err("Unknown provider for this account", 404);
    return p;
  }
  // H4 (t245u): enable_hosting / autonomy used a bare hash compare with no lockout (200 guesses at ~33 ms, then the right
  // passphrase still worked). Now the shared verifier: wrong guesses count toward the account's lockout, and while locked
  // even the right passphrase is refused (429).
  ownerOk(key, pass) {
    if (!pass) return false;
    const c = this.hub.ledger.ownerCheck(key.id, pass);
    if (c.status === 429) throw err(c.reason, 429);
    return c.ok;
  }
  // Owner (passphrase) grants or changes the agent-autonomy scopes and ceiling.
  setAutonomy(key, providerId, { owner_passphrase, autonomy = {} } = {}) {
    const p = this.ownedProvider(key, providerId);
    const revoking = autonomy.enabled === false;
    if (!revoking && !this.ownerOk(key, owner_passphrase)) throw err("Granting agent autonomy needs the PC owner's passphrase", 403);
    const scopes = Array.isArray(autonomy.scopes) ? autonomy.scopes.filter((s) => ["hosting"].includes(s)) : [];
    const doc = revoking
      ? { enabled: false, revokedAt: new Date(this.now()).toISOString() }
      : { enabled: true, scopes, hostingCeiling: this.sanitizeHosting({ ...(autonomy.hostingCeiling || {}), enabled: true }).hosting, grantedBy: String(autonomy.grantedBy || "owner").slice(0, 80), grantedAt: new Date(this.now()).toISOString() };
    this.db.prepare("UPDATE providers SET autonomy_json=? WHERE id=?").run(JSON.stringify(doc), p.id);
    // Revoking autonomy also turns off hosting that the agent enabled on its own.
    const h = pj(p.hosting_json, null);
    if (revoking && h && h.enabled && h.enabledBy === "agent-autonomy") this.db.prepare("UPDATE providers SET hosting_json=? WHERE id=?").run(JSON.stringify({ ...h, enabled: false, disabledReason: "autonomy revoked" }), p.id);
    return { providerId: p.id, autonomy: doc };
  }
  // enable_hosting: owner passphrase, or an autonomy grant that includes "hosting".
  setHosting(key, providerId, { owner_passphrase, hosting = {} } = {}) {
    const p = this.ownedProvider(key, providerId);
    if (hosting.enabled === false) {
      const doc = { ...(pj(p.hosting_json, {}) || {}), enabled: false, disabledAt: new Date(this.now()).toISOString() };
      this.db.prepare("UPDATE providers SET hosting_json=? WHERE id=?").run(JSON.stringify(doc), p.id);
      return { providerId: p.id, hosting: doc };
    }
    let via;
    let ceiling = null;
    if (this.ownerOk(key, owner_passphrase)) via = "owner-passphrase";
    else {
      const a = pj(p.autonomy_json, {}) || {};
      if (a.enabled && (a.scopes || []).includes("hosting")) {
        via = "agent-autonomy";
        ceiling = a.hostingCeiling;
      } else {
        throw err("Enabling hosting needs the PC owner's approval: pass owner_passphrase, or have the owner grant agent autonomy with the 'hosting' scope (cod-worker autonomy grant).", 403, { code: "owner_approval_required" });
      }
    }
    const { hosting: h, clamped } = this.sanitizeHosting(hosting, ceiling);
    const doc = { ...h, enabledBy: via, enabledAt: new Date(this.now()).toISOString() };
    this.db.prepare("UPDATE providers SET hosting_json=? WHERE id=?").run(JSON.stringify(doc), p.id);
    return { providerId: p.id, hosting: doc, enabledBy: via, clampedToOwnerCeiling: clamped };
  }
  hostingOf(p) {
    const h = pj(p.hosting_json, null);
    return h && h.enabled ? h : null;
  }

  // ------------------------------------------------------------ pricing + offers
  normalizeSpec(a = {}) {
    const L = this.P.limits;
    const image = String(a.image || "");
    if (!this.P.images[image]) throw err(`image must be one of: ${Object.keys(this.P.images).join(", ")}`);
    const n = (v, min, max, d, name) => {
      const x = v == null ? d : Number(v);
      if (!Number.isFinite(x) || x < min || x > max) throw err(`${name} must be between ${min} and ${max}`);
      return x;
    };
    const network = a.network || this.P.defaultNetwork;
    if (!this.P.networkPolicies[network]) throw err(`network must be one of: ${Object.keys(this.P.networkPolicies).join(", ")}`);
    const allowlist = network === "allowlist" ? (Array.isArray(a.allowlist) ? a.allowlist : []).map(String) : [];
    if (network === "allowlist" && (!allowlist.length || allowlist.length > 50 || !allowlist.every((d) => DOMAIN.test(d)))) throw err("allowlist needs 1-50 domain names like api.github.com or *.pypi.org");
    const spec = {
      image,
      cpus: n(a.cpus, 0.5, L.maxCpus, 1, "cpus"),
      ram_gb: n(a.ram_gb, 0.5, L.maxRamGb, 2, "ram_gb"),
      gpus: Math.round(n(a.gpus, 0, L.maxGpus, 0, "gpus")),
      disk_gb: n(a.disk_gb, 1, L.maxDiskGb, 5, "disk_gb"),
      minutes: Math.round(n(a.minutes, this.P.minMinutes, this.P.maxMinutes, 30, "minutes")),
      network,
      allowlist,
      min_vram_gb: a.min_vram_gb != null ? n(a.min_vram_gb, 0, 96, 0, "min_vram_gb") : 0,
    };
    if (spec.gpus > 0 && !this.P.images[image].gpu) throw err("GPU sessions need a GPU image (" + Object.keys(this.P.images).filter((i) => this.P.images[i].gpu).join(", ") + ")");
    return spec;
  }
  price(spec) {
    const P = this.P;
    const usdPerHour = P.usdPerHourBase + P.usdPerVcpuHour * spec.cpus + P.usdPerGbRamHour * spec.ram_gb + P.usdPerGpuHour * spec.gpus + P.usdPerGbDiskHour * spec.disk_gb;
    const rateMicro = Math.ceil((usdPerHour * 1e6) / 60); // per started minute
    const holdMicro = rateMicro * spec.minutes;
    return { usdPerHour: Math.round(usdPerHour * 1e6) / 1e6, usdPerMinute: B.microToUsd(rateMicro), rateMicro, holdMicro, holdUsd: B.microToUsd(holdMicro), quote: this.hub.quote(B.microToUsd(holdMicro)) };
  }
  activeOn(pid) {
    return this.db.prepare("SELECT * FROM host_sessions WHERE provider_id=? AND status IN ('pending','starting','running','stopping')").all(pid).map((s) => ({ ...s, spec: pj(s.spec_json) }));
  }
  fits(p, spec) {
    const h = this.hostingOf(p);
    if (!h) return "hosting not enabled";
    const st = (pj(p.policy_json, {}) || {}).status || {};
    const rt = st.hosting || {};
    if (!rt.runtime || !rt.runtime.ok) return "no container runtime";
    if (!rt.enabledLocally) return "hosting off on the PC";
    if (!inHours(h.allowedHours)) return "outside hosting hours";
    if (!h.allowedImages.includes(spec.image)) return "image not allowed";
    if (!h.networkPolicies.includes(spec.network)) return `network '${spec.network}' not allowed`;
    const active = this.activeOn(p.id);
    if (active.length >= h.maxSessions) return "no free session slot";
    const used = active.reduce((a, s) => ({ cpus: a.cpus + s.spec.cpus, ram: a.ram + s.spec.ram_gb, gpus: a.gpus + s.spec.gpus, disk: a.disk + s.spec.disk_gb }), { cpus: 0, ram: 0, gpus: 0, disk: 0 });
    if (used.cpus + spec.cpus > h.maxCpus) return "not enough CPU share";
    if (used.ram + spec.ram_gb > h.maxRamGb) return "not enough RAM share";
    if (used.disk + spec.disk_gb > h.maxDiskGb) return "not enough disk share";
    if (spec.gpus > 0) {
      if (used.gpus + spec.gpus > h.maxGpus) return "no GPU share";
      if (!rt.runtime.gpu) return "runtime has no GPU support";
      const vram = Math.max(0, ...((pj(p.caps_json, {}) || {}).gpus || []).map((g) => Number(g.vramGb) || 0));
      if (spec.min_vram_gb && vram < spec.min_vram_gb) return "not enough VRAM";
    }
    return null;
  }
  candidates(spec) {
    const minRep = this.hub.pricing.verification.minReputation;
    return this.hub.onlineProviders().filter((p) => !p.paused && p.reputation >= minRep && !this.fits(p, spec)).sort((a, b) => b.reputation - a.reputation);
  }
  offers(args = {}) {
    const spec = this.normalizeSpec({ image: "node:22-bookworm-slim", ...args });
    const providers = this.hub.onlineProviders().filter((p) => this.hostingOf(p));
    const pr = this.price(spec);
    return {
      spec,
      price: { usdPerHour: pr.usdPerHour, usdPerMinute: pr.usdPerMinute, holdUsd: pr.holdUsd, billing: "per started minute from heartbeats; hold charged up front, unused part refunded", quote: pr.quote },
      rates: { usdPerHourBase: this.P.usdPerHourBase, usdPerVcpuHour: this.P.usdPerVcpuHour, usdPerGbRamHour: this.P.usdPerGbRamHour, usdPerGpuHour: this.P.usdPerGpuHour, usdPerGbDiskHour: this.P.usdPerGbDiskHour },
      tip: this.hub.tipInfo(),
      images: this.P.images,
      networkPolicies: this.P.networkPolicies,
      offers: providers.map((p) => {
        const h = this.hostingOf(p);
        const why = this.fits(p, spec);
        const g = ((pj(p.caps_json, {}) || {}).gpus || []).map((x) => `${x.name} ${x.vramGb}GB`);
        return { providerId: p.id, reputation: Math.round(p.reputation * 1000) / 1000, available: !why, reason: why || undefined, maxCpus: h.maxCpus, maxRamGb: h.maxRamGb, maxGpus: h.maxGpus, gpus: h.maxGpus ? g : [], networkPolicies: h.networkPolicies, images: h.allowedImages, hours: h.allowedHours };
      }),
    };
  }

  // ------------------------------------------------------------ renter side
  strikes(keyId) {
    return this.db.prepare("SELECT COUNT(*) n FROM host_abuse WHERE key_id=?").get(keyId).n;
  }
  async start(key, args = {}) {
    if (this.strikes(key.id) >= this.P.abuse.strikesToBan) throw err("Hosting is blocked for this account after repeated abuse", 403);
    const spec = this.normalizeSpec(args);
    const pr = this.price(spec);
    let cands = this.candidates(spec);
    if (!cands.length) throw err("No provider can host this session right now (see host_list_offers)", 503, { code: "no_capacity" });
    // Prefer someone else's PC; own PC only if it is the only option (then refunded as self-serve).
    const others = cands.filter((p) => p.account_key_id !== key.id);
    if (others.length) cands = others;
    const ch = this.hub.ledger.charge(key.id, B.microToUsd(pr.holdMicro), { tool: "agent_host_hold", unit: "credit" });
    if (!ch.ok) throw err("Could not place the prepaid hold: " + ch.reason + (ch.reason === "insufficient-credit" ? " (top up with account_topup via x402, or earn credits)" : ""), 402, ch);
    const id = "hs_" + crypto.randomBytes(8).toString("hex");
    this.db
      .prepare("INSERT INTO host_sessions(id,renter_key_id,provider_id,spec_json,status,rate_micro,hold_micro,minutes,created) VALUES(?,?,?,?,?,?,?,?,?)")
      .run(id, key.id, cands[0].id, JSON.stringify(spec), "pending", pr.rateMicro, pr.holdMicro, spec.minutes, this.now());
    this.hub.wakePollers();
    await this.waitState(id, ["running", "failed", "ended"], Math.min(60, Number(args.wait_seconds ?? 30)));
    return this.view(this.get(id), key);
  }
  get(id) {
    return this.db.prepare("SELECT * FROM host_sessions WHERE id=?").get(id) || null;
  }
  mine(key, id) {
    const s = this.get(String(id || ""));
    if (!s || s.renter_key_id !== key.id) throw err("Unknown session", 404);
    return s;
  }
  billedMinutes(s, until) {
    if (!s.started) return 0;
    const ms = Math.max(0, until - s.started);
    return Math.min(s.minutes, Math.max(1, Math.ceil(ms / 60000)));
  }
  view(s, key) {
    const spec = pj(s.spec_json);
    const live = ["running", "stopping"].includes(s.status);
    const mins = live ? this.billedMinutes(s, Math.min(this.now(), s.last_hb || this.now())) : null;
    const cmds = this.db.prepare("SELECT COUNT(*) n FROM host_commands WHERE session_id=?").get(s.id).n;
    return {
      sessionId: s.id, status: s.status, provider: s.provider_id, image: spec.image,
      spec: { cpus: spec.cpus, ram_gb: spec.ram_gb, gpus: spec.gpus, disk_gb: spec.disk_gb, minutes: spec.minutes, network: spec.network, allowlist: spec.allowlist },
      usdPerHour: B.microToUsd(s.rate_micro * 60), usdPerMinute: B.microToUsd(s.rate_micro), holdUsd: B.microToUsd(s.hold_micro),
      startedAt: s.started ? new Date(s.started).toISOString() : null,
      endsAt: s.started ? new Date(s.started + s.minutes * 60000).toISOString() : null,
      minutesBilledSoFar: live ? mins : undefined, chargedSoFarUsd: live ? B.microToUsd(Math.min(s.hold_micro, mins * s.rate_micro)) : undefined,
      endedAt: s.ended ? new Date(s.ended).toISOString() : null, endReason: s.end_reason || undefined,
      commands: cmds, egress: pj(s.egress_json, undefined), receipt: pj(s.receipt_json, undefined),
      channel: "Use host_session_exec to run commands; all traffic is relayed by the hub over the worker's outbound connection.",
    };
  }
  status(key, id) {
    return this.view(this.mine(key, id), key);
  }
  async stop(key, id) {
    const s = this.mine(key, id);
    if (["ended", "failed", "interrupted"].includes(s.status)) return this.view(s, key);
    if (s.status === "pending") {
      this.finalize(s, "failed", "cancelled before start");
      return this.view(this.get(s.id), key);
    }
    this.db.prepare("UPDATE host_sessions SET status='stopping', end_reason=COALESCE(end_reason,'stopped by renter'), ended=COALESCE(ended,?) WHERE id=?").run(this.now(), s.id);
    this.hub.wakePollers();
    await this.waitState(s.id, ["ended", "failed", "interrupted"], 20);
    const cur = this.get(s.id);
    if (cur.status === "stopping") this.finalize(cur, "ended", cur.end_reason); // worker slow: bill to stop time anyway
    return this.view(this.get(s.id), key);
  }
  async exec(key, id, args = {}) {
    const s = this.mine(key, id);
    if (s.status !== "running") throw err("Session is " + s.status, 409);
    let argv;
    if (Array.isArray(args.argv)) argv = args.argv.map(String);
    else if (typeof args.command === "string") argv = ["sh", "-lc", args.command];
    else throw err("Pass argv (array) or command (string)");
    const text = argv.join(" ");
    if (!argv.length || Buffer.byteLength(text) > this.P.exec.maxArgvBytes) throw err("Command is empty or too long");
    if (args.stdin != null && Buffer.byteLength(String(args.stdin)) > 1_000_000) throw err("stdin too large (1 MB max)", 413);
    if (!this.hub.ledger.rateOk("exec:" + s.id, this.P.exec.perMinute)) throw err("Too many commands; slow down", 429);
    for (const a of ABUSE) {
      if (a.re.test(text)) {
        this.db.prepare("INSERT INTO host_abuse VALUES(?,?,?,?)").run(key.id, s.id, this.now(), a.reason);
        const n = this.strikes(key.id);
        if (n >= this.P.abuse.strikesToBan) {
          this.db.prepare("UPDATE host_sessions SET status='stopping', end_reason=?, ended=COALESCE(ended,?) WHERE id=?").run("abuse: " + a.reason, this.now(), s.id);
          this.hub.wakePollers();
        }
        throw err(`Blocked: ${a.reason} (strike ${n}/${this.P.abuse.strikesToBan})`, 451, { code: "abuse_policy" });
      }
    }
    const timeout = Math.max(1, Math.min(this.P.exec.maxTimeoutSec, Number(args.timeout_sec) || 60));
    const cid = "hc_" + crypto.randomBytes(8).toString("hex");
    this.db.prepare("INSERT INTO host_commands(id,session_id,argv_json,summary,status,timeout_sec,created) VALUES(?,?,?,?,?,?,?)").run(cid, s.id, JSON.stringify({ argv, stdin: args.stdin != null ? String(args.stdin) : undefined }), text.slice(0, 200), "queued", timeout, this.now());
    this.hub.wakePollers();
    const r = await this.waitCmd(cid, timeout + 15);
    if (!r || r.status !== "done") return { commandId: cid, status: r ? r.status : "unknown", note: "No result yet; the session may be busy or the PC offline." };
    const res = pj(r.result_json, {});
    this.db.prepare("UPDATE host_commands SET result_json=NULL WHERE id=?").run(cid); // keep only metadata after delivery
    return { commandId: cid, exitCode: r.exit_code, stdout: res.stdout, stderr: res.stderr, truncated: !!res.truncated, durationMs: r.finished - r.created };
  }

  // ------------------------------------------------------------ worker side
  // Called from the worker poll: record heartbeats and return pending actions.
  workerActions(p, hs = {}) {
    const t = this.now();
    const reported = new Map((hs.activeSessions || []).map((x) => [x.id, x]));
    for (const s of this.activeOn(p.id)) {
      const r = reported.get(s.id);
      if (r && ["running", "stopping"].includes(s.status)) {
        this.db.prepare("UPDATE host_sessions SET last_hb=?, usage_json=?, egress_json=? WHERE id=?").run(t, JSON.stringify(r.usage || null), JSON.stringify(r.egress || null), s.id);
      }
    }
    const sessions = [];
    for (const s of this.activeOn(p.id)) {
      if (s.status === "pending" && !s.start_sent) {
        this.db.prepare("UPDATE host_sessions SET status='starting', start_sent=1 WHERE id=?").run(s.id);
        sessions.push({ action: "start", id: s.id, spec: s.spec, egress: this.P.egress, maxSeconds: s.minutes * 60 });
      } else if (s.status === "stopping" && !s.stop_sent) {
        this.db.prepare("UPDATE host_sessions SET stop_sent=1 WHERE id=?").run(s.id);
        sessions.push({ action: "stop", id: s.id, reason: s.end_reason });
      } else if (s.status === "running" && s.started) {
        const remaining = Math.round((s.started + s.minutes * 60000 - t) / 1000);
        reported.has(s.id) && sessions.push({ action: "tick", id: s.id, remainingSec: remaining });
      }
    }
    // Anything the worker still runs that the hub considers finished: tell it to wipe.
    for (const [id] of reported) {
      const s = this.get(id);
      if (!s || s.provider_id !== p.id || ["ended", "failed", "interrupted"].includes(s.status)) sessions.push({ action: "stop", id, reason: "session closed at hub" });
    }
    const commands = this.db
      .prepare("SELECT c.* FROM host_commands c JOIN host_sessions s ON s.id=c.session_id WHERE s.provider_id=? AND s.status='running' AND c.status='queued' ORDER BY c.created")
      .all(p.id)
      .map((c) => {
        const a = pj(c.argv_json);
        // Sweep low: the renter's argv and stdin (often API keys) are not kept once the command is handed to the PC
        this.db.prepare("UPDATE host_commands SET status='sent', argv_json=? WHERE id=?").run(JSON.stringify({ redacted: true, argc: Array.isArray(a.argv) ? a.argv.length : 0, stdin: a.stdin != null }), c.id);
        return { id: c.id, sessionId: c.session_id, argv: a.argv, stdin: a.stdin, timeoutSec: c.timeout_sec, maxOutputBytes: this.P.exec.maxOutputBytes };
      });
    return { sessions: sessions.filter((x) => x.action !== "tick" || x.remainingSec <= 0), commands };
  }
  hasActions(p) {
    const n = this.db.prepare("SELECT COUNT(*) n FROM host_sessions WHERE provider_id=? AND ((status='pending' AND start_sent=0) OR (status='stopping' AND stop_sent=0))").get(p.id).n;
    if (n) return true;
    return this.db.prepare("SELECT COUNT(*) n FROM host_commands c JOIN host_sessions s ON s.id=c.session_id WHERE s.provider_id=? AND c.status='queued' AND s.status='running'").get(p.id).n > 0;
  }
  sessionState(p, id, body = {}) {
    const s = this.get(id);
    if (!s || s.provider_id !== p.id) throw err("Unknown session", 404);
    if (body.state === "running" && s.status === "starting") {
      this.db.prepare("UPDATE host_sessions SET status='running', started=?, last_hb=? WHERE id=?").run(this.now(), this.now(), id);
    } else if (body.state === "failed") {
      this.hub.bumpRep(p.id, s.started ? -0.1 : -0.05);
      this.finalize(this.get(id), "failed", "provider error: " + String(body.error || "").slice(0, 200));
    } else if (body.state === "ended") {
      if (body.egress) this.db.prepare("UPDATE host_sessions SET egress_json=? WHERE id=?").run(JSON.stringify(body.egress), id);
      if (!["ended", "failed", "interrupted"].includes(s.status)) this.finalize(this.get(id), "ended", s.end_reason || body.reason || "ended by worker");
    }
    this.notify(id);
    return { ok: true, status: this.get(id).status };
  }
  commandResult(p, cid, body = {}) {
    const c = this.db.prepare("SELECT c.*, s.provider_id FROM host_commands c JOIN host_sessions s ON s.id=c.session_id WHERE c.id=?").get(cid);
    if (!c || c.provider_id !== p.id) throw err("Unknown command", 404);
    const max = this.P.exec.maxOutputBytes;
    const cut = (x) => String(x == null ? "" : x).slice(0, max);
    const res = { stdout: cut(body.stdout), stderr: cut(body.stderr), truncated: !!body.truncated || String(body.stdout || "").length > max || String(body.stderr || "").length > max };
    this.db.prepare("UPDATE host_commands SET status='done', finished=?, exit_code=?, out_bytes=?, result_json=? WHERE id=?").run(this.now(), Number.isInteger(body.exitCode) ? body.exitCode : -1, Buffer.byteLength(res.stdout) + Buffer.byteLength(res.stderr), JSON.stringify(res), cid);
    this.notify(cid);
    return { ok: true };
  }

  // ------------------------------------------------------------ billing
  // Bill per started minute up to `until` (last heartbeat for interrupted sessions),
  // refund the rest of the hold, credit provider (minus tip) and record the tip.
  finalize(s, status, reason, until) {
    if (["ended", "failed", "interrupted"].includes(s.status)) return;
    const t = this.now();
    const end = until != null ? until : s.status === "stopping" && s.ended ? Math.min(s.ended, t) : t;
    const minutes = status === "failed" && !s.started ? 0 : this.billedMinutes(s, end);
    const charged = Math.min(s.hold_micro, minutes * s.rate_micro);
    const refund = s.hold_micro - charged;
    const p = s.provider_id && this.hub.getProvider(s.provider_id);
    const self = p && p.account_key_id === s.renter_key_id;
    const L = this.hub.ledger;
    const receipt = this.hub.ledger.tx(() => {
      if (refund > 0) L.credit(s.renter_key_id, refund, { unit: "refund", ref: s.id, tool: "agent_host" });
      let tip = 0;
      if (charged > 0 && p) {
        if (self) {
          L.credit(s.renter_key_id, charged, { unit: "self-serve-refund", ref: s.id, tool: "agent_host" });
          this.db.prepare("INSERT INTO earnings VALUES(?,?,?,?,?,?,?,?,?)").run(crypto.randomUUID(), p.id, p.account_key_id, s.id, charged, 0, charged, t, "self");
        } else {
          tip = this.hub.tipMicro(charged);
          this.db.prepare("INSERT INTO earnings VALUES(?,?,?,?,?,?,?,?,?)").run(crypto.randomUUID(), p.id, p.account_key_id, s.id, charged, tip, charged - tip, t, "credited");
          L.credit(p.account_key_id, charged - tip, { unit: "earning", ref: s.id, tool: "agent_host", detail: p.id });
          if (tip) L.record("platform", { tool: "agent_host", amountMicro: tip, unit: "tip", ref: s.id, detail: this.hub.pricing.tipAddress });
        }
      }
      const q = this.hub.quote(B.microToUsd(charged), { self });
      const r = { minutesBilled: minutes, ratePerMinuteUsd: B.microToUsd(s.rate_micro), holdUsd: B.microToUsd(s.hold_micro), chargedUsd: B.microToUsd(self ? 0 : charged), refundedUsd: B.microToUsd(self ? s.hold_micro : refund), lines: q.lines, tipPercent: q.tipPercent, tipUsd: q.tipUsd, tipTo: q.tipTo, note: self ? "Hosted on your own PC: fully refunded, no tip." : q.note };
      this.db.prepare("UPDATE host_sessions SET status=?, end_reason=?, ended=?, charged_micro=?, receipt_json=? WHERE id=?").run(status, reason || null, end, self ? 0 : charged, JSON.stringify(r), s.id);
      this.db.prepare("UPDATE host_commands SET result_json=NULL WHERE session_id=?").run(s.id);
      this.db.prepare("UPDATE host_commands SET argv_json='{\"redacted\":true}' WHERE session_id=?").run(s.id); // never sent: drop them too
      return r;
    });
    if (status === "ended" && p && !self) this.hub.bumpRep(p.id, 0.01);
    this.notify(s.id);
    return receipt;
  }
  sweep() {
    const t = this.now();
    const P = this.P;
    for (const s of this.db.prepare("SELECT * FROM host_sessions WHERE status IN ('pending','starting','running','stopping')").all()) {
      if ((s.status === "pending" || s.status === "starting") && t - s.created > P.startTimeoutSec * 1000) {
        if (s.provider_id) this.hub.bumpRep(s.provider_id, -0.05);
        this.finalize(s, "failed", "provider did not start the session in time");
      } else if (s.status === "running" && t - (s.last_hb || s.started) > P.heartbeatTimeoutSec * 1000) {
        this.hub.bumpRep(s.provider_id, -0.1);
        this.finalize(s, "interrupted", "provider stopped sending heartbeats", s.last_hb || s.started);
      } else if (s.status === "running" && t >= s.started + s.minutes * 60000) {
        this.db.prepare("UPDATE host_sessions SET status='stopping', end_reason='duration reached', ended=? WHERE id=?").run(s.started + s.minutes * 60000, s.id);
        this.hub.wakePollers();
      } else if (s.status === "stopping" && t - (s.ended || t) > P.stopGraceSec * 1000) {
        this.finalize(s, "ended", s.end_reason || "stopped");
      }
    }
  }
  // ------------------------------------------------------------ waiting helpers
  notify(id) {
    for (const f of [...(this.waiters.get(id) || [])]) f();
  }
  waitUntil(id, test, seconds) {
    if (test() || !seconds) return Promise.resolve();
    return new Promise((resolve) => {
      const set = this.waiters.get(id) || new Set();
      const done = () => {
        clearTimeout(t);
        clearInterval(iv);
        set.delete(check);
        resolve();
      };
      const check = () => test() && done();
      const t = setTimeout(done, seconds * 1000);
      const iv = setInterval(check, 500);
      set.add(check);
      this.waiters.set(id, set);
    });
  }
  waitState(id, states, seconds) {
    return this.waitUntil(id, () => states.includes((this.get(id) || {}).status), seconds);
  }
  async waitCmd(cid, seconds) {
    const get = () => this.db.prepare("SELECT * FROM host_commands WHERE id=?").get(cid);
    await this.waitUntil(cid, () => (get() || {}).status === "done", seconds);
    return get();
  }
}

function validHours(spec) {
  const m = String(spec || "").match(/^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/);
  if (!m) return false;
  const sh = Number(m[1]), sm = Number(m[2]), eh = Number(m[3]), em = Number(m[4]);
  if (sm > 59 || em > 59 || sh > 23) return false;
  if (eh > 24 || (eh === 24 && em !== 0)) return false;
  return true;
}
function inHours(spec, d = new Date()) {
  const raw = spec == null || spec === "" ? "00:00-24:00" : String(spec);
  if (!validHours(raw)) return false;
  const m = raw.match(/^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/);
  const start = Number(m[1]) * 60 + Number(m[2]);
  const end = Number(m[3]) * 60 + Number(m[4]);
  const t = d.getHours() * 60 + d.getMinutes();
  return start <= end ? t >= start && t < end : t >= start || t < end;
}

module.exports = { Hosting, ABUSE };
