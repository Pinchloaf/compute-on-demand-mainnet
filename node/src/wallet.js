// Self-custodied agent/worker wallet. One EVM key per install: it receives escrow payouts AND
// pays escrow for jobs (earn-to-spend). Key encrypted at rest as an Ethereum keystore v3 (scrypt).
// The keystore password ("unlock secret") comes from, in order:
//   1. COD_WALLET_PASSWORD env (servers / CI),
//   2. Windows DPAPI-protected file (wallet-unlock.dpapi, current user only; Windows only),
//   3. a 0600 file next to the keystore (wallet-unlock.secret) - weakest; documented fallback so an
//      autonomous agent can unlock without a human. Use DPAPI/OS keychain in production.
// Owner controls (owner passphrase, scrypt-hashed, shared with the worker's consent):
//   payout address (withdraw destination), spend caps, on-chain allowance cap, key export.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { ethers } from "ethers";
import { contracts, usd, units } from "./chain.js";
import { lockDir } from "./acl.js";
import { C } from "./shared.js";

// H4: one hash / verify implementation (worker/lib/owner-secret.cjs): new hashes scrypt N=2^15, old ones still verify
const hashSecret = (s) => C.OS.hash(s);
const verifySecret = (s, stored) => C.OS.verify(s, stored);
// a hash is always written together with a fresh lockout record (H4)
const ownerFields = (h) => ({ ownerSecretHash: h || null, ownerGuard: h ? C.OS.freshGuard(h) : null, ownerFails: undefined });
const today = () => new Date().toISOString().slice(0, 10);
const err = (m, code) => Object.assign(new Error(m), { code });

export const DEFAULT_CAPS = { dailySpendCapUsd: 5, maxJobUsd: 1, allowanceCapUsd: 10 };
const finiteNonNeg = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
// A cap that is not a finite number >= 0 (NaN, "abc", Infinity, an object) falls back to the default:
// NaN would make every "amount > cap" comparison false and silently disable the limit.
function cleanCaps(c = {}) {
  const out = { ...DEFAULT_CAPS };
  for (const k of Object.keys(DEFAULT_CAPS)) if (finiteNonNeg(c[k])) out[k] = c[k];
  return out;
}

const isNonceError = (e) => {
  const m = String((e && (e.shortMessage || e.message)) || "") + " " + JSON.stringify((e && e.info) || {});
  return (e && (e.code === "NONCE_EXPIRED" || e.code === "REPLACEMENT_UNDERPRICED")) || /nonce too low|nonce has already been used|already known|replacement transaction underpriced|invalid nonce/i.test(m);
};
// Transactions sent through a SafeNonceManager wait through its stuck-transaction watchdog (by hash; every other
// TransactionResponse keeps ethers' own wait).
const WATCHED = new Map();
const ACTIVE = new Map(); // address -> Set of nonces whose sender is waiting on them right now (they re-send themselves)
const GAPFILL = new Map(); // address -> last gap fill time
const plainWait = ethers.TransactionResponse.prototype.wait;
if (!plainWait.codWatch) {
  const patched = function (confirms, timeout) {
    const w = WATCHED.get(this.hash);
    return w ? w.wait(confirms == null ? 1 : confirms) : plainWait.call(this, confirms, timeout);
  };
  patched.codWatch = true;
  ethers.TransactionResponse.prototype.wait = patched;
}
/**
 * ethers' NonceManager, but safe for a long-running node:
 *  - a transaction whose gas estimate reverts (e.g. refund before the deadline) no longer burns a nonce
 *    (that left a gap, so every later transaction sat pending and tx.wait() hung forever);
 *  - when another process uses the same wallet (dashboard + MCP + CLI share COD_NODE_HOME) or a send
 *    fails ambiguously, a "nonce too low" re-reads the chain nonce and retries instead of failing forever.
 * Sends are serialized (populate + broadcast only; confirmations still overlap).
 */
