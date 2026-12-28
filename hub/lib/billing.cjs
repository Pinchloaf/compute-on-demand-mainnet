"use strict";
// Billing layer for the compute hub.
// Ported from Prism's stage-35 agent channel (raydium-review/src/platform/agent-channel.cjs,
// commit 9f4b35e): USD<->USDC micro units, x402 v2 "exact" payment requirements,
// mock + HTTP facilitators, a sqlite prepaid-key ledger with daily caps and
// per-minute rate limits, and the disabled-by-default Stripe stub.
// Changes from Prism: env names use COD_*, keys are cod_ak_*, accounts gain
// owner-set spend caps (per-job cap, spend on/off, owner passphrase to raise caps),
// and a free-tier counter.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const LoadEnv = require("./load-env.cjs");

const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
const KEY_PREFIX = "cod_ak_";
const OWNER_SETUP_PREFIX = "cod_os_"; // sec-2 #2: one-time owner setup code (never an API credential)

const digest = (v) => crypto.createHash("sha256").update(String(v)).digest("hex");

function loadPricing(file) {
  const p = file || path.join(__dirname, "..", "pricing.json");
  const j = JSON.parse(fs.readFileSync(p, "utf8"));
  if (!j || !j.tools) throw Error("pricing.json is missing tools");
  return j;
}
function usdToMicro(usd) {
  const n = Math.round(Number(usd) * 1e6);
  if (!Number.isFinite(n) || n < 0) throw Error("Invalid USD amount");
  return n;
}
function microToUsd(micro) {
  return Math.round(Number(micro)) / 1e6;
}
function usdToAtomic(usd, decimals = 6) {
  return String(Math.round(Number(usd) * 10 ** decimals));
}
function b64json(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
}
function jsonb64(s) {
  return JSON.parse(Buffer.from(String(s || ""), "base64").toString("utf8"));
}
function isEthAddress(value) {
  return /^0x[a-fA-F0-9]{40}$/.test(String(value || ""));
}
function networkOf(pricing, env = process.env) {
  return LoadEnv.read("COD_X402_NETWORK", env) || pricing.networkDefault || "eip155:84532";
}
function mainnetAllowed(env = process.env) {
  return LoadEnv.read("COD_X402_ALLOW_MAINNET", env) === "true";
}
function isMainnet(network) {
  return network === "eip155:8453";
}
function payoutAddress(env = process.env, pricing) {
  const fromEnv = LoadEnv.read("COD_PLATFORM_PAYOUT_ADDRESS", env);
  if (isEthAddress(fromEnv)) return fromEnv;
  return isEthAddress(pricing && pricing.platformPayoutAddress) ? pricing.platformPayoutAddress : "";
}

function paymentRequirements(pricing, { usd, env = process.env } = {}) {
  const network = networkOf(pricing, env);
  if (isMainnet(network) && !mainnetAllowed(env)) {
    throw Error("Base mainnet x402 is disabled until COD_X402_ALLOW_MAINNET=true");
  }
  const asset = (pricing.assetByNetwork || {})[network];
  if (!asset) throw Error("Unsupported x402 network");
  return {
    scheme: "exact",
    network,
    amount: usdToAtomic(usd, pricing.assetDecimals || 6),
    asset: asset.asset,
    payTo: payoutAddress(env, pricing) || ZERO_ADDR,
    maxTimeoutSeconds: pricing.maxTimeoutSeconds || 120,
    extra: { name: asset.name || "USDC", version: asset.version || "2" },
  };
}
function paymentRequiredBody(pricing, { tool, usd, url, error, env = process.env } = {}) {
  return {
    x402Version: 2,
    error: error || "PAYMENT-SIGNATURE header is required",
    resource: {
      url: url || "/api/v1/jobs/" + (tool || ""),
      description: (pricing.tools[tool] && pricing.tools[tool].description) || pricing.resourceDescription,
      mimeType: "application/json",
      serviceName: String(pricing.serviceName || "Compute on Demand").slice(0, 32),
      tags: (pricing.tags || []).slice(0, 5),
    },
    accepts: [paymentRequirements(pricing, { usd, env })],
    extensions: {},
  };
}
const encodePaymentRequired = b64json;

function extractPaymentPayload(headers = {}, body = {}) {
  const raw = headers["payment-signature"] || headers["PAYMENT-SIGNATURE"] || headers["Payment-Signature"] || (body && body.paymentPayload) || null;
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  const s = String(raw);
  if (s.trim().startsWith("{")) return JSON.parse(s);
  return jsonb64(s);
}
function settlementHeader(result) {
  return b64json({
    success: !!result.success,
    payer: result.payer || "",
    transaction: result.transaction || "",
    network: result.network || "",
    errorReason: result.errorReason || undefined,
  });
}

