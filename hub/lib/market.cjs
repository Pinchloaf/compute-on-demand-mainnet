"use strict";
// Marketplace core: accounts, providers, job queue/routing, provider ledger,
// reputation, earn-to-spend balances, withdrawals and batched (dry-run) payouts.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const B = require("./billing.cjs");
const S = require("./safety.cjs");
const CAN = require("./canary.cjs");
const { Hosting } = require("./hosting.cjs");

const PROVIDER_PREFIX = "cod_pk_";
const CONSENT_VERSION = "cod-owner-consent-v1";
const now = () => Date.now();
const j = (v) => JSON.stringify(v == null ? null : v);
const pj = (s, d = null) => {
  try {
    return s == null ? d : JSON.parse(s);
  } catch {
    return d;
  }
};
const err = (msg, status = 400, extra = {}) => Object.assign(new Error(msg), { status, ...extra });

class Hub {
  constructor({ dir, env = process.env, pricingFile, facilitator, contentFilter, random = Math.random, clock } = {}) {
    this.clock = clock || Date.now;
    this.dir = dir;
    this.env = env;
    this.pricing = B.loadPricing(pricingFile);
    // Tip: a configurable percent of every paid job, sent to the operator's address.
    const tipEnv = env.COD_TIP_PERCENT;
    // Tip bounds match the escrow contract: never below 0.5% (MIN_TIP_BPS 50), never above 10% (MAX_TIP_BPS 1000).
    const tipPct = Number(tipEnv != null && tipEnv !== "" ? tipEnv : this.pricing.tipPercent ?? 2);
    if (!Number.isFinite(tipPct) || tipPct < 0.5 || tipPct > 10) throw new Error(`COD_TIP_PERCENT must be between 0.5 and 10 (got ${tipEnv ?? this.pricing.tipPercent}); the tip cannot be turned off`);
    this.pricing.tipPercent = tipPct;
    this.pricing.tipAddress = B.isEthAddress(env.COD_TIP_ADDRESS) ? env.COD_TIP_ADDRESS : this.pricing.tipAddress || this.pricing.platformPayoutAddress;
    if (env.COD_EARNINGS_HOLD_HOURS != null && env.COD_EARNINGS_HOLD_HOURS !== "") this.pricing.payouts.earningsHoldHours = Number(env.COD_EARNINGS_HOLD_HOURS);
    if (env.COD_SPOT_CHECK_RATE) this.pricing.verification.spotCheckRate = Number(env.COD_SPOT_CHECK_RATE);
    this.ledger = new B.Ledger(dir);
    this.db = this.ledger.db;
    this.facilitator = B.makeFacilitator({ pricing: this.pricing, env, facilitator });
    this.contentFilter = contentFilter || S.makeContentFilter(env);
    this.random = random;
    this.jobWaiters = new Map();
    this.pollWaiters = new Set();
    this.resultsDir = path.join(dir, "results");
    this.payoutDir = path.join(dir, "payouts");
    fs.mkdirSync(this.resultsDir, { recursive: true });
    fs.mkdirSync(this.payoutDir, { recursive: true });
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS providers (
        id TEXT PRIMARY KEY, account_key_id TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, name TEXT, wallet TEXT,
        caps_json TEXT, policy_json TEXT, consent_json TEXT, paused INTEGER NOT NULL DEFAULT 0,
        reputation REAL NOT NULL, jobs_ok INTEGER NOT NULL DEFAULT 0, jobs_failed INTEGER NOT NULL DEFAULT 0,
        canaries_ok INTEGER NOT NULL DEFAULT 0, canaries_failed INTEGER NOT NULL DEFAULT 0,
        last_seen INTEGER, last_canary INTEGER, created INTEGER NOT NULL, revoked INTEGER);
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY, tool TEXT NOT NULL, args_json TEXT NOT NULL, status TEXT NOT NULL,
        payer_key_id TEXT, payer_ip TEXT, pay_unit TEXT NOT NULL, price_micro INTEGER NOT NULL, charge_ref TEXT,
        provider_id TEXT, attempts INTEGER NOT NULL DEFAULT 0, excluded_json TEXT NOT NULL DEFAULT '[]',
        lease_until INTEGER, created INTEGER NOT NULL, started INTEGER, finished INTEGER,
        result_file TEXT, error TEXT, canary INTEGER NOT NULL DEFAULT 0, settle_tx TEXT);
      CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status, created);
      CREATE TABLE IF NOT EXISTS earnings (
        id TEXT PRIMARY KEY, provider_id TEXT NOT NULL, account_key_id TEXT NOT NULL, job_id TEXT NOT NULL UNIQUE,
        gross_micro INTEGER NOT NULL, fee_micro INTEGER NOT NULL, net_micro INTEGER NOT NULL, ts INTEGER NOT NULL, status TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS payouts (
        id TEXT PRIMARY KEY, account_key_id TEXT NOT NULL, wallet TEXT NOT NULL, amount_micro INTEGER NOT NULL,
        network TEXT NOT NULL, status TEXT NOT NULL, batch_id TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS payout_batches (
        id TEXT PRIMARY KEY, created INTEGER NOT NULL, network TEXT NOT NULL, total_micro INTEGER NOT NULL,
        count INTEGER NOT NULL, status TEXT NOT NULL, file TEXT, approved_by TEXT, approved_at INTEGER);
      CREATE TABLE IF NOT EXISTS signups (ts INTEGER NOT NULL, ip TEXT NOT NULL);`);
    try {
      this.db.exec("ALTER TABLE jobs ADD COLUMN canary_expect TEXT"); // sec-2 #4: known answer of an llm / transcription canary
    } catch (e) {
      if (!/duplicate column/i.test(String(e && e.message))) throw e;
    }
    this.hosting = new Hosting(this);
    this.sweeper = setInterval(() => this.sweep(), 1000);
    this.sweeper.unref();
  }
  close() {
    clearInterval(this.sweeper);
    for (const w of this.pollWaiters) w();
    this.ledger.close();
  }

  // ---------------------------------------------------------------- catalog
  catalog() {
    const p = this.pricing;
    return {
      service: p.serviceName,
      description: p.resourceDescription,
      tools: Object.entries(p.tools).map(([name, t]) => ({
        name, title: t.title, description: t.description, priceUsd: t.usd,
        usdPerMegapixelStep: t.usdPerMegapixelStep, usdPerOutputMegapixel: t.usdPerOutputMegapixel,
        usdPer1kTokens: t.usdPer1kTokens, usdPerMinute: t.usdPerMinute, usdMax: t.usdMax,
        freeTier: (p.freeTier.tools || []).includes(name),
      })),
      freeTier: p.freeTier,
      limits: p.limits,
      tip: this.tipInfo(),
      network: { online: this.onlineProviders().length, capabilities: this.networkCapabilities() },
      payment: {
        free: `No key and no payment: free tier (${p.freeTier.jobsPerDay} small jobs/day per IP or key). Or pass tier: "free" with a key.`,
        credits: "Prepaid or earned USD credits on a cod_ak_ key (Authorization: Bearer cod_ak_...). Create a key free with create_account.",
        x402: `x402 v2 exact scheme, USDC, network ${B.networkOf(p, this.env)}. Base mainnet is off unless COD_X402_ALLOW_MAINNET=true.`,
        earnToSpend: "Run the worker app to earn credits on the same key; spend them on any tool without an on-chain round trip.",
      },
    };
  }
  tipInfo() {
    return { percent: this.pricing.tipPercent, to: this.pricing.tipAddress, note: this.pricing.tipNote };
  }
  tipMicro(grossMicro) {
    return Math.floor((grossMicro * this.pricing.tipPercent) / 100);
  }
  // Transparent price breakdown used on quotes (402s, get_quote) and receipts.
  quote(usd, { payUnit = "paid", self = false } = {}) {
    const gross = B.usdToMicro(usd);
    const noTip = payUnit === "free" || self || gross === 0;
    const tip = noTip ? 0 : this.tipMicro(gross);
    const t = this.pricing.tipAddress;
    return {
      totalUsd: B.microToUsd(gross),
      lines: [
        { label: "compute (paid to the provider PC)", usd: B.microToUsd(gross - tip) },
        { label: `tip ${this.pricing.tipPercent}% to ${t}`, usd: B.microToUsd(tip), kind: "tip" },
      ],
      tipPercent: noTip ? 0 : this.pricing.tipPercent,
      tipUsd: B.microToUsd(tip),
      tipTo: t,
      note: payUnit === "free" ? "Free tier: no charge, no tip." : self ? "Served by your own PC: refunded, no tip." : "Tip is included in the total, not added on top.",
    };
  }
  quoteFor(tool, args = {}) {
    if (!this.pricing.tools[tool] || tool === "list_tools") throw err("Unknown tool", 404);
    const { wait_seconds, paymentPayload, tier, ...rest } = args || {};
    const freeTierEligible = (this.pricing.freeTier.tools || []).includes(tool) && !S.exceedsFree(tool, rest, this.pricing);
    const useFree = tier === "free" && freeTierEligible;
    const norm = S.normalizeArgs(tool, rest, this.pricing, { free: useFree });
    const usd = useFree ? 0 : S.priceUsd(this.pricing, tool, norm);
    return { tool, quote: this.quote(usd, { payUnit: useFree ? "free" : "paid" }), freeTierEligible, x402Network: B.networkOf(this.pricing, this.env) };
  }
  networkCapabilities() {
    const tools = new Set();
    for (const p of this.onlineProviders()) for (const t of this.providerTools(p)) tools.add(t);
    return [...tools].sort();
  }

  // --------------------------------------------------------------- accounts
  // Setup-code fix: the owner setup code is never handed to whoever creates the account over HTTP/MCP. cod-worker register
  // makes the code on the PC and sends only its sha256 (ownerSetupHash); the hub keeps that digest for the later claim.
  createAccount({ label, ip = "?", ownerSetupHash } = {}) {
    if (ownerSetupHash != null && !/^[a-f0-9]{64}$/.test(String(ownerSetupHash))) throw err("owner_setup_hash must be a sha256 hex digest", 400);
    const day = now() - 86400000;
    const n = this.db.prepare("SELECT COUNT(*) AS n FROM signups WHERE ip=? AND ts>=?").get(ip, day).n;
    if (n >= this.pricing.limits.signupsPerIpPerDay) throw err("Too many accounts from this address today", 429);
    this.db.prepare("INSERT INTO signups VALUES(?,?)").run(now(), ip);
    const k = this.ledger.issueKey({ label: label || "agent", pricing: this.pricing });
    if (ownerSetupHash != null) this.db.prepare("UPDATE api_keys SET owner_setup=? WHERE id=?").run(String(ownerSetupHash), k.id);
    return { accountId: k.id, apiKey: k.token, ownerSetupCode: k.ownerSetupCode, note: "Store this key; only a hash is kept. Spend credits or earn them by running the worker app." };
  }
  requireKey(headers) {
    const token = B.bearer(headers);
    const key = token ? this.ledger.findKey(token) : null;
    if (!key) throw err("A valid cod_ak_ API key is required (Authorization: Bearer ...)", 401);
    return key;
  }
  withdrawableMicro(keyId) {
    const hold = (this.pricing.payouts.earningsHoldHours || 0) * 3600000;
    const cleared = this.db.prepare("SELECT COALESCE(SUM(net_micro),0) s FROM earnings WHERE account_key_id=? AND status='credited' AND ts<=?").get(keyId, now() - hold).s;
    const out = this.db.prepare("SELECT COALESCE(SUM(amount_micro),0) s FROM payouts WHERE account_key_id=? AND status!='cancelled'").get(keyId).s;
    const credit = this.ledger.getKey(keyId).credit_micro;
    return Math.max(0, Math.min(credit, cleared - out));
  }
  balance(key) {
    const id = key.id;
    const earned = this.db.prepare("SELECT COALESCE(SUM(net_micro),0) s, COUNT(*) n FROM earnings WHERE account_key_id=? AND status='credited'").get(id);
    const earnedToday = this.db.prepare("SELECT COALESCE(SUM(net_micro),0) s FROM earnings WHERE account_key_id=? AND status='credited' AND ts>=?").get(id, now() - 86400000).s;
    const pend = this.db.prepare("SELECT COALESCE(SUM(amount_micro),0) s FROM payouts WHERE account_key_id=? AND status NOT IN ('cancelled','paid')").get(id).s;
    const k = this.ledger.getKey(id);
    return {
      accountId: id,
      creditUsd: B.microToUsd(k.credit_micro),
      earnedTotalUsd: B.microToUsd(earned.s),
      earnedJobs: earned.n,
      earnedTodayUsd: B.microToUsd(earnedToday),
      spentTodayUsd: B.microToUsd(this.ledger.spentToday(id)),
      withdrawableUsd: B.microToUsd(this.withdrawableMicro(id)),
      pendingWithdrawalsUsd: B.microToUsd(pend),
      earningsHoldHours: this.pricing.payouts.earningsHoldHours,
      caps: this.ledger.caps(id),
      freeJobsUsedToday: this.ledger.freeUsedToday("k:" + id),
      providers: this.db.prepare("SELECT id FROM providers WHERE account_key_id=? AND revoked IS NULL").all(id).map((r) => this.providerStatus(r.id)),
      recent: this.ledger.history(id, 20),
    };
  }
  setCaps(key, body = {}) {
    const r = this.ledger.setCaps(key.id, {
      dailyCapUsd: body.daily_spend_cap_usd,
      maxJobUsd: body.max_job_usd,
      spendEnabled: body.spend_enabled,
      ownerPassphrase: body.owner_passphrase,
    });
    if (!r.ok) throw err(r.reason === "owner-passphrase-required" ? "Raising caps or re-enabling spend needs the PC owner's passphrase (owner_passphrase). Lowering is always allowed." : r.reason === "owner-not-set" ? "This account has no owner yet, so caps can only be lowered. The PC owner sets up the account first (cod-worker register with the owner setup code)." : r.reason, r.status || 400);
    return r.caps;
  }
  /** Sec-2 #2: owner setup, out of band of the agent: needs the one-time owner setup code (or the current owner passphrase). */
  claimOwner(key, body = {}) {
    const sc = body.spend_caps || null;
    const r = this.ledger.claimOwner(key.id, {
      setupCode: body.setup_code,
      ownerSecretHash: body.owner_secret_hash,
      newOwnerPassphrase: body.new_owner_passphrase,
      ownerPassphrase: body.owner_passphrase,
      payoutWallet: body.payout_wallet || undefined,
      caps: sc ? { dailyCapUsd: sc.dailySpendCapUsd, maxJobUsd: sc.maxJobUsd, spendEnabled: sc.allowAgentSpend != null ? sc.allowAgentSpend !== false : undefined } : undefined,
    });
    if (!r.ok) throw err(r.reason, r.status || 400);
    return { ownerPassphraseSet: true, ...r.caps };
  }
  /** Sec-2 #3: change the withdrawal destination (owner passphrase). */
  setPayoutWallet(key, body = {}) {
    const r = this.ledger.setPayoutWallet(key.id, { wallet: body.wallet, ownerPassphrase: body.owner_passphrase });
    if (!r.ok) throw err(r.reason, r.status || 400);
    return r.caps;
  }

  // -------------------------------------------------------------- providers
  registerProvider(key, body = {}) {
    const c = body.consent || {};
    if (c.version !== CONSENT_VERSION || c.ownerConsent !== true || !c.consentedBy || !c.consentedAt)
      throw err(`Owner consent is required: consent.version="${CONSENT_VERSION}", ownerConsent=true, consentedBy, consentedAt (run "cod-worker consent" on the PC)`, 403);
    if (body.wallet && !B.isEthAddress(body.wallet)) throw err("wallet must be a 0x address");
    const token = PROVIDER_PREFIX + crypto.randomBytes(32).toString("hex");
    const id = "prv_" + crypto.randomBytes(6).toString("hex");
    const spend = c.spendCaps || {};
    // Sec-2 #2: an API-key request never sets the owner's passphrase hash (claimOwner does, with the one-time setup code)
    // and the consent's spend caps can only lower the account's caps here.
    const existing = this.ledger.getKey(key.id);
    const lower = (v, cur) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && (cur == null || B.usdToMicro(v) < cur) ? v : undefined);
    this.ledger.setCaps(key.id, {
      dailyCapUsd: lower(spend.dailySpendCapUsd, existing.daily_cap_micro),
      maxJobUsd: lower(spend.maxJobUsd, existing.max_job_micro),
      spendEnabled: spend.allowAgentSpend === false ? false : undefined,
    });
    this.db
      .prepare("INSERT INTO providers(id,account_key_id,token_hash,name,wallet,caps_json,policy_json,consent_json,paused,reputation,created) VALUES(?,?,?,?,?,?,?,?,?,?,?)")
      .run(id, key.id, B.digest(token), String(body.name || "worker").slice(0, 60), body.wallet || null, j(body.capabilities || {}), j(body.policy || {}), j({ ...c, ownerSecretHash: undefined, ownerGuard: undefined }), 0, this.pricing.verification.startReputation, now());
    return { providerId: id, providerToken: token, accountId: key.id, reputation: this.pricing.verification.startReputation };
  }
  updateConsent(key, providerId, body = {}) {
    const p = this.getProvider(providerId);
    if (!p || p.account_key_id !== key.id) throw err("Unknown provider for this account", 404);
    const k = this.ledger.getKey(key.id);
    const oc = this.ledger.ownerCheck(k.id, body.owner_passphrase); // H4: shared verifier + lockout
    if (!oc.ok) throw err(oc.status === 429 ? oc.reason : "The PC owner's passphrase is required to change consent", oc.status);
    const c = body.consent || {};
    if (c.version !== CONSENT_VERSION || c.ownerConsent !== true) throw err("Invalid consent document", 400);
    this.db.prepare("UPDATE providers SET consent_json=? WHERE id=?").run(j({ ...c, ownerSecretHash: undefined, ownerGuard: undefined }), providerId);
    const spend = c.spendCaps || {};
    this.ledger.setCaps(key.id, { dailyCapUsd: spend.dailySpendCapUsd, maxJobUsd: spend.maxJobUsd, spendEnabled: spend.allowAgentSpend !== false, ownerPassphrase: body.owner_passphrase });
    return this.providerStatus(providerId);
  }
  providerByToken(token) {
    if (!token || !String(token).startsWith(PROVIDER_PREFIX)) return null;
    const p = this.db.prepare("SELECT * FROM providers WHERE token_hash=? AND revoked IS NULL").get(B.digest(token));
    return p || null;
  }
  getProvider(id) {
    return this.db.prepare("SELECT * FROM providers WHERE id=?").get(id) || null;
  }
  onlineProviders() {
    return this.db.prepare("SELECT * FROM providers WHERE revoked IS NULL AND last_seen>=?").all(now() - 45000);
  }
  // The owner's consent (stored at registration, changeable only with the owner passphrase)
  // is the ceiling. The worker's live policy can narrow it, never widen it.
  consentLimits(p) {
    return (pj(p.consent_json, {}) || {}).limits || {};
  }
  providerTools(p) {
    const caps = pj(p.caps_json, {});
    const pol = pj(p.policy_json, {});
    const ceiling = new Set(this.consentLimits(p).allowedJobTypes || []);
    const allowed = new Set((pol.allowedJobTypes || []).filter((t) => ceiling.has(t)));
    return Object.keys(this.pricing.tools).filter((t) => t !== "list_tools" && allowed.has(t) && this.meets(t, {}, caps));
  }
  meets(tool, args, caps) {
    const req = (this.pricing.tools[tool] || {}).requires || {};
    const b = (caps.backends || {})[req.backend];
    if (!b || !b.ok) return false;
    const vram = Math.max(0, ...(caps.gpus || []).map((g) => Number(g.vramGb) || 0));
    if (req.minVramGb && vram < req.minVramGb) return false;
    if (req.feature && !(b.features || []).includes(req.feature)) return false;
    if (args.model && Array.isArray(b.models) && b.models.length && !b.models.includes(args.model)) return false;
    return true;
  }
  providerStatus(id) {
    const p = this.getProvider(id);
    if (!p) return null;
    const e = this.db.prepare("SELECT COALESCE(SUM(net_micro),0) s, COALESCE(SUM(fee_micro),0) f FROM earnings WHERE provider_id=? AND status='credited'").get(id);
    const running = this.db.prepare("SELECT COUNT(*) n FROM jobs WHERE provider_id=? AND status='running'").get(id).n;
    return {
      providerId: p.id, name: p.name, wallet: p.wallet, online: (p.last_seen || 0) >= now() - 45000,
      lastSeen: p.last_seen ? new Date(p.last_seen).toISOString() : null, pausedByHub: !!p.paused,
      reputation: Math.round(p.reputation * 1000) / 1000, eligible: p.reputation >= this.pricing.verification.minReputation && !p.paused,
      jobsOk: p.jobs_ok, jobsFailed: p.jobs_failed, canariesOk: p.canaries_ok, canariesFailed: p.canaries_failed, running,
      earnedUsd: B.microToUsd(e.s), tipsFromJobsUsd: B.microToUsd(e.f), tools: this.providerTools(p),
      worker: pj(p.policy_json, {}).status || null,
    };
  }
  setProviderPaused(key, providerId, paused) {
    const p = this.getProvider(providerId);
    if (!p || p.account_key_id !== key.id) throw err("Unknown provider for this account", 404);
    this.db.prepare("UPDATE providers SET paused=? WHERE id=?").run(paused ? 1 : 0, providerId);
    return this.providerStatus(providerId);
  }
  bumpRep(id, delta) {
    const p = this.getProvider(id);
    if (!p) return;
    const r = Math.max(0, Math.min(1, p.reputation + delta));
    this.db.prepare("UPDATE providers SET reputation=? WHERE id=?").run(r, id);
  }

  // --------------------------------------------------------------- jobs (agent side)
  async submit({ tool, args = {}, headers = {}, ip = "?", url, body, waitSeconds }) {
    const P = this.pricing;
    if (tool === "list_tools") return { status: 200, body: { ok: true, tool, priceUsd: 0, result: this.catalog() } };
    if (!P.tools[tool]) return { status: 404, body: { error: "Unknown tool" } };
    const token = B.bearer(headers);
    const key = token ? this.ledger.findKey(token) : null;
    if (token && !key) return { status: 401, body: { error: "Unknown or revoked API key" } };
    if (!this.ledger.rateOk(key ? key.id : "ip:" + ip, (key && key.per_min) || P.limits.perMinute)) return { status: 429, body: { error: "Too many requests; try again later" } };

    const payload = B.extractPaymentPayload(headers, body || {});
    const free = !payload && (args.tier === "free" || !key);
    let norm;
    try {
      if (free && args.tier !== "free" && S.exceedsFree(tool, args, P)) {
        return this.paymentRequired(tool, S.priceUsd(P, tool, S.normalizeArgs(tool, args, P)), url, `This request is beyond the free tier; pay with x402 or use a cod_ak_ key with credits (or pass tier: "free" to accept free limits)`);
      }
      if (free && !(P.freeTier.tools || []).includes(tool)) {
        if (key) throw err(`${tool} is not in the free tier`, 402);
        return this.paymentRequired(tool, S.priceUsd(P, tool, S.normalizeArgs(tool, args, P)), url, `${tool} is not in the free tier; pay with x402 or use a cod_ak_ key with credits`);
      }
      norm = S.normalizeArgs(tool, args, P, { free });
    } catch (e) {
      return { status: e.status || 400, body: { error: e.message } };
    }
    const verdict = await this.contentFilter({ tool, args: norm });
    if (!verdict.ok) return { status: 451, body: { error: verdict.reason, code: "content_policy" } };
    const queued = this.db.prepare("SELECT COUNT(*) n FROM jobs WHERE status IN ('queued','running')").get().n;
    if (queued >= P.limits.maxQueueDepth) return { status: 503, body: { error: "Network is busy; try again shortly" } };
    if (!this.networkCanRun(tool, norm)) return { status: 503, body: { error: `No online provider can run ${tool} right now`, code: "no_capacity", online: this.onlineProviders().length } };
    const wait = Math.max(0, Math.min(P.limits.maxWaitSeconds, waitSeconds != null ? Number(waitSeconds) : P.tools[tool].timeLimitSec));

    if (free) {
      const who = key ? "k:" + key.id : "ip:" + ip;
      if (this.ledger.freeUsedToday(who) >= P.freeTier.jobsPerDay) {
        if (key) return { status: 402, body: { error: "Free tier used up for today; drop tier:free to pay with credits" } };
        return this.paymentRequired(tool, S.priceUsd(P, tool, S.normalizeArgs(tool, args, P)), url, "Free tier used up for today; pay with x402 or a cod_ak_ key");
      }
      this.ledger.useFree(who);
      const job = this.createJob({ tool, args: norm, payerKeyId: key && key.id, ip, payUnit: "free", micro: 0 });
      return this.respond(job, await this.waitFor(job.id, wait), { tier: "free", freeTierLimits: P.freeTier, receipt: this.quote(0, { payUnit: "free" }) });
    }

    const usd = S.priceUsd(P, tool, norm);
    if (payload) return this.submitX402({ tool, norm, usd, payload, key, ip, url, wait });
    if (!key) return this.paymentRequired(tool, usd, url);
    const ch = this.ledger.charge(key.id, usd, { tool, unit: "credit" });
    if (!ch.ok) {
      if (ch.reason === "insufficient-credit") return this.paymentRequired(tool, usd, url, `Not enough credit ($${ch.creditUsd} < $${usd}); top up, earn by running a worker, or pay with x402`, key);
      return { status: 402, body: { error: "Spend blocked: " + ch.reason, ...ch } };
    }
    const job = this.createJob({ tool, args: norm, payerKeyId: key.id, ip, payUnit: "credit", micro: B.usdToMicro(usd), chargeRef: ch.id });
    const finished = await this.waitFor(job.id, wait);
    const self = finished.provider_id && this.getProvider(finished.provider_id).account_key_id === key.id;
    return this.respond(job, finished, { paid: "credit", priceUsd: usd, creditLeftUsd: self && finished.status === "done" ? B.microToUsd(this.ledger.getKey(key.id).credit_micro) : ch.creditUsd, receipt: this.quote(usd, { self: !!self }) });
  }
  paymentRequired(tool, usd, url, error, key) {
    let body;
    try {
      body = B.paymentRequiredBody(this.pricing, { tool, usd, url, error, env: this.env });
    } catch (e) {
      return { status: 503, body: { error: e.message } };
    }
    body.priceUsd = usd;
    body.quote = this.quote(usd);
    body.alternatives = key ? undefined : "Or create a free cod_ak_ key (create_account) and use credits or earned balance.";
    return { status: 402, headers: { "PAYMENT-REQUIRED": B.encodePaymentRequired(body) }, body };
  }
  async submitX402({ tool, norm, usd, payload, key, ip, url, wait }) {
    if (payload.x402Version !== 2) return { status: 400, body: { error: "Unsupported x402 version" } };
    let reqs;
    try {
      reqs = B.paymentRequirements(this.pricing, { usd, env: this.env });
    } catch (e) {
      return { status: 503, body: { error: e.message } };
    }
    if (!reqs.payTo || reqs.payTo === B.ZERO_ADDR) return { status: 503, body: { error: "Platform payout address is not configured" } };
    const nonce = payload && payload.payload && payload.payload.authorization && payload.payload.authorization.nonce;
    if (!nonce || !this.ledger.rememberNonce(nonce)) return { status: 409, body: { error: "Payment nonce already used or missing" } };
    const v = await this.facilitator.verify(payload, reqs);
    if (!v || v.isValid !== true) {
      this.ledger.record(key && key.id, { tool, unit: "x402", ref: nonce, ok: 0, detail: (v && v.invalidReason) || "verify-failed" });
      return this.paymentRequired(tool, usd, url, (v && v.invalidReason) || "Payment verification failed", key);
    }
    // Run first, settle only on success, so the payer is never charged for a failed job.
    const job = this.createJob({ tool, args: norm, payerKeyId: key && key.id, ip, payUnit: "x402", micro: B.usdToMicro(usd), chargeRef: nonce });
    const done = await this.waitFor(job.id, Math.max(wait, this.pricing.tools[tool].timeLimitSec));
    if (!done || done.status !== "done") {
      if (done && done.status !== "failed") this.cancel(job.id, "x402 job did not finish in time; payment not settled");
      return { status: 504, body: { error: "Job did not complete; your payment was not settled", jobId: job.id } };
    }
    const s = await this.facilitator.settle(payload, reqs);
    if (!s || s.success !== true) {
      this.db.prepare("UPDATE jobs SET error=? WHERE id=?").run("settle-failed: " + ((s && s.errorReason) || "unknown"), job.id);
      return { status: 402, headers: { "PAYMENT-RESPONSE": B.settlementHeader(s || {}) }, body: { error: "Payment settlement failed", reason: s && s.errorReason } };
    }
    this.db.prepare("UPDATE jobs SET settle_tx=? WHERE id=?").run(s.transaction, job.id);
    this.ledger.record(key && key.id, { tool, amountMicro: -B.usdToMicro(usd), unit: "x402", ref: s.transaction, ok: 1, detail: s.payer });
    this.creditEarnings(this.getJob(job.id));
    const out = this.respond(job, this.getJob(job.id), { paid: "x402", priceUsd: usd, transaction: s.transaction, network: reqs.network, receipt: this.quote(usd) });
    out.headers = { "PAYMENT-RESPONSE": B.settlementHeader(s) };
    return out;
  }
  // Buy credits with x402 (used for hosting holds and any tool). Top-ups are never withdrawable.
  async topup(key, { amount_usd } = {}, headers = {}, url = "/api/v1/account/topup") {
    const usd = Number(amount_usd);
    if (!Number.isFinite(usd) || usd < 0.01 || usd > 100) return { status: 400, body: { error: "amount_usd must be between 0.01 and 100" } };
    const payload = B.extractPaymentPayload(headers, {});
    if (!payload) {
      const pr = this.paymentRequired("account_topup", usd, url, "Pay the top-up amount with x402", key);
      if (pr.body) delete pr.body.quote; // a top-up is not a job: no tip line
      return pr;
    }
    let reqs;
    try {
      reqs = B.paymentRequirements(this.pricing, { usd, env: this.env });
    } catch (e) {
      return { status: 503, body: { error: e.message } };
    }
    const nonce = payload && payload.payload && payload.payload.authorization && payload.payload.authorization.nonce;
    if (!nonce || !this.ledger.rememberNonce(nonce)) return { status: 409, body: { error: "Payment nonce already used or missing" } };
    const v = await this.facilitator.verify(payload, reqs);
    if (!v || v.isValid !== true) return this.paymentRequired("account_topup", usd, url, (v && v.invalidReason) || "Payment verification failed", key);
    const st = await this.facilitator.settle(payload, reqs);
    if (!st || st.success !== true) return { status: 402, body: { error: "Payment settlement failed", reason: st && st.errorReason } };
    const g = this.ledger.credit(key.id, B.usdToMicro(usd), { unit: "topup_x402", ref: st.transaction, tool: "account_topup", detail: st.payer });
    return { status: 200, headers: { "PAYMENT-RESPONSE": B.settlementHeader(st) }, body: { ok: true, toppedUpUsd: usd, creditUsd: g.creditUsd, transaction: st.transaction, note: "Top-up credits are spendable on any tool or hosting session but are not withdrawable." } };
  }
  networkCanRun(tool, args) {
    const ready = (p) => {
      const st = pj(p.policy_json, {}).status || {};
      return st.accepting || String(st.reason || "").startsWith("busy");
    };
    return this.onlineProviders().some((p) => !p.paused && ready(p) && p.reputation >= this.pricing.verification.minReputation && this.providerTools(p).includes(tool) && this.meets(tool, args, pj(p.caps_json, {})));
  }
  createJob({ tool, args, payerKeyId, ip, payUnit, micro, chargeRef, canary = 0, providerId = null, canaryExpect = null }) {
    // sec-2 #4: canaries get ordinary job ids (they used to be "cny_..."), so a worker cannot answer only the spot checks honestly
    const id = "job_" + crypto.randomBytes(8).toString("hex");
    this.db
      .prepare("INSERT INTO jobs(id,tool,args_json,status,payer_key_id,payer_ip,pay_unit,price_micro,charge_ref,created,canary,provider_id,canary_expect) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(id, tool, j(args), "queued", payerKeyId || null, ip || null, payUnit, micro, chargeRef || null, now(), canary, providerId, canaryExpect == null ? null : j(canaryExpect));
    for (const w of this.pollWaiters) w();
    return this.getJob(id);
  }
  getJob(id) {
    return this.db.prepare("SELECT * FROM jobs WHERE id=?").get(id) || null;
  }
  jobView(job, { withResult = true } = {}) {
    const res = withResult && job.result_file && fs.existsSync(job.result_file) ? pj(fs.readFileSync(job.result_file, "utf8")) : undefined;
    return {
      jobId: job.id, tool: job.tool, status: job.status, priceUsd: B.microToUsd(job.price_micro), paid: job.pay_unit,
      provider: job.provider_id, attempts: job.attempts, createdAt: new Date(job.created).toISOString(),
      durationMs: job.finished && job.started ? job.finished - job.started : undefined, error: job.error || undefined,
      resultExpired: job.status === "done" && !job.result_file ? true : undefined,
      transaction: job.settle_tx || undefined, receipt: job.canary ? undefined : this.quote(B.microToUsd(job.price_micro), { payUnit: job.pay_unit }), result: res,
    };
  }
  jobForCaller(id, headers, ip) {
    const job = this.getJob(id);
    if (!job || job.canary) throw err("Unknown job", 404);
    const token = B.bearer(headers);
    const key = token ? this.ledger.findKey(token) : null;
    const mine = key ? job.payer_key_id === key.id : !job.payer_key_id && job.payer_ip === ip;
    if (!mine) throw err("Unknown job", 404);
    return this.jobView(job);
  }
  respond(job, done, extra) {
    const cur = done || this.getJob(job.id);
    if (cur.status === "done") return { status: 200, body: { ok: true, ...this.jobView(cur), ...extra } };
    if (cur.status === "failed" || cur.status === "cancelled") return { status: 502, body: { ok: false, ...this.jobView(cur, { withResult: false }), ...extra, refunded: cur.pay_unit === "credit" } };
    return { status: 202, body: { ok: true, ...this.jobView(cur, { withResult: false }), ...extra, poll: `get_job with jobId ${cur.id}` } };
  }
  waitFor(id, seconds) {
    const cur = this.getJob(id);
    if (["done", "failed", "cancelled"].includes(cur.status) || !seconds) return Promise.resolve(cur);
    return new Promise((resolve) => {
      const set = this.jobWaiters.get(id) || new Set();
      const fin = () => {
        clearTimeout(t);
        set.delete(fin);
        resolve(this.getJob(id));
      };
      const t = setTimeout(fin, seconds * 1000);
      set.add(fin);
      this.jobWaiters.set(id, set);
    });
  }
  notifyJob(id) {
    for (const f of [...(this.jobWaiters.get(id) || [])]) f();
    this.jobWaiters.delete(id);
  }
  cancel(id, reason) {
    const job = this.getJob(id);
    if (!job || ["done", "failed", "cancelled"].includes(job.status)) return;
    this.db.prepare("UPDATE jobs SET status='cancelled', error=?, finished=? WHERE id=?").run(reason, now(), id);
    this.refund(job);
    this.notifyJob(id);
  }
  refund(job) {
    if (job.pay_unit === "credit" && job.price_micro > 0 && job.payer_key_id)
      this.ledger.credit(job.payer_key_id, job.price_micro, { unit: "refund", ref: job.id, tool: job.tool });
  }

  // --------------------------------------------------------------- jobs (worker side)
  heartbeat(p, status = {}) {
    const policy = pj(p.policy_json, {});
    const caps = status.capabilities || pj(p.caps_json, {});
    const nextPolicy = { ...policy, ...(status.policy || {}), status: { accepting: !!status.accepting, reason: status.reason || null, running: status.running || 0, idle: status.idle, hosting: status.hosting ? { runtime: status.hosting.runtime || null, enabledLocally: !!status.hosting.enabledLocally, active: (status.hosting.activeSessions || []).length } : null, at: new Date().toISOString() } };
    this.db.prepare("UPDATE providers SET last_seen=?, caps_json=?, policy_json=? WHERE id=?").run(now(), j(caps), j(nextPolicy), p.id);
    return this.getProvider(p.id);
  }
  wakePollers() {
    for (const w of this.pollWaiters) w();
  }
  async poll(provider, status = {}, waitSeconds = 20) {
    let p = this.heartbeat(provider, status);
    const control = { pausedByHub: !!p.paused, reputation: p.reputation, hosting: this.hosting.hostingOf(p) };
    const hs = status.hosting || {};
    const withHosting = (out) => {
      const a = this.hosting.workerActions(p, hs);
      return { ...out, sessions: a.sessions, commands: a.commands };
    };
    const jobsOk = () => status.accepting && !p.paused && p.reputation >= this.pricing.verification.minReputation;
    if (p.reputation < this.pricing.verification.minReputation) control.suspended = "reputation below minimum; contact support";
    const deadline = now() + Math.max(0, Math.min(25, waitSeconds)) * 1000;
    for (;;) {
      if (this.hosting.hasActions(p)) return withHosting({ jobs: [], control });
      const job = jobsOk() ? this.claim(p, Number(status.freeSlots) || 1) : null;
      if (job) return withHosting({ jobs: [this.workerJob(job)], control });
      if (now() >= deadline) return withHosting({ jobs: [], control });
      await new Promise((resolve) => {
        const f = () => {
          clearTimeout(t);
          this.pollWaiters.delete(f);
          resolve();
        };
        const t = setTimeout(f, Math.min(1000, Math.max(0, deadline - now())));
        this.pollWaiters.add(f);
      });
      p = this.getProvider(p.id);
      if (!p) return { jobs: [], control };
    }
  }
  workerJob(job) {
    return { id: job.id, tool: job.tool, args: pj(job.args_json), timeLimitSec: this.pricing.tools[job.tool].timeLimitSec, leaseUntil: new Date(job.lease_until).toISOString() };
  }
  claim(p, freeSlots) {
    const policy = pj(p.policy_json, {});
    const caps = pj(p.caps_json, {});
    const running = this.db.prepare("SELECT COUNT(*) n FROM jobs WHERE provider_id=? AND status='running'").get(p.id).n;
    const maxC = Math.max(1, Math.min(8, Number(policy.maxConcurrentJobs) || 1, Number(this.consentLimits(p).maxConcurrentJobs) || 1));
    if (running >= maxC || freeSlots < 1) return null;
    const tools = this.providerTools(p);
    // Spot-check: occasionally (and on a provider's first poll, and right after a failed llm / transcription canary) hand it a
    // known-answer canary for one of the tools it offers. Sec-2 #4: before, only run_cpu_task providers were ever checked.
    const canaryTools = CAN.CANARY_TOOLS.filter((t) => tools.includes(t) && (t !== "llm_chat" && t !== "transcribe_audio" ? true : this.meets(t, {}, caps)));
    if (canaryTools.length && (!p.last_canary || this.random() < this.pricing.verification.spotCheckRate)) {
      const tool = canaryTools[Math.min(canaryTools.length - 1, Math.floor(this.random() * canaryTools.length))];
      const made = CAN.makeCanary(tool);
      this.db.prepare("UPDATE providers SET last_canary=? WHERE id=?").run(now(), p.id);
      const c = this.createJob({ tool, args: made.args, payUnit: "canary", micro: 0, canary: 1, providerId: p.id, canaryExpect: made.expect });
      return this.lease(c, p);
    }
    const rows = this.db.prepare("SELECT * FROM jobs WHERE status='queued' AND canary=0 ORDER BY created LIMIT 100").all();
    for (const job of rows) {
      if (!tools.includes(job.tool)) continue;
      if (pj(job.excluded_json, []).includes(p.id)) continue;
      // Prefer someone else's PC for an account's own jobs; fall back to its own after 3s.
      if (job.payer_key_id && job.payer_key_id === p.account_key_id && now() - job.created < 3000) continue;
      if (!this.meets(job.tool, pj(job.args_json, {}), caps)) continue;
      const leased = this.lease(job, p);
      if (leased) return leased;
    }
    return null;
  }
  lease(job, p) {
    const until = now() + this.pricing.tools[job.tool].timeLimitSec * 1000;
    const r = this.db.prepare("UPDATE jobs SET status='running', provider_id=?, started=?, lease_until=?, attempts=attempts+1 WHERE id=? AND status='queued'").run(p.id, now(), until, job.id);
    return r.changes ? this.getJob(job.id) : null;
  }
  complete(p, jobId, body = {}) {
    const job = this.getJob(jobId);
    if (!job || job.provider_id !== p.id) throw err("Unknown job", 404);
    if (job.status !== "running") throw err("Job is no longer assigned to you (" + job.status + ")", 409);
    const args = pj(job.args_json);
    if (body.ok !== true) {
      this.failAttempt(job, p, String(body.error || "worker error").slice(0, 300), -0.05);
      return { accepted: false };
    }
    const v = S.validateResult(job.tool, args, body.result, this.pricing);
    if (job.canary) {
      // sec-2 #4: llm / transcription canaries are checked against their known answer. A wrong CPU result is certain
      // cheating (-0.4); a model can occasionally get a canary wrong, so those cost -0.15 and are re-checked on the next poll
      // (a junk provider falls below minReputation within a few polls, a working one recovers).
      const chk = v.ok ? CAN.checkCanary(job.tool, pj(job.canary_expect, null), body.result) : v;
      const ok = !!chk.ok;
      const strict = job.tool === "run_cpu_task";
      this.db.prepare(`UPDATE providers SET ${ok ? "canaries_ok=canaries_ok+1" : "canaries_failed=canaries_failed+1"} WHERE id=?`).run(p.id);
      this.bumpRep(p.id, ok ? 0.05 : strict ? -0.4 : -0.15);
      if (!ok && !strict) this.db.prepare("UPDATE providers SET last_canary=NULL WHERE id=?").run(p.id);
      this.db.prepare("UPDATE jobs SET status=?, finished=?, error=? WHERE id=?").run(ok ? "done" : "failed", now(), ok ? null : chk.reason, job.id);
      return { accepted: ok, canary: true };
    }
    if (!v.ok) {
      this.failAttempt(job, p, "result rejected: " + v.reason, v.hard ? -0.3 : -0.05);
      return { accepted: false, reason: v.reason };
    }
    const file = path.join(this.resultsDir, job.id + ".json");
    fs.writeFileSync(file, JSON.stringify(body.result));
    this.db.prepare("UPDATE jobs SET status='done', finished=?, result_file=?, error=NULL WHERE id=?").run(now(), file, job.id);
    this.db.prepare("UPDATE providers SET jobs_ok=jobs_ok+1 WHERE id=?").run(p.id);
    this.bumpRep(p.id, 0.02 * (1 - p.reputation));
    const done = this.getJob(job.id);
    if (done.pay_unit !== "x402") this.creditEarnings(done); // x402 credits after settlement
    this.notifyJob(job.id);
    return { accepted: true };
  }
  failAttempt(job, p, reason, repDelta) {
    this.db.prepare("UPDATE providers SET jobs_failed=jobs_failed+1 WHERE id=?").run(p.id);
    this.bumpRep(p.id, repDelta);
    const excluded = [...new Set([...pj(job.excluded_json, []), p.id])];
    if (job.attempts < 2 && !job.canary) {
      this.db.prepare("UPDATE jobs SET status='queued', provider_id=NULL, lease_until=NULL, excluded_json=?, error=? WHERE id=?").run(j(excluded), reason, job.id);
      for (const w of this.pollWaiters) w();
    } else {
      this.db.prepare("UPDATE jobs SET status='failed', finished=?, error=?, excluded_json=? WHERE id=?").run(now(), reason, j(excluded), job.id);
      this.refund(job);
      this.notifyJob(job.id);
    }
  }
  /**
   * Audit t346 #10: result files used to stay on disk for ever. Finished jobs lose their result COD_JOB_RESULT_RETENTION_HOURS
   * (default 24 h, like the prompts) after they finished; the job row (price, receipt, status) stays. Files with no job row are
   * removed by age too.
   */
  pruneResults(keepMs) {
    const before = now() - keepMs;
    const drop = (f) => {
      try {
        fs.unlinkSync(f);
        return true;
      } catch (e) {
        return e.code === "ENOENT"; // anything else (locked file): keep the row and try again on the next sweep
      }
    };
    let n = 0;
    for (const r of this.db.prepare("SELECT id FROM jobs WHERE status NOT IN ('queued','running') AND result_file IS NOT NULL AND COALESCE(finished,created)<? LIMIT 1000").all(before)) {
      if (!drop(path.join(this.resultsDir, r.id + ".json"))) continue;
      this.db.prepare("UPDATE jobs SET result_file=NULL WHERE id=?").run(r.id);
      n++;
    }
    const known = this.db.prepare("SELECT 1 FROM jobs WHERE id=? AND result_file IS NOT NULL");
    for (const f of fs.readdirSync(this.resultsDir)) {
      const m = f.match(/^((?:job|cny)_[a-f0-9]+)\.json$/);
      if (!m || known.get(m[1])) continue;
      const p = path.join(this.resultsDir, f);
      const st = fs.statSync(p, { throwIfNoEntry: false });
      if (st && st.mtimeMs < before && drop(p)) n++;
    }
    return n;
  }
  sweep() {
    try {
      this.hosting.sweep();
      // Sweep low: job prompts / args are not kept forever. Finished jobs drop args_json after COD_JOB_ARGS_RETENTION_HOURS
      // (default 24 h); queued / running jobs keep them (they are still needed to run).
      if (!this.argsSweptAt || now() - this.argsSweptAt > 60000) {
        this.argsSweptAt = now();
        const hours = (name) => {
          const v = this.env[name] ?? process.env[name];
          const h = v == null || String(v).trim() === "" ? NaN : Number(v);
          return (Number.isFinite(h) && h >= 0 ? h : 24) * 3600000;
        };
        const keepMs = hours("COD_JOB_ARGS_RETENTION_HOURS");
        this.db.prepare("UPDATE jobs SET args_json='{\"redacted\":true}' WHERE status NOT IN ('queued','running') AND created<? AND args_json<>'{\"redacted\":true}'").run(now() - keepMs);
        this.pruneResults(hours("COD_JOB_RESULT_RETENTION_HOURS"));
      }
      const expired = this.db.prepare("SELECT * FROM jobs WHERE status='running' AND lease_until<?").all(now());
      for (const job of expired) {
        const p = this.getProvider(job.provider_id);
        if (p) this.failAttempt(job, p, "timed out on provider", -0.15);
      }
      // Jobs nobody picked up within 10 minutes are cancelled and refunded.
      for (const job of this.db.prepare("SELECT * FROM jobs WHERE status='queued' AND created<?").all(now() - 600000)) this.cancel(job.id, "no provider picked this job up");
    } catch {
      /* db closed */
    }
  }

  // --------------------------------------------------------------- provider ledger + payouts
  creditEarnings(job) {
    if (!job || job.canary || !job.provider_id) return null;
    const gross = job.pay_unit === "free" ? B.usdToMicro(this.pricing.freeTier.providerSubsidyUsd || 0) : job.price_micro;
    if (gross <= 0) return null;
    const p = this.getProvider(job.provider_id);
    if (job.payer_key_id && job.payer_key_id === p.account_key_id) {
      // Self-served: the account's own PC ran its own job. Refund it in full and record it as
      // 'self' so it never becomes withdrawable (no credits -> USDC laundering through yourself).
      return this.ledger.tx(() => {
        this.db.prepare("INSERT INTO earnings VALUES(?,?,?,?,?,?,?,?,?)").run(crypto.randomUUID(), p.id, p.account_key_id, job.id, gross, 0, gross, now(), "self");
        this.ledger.credit(p.account_key_id, gross, { unit: "self-serve-refund", ref: job.id, tool: job.tool, detail: p.id });
        return { gross, fee: 0, net: gross, self: true };
      });
    }
    const fee = job.pay_unit === "free" ? 0 : this.tipMicro(gross); // the tip
    const net = gross - fee;
    return this.ledger.tx(() => {
      const id = crypto.randomUUID();
      this.db.prepare("INSERT INTO earnings VALUES(?,?,?,?,?,?,?,?,?)").run(id, p.id, p.account_key_id, job.id, gross, fee, net, now(), "credited");
      this.ledger.credit(p.account_key_id, net, { unit: "earning", ref: job.id, tool: job.tool, detail: p.id });
      if (fee) this.ledger.record("platform", { tool: job.tool, amountMicro: fee, unit: job.pay_unit === "x402" ? "tip_x402" : "tip", ref: job.id, detail: this.pricing.tipAddress });
      return { gross, fee, net };
    });
  }
  requestWithdrawal(key, { amount_usd, wallet } = {}) {
    const P = this.pricing.payouts;
    if (B.isMainnet(P.network)) throw err("Mainnet payouts are not implemented in this MVP", 503);
    // Sec-2 #3: only the owner's pinned payout wallet (set at owner setup or with the owner passphrase). Before, any wallet
    // passed with the API key was accepted, and the default was the newest provider's wallet (which the key holder controls).
    const k = this.ledger.getKey(key.id);
    const to = k && k.payout_wallet;
    if (!to || !B.isEthAddress(to)) throw err("No payout wallet is set for this account. The PC owner sets one (cod-worker register with the owner setup code, or account payout with the owner passphrase).", 403);
    if (wallet != null && wallet !== "" && String(wallet).toLowerCase() !== String(to).toLowerCase()) throw err("Withdrawals only go to the owner's payout wallet on file; changing it needs the PC owner's passphrase", 403);
    const avail = this.withdrawableMicro(key.id);
    const micro = amount_usd == null ? avail : B.usdToMicro(amount_usd);
    if (micro < B.usdToMicro(P.minWithdrawUsd)) throw err(`Minimum withdrawal is $${P.minWithdrawUsd}; withdrawable now: $${B.microToUsd(avail)}`);
    if (micro > avail) throw err(`Only $${B.microToUsd(avail)} is withdrawable (earned, past the ${P.earningsHoldHours}h hold, and not yet spent)`);
    const id = "wd_" + crypto.randomBytes(6).toString("hex");
    this.ledger.tx(() => {
      this.db.prepare("UPDATE api_keys SET credit_micro=credit_micro-? WHERE id=?").run(micro, key.id);
      this.ledger.record(key.id, { tool: "withdrawal", amountMicro: -micro, unit: "withdrawal", ref: id, detail: to });
      this.db.prepare("INSERT INTO payouts VALUES(?,?,?,?,?,?,?,?,?)").run(id, key.id, to, micro, P.network, "requested", null, now(), now());
    });
    return { withdrawalId: id, amountUsd: B.microToUsd(micro), wallet: to, network: P.network, status: "requested", note: "Paid in the next payout batch after the hub operator approves it. This MVP never sends funds automatically." };
  }
  tipsUnbatchedMicro() {
    return this.db.prepare("SELECT COALESCE(SUM(amount_micro),0) s FROM ledger WHERE key_id='platform' AND unit IN ('tip','tip_x402','tip_batched')").get().s;
  }
  buildPayoutBatch() {
    const rows = this.db.prepare("SELECT * FROM payouts WHERE status='requested' ORDER BY created").all();
    const tips = this.tipsUnbatchedMicro();
    if (!rows.length && tips <= 0) return { batchId: null, count: 0, note: "Nothing to pay" };
    const network = this.pricing.payouts.network;
    if (B.isMainnet(network)) throw err("Mainnet payouts are disabled in this MVP", 503);
    const byWallet = new Map();
    for (const r of rows) byWallet.set(r.wallet, (byWallet.get(r.wallet) || 0) + r.amount_micro);
    const id = "batch_" + new Date().toISOString().slice(0, 10) + "_" + crypto.randomBytes(3).toString("hex");
    const asset = this.pricing.assetByNetwork[network];
    const transfers = [...byWallet].map(([to, micro]) => ({ kind: "provider-withdrawal", to, amountUsd: B.microToUsd(micro), amountAtomic: String(micro), calldata: erc20TransferCalldata(to, micro) }));
    let total = rows.reduce((a, r) => a + r.amount_micro, 0);
    // Tips accrue in the ledger to the tip address. If the treasury (x402 payTo) IS the tip
    // address, the tip is already sitting in that wallet, so no transfer is listed.
    const treasury = B.payoutAddress(this.env, this.pricing);
    const tipTo = this.pricing.tipAddress;
    const sameWallet = String(treasury).toLowerCase() === String(tipTo).toLowerCase();
    const tipLine = { kind: "tip", to: tipTo, amountUsd: B.microToUsd(tips), percent: this.pricing.tipPercent, retainedInTreasury: sameWallet };
    if (tips > 0 && !sameWallet) {
      transfers.push({ ...tipLine, amountAtomic: String(tips), calldata: erc20TransferCalldata(tipTo, tips) });
      total += tips;
    }
    const file = path.join(this.payoutDir, id + ".json");
    const doc = { batchId: id, mode: "dry-run", status: "pending-approval", network, token: asset.asset, tokenLabel: asset.label, from: "platform treasury (not configured; this MVP holds no keys)", totalUsd: B.microToUsd(total), transfers, tips: tips > 0 ? tipLine : null, tipsNote: sameWallet ? `Tips ($${B.microToUsd(tips)}) stay in the treasury wallet ${tipTo}, which is also the tip address; no transfer needed.` : undefined, payoutIds: rows.map((r) => r.id), createdAt: new Date().toISOString() };
    fs.writeFileSync(file, JSON.stringify(doc, null, 2));
    fs.writeFileSync(file.replace(/\.json$/, ".csv"), "to,amount_usdc\n" + transfers.map((t) => `${t.to},${t.amountUsd}`).join("\n") + "\n");
    this.ledger.tx(() => {
      this.db.prepare("INSERT INTO payout_batches VALUES(?,?,?,?,?,?,?,?,?)").run(id, now(), network, total, rows.length, "pending-approval", file, null, null);
      for (const r of rows) this.db.prepare("UPDATE payouts SET status='batched', batch_id=?, updated=? WHERE id=?").run(id, now(), r.id);
      if (tips > 0) this.ledger.record("platform", { tool: "tip", amountMicro: -tips, unit: "tip_batched", ref: id, detail: tipTo });
    });
    return { ...doc, file };
  }
  approveBatch(batchId, approvedBy = "admin") {
    const b = this.db.prepare("SELECT * FROM payout_batches WHERE id=?").get(batchId);
    if (!b) throw err("Unknown batch", 404);
    if (b.status !== "pending-approval") throw err("Batch is " + b.status, 409);
    // Approval only records the decision. Sending is a separate, manual, testnet-only step
    // (scripts/payout-dry-run.cjs prints the transfers; nothing here holds a private key).
    this.db.prepare("UPDATE payout_batches SET status='approved-not-sent', approved_by=?, approved_at=? WHERE id=?").run(String(approvedBy).slice(0, 60), now(), batchId);
    this.db.prepare("UPDATE payouts SET status='approved-not-sent', updated=? WHERE batch_id=?").run(now(), batchId);
    return { batchId, status: "approved-not-sent", note: "Recorded. Funds were NOT sent. Send manually from the treasury wallet on testnet, then mark paid." };
  }
  markBatchPaid(batchId, txHashes = []) {
    const b = this.db.prepare("SELECT * FROM payout_batches WHERE id=?").get(batchId);
    if (!b || b.status !== "approved-not-sent") throw err("Batch must be approved first", 409);
    this.db.prepare("UPDATE payout_batches SET status='paid' WHERE id=?").run(batchId);
    this.db.prepare("UPDATE payouts SET status='paid', updated=? WHERE batch_id=?").run(now(), batchId);
    return { batchId, status: "paid", txHashes };
  }
  stats() {
    const q = (sql, ...a) => this.db.prepare(sql).get(...a);
    return {
      providers: q("SELECT COUNT(*) n FROM providers WHERE revoked IS NULL").n,
      online: this.onlineProviders().length,
      jobs: Object.fromEntries(this.db.prepare("SELECT status, COUNT(*) n FROM jobs WHERE canary=0 GROUP BY status").all().map((r) => [r.status, r.n])),
      canaries: Object.fromEntries(this.db.prepare("SELECT status, COUNT(*) n FROM jobs WHERE canary=1 GROUP BY status").all().map((r) => [r.status, r.n])),
      grossUsd: B.microToUsd(q("SELECT COALESCE(SUM(gross_micro),0) s FROM earnings WHERE status='credited'").s),
      providerEarningsUsd: B.microToUsd(q("SELECT COALESCE(SUM(net_micro),0) s FROM earnings WHERE status='credited'").s),
      selfServedRefundsUsd: B.microToUsd(q("SELECT COALESCE(SUM(gross_micro),0) s FROM earnings WHERE status='self'").s),
      tipsUsd: B.microToUsd(q("SELECT COALESCE(SUM(amount_micro),0) s FROM ledger WHERE key_id='platform' AND unit IN ('tip','tip_x402')").s),
      tipsAccruedUnbatchedUsd: B.microToUsd(this.tipsUnbatchedMicro()),
      tipPercent: this.pricing.tipPercent,
      tipAddress: this.pricing.tipAddress,
      platformPayoutAddress: B.payoutAddress(this.env, this.pricing),
      x402: { network: B.networkOf(this.pricing, this.env), mainnetAllowed: B.mainnetAllowed(this.env), facilitator: this.facilitator.kind },
      payouts: Object.fromEntries(this.db.prepare("SELECT status, COUNT(*) n FROM payouts GROUP BY status").all().map((r) => [r.status, r.n])),
      batches: this.db.prepare("SELECT id,status,total_micro,count FROM payout_batches ORDER BY created DESC LIMIT 10").all().map((b) => ({ id: b.id, status: b.status, totalUsd: B.microToUsd(b.total_micro), count: b.count })),
    };
  }
}

function erc20TransferCalldata(to, amountAtomic) {
  const addr = String(to).toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const amt = BigInt(amountAtomic).toString(16).padStart(64, "0");
  return "0xa9059cbb" + addr + amt;
}

module.exports = { Hub, CONSENT_VERSION, PROVIDER_PREFIX, erc20TransferCalldata };