// Lane G brief (Darren): keep more coins in the wallet than you plan to spend. Spend caps stay on; challenge / appeal bonds,
// stakes, relay fees and gas all need headroom on top of job prices, and a payment can fail half-way if the balance is exact.
export const WALLET_HEADROOM_WARNING = "Keep more USDC (and a little ETH for gas) in this wallet than you plan to spend: bonds, stakes, relay fees and gas come on top of job prices, and a balance that only just covers a payment can leave a job half-done. Your spend caps still apply.";
export class SafeNonceManager extends ethers.NonceManager {
  #queue = Promise.resolve();
  /** Stuck-transaction watchdog (launch L-2): a transaction not mined within stuckMs (gas spike after the fee estimate,
   *  dropped from the mempool) is re-broadcast with the SAME nonce and fees raised 30 % (replacement rule >= 10 %),
   *  at most maxBumps times and never above maxFeeWei (default 10x the first fee, or COD_MAX_FEE_GWEI). Without it
   *  wait() hung forever and every later transaction of the wallet queued behind the stuck nonce. */
  stuckMs = Number(process.env.COD_TX_STUCK_MS) >= 0 && process.env.COD_TX_STUCK_MS !== undefined ? Number(process.env.COD_TX_STUCK_MS) : 60000;
  maxBumps = 5;
  maxWaitMs = Number(process.env.COD_TX_WAIT_MAX_MS) > 0 ? Number(process.env.COD_TX_WAIT_MAX_MS) : 30 * 60e3; // then wait() throws TX_TIMEOUT
  log = () => {};
  async #watch(sent, populated, confirms) {
    const provider = this.provider;
    const nonce = sent.nonce;
    const poll = Math.min(1000, Math.max(50, provider.pollingInterval || 1000));
    const fee = (v) => (v == null ? null : BigInt(v));
    let cur = { maxFeePerGas: fee(populated.maxFeePerGas), maxPriorityFeePerGas: fee(populated.maxPriorityFeePerGas), gasPrice: fee(populated.gasPrice) };
    const first = cur.maxFeePerGas ?? cur.gasPrice ?? 0n;
    const cap = Number(process.env.COD_MAX_FEE_GWEI) > 0 ? ethers.parseUnits(String(process.env.COD_MAX_FEE_GWEI), "gwei") : first * 10n;
    const hashes = [sent.hash];
    let lastSend = Date.now(), bumps = 0, usedAt = 0;
    const startedAt = Date.now();
    const me = this.signer.address;
    if (!ACTIVE.has(me)) ACTIVE.set(me, new Set());
    ACTIVE.get(me).add(nonce);
    try {
    for (;;) {
      if (Date.now() - startedAt > this.maxWaitMs) throw Object.assign(new Error(`transaction nonce ${nonce} not mined after ${Math.round(this.maxWaitMs / 1000)} s (${hashes.length} broadcast(s), fee cap ${ethers.formatUnits(cap, "gwei")} gwei)`), { code: "TX_TIMEOUT", hashes });
      for (const h of hashes) {
        const rc = await provider.getTransactionReceipt(h).catch(() => null);
        if (!rc) continue;
        if (confirms > 1) {
          const head = await provider.getBlockNumber();
          if (head - rc.blockNumber + 1 < confirms) continue;
        }
        if (rc.status === 0) throw Object.assign(new Error(`transaction execution reverted (${rc.hash})`), { code: "CALL_EXCEPTION", receipt: rc, action: "sendTransaction", data: null, reason: null, revert: null });
        if (rc.hash !== sent.hash) this.log(`[tx] nonce ${nonce} confirmed as fee-bumped replacement ${rc.hash.slice(0, 10)}…`);
        return rc;
      }
      if (Date.now() - lastSend >= this.stuckMs) {
        const mined = await provider.getTransactionCount(this.signer.address, "latest").catch(() => -1);
        if (mined > nonce) {
          // the nonce is used but none of our hashes has a receipt yet: give the node a moment, then report it
          usedAt = usedAt || Date.now();
          if (Date.now() - usedAt > Math.max(10 * poll, 5000)) throw Object.assign(new Error(`nonce ${nonce} was used by another transaction (replaced outside this node)`), { code: "TRANSACTION_REPLACED", hashes });
        } else if (mined >= 0 && mined < nonce && (await this.#fillGap(mined, nonce))) {
          lastSend = Date.now(); // a lower nonce was missing (dropped from the mempool / reorged out): filled, wait again
        } else if (bumps < this.maxBumps && mined >= 0) {
          const fd = await provider.getFeeData().catch(() => ({}));
          const up = (v, market) => { if (v == null) return null; let n = (v * 13n) / 10n + 1n; if (market != null && BigInt(market) > n) n = BigInt(market); return n > cap ? cap : n; };
          const next = cur.gasPrice != null && cur.maxFeePerGas == null ? { gasPrice: up(cur.gasPrice, fd.gasPrice) } : { maxFeePerGas: up(cur.maxFeePerGas, fd.maxFeePerGas), maxPriorityFeePerGas: null };
          if (next.maxFeePerGas != null) next.maxPriorityFeePerGas = (() => { let p = (cur.maxPriorityFeePerGas * 13n) / 10n + 1n; return p > next.maxFeePerGas ? next.maxFeePerGas : p; })();
          const prevTop = cur.maxFeePerGas ?? cur.gasPrice;
          const newTop = next.maxFeePerGas ?? next.gasPrice;
          lastSend = Date.now();
          if (newTop * 10n < prevTop * 11n) { this.log(`[tx] nonce ${nonce} stuck and the fee cap (${ethers.formatUnits(cap, "gwei")} gwei) is reached; waiting`); bumps = this.maxBumps; continue; }
          try {
            const { gasPrice, maxFeePerGas, maxPriorityFeePerGas, ...rest } = populated;
            const rep = await this.signer.sendTransaction({ ...rest, nonce, ...(next.gasPrice != null ? { gasPrice: next.gasPrice } : { maxFeePerGas: next.maxFeePerGas, maxPriorityFeePerGas: next.maxPriorityFeePerGas }) });
            hashes.push(rep.hash);
            cur = { ...cur, ...next };
            bumps++;
            this.log(`[tx] nonce ${nonce} not mined after ${Math.round(this.stuckMs / 1000)} s: re-sent with fee ${ethers.formatUnits(newTop, "gwei")} gwei (bump ${bumps}/${this.maxBumps})`);
          } catch (e) {
            if (!isNonceError(e)) this.log(`[tx] fee bump for nonce ${nonce} to ${ethers.formatUnits(newTop, "gwei")} gwei failed: ${String(e.shortMessage || e.message).slice(0, 120)}`);
          }
        }
      }
      await new Promise((r) => setTimeout(r, poll));
    }
    } finally {
      ACTIVE.get(me)?.delete(nonce);
    }
  }
  /**
   * Launch L-10 (chaos C8): a transaction of ours that was dropped from the mempool or reorged out after its sender stopped
   * waiting leaves a nonce gap - the local nonce counter is past it, so every later transaction sat queued forever (the buyer
   * hung until TX_TIMEOUT, 30 min). Missing nonces below `nonce` that no sender is waiting on are filled with 0-ETH
   * self-transfers (cancels, not re-runs: a dropped createJob must not lock funds again behind the caller's back).
   */
  async #fillGap(mined, nonce) {
    const provider = this.provider, me = this.signer.address;
    const pending = await provider.getTransactionCount(me, "pending").catch(() => -1);
    if (pending < 0 || pending > nonce) return false; // the lower nonces are in the pool: no gap
    if (Date.now() - (GAPFILL.get(me) || 0) < Math.max(this.stuckMs, 5000)) return true; // another watcher just filled it
    GAPFILL.set(me, Date.now());
    const active = ACTIVE.get(me) || new Set();
    const fd = await provider.getFeeData().catch(() => ({}));
    let filled = 0;
    for (let n = Math.max(mined, Math.min(pending, nonce)); n < nonce; n++) {
      if (active.has(n)) continue; // its sender is waiting and re-sends it itself
      const fees = fd.maxFeePerGas != null ? { maxFeePerGas: (BigInt(fd.maxFeePerGas) * 13n) / 10n + 1n, maxPriorityFeePerGas: BigInt(fd.maxPriorityFeePerGas ?? 0n) + 1n } : { gasPrice: (BigInt(fd.gasPrice ?? 1n) * 13n) / 10n + 1n };
      try {
        await this.signer.sendTransaction({ to: me, value: 0n, nonce: n, gasLimit: 21000n, ...fees });
        filled++;
        this.log(`[tx] nonce ${n} was missing (a transaction was dropped or reorged out): filled with a 0-ETH self-transfer so nonce ${nonce} can go through`);
      } catch (e) {
        if (!isNonceError(e)) this.log(`[tx] could not fill nonce gap at ${n}: ${String(e.shortMessage || e.message).slice(0, 120)}`);
      }
    }
    return filled > 0;
  }
  connect(provider) {
    return new SafeNonceManager(this.signer.connect(provider));
  }
  sendTransaction(tx) {
    const run = this.#queue.then(() => this.#send(tx));
    this.#queue = run.catch(() => {});
    return run;
  }
  async #send(tx) {
    for (let attempt = 0; ; attempt++) {
      const nonce = await this.getNonce("pending");
      const populated = await this.signer.populateTransaction({ ...tx, nonce }); // throws (no nonce used) if it would revert
      // Launch L-18 (soak: 4 of 1,270 jobs failed out of gas): the estimate runs against the state at estimate time; when another
      // buyer's job changes a shared slot before inclusion (zero -> non-zero costs 20k more), release / createJob ran out of gas
      // (gasUsed == gasLimit). Unused gas is not charged, so add headroom unless the caller set a limit.
      if (tx.gasLimit == null && populated.gasLimit != null && BigInt(populated.gasLimit) > 21000n) { const g = BigInt(populated.gasLimit); populated.gasLimit = g + g / 4n + 30000n; }
      try {
        const sent = await this.signer.sendTransaction(populated);
        this.increment();
        if (this.stuckMs > 0) {
          // contract calls re-wrap the response (ContractTransactionResponse), so the watchdog is looked up by hash
          for (const [h, w] of WATCHED) if (Date.now() - w.at > 3600e3) WATCHED.delete(h);
          WATCHED.set(sent.hash, { at: Date.now(), wait: (confirms) => this.#watch(sent, populated, confirms).finally(() => WATCHED.delete(sent.hash)) });
        }
        return sent;
      } catch (e) {
        this.reset(); // re-read the nonce from the chain next time, whatever happened
        if (!isNonceError(e) || attempt >= 3) throw e;
      }
    }
  }
}