// Test/demo facilitator: checks the payload shape, amount, payTo, network and
// replays. It does NOT check signatures or move money.
class MockFacilitator {
  constructor() {
    this.seen = new Set();
    this.verifies = 0;
    this.settles = 0;
    this.kind = "mock";
  }
  async verify(p, r) {
    this.verifies += 1;
    return this.#check(p, r, false);
  }
  async settle(p, r) {
    this.settles += 1;
    const v = this.#check(p, r, true);
    if (!v.isValid) return { success: false, errorReason: v.invalidReason, payer: v.payer, transaction: "", network: r.network };
    const auth = (p && p.payload && p.payload.authorization) || {};
    return { success: true, payer: v.payer, network: r.network, transaction: "0xmock" + digest(String(auth.nonce)).slice(0, 58) };
  }
  #check(p, r, consume) {
    const auth = (p && p.payload && p.payload.authorization) || {};
    const accepted = (p && p.accepted) || {};
    const payer = auth.from || "";
    if (!p || p.x402Version !== 2) return { isValid: false, invalidReason: "invalid_payload", payer };
    if (accepted.network !== r.network) return { isValid: false, invalidReason: "unsupported_network", payer };
    if (String(accepted.amount) !== String(r.amount) || String(auth.value) !== String(r.amount)) return { isValid: false, invalidReason: "invalid_exact_amount", payer };
    if (String(auth.to).toLowerCase() !== String(r.payTo).toLowerCase()) return { isValid: false, invalidReason: "invalid_pay_to", payer };
    if (!auth.nonce) return { isValid: false, invalidReason: "invalid_payload", payer };
    if (this.seen.has(auth.nonce)) return { isValid: false, invalidReason: "replay", payer };
    if (!p.payload.signature) return { isValid: false, invalidReason: "invalid_signature", payer };
    if (consume) this.seen.add(auth.nonce);
    return { isValid: true, payer };
  }
}

class HttpFacilitator {
  constructor({ url, fetchImpl } = {}) {
    this.url = String(url || "").replace(/\/$/, "");
    this.fetchImpl = fetchImpl || fetch;
    this.kind = "http";
  }
  verify(paymentPayload, paymentRequirements) {
    return this.#post("/verify", { x402Version: 2, paymentPayload, paymentRequirements });
  }
  settle(paymentPayload, paymentRequirements) {
    return this.#post("/settle", { x402Version: 2, paymentPayload, paymentRequirements });
  }
  async #post(p, body) {
    const r = await this.fetchImpl(this.url + p, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    return r.json();
  }
}
function makeFacilitator({ pricing, env = process.env, facilitator } = {}) {
  if (facilitator) return facilitator;
  const url = LoadEnv.read("COD_X402_FACILITATOR_URL", env) || pricing.facilitatorDefault;
  if (!url || url === "mock") return new MockFacilitator();
  return new HttpFacilitator({ url });
}

function stripeTestKeyOk(key) {
  const k = String(key || "");
  if (!k || /^(sk|rk)_live_/.test(k)) return false;
  return /^(sk|rk)_test_/.test(k);
}
// Disabled-by-default card top-up stub (same rules as Prism: live keys refused).
class StripeCredits {
  constructor({ env = process.env } = {}) {
    this.env = env;
  }
  status() {
    const enabled = LoadEnv.read("COD_STRIPE_CREDITS_ENABLED", this.env) === "true";
    const testOk = stripeTestKeyOk(LoadEnv.read("COD_STRIPE_SECRET_KEY", this.env));
    return { enabled, testMode: testOk, ready: enabled && testOk, reason: !enabled ? "disabled" : !testOk ? "missing-or-live-key-refused" : "ok" };
  }
}

// Owner passphrase hash: created on the worker PC during owner consent; the hub stores only the hash. H4 (t245u): the one
// hash / verify / lockout implementation shared with the worker and wallet (worker/lib/owner-secret.cjs): new hashes
// "scrypt2$15$..." (N=2^15), old "scrypt$..." hashes still verify. Owner actions use Ledger.ownerCheck (lockout).
const OS = require("../../worker/lib/owner-secret.cjs");
const hashOwnerSecret = (secret) => OS.hash(secret);
const verifyOwnerSecret = (secret, stored) => OS.verify(secret, stored);