const POLICY_LOCK_TIMEOUT_MS = 10000;
const POLICY_LOCK_STALE_MS = 15000;
const RESERVATION_TTL_MS = Math.max(60e3, Number(process.env.COD_SPEND_RESERVATION_TTL_MS) || 2 * 3600e3);
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => Atomics.wait(SLEEP_CELL, 0, 0, ms);
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return true; // unknown: keep counting it until the TTL
  if (pid === process.pid) return true;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
};

export class AgentWallet {
  constructor({ home, env = process.env, scryptN } = {}) {
    this.home = home || env.COD_NODE_HOME || path.join(os.homedir(), ".cod-node");
    this.env = env;
    this.scryptN = scryptN || Number(env.COD_KEYSTORE_SCRYPT_N) || 131072; // ethers default; tests may lower
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
    // Audit t346 #9: a failed lock is reported (stderr here, `permissionWarning` from create() and balance()), never silent
    this.permissionWarning = lockDir(this.home, { env, what: "wallet folder" }).warning;
    this._signer = null;
    this._lockDepth = 0; // re-entrancy of withPolicyLock (in-flight reservations live in the shared policy file, audit #6)
  }
  f(name) {
    return path.join(this.home, name);
  }
  exists() {
    return fs.existsSync(this.f("wallet.json"));
  }
  policy() {
    const p = fs.existsSync(this.f("wallet-policy.json")) ? JSON.parse(fs.readFileSync(this.f("wallet-policy.json"), "utf8")) : {};
    return { ...p, caps: cleanCaps(p.caps), payoutAddress: p.payoutAddress || null, ownerSecretHash: p.ownerSecretHash || null, spent: p.spent || { day: today(), usd: 0 }, protector: p.protector || null };
  }
  /** Atomic write (temp file + rename): a reader never sees a half-written policy. Call under withPolicyLock(). */
  savePolicy(p) {
    const f = this.f("wallet-policy.json");
    const tmp = `${f}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(p, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, f);
  }
  /**
   * Audit #6: every read-modify-write of wallet-policy.json (spend ledger, shared reservations, caps, owner lockout) runs under
   * one cross-process lock file, so several AgentWallet instances or processes on the same wallet home share one ledger and
   * cannot lose updates or both pass the daily cap. Re-entrant within this instance; a lock older than POLICY_LOCK_STALE_MS
   * (holder crashed) is broken.
   */
  withPolicyLock(fn) {
    if (this._lockDepth > 0) {
      this._lockDepth++;
      try { return fn(); } finally { this._lockDepth--; }
    }
    const lock = this.f("wallet-policy.lock");
    const deadline = Date.now() + POLICY_LOCK_TIMEOUT_MS;
    for (let i = 0; ; i++) {
      try {
        const fd = fs.openSync(lock, "wx", 0o600);
        try { fs.writeSync(fd, `${process.pid} ${Date.now()}`); } finally { fs.closeSync(fd); }
        break;
      } catch (e) {
        if (e.code !== "EEXIST" && e.code !== "EPERM" && e.code !== "EBUSY") throw e;
        try { if (Date.now() - fs.statSync(lock).mtimeMs > POLICY_LOCK_STALE_MS) fs.rmSync(lock, { force: true }); } catch {}
        if (Date.now() > deadline) throw err("The wallet's spend ledger is busy (another process holds wallet-policy.lock); try again", "policy_locked");
        sleepSync(Math.min(25, 1 + i));
      }
    }
    this._lockDepth = 1;
    try {
      return fn();
    } finally {
      this._lockDepth = 0;
      fs.rmSync(lock, { force: true });
    }
  }
  /** Read the newest policy under the lock, apply fn, save what it returns (unless it returns null). */
  mutatePolicy(fn) {
    return this.withPolicyLock(() => {
      const p = this.policy();
      const next = fn(p);
      if (next) this.savePolicy(next);
      return next;
    });
  }
  /**
   * Owner passphrase check (H4, t245u): the shared verifier (worker/lib/owner-secret.cjs) with its lockout and backoff.
   * A wallet that shares the PC owner's passphrase hash (consent.json) uses the PC-wide record, so guesses through
   * enable_hosting, autonomy, consent, export_key, payout, caps and stake all count toward one lockout. Otherwise the
   * record lives in wallet-policy.json next to the wallet's own hash, tagged so editing / deleting it locks.
   * The old editable ownerFails counter is gone.
   */
  requireOwner(pass, what) {
    const p = this.policy();
    if (!p.ownerSecretHash) throw err(`No owner passphrase set for this wallet; ${what} needs one`, "owner_approval_required");
    const consent = C.read("consent.json", null, this.env);
    let ok;
    if (consent && consent.ownerSecretHash && consent.ownerSecretHash === p.ownerSecretHash) {
      try {
        ok = C.checkOwnerSecret(this.env, pass, p.ownerSecretHash);
      } catch (e) {
        throw err(e.message, e.code || "owner_locked");
      }
    } else {
      let res = { ok: false, locked: 0 };
      this.mutatePolicy((q) => {
        res = C.OS.check(pass, q.ownerSecretHash, q.ownerGuard ?? null);
        return res.guard ? { ...q, ownerGuard: res.guard } : null;
      });
      if (res.locked) throw err(`Owner actions are locked for ${res.locked} min after 5 wrong passphrases${res.tampered ? " (the lockout record was missing or edited)" : ""}`, "owner_locked");
      ok = res.ok;
    }
    if (!ok) throw err(`${what} needs the owner's passphrase`, "owner_approval_required");
  }
  /**
   * Deferred owner passphrase: store the first owner passphrase on a wallet created without one (one-screen setup).
   * Only local owner pages call this, after the human typed and confirmed it there. Never reachable from an MCP tool.
   */
  setInitialOwnerPassphrase(pass) {
    if (!pass || String(pass).length < 8) throw err("Choose an owner passphrase of at least 8 characters", "weak_passphrase");
    this.mutatePolicy((p) => {
      if (p.ownerSecretHash) throw err("An owner passphrase is already set for this wallet", "passphrase_exists");
      return { ...p, ...ownerFields(hashSecret(String(pass))) };
    });
    return { ownerPassphraseSet: true };
  }
  /** true if pass is the owner passphrase (a lockout-counted check, like every owner check). */
  ownerOk(pass) {
    try {
      this.requireOwner(pass, "This action");
      return true;
    } catch {
      return false;
    }
  }

  // ---------------------------------------------------------------- unlock secret storage
  _readUnlock() {
    if (this.env.COD_WALLET_PASSWORD) return this.env.COD_WALLET_PASSWORD;
    if (fs.existsSync(this.f("wallet-unlock.dpapi"))) return dpapi("unprotect", fs.readFileSync(this.f("wallet-unlock.dpapi"), "utf8").trim());
    if (fs.existsSync(this.f("wallet-unlock.secret"))) return fs.readFileSync(this.f("wallet-unlock.secret"), "utf8").trim();
    throw err("Wallet is locked: set COD_WALLET_PASSWORD", "wallet_locked");
  }
  _storeUnlock(secret) {
    if (this.env.COD_WALLET_PASSWORD) return "env";
    if (process.platform === "win32" && this.env.COD_WALLET_PROTECTOR !== "file") {
      fs.writeFileSync(this.f("wallet-unlock.dpapi"), dpapi("protect", secret), { mode: 0o600 });
      return "dpapi";
    }
    fs.writeFileSync(this.f("wallet-unlock.secret"), secret, { mode: 0o600 });
    return "file-0600";
  }

  /** First run: generate a key, encrypt it (keystore v3), set owner passphrase + payout address. */
  async create({ ownerPassphrase, ownerSecretHash, payoutAddress, caps } = {}) {
    if (this.exists()) return { created: false, address: await this.address() };
    const w = ethers.Wallet.createRandom();
    const unlock = this.env.COD_WALLET_PASSWORD || crypto.randomBytes(32).toString("base64url");
    const json = await ethers.encryptKeystoreJson({ address: w.address, privateKey: w.privateKey }, unlock, { scrypt: { N: this.scryptN } });
    fs.writeFileSync(this.f("wallet.json"), json, { mode: 0o600 });
    const protector = this._storeUnlock(unlock);
    if (payoutAddress && !ethers.isAddress(payoutAddress)) throw err("payoutAddress is not an address");
    this.mutatePolicy((p) => ({ ...p, caps: cleanCaps({ ...DEFAULT_CAPS, ...(caps || {}) }), payoutAddress: payoutAddress ? ethers.getAddress(payoutAddress) : null, ...ownerFields(ownerSecretHash || (ownerPassphrase ? hashSecret(ownerPassphrase) : null)), protector, createdAt: new Date().toISOString() }));
    return { created: true, address: w.address, keystore: this.f("wallet.json"), protector, note: "Private key is encrypted at rest (keystore v3/scrypt). Back it up with export_key (owner passphrase).", ...(this.permissionWarning ? { permissionWarning: this.permissionWarning } : {}) };
  }
  async address() {
    if (!this.exists()) throw err("No wallet yet (wallet_create)", "no_wallet");
    return ethers.getAddress("0x" + JSON.parse(fs.readFileSync(this.f("wallet.json"), "utf8")).address);
  }
  async signer(provider) {
    if (!this._signer) this._signer = await ethers.Wallet.fromEncryptedJson(fs.readFileSync(this.f("wallet.json"), "utf8"), this._readUnlock());
    if (!provider) return this._signer;
    // One NonceManager per provider so concurrent txs (commit, finalize, claim) don't collide.
    this._nm = this._nm || new Map();
    if (!this._nm.has(provider)) {
      const nm = new SafeNonceManager(this._signer.connect(provider));
      nm.address = this._signer.address;
      nm.privateKeyUnavailable = true;
      this._nm.set(provider, nm);
    }
    return this._nm.get(provider);
  }