class Ledger {
  constructor(dir) {
    fs.mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(path.join(dir, "hub.sqlite"));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS api_keys (
        id TEXT PRIMARY KEY, prefix TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, label TEXT,
        created INTEGER NOT NULL, revoked INTEGER,
        credit_micro INTEGER NOT NULL DEFAULT 0,
        daily_cap_micro INTEGER NOT NULL,
        per_min INTEGER NOT NULL,
        max_job_micro INTEGER,
        spend_enabled INTEGER NOT NULL DEFAULT 1,
        owner_secret TEXT
      );
      CREATE TABLE IF NOT EXISTS ledger (
        id TEXT PRIMARY KEY, key_id TEXT, ts INTEGER NOT NULL, tool TEXT,
        amount_micro INTEGER NOT NULL, unit TEXT NOT NULL, ref TEXT, ok INTEGER NOT NULL, detail TEXT
      );
      CREATE INDEX IF NOT EXISTS ledger_key_ts ON ledger(key_id, ts);
      CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, ts INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS free_usage (ts INTEGER NOT NULL, who TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS free_usage_who ON free_usage(who, ts);`);
    // Sec-2 #2/#3: owner_setup = digest of the one-time owner setup code (cod_os_...), payout_wallet = the owner's pinned
    // withdrawal destination. Added to existing databases in place.
    for (const col of ["owner_setup TEXT", "payout_wallet TEXT", "owner_guard TEXT"]) {
      try {
        this.db.exec("ALTER TABLE api_keys ADD COLUMN " + col);
      } catch (e) {
        if (!/duplicate column/i.test(String(e && e.message))) throw e;
      }
    }
    this.rate = new Map();
  }
  close() {
    this.db.close();
  }
  tx(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = fn();
      this.db.exec("COMMIT");
      return out;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  issueKey({ label, creditUsd = 0, dailyCapUsd, perMinute, maxJobUsd, pricing } = {}) {
    const raw = KEY_PREFIX + crypto.randomBytes(32).toString("hex");
    const setup = OWNER_SETUP_PREFIX + crypto.randomBytes(32).toString("hex");
    const id = crypto.randomUUID();
    const daily = usdToMicro(dailyCapUsd != null ? dailyCapUsd : (pricing && pricing.limits.dailySpendUsd) || 10);
    const perMin = perMinute || (pricing && pricing.limits.perMinute) || 60;
    this.db
      .prepare("INSERT INTO api_keys(id,prefix,hash,label,created,revoked,credit_micro,daily_cap_micro,per_min,max_job_micro,spend_enabled,owner_secret) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(id, raw.slice(0, 14), digest(raw), String(label || "").slice(0, 80), Date.now(), null, usdToMicro(creditUsd), daily, perMin, maxJobUsd != null ? usdToMicro(maxJobUsd) : null, 1, null);
    this.db.prepare("UPDATE api_keys SET owner_setup=? WHERE id=?").run(digest(setup), id);
    return { id, token: raw, prefix: raw.slice(0, 14), creditUsd: Number(creditUsd) || 0, ownerSetupCode: setup };
  }
  findKey(token) {
    if (!token || !String(token).startsWith(KEY_PREFIX)) return null;
    const row = this.db.prepare("SELECT * FROM api_keys WHERE hash=?").get(digest(token));
    if (!row || row.revoked) return null;
    return row;
  }
  getKey(id) {
    return this.db.prepare("SELECT * FROM api_keys WHERE id=?").get(id) || null;
  }
  revoke(id) {
    this.db.prepare("UPDATE api_keys SET revoked=? WHERE id=?").run(Date.now(), id);
  }
  /**
   * H4: every hub owner-passphrase check (enable_hosting, autonomy, consent, caps, payout wallet, owner change) goes through
   * here: the shared verifier with its lockout (5 wrong in 15 min -> locked, doubling) kept per account in the database.
   * Returns { ok } or { ok: false, status: 403 | 429, reason }.
   */
  ownerCheck(keyOrId, pass) {
    const k = typeof keyOrId === "string" ? this.getKey(keyOrId) : this.getKey(keyOrId && keyOrId.id);
    if (!k || !k.owner_secret) return { ok: false, status: 403, reason: "This account has no owner passphrase set" };
    let guard = null;
    try { guard = k.owner_guard ? JSON.parse(k.owner_guard) : null; } catch {}
    const r = OS.check(pass, k.owner_secret, guard || OS.freshGuard(k.owner_secret));
    if (r.guard) this.db.prepare("UPDATE api_keys SET owner_guard=? WHERE id=?").run(JSON.stringify(r.guard), k.id);
    if (r.locked) return { ok: false, status: 429, reason: `Owner actions are locked for ${r.locked} min after 5 wrong passphrases` };
    return r.ok ? { ok: true } : { ok: false, status: 403, reason: "owner-passphrase-required" };
  }
  /** Sec-2 #2: a fresh one-time owner setup code for an account (hub operator recovery, admin API only). */
  newOwnerSetupCode(keyId) {
    const k = this.getKey(keyId);
    if (!k) return null;
    const setup = OWNER_SETUP_PREFIX + crypto.randomBytes(32).toString("hex");
    this.db.prepare("UPDATE api_keys SET owner_setup=? WHERE id=?").run(digest(setup), keyId);
    return setup;
  }
  /**
   * Sec-2 #2: set the PC owner's passphrase hash (and optionally the payout wallet) on an account. Before, the first
   * provider registration made with the API key set it, so whoever held the key (an agent included) could register a fake
   * provider with its own passphrase hash and lock the real owner out. Now:
   *   - no owner yet: needs the one-time owner setup code returned when the account was created (or a new one from the hub
   *     operator); the code is used up;
   *   - an owner already: needs the current owner passphrase (changing the passphrase is an owner action).
   */
  claimOwner(keyId, { setupCode, ownerSecretHash, newOwnerPassphrase, ownerPassphrase, payoutWallet, caps } = {}) {
    const k = this.getKey(keyId);
    if (!k) return { ok: false, reason: "unknown-key", status: 404 };
    // Audit t346 #2: cod-worker sends the passphrase itself (like every other owner action) instead of the hash stored on the
    // PC; the hub keeps only its own salted hash of it.
    if (newOwnerPassphrase != null) {
      if (typeof newOwnerPassphrase !== "string" || newOwnerPassphrase.length < 8 || newOwnerPassphrase.length > 1024) return { ok: false, reason: "new_owner_passphrase must be 8 to 1024 characters", status: 400 };
    } else if (!OS.isHash(ownerSecretHash)) return { ok: false, reason: "owner_secret_hash must be the scrypt hash written by cod-worker consent", status: 400 };
    if (payoutWallet != null && !isEthAddress(payoutWallet)) return { ok: false, reason: "payout_wallet must be a 0x address", status: 400 };
    if (k.owner_secret) {
      const c = this.ownerCheck(k.id, ownerPassphrase);
      if (!c.ok) return c.status === 429 ? c : { ok: false, reason: "This account already has an owner; the current owner passphrase is required to change it", status: 403 };
    } else {
      const given = Buffer.from(digest(String(setupCode || "")));
      const want = Buffer.from(String(k.owner_setup || ""));
      if (!k.owner_setup || !String(setupCode || "").startsWith(OWNER_SETUP_PREFIX) || given.length !== want.length || !crypto.timingSafeEqual(given, want))
        return { ok: false, reason: "A valid owner setup code is required (returned once when the account was created; the hub operator can issue a new one)", status: 403 };
    }
    if (newOwnerPassphrase != null) ownerSecretHash = OS.hash(newOwnerPassphrase); // after the setup code / passphrase check: scrypt is slow
    this.tx(() => {
      this.db.prepare("UPDATE api_keys SET owner_secret=?, owner_setup=NULL, owner_guard=? WHERE id=?").run(String(ownerSecretHash), JSON.stringify(OS.freshGuard(String(ownerSecretHash))), keyId);
      if (payoutWallet) this.db.prepare("UPDATE api_keys SET payout_wallet=? WHERE id=?").run(String(payoutWallet), keyId);
      const c = caps || {};
      if (c.dailyCapUsd != null && Number.isFinite(c.dailyCapUsd) && c.dailyCapUsd >= 0) this.db.prepare("UPDATE api_keys SET daily_cap_micro=? WHERE id=?").run(usdToMicro(c.dailyCapUsd), keyId);
      if (c.maxJobUsd != null && Number.isFinite(c.maxJobUsd) && c.maxJobUsd >= 0) this.db.prepare("UPDATE api_keys SET max_job_micro=? WHERE id=?").run(usdToMicro(c.maxJobUsd), keyId);
      if (typeof c.spendEnabled === "boolean") this.db.prepare("UPDATE api_keys SET spend_enabled=? WHERE id=?").run(c.spendEnabled ? 1 : 0, keyId);
    });
    return { ok: true, caps: this.caps(keyId) };
  }
  /** Sec-2 #3: the owner's withdrawal destination; changing it needs the owner passphrase. */
  setPayoutWallet(keyId, { wallet, ownerPassphrase } = {}) {
    const k = this.getKey(keyId);
    if (!k) return { ok: false, reason: "unknown-key", status: 404 };
    if (!isEthAddress(wallet)) return { ok: false, reason: "wallet must be a 0x address", status: 400 };
    if (!k.owner_secret) return { ok: false, reason: "This account has no owner yet: the PC owner sets it up first (cod-worker register with the owner setup code)", status: 403 };
    const c = this.ownerCheck(k.id, ownerPassphrase);
    if (!c.ok) return c.status === 429 ? c : { ok: false, reason: "Changing the payout wallet needs the PC owner's passphrase (owner_passphrase)", status: 403 };
    this.db.prepare("UPDATE api_keys SET payout_wallet=? WHERE id=?").run(String(wallet), keyId);
    return { ok: true, caps: this.caps(keyId) };
  }
  // Owner caps. Lowering is always allowed; raising or re-enabling needs the owner passphrase. Sec-2 #2: with no owner set
  // yet, nothing can be raised (before, an API-key holder could raise any cap until an owner existed).
  setCaps(keyId, { dailyCapUsd, maxJobUsd, spendEnabled, ownerPassphrase } = {}) {
    const k = this.getKey(keyId);
    if (!k) return { ok: false, reason: "unknown-key" };
    // Validate once and use the SAME values for the authorization check and the update: a non-boolean
    // spend flag (e.g. the string "false") used to skip the passphrase check yet be stored as truthy.
    if (spendEnabled != null && typeof spendEnabled !== "boolean") return { ok: false, reason: "spend_enabled must be true or false", status: 400 };
    for (const v of [dailyCapUsd, maxJobUsd]) {
      if (v != null && (typeof v !== "number" || !Number.isFinite(v) || v < 0)) return { ok: false, reason: "caps must be non-negative numbers (USD)", status: 400 };
    }
    // no per-job cap yet (null) = unlimited, so setting one only ever lowers it
    const raising =
      (dailyCapUsd != null && usdToMicro(dailyCapUsd) > k.daily_cap_micro) ||
      (maxJobUsd != null && k.max_job_micro != null && usdToMicro(maxJobUsd) > k.max_job_micro) ||
      (spendEnabled === true && !k.spend_enabled);
    if (raising && !k.owner_secret) return { ok: false, reason: "owner-not-set", status: 403 };
    if (raising) {
      const c = this.ownerCheck(k.id, ownerPassphrase);
      if (!c.ok) return c.status === 429 ? c : { ok: false, reason: "owner-passphrase-required", status: 403 };
    }
    if (dailyCapUsd != null) this.db.prepare("UPDATE api_keys SET daily_cap_micro=? WHERE id=?").run(usdToMicro(dailyCapUsd), keyId);
    if (maxJobUsd != null) this.db.prepare("UPDATE api_keys SET max_job_micro=? WHERE id=?").run(usdToMicro(maxJobUsd), keyId);
    if (spendEnabled != null) this.db.prepare("UPDATE api_keys SET spend_enabled=? WHERE id=?").run(spendEnabled === true ? 1 : 0, keyId);
    return { ok: true, caps: this.caps(keyId) };
  }
  caps(keyId) {
    const k = this.getKey(keyId);
    return k && {
      dailySpendCapUsd: microToUsd(k.daily_cap_micro),
      maxJobUsd: k.max_job_micro == null ? null : microToUsd(k.max_job_micro),
      spendEnabled: !!k.spend_enabled,
      ownerPassphraseSet: !!k.owner_secret,
      payoutWallet: k.payout_wallet || null,
    };
  }
  grant(keyId, amountUsd, { unit = "grant", ref = null, tool = "credit_grant", detail = null } = {}) {
    return this.credit(keyId, usdToMicro(amountUsd), { unit, ref, tool, detail });
  }
  credit(keyId, micro, { unit, ref = null, tool = null, detail = null }) {
    const id = crypto.randomUUID();
    this.db.prepare("UPDATE api_keys SET credit_micro = credit_micro + ? WHERE id=?").run(micro, keyId);
    this.db.prepare("INSERT INTO ledger VALUES(?,?,?,?,?,?,?,?,?)").run(id, keyId, Date.now(), tool, micro, unit, ref, 1, detail);
    const row = this.db.prepare("SELECT credit_micro FROM api_keys WHERE id=?").get(keyId);
    return { ok: true, creditUsd: microToUsd(row ? row.credit_micro : 0), id };
  }
  spentToday(keyId, now = Date.now()) {
    return this.db
      .prepare("SELECT COALESCE(-SUM(amount_micro),0) AS s FROM ledger WHERE key_id=? AND ts>=? AND ok=1 AND unit IN ('credit','refund','self-serve-refund')")
      .get(keyId, now - 86400000).s;
  }
  charge(keyId, amountUsd, { tool, unit = "credit", ref = null, now = Date.now() } = {}) {
    const micro = usdToMicro(amountUsd);
    const key = this.getKey(keyId);
    if (!key || key.revoked) return { ok: false, reason: "unknown-key" };
    if (!key.spend_enabled) return { ok: false, reason: "spending-disabled-by-owner" };
    if (key.max_job_micro != null && micro > key.max_job_micro) return { ok: false, reason: "over-per-job-cap", capUsd: microToUsd(key.max_job_micro), needUsd: amountUsd };
    const spent = this.spentToday(keyId, now);
    if (spent + micro > key.daily_cap_micro) return { ok: false, reason: "daily-cap", spentUsd: microToUsd(spent), capUsd: microToUsd(key.daily_cap_micro) };
    return this.tx(() => {
      const cur = this.getKey(keyId);
      if (cur.credit_micro < micro) return { ok: false, reason: "insufficient-credit", creditUsd: microToUsd(cur.credit_micro), needUsd: amountUsd };
      const id = crypto.randomUUID();
      this.db.prepare("UPDATE api_keys SET credit_micro = credit_micro - ? WHERE id=?").run(micro, keyId);
      this.db.prepare("INSERT INTO ledger VALUES(?,?,?,?,?,?,?,?,?)").run(id, keyId, now, tool, -micro, unit, ref, 1, null);
      return { ok: true, creditUsd: microToUsd(this.getKey(keyId).credit_micro), id };
    });
  }
  record(keyId, { tool, amountMicro = 0, unit, ref, ok = 1, detail = null }) {
    this.db.prepare("INSERT INTO ledger VALUES(?,?,?,?,?,?,?,?,?)").run(crypto.randomUUID(), keyId, Date.now(), tool, amountMicro, unit, ref, ok ? 1 : 0, detail);
  }
  rememberNonce(nonce) {
    try {
      this.db.prepare("INSERT INTO nonces VALUES(?,?)").run(String(nonce), Date.now());
      return true;
    } catch {
      return false;
    }
  }
  freeUsedToday(who, now = Date.now()) {
    return this.db.prepare("SELECT COUNT(*) AS n FROM free_usage WHERE who=? AND ts>=?").get(who, now - 86400000).n;
  }
  useFree(who) {
    this.db.prepare("INSERT INTO free_usage VALUES(?,?)").run(Date.now(), who);
  }
  history(keyId, limit = 50) {
    return this.db
      .prepare("SELECT ts,tool,amount_micro,unit,ref,ok FROM ledger WHERE key_id=? ORDER BY ts DESC LIMIT ?")
      .all(keyId, limit)
      .map((r) => ({ at: new Date(r.ts).toISOString(), tool: r.tool, usd: microToUsd(r.amount_micro), unit: r.unit, ref: r.ref, ok: !!r.ok }));
  }
  rateOk(key, max, now = Date.now()) {
    const win = Math.floor(now / 60000);
    const rec = this.rate.get(key) || { win, n: 0 };
    if (rec.win !== win) Object.assign(rec, { win, n: 0 });
    rec.n += 1;
    this.rate.set(key, rec);
    return rec.n <= max;
  }
}

function bearer(headers = {}) {
  const a = headers.authorization || headers.Authorization || "";
  const m = String(a).match(/^Bearer\s+(\S+)/i);
  if (m) return m[1];
  return headers["x-cod-key"] || "";
}

module.exports = {
  ZERO_ADDR, KEY_PREFIX, OWNER_SETUP_PREFIX, digest, loadPricing, usdToMicro, microToUsd, usdToAtomic, b64json, jsonb64,
  isEthAddress, networkOf, mainnetAllowed, isMainnet, payoutAddress, paymentRequirements, paymentRequiredBody,
  encodePaymentRequired, extractPaymentPayload, settlementHeader, MockFacilitator, HttpFacilitator,
  makeFacilitator, stripeTestKeyOk, StripeCredits, hashOwnerSecret, verifyOwnerSecret, Ledger, bearer,
};