  // ---------------------------------------------------------------- owner-gated settings
  async setPayoutAddress(addr, ownerPassphrase) {
    this.requireOwner(ownerPassphrase, "Changing the withdrawal address");
    if (!ethers.isAddress(addr)) throw err("not an address");
    this.mutatePolicy((p) => ({ ...p, payoutAddress: ethers.getAddress(addr) }));
    return { payoutAddress: ethers.getAddress(addr) };
  }
  async exportKey(ownerPassphrase) {
    this.requireOwner(ownerPassphrase, "Exporting the private key");
    const s = await this.signer();
    return { address: s.address, privateKey: s.privateKey, warning: "Anyone with this key controls the funds. Store it offline." };
  }
  /**
   * Export for agents (MCP): the key goes to an owner-only file, never into the tool response, so
   * it cannot end up in an LLM context, a transcript, or a prompt-injected tool chain.
   */
  async exportKeyToFile(ownerPassphrase, dir) {
    this.requireOwner(ownerPassphrase, "Exporting the private key");
    const s = await this.signer();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lock = lockDir(dir, { env: this.env, what: "exported-key folder" });
    const file = path.join(dir, `exported-key-${s.address.slice(2, 10).toLowerCase()}-${Date.now()}.txt`);
    fs.writeFileSync(file, `address=${s.address}\nprivateKey=${s.privateKey}\n`, { mode: 0o600, flag: "wx" });
    fs.chmodSync(file, 0o600);
    return { address: s.address, file, warning: "The private key was written to this owner-only file (it is not shown here). Move it offline and delete the file; anyone with it controls the funds.", ...(lock.warning ? { permissionWarning: lock.warning } : {}) };
  }
  /**
   * Issue #8 (AlexBotlord): `cod-worker consent` saves the owner's spendCaps (default $2/day, $0.05/job) in consent.json,
   * but the wallet enforced and wallet_balance showed its own DEFAULT_CAPS ($5/day, $1/job). The effective caps are the
   * tighter of the two; allowAgentSpend=false in the consent means the agent may not spend. No consent file: wallet caps.
   */
  consentSpendCaps() {
    let c;
    // a damaged consent.json is an error in config.cjs: fail closed (no agent spending) rather than fall back to the looser wallet defaults
    try { c = C.read("consent.json", null, this.env); } catch { return { allowAgentSpend: false, dailySpendCapUsd: 0, maxJobUsd: 0 }; }
    if (!c || typeof c !== "object" || !c.spendCaps || typeof c.spendCaps !== "object") return null;
    return C.sanitizeSpend(c.spendCaps);
  }
  effectiveCaps(p = this.policy()) {
    const w = p.caps;
    const c = this.consentSpendCaps();
    if (!c) return { ...w };
    if (c.allowAgentSpend === false) return { ...w, dailySpendCapUsd: 0, maxJobUsd: 0 };
    return { ...w, dailySpendCapUsd: Math.min(w.dailySpendCapUsd, c.dailySpendCapUsd), maxJobUsd: Math.min(w.maxJobUsd, c.maxJobUsd) };
  }
  setCaps(caps, ownerPassphrase) {
    const p = this.policy();
    const next = { ...p.caps };
    for (const k of Object.keys(DEFAULT_CAPS)) {
      if (caps[k] == null) continue;
      const v = typeof caps[k] === "string" && caps[k].trim() !== "" ? Number(caps[k]) : caps[k];
      if (!finiteNonNeg(v)) throw err(`${k} must be a finite number >= 0`, "bad_cap");
      next[k] = v;
    }
    const raising = Object.keys(DEFAULT_CAPS).some((k) => next[k] > p.caps[k]);
    if (raising) this.requireOwner(ownerPassphrase, "Raising spend caps");
    this.mutatePolicy((q) => ({ ...q, caps: next }));
    return { caps: next, note: raising ? "raised with owner approval" : "lowered (no approval needed)" };
  }

  // ---------------------------------------------------------------- spending (client-side caps)
  // Audit #6: in-flight reservations live in the shared policy file (spent.reservations), not in this instance, so two
  // wallet instances / processes on one wallet home see each other's holds. A reservation whose process is gone, or that is
  // older than RESERVATION_TTL_MS (a hung job), stops counting.
  liveReservations(p, now = Date.now()) {
    const list = p.spent && p.spent.day === today() && Array.isArray(p.spent.reservations) ? p.spent.reservations : [];
    return list.filter((r) => r && finiteNonNeg(r.usd) && now - Number(r.at) < RESERVATION_TTL_MS && pidAlive(r.pid));
  }
  spentToday(p, now = Date.now()) {
    const settled = p.spent.day === today() ? p.spent.usd : 0;
    const reserved = this.liveReservations(p, now).reduce((a, r) => a + r.usd, 0);
    return { settled, reserved };
  }
  authorizeSpend(amountUsd, p = this.policy()) {
    if (!finiteNonNeg(amountUsd)) throw err(`Invalid spend amount ${String(amountUsd)}`, "bad_amount");
    const { settled, reserved } = this.spentToday(p);
    const spent = settled + reserved;
    const caps = this.effectiveCaps(p);
    if (amountUsd > caps.maxJobUsd) throw err(`Over the owner's per-job cap ($${amountUsd} > $${caps.maxJobUsd})`, "spend_cap");
    if (spent + amountUsd > caps.dailySpendCapUsd + 1e-9) throw err(`Over the owner's daily spend cap ($${(spent + amountUsd).toFixed(6)} > $${caps.dailySpendCapUsd})`, "spend_cap");
    return { spentTodayUsd: spent, capUsd: caps.dailySpendCapUsd };
  }
  spentRecord(p, patch = {}) {
    const same = p.spent.day === today();
    return {
      day: today(),
      usd: same ? p.spent.usd : 0,
      refundKeys: same && Array.isArray(p.spent.refundKeys) ? p.spent.refundKeys : [],
      reservations: this.liveReservations(p),
      ...patch,
    };
  }
  /** Check the caps AND reserve the amount (in the shared ledger) until commit()/cancel(), so concurrent jobs cannot all pass. */
  reserveSpend(amountUsd) {
    const id = crypto.randomBytes(8).toString("hex");
    this.mutatePolicy((p) => {
      this.authorizeSpend(amountUsd, p);
      const sp = this.spentRecord(p);
      return { ...p, spent: { ...sp, reservations: [...sp.reservations, { id, usd: amountUsd, at: Date.now(), pid: process.pid }] } };
    });
    let open = true;
    const done = (commit) => {
      if (!open) return false;
      open = false;
      this.mutatePolicy((p) => {
        const sp = this.spentRecord(p);
        const reservations = sp.reservations.filter((r) => r.id !== id);
        return { ...p, spent: { ...sp, reservations, usd: commit ? Math.round((sp.usd + amountUsd) * 1e6) / 1e6 : sp.usd } };
      });
      return true;
    };
    return { amountUsd, id, commit: () => void done(true), cancel: () => void done(false) };
  }
  /**
   * Sec-2 #1: a stake (provider deposit) leaves the wallet like a spend: it is locked for the unbonding period and can be
   * slashed. It is recorded in today's spend ledger. Without owner approval it must fit under the daily spend cap (only the
   * registry's protocol minimum is ever staked that way); with the owner's passphrase the owner may exceed the day's cap,
   * and the deposit still counts toward it. Returns a refund function for a registration that did not go through.
   */
  chargeStake(amountUsd, { ownerApproved = false } = {}) {
    if (!finiteNonNeg(amountUsd)) throw err(`Invalid stake amount ${String(amountUsd)}`, "bad_amount");
    if (amountUsd === 0) return () => {};
    this.mutatePolicy((p) => {
      const { settled, reserved } = this.spentToday(p);
      const dailyCap = this.effectiveCaps(p).dailySpendCapUsd;
      if (!ownerApproved && settled + reserved + amountUsd > dailyCap + 1e-9) throw err(`A $${amountUsd} stake deposit is over the owner's daily spend cap ($${(settled + reserved + amountUsd).toFixed(6)} > $${dailyCap})`, "spend_cap");
      const sp = this.spentRecord(p);
      return { ...p, spent: { ...sp, usd: Math.round((sp.usd + amountUsd) * 1e6) / 1e6 } };
    });
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      this.mutatePolicy((p) => {
        if (p.spent.day !== today()) return null;
        const sp = this.spentRecord(p);
        return { ...p, spent: { ...sp, usd: Math.max(0, Math.round((sp.usd - amountUsd) * 1e6) / 1e6) } };
      });
    };
  }
  recordSpend(amountUsd) {
    this.mutatePolicy((p) => {
      const sp = this.spentRecord(p);
      return { ...p, spent: { ...sp, usd: Math.round((sp.usd + amountUsd) * 1e6) / 1e6 } };
    });
  }
  /**
   * Money that came back (refund, won dispute, unused session hold) frees today's cap. `key` identifies the
   * refund (e.g. "job:12"): each key counts once, so re-reading a resolved job (job_status, challenge_status,
   * the batch settler) cannot wind today's spend back to 0 and lift the daily cap.
   */
  recordRefund(amountUsd, key = null) {
    if (!finiteNonNeg(amountUsd)) return false;
    let ok = false;
    this.mutatePolicy((p) => {
      if (p.spent.day !== today()) return null;
      const keys = Array.isArray(p.spent.refundKeys) ? p.spent.refundKeys : [];
      if (key != null && keys.includes(String(key))) return null;
      const next = key != null ? [...keys, String(key)].slice(-1000) : keys;
      ok = true;
      const sp = this.spentRecord(p);
      return { ...p, spent: { ...sp, usd: Math.max(0, Math.round((sp.usd - amountUsd) * 1e6) / 1e6), refundKeys: next } };
    });
    return ok;
  }
  /** On-chain spending allowance: the escrow may pull at most allowanceCapUsd. Never raised past the cap. */
  async ensureAllowance(chain, cfg, neededUsd) {
    const s = await this.signer(chain);
    const { usdc } = contracts(cfg, s);
    const cap = units(this.policy().caps.allowanceCapUsd);
    const cur = await usdc.allowance(s.address, cfg.escrow);
    if (cur >= units(neededUsd)) return { allowanceUsd: usd(cur) };
    if (units(neededUsd) > cap) throw err(`Needs $${neededUsd} of allowance but the owner's on-chain allowance cap is $${usd(cap)}`, "spend_cap");
    await (await usdc.approve(cfg.escrow, cap)).wait();
    return { allowanceUsd: usd(cap), approved: true };
  }

  async balance(chain, cfg) {
    const a = await this.address();
    const { usdc } = contracts(cfg, chain);
    const [b, e, al] = await Promise.all([usdc.balanceOf(a), chain.getBalance(a), usdc.allowance(a, cfg.escrow)]);
    const p = this.policy();
    return { address: a, usdc: usd(b), eth: Number(ethers.formatEther(e)), escrowAllowanceUsdc: usd(al), caps: this.effectiveCaps(p), walletCaps: p.caps, consentSpendCaps: this.consentSpendCaps(), spentTodayUsd: p.spent.day === today() ? p.spent.usd : 0, payoutAddress: p.payoutAddress, warning: WALLET_HEADROOM_WARNING, ...(this.permissionWarning ? { permissionWarning: this.permissionWarning } : {}) };
  }
  /** Withdraw USDC to the owner's payout address only. */
  async withdraw(chain, cfg, amountUsd) {
    const p = this.policy();
    if (!p.payoutAddress) throw err("No payout address set; the owner sets it with set_payout_address (passphrase)", "no_payout_address");
    const s = await this.signer(chain);
    const { usdc } = contracts(cfg, s);
    const bal = await usdc.balanceOf(s.address);
    const amt = amountUsd == null ? bal : units(amountUsd);
    if (amt <= 0n || amt > bal) throw err(`Amount must be between 0 and your balance ($${usd(bal)})`);
    const tx = await usdc.transfer(p.payoutAddress, amt);
    await tx.wait();
    return { sentUsdc: usd(amt), to: p.payoutAddress, tx: tx.hash };
  }
}

// Windows DPAPI via PowerShell (CurrentUser scope). Untested on this Linux box.
function dpapi(op, data) {
  const ps = op === "protect"
    ? `Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($env:COD_DPAPI_IN), $null, 'CurrentUser'))`
    : `Add-Type -AssemblyName System.Security; [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($env:COD_DPAPI_IN), $null, 'CurrentUser'))`;
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], { env: { ...process.env, COD_DPAPI_IN: data }, encoding: "utf8" }).trim();
}

export { hashSecret, verifySecret };
