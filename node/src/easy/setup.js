// Setup steps behind the wizard page (and the console fallback). Each step is a plain function so it can be tested
// without a browser. Order matters and is enforced:
//   LM Studio -> buy/sell -> payout address -> limits + consent (typed I AGREE + owner passphrase) -> wallets
//   -> funding -> LM Studio hookup (mcp.json) + start at login.
// The payout address is fixed before the wallets exist (afterwards only the owner passphrase can change it).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { ethers } from "ethers";
import { C, OPS } from "../shared.js";
import { AgentWallet } from "../wallet.js";
import { createRequire } from "node:module";
import { layout, network, settings, saveSettings, ensureSellerPeerKey, readJson, writeJson, SOFT_LAUNCH_CAPS } from "./paths.js";
const CL = createRequire(import.meta.url)("../../../worker/lib/cluster.cjs");
import * as UPD from "./updates.js";
const { updateStatus } = UPD;
import * as LMS from "./lmstudio.js";
import * as MCPJ from "./mcpjson.js";
import * as SC from "./seller-control.js";
import { consentSummary, status as sellerStatus } from "./seller-control.js";

export const ALLOWED_SELL_TYPES = ["llm_chat", "run_cpu_task"];
export const DEFAULT_BUYER_CAPS = { dailySpendCapUsd: 1, maxJobUsd: 0.05, allowanceCapUsd: 1 };
export const BUYER_CAP_MAX = { dailySpendCapUsd: 50, maxJobUsd: 5, allowanceCapUsd: 50 };
export const FAUCETS = [
  { what: "test ETH (gas) on Base Sepolia", url: "https://docs.base.org/base-chain/tools/network-faucets" },
  { what: "test USDC on Base Sepolia", url: "https://faucet.circle.com/" },
];
const err = (m, code) => Object.assign(new Error(m), { code });
const workerEnv = (L) => ({ ...process.env, COD_WORKER_HOME: L.sellerWorker });
export const wallets = (L) => ({ seller: new AgentWallet({ home: path.join(L.seller, "wallet"), env: process.env }), buyer: new AgentWallet({ home: path.join(L.buyer, "wallet"), env: process.env }) });

export function proposedLimits({ idleOnly = false } = {}) {
  return C.sanitizeLimits({ ...C.defaultLimits(), allowedJobTypes: ALLOWED_SELL_TYPES, idleOnly: !!idleOnly, maxConcurrentJobs: 1 });
}
export function buyerCaps(input = {}) {
  const out = {};
  for (const [k, d] of Object.entries(DEFAULT_BUYER_CAPS)) {
    const v = input[k] == null || input[k] === "" ? d : Number(input[k]);
    if (!Number.isFinite(v) || v < 0 || v > BUYER_CAP_MAX[k]) throw err(`${k} must be between 0 and ${BUYER_CAP_MAX[k]}`, "bad_cap");
    out[k] = v;
  }
  if (out.maxJobUsd > out.dailySpendCapUsd) throw err("maxJobUsd cannot be more than dailySpendCapUsd", "bad_cap");
  return out;
}

const updateChecks = new Map(); // data dir -> last check start (ms)
/** Opening the setup page refreshes the release check in the background (at most every 10 min), so buy-only PCs
 *  without a background seller still see a pending update. Never blocks the page. */
export function refreshUpdatesInBackground(L, { maxAgeMs = 10 * 60e3, deps = {} } = {}) {
  let net;
  try {
    net = network(L);
  } catch {
    return false;
  }
  if (!UPD.updatesConfigured(net)) return false;
  const last = updateChecks.get(L.data) || 0;
  if (Date.now() - last < maxAgeMs) return false;
  updateChecks.set(L.data, Date.now());
  UPD.checkUpdates(L, net, deps).catch(() => {});
  return true;
}

export async function state(L) {
  refreshUpdatesInBackground(L);
  const s = settings(L);
  const w = wallets(L);
  let net = null, netErr = null, n = null;
  try {
    n = network(L);
    net = { name: n.name, chainId: n.chainId, mainnet: !!n.mainnet, releaseChannel: n.releaseChannel, ...(n.mainnet ? { softLaunchCaps: SOFT_LAUNCH_CAPS } : {}), bootstrap: n.bootstrap.length, relays: n.relays.length, lan: n.lan, internetReady: n.bootstrap.length > 0 || n.relays.length > 0 || (n.seedMirrors.length > 0 && n.seedKeys.length > 0) };
  } catch (e) {
    netErr = e.message;
  }
  const mcpFile = s.mcpJson || MCPJ.mcpJsonPath();
  return {
    platform: process.platform,
    dataDir: L.data,
    appDir: L.appRoot,
    network: net,
    networkError: netErr,
    lmStudio: s.lmStudio ? { url: s.lmStudio.url, hasApiKey: !!s.lmStudio.hasApiKey } : null,
    mode: s.mode || null,
    payoutAddress: s.payoutAddress || null,
    consent: consentSummary(L),
    buyerSetUp: w.buyer.exists(),
    wallets: { seller: w.seller.exists() ? await w.seller.address() : null, buyer: w.buyer.exists() ? await w.buyer.address() : null },
    buyerCaps: w.buyer.exists() ? w.buyer.policy().caps : DEFAULT_BUYER_CAPS,
    proposedLimits: proposedLimits(),
    mcp: { file: mcpFile, connected: !!MCPJ.readEntry({ file: mcpFile }) },
    autostart: !!s.autostart,
    seller: sellerStatus(L),
    updates: updateStatus(L, net ? n : null),
    faucets: net && net.mainnet ? [] : FAUCETS,
    done: !!s.completedAt,
  };
}

// ---- step 1: LM Studio
export async function detectLmStudio(L, { url, apiKey, probeFn } = {}) {
  return LMS.detect({ url, apiKey, probeFn });
}
/** Save the chosen LM Studio URL (+ API key, kept in the seller's config.json only; never echoed back). */
export async function saveLmStudio(L, { url, apiKey, probeFn } = {}) {
  const r = await LMS.probe(new URL(url).origin, apiKey, { probeFn });
  if (!r.ok && r.authRequired) throw err(r.reason, "lms_auth");
  const env = workerEnv(L);
  fs.mkdirSync(L.sellerWorker, { recursive: true });
  const cfg = C.read("config.json", null, env) || C.defaultConfig();
  cfg.name = cfg.name && cfg.name !== os.hostname() ? cfg.name : `cod-${crypto.randomBytes(3).toString("hex")}`; // not the PC's name: offers are public
  const prevKey = cfg.backends?.lmstudio?.apiKey;
  const lm = { ...(cfg.backends?.lmstudio || {}), enabled: true, url: r.url };
  if (apiKey) lm.apiKey = apiKey;
  else if (apiKey === "" ) delete lm.apiKey;
  else if (prevKey) lm.apiKey = prevKey;
  cfg.backends = { ...cfg.backends, comfyui: { ...(cfg.backends?.comfyui || {}), enabled: false }, whisper: { ...(cfg.backends?.whisper || {}), enabled: false }, lmstudio: lm };
  C.write("config.json", cfg, env, { secret: true });
  saveSettings(L, { lmStudio: { url: r.url, hasApiKey: !!lm.apiKey } });
  return { url: r.url, ok: r.ok, models: r.models, reason: r.reason };
}

// ---- step 2: buy / sell
export function saveMode(L, { buy, sell }) {
  if (!buy && !sell) throw err("Choose buy, sell or both", "bad_mode");
  const prev = settings(L).mode || {};
  if (prev.sell && !sell && consentSummary(L)) {
    // turning selling off later: keep consent and wallet, just stop the seller
    C.write("control.json", { ...(C.read("control.json", {}, workerEnv(L)) || {}), stopped: true }, workerEnv(L));
  }
  return saveSettings(L, { mode: { buy: !!buy, sell: !!sell } }).mode;
}

// ---- step 3: payout address (before any wallet exists)
export function savePayout(L, { address, confirmTipWallet = false } = {}) {
  const a = String(address || "").trim();
  if (!ethers.isAddress(a)) throw err("That is not a valid wallet address (0x followed by 40 hex characters). Copy it from your own wallet app (Base network).", "bad_address");
  const addr = ethers.getAddress(a);
  if (addr === ethers.ZeroAddress) throw err("The zero address cannot receive money", "bad_address");
  const w = wallets(L);
  const own = [w.seller.exists() && w.seller.policy().payoutAddress, w.buyer.exists() && w.buyer.policy().payoutAddress].filter(Boolean);
  if (own.length && own.some((x) => x !== addr)) throw err("Your wallets already exist, so the payout address can only be changed with your owner passphrase (Owner settings).", "payout_locked");
  let tip = null;
  try {
    tip = network(L).chain.tipRecipient;
  } catch {}
  if (tip && ethers.getAddress(tip) === addr && !confirmTipWallet) throw err("That is the network's tip wallet, not yours. Withdrawals would go to it. Enter your own wallet address.", "tip_wallet");
  return saveSettings(L, { payoutAddress: addr }).payoutAddress;
}

// ---- step 4: limits + consent + wallets
/**
 * The owner's deliberate act: the limits are shown, "I AGREE" is typed, a passphrase (8+ chars, twice) is chosen.
 * Selling: writes the worker consent (same ops.approve the CLI uses) and creates the seller wallet.
 * Buying: creates the buyer wallet with the shown spend caps. Both use the owner passphrase and the payout address.
 */
export async function consentAndCreate(L, { agree, ownerName, passphrase, passphrase2, idleOnly = false, caps, deferredOk = false } = {}) {
  const s = settings(L);
  if (!s.mode) throw err("Choose buy and/or sell first", "order");
  if (!s.payoutAddress) throw err("Enter your payout address first (it is fixed when the wallets are created)", "order");
  if (agree !== "I AGREE") throw err('Type I AGREE (in capitals) to approve', "not_agreed");
  // One-screen setup (COD streamlined setup): the owner passphrase is optional at first setup. Without one, consent and
  // wallets are created with no owner hash; the first later owner-only action asks the owner to create it on the local page.
  const noPass = deferredOk && !passphrase && !passphrase2;
  if (!ownerName || !String(ownerName).trim()) {
    if (!noPass && !deferredOk) throw err("Enter your name (the PC owner)", "no_name");
    ownerName = "PC owner";
  }
  if (!noPass && (!passphrase || String(passphrase).length < 8)) throw err("Choose an owner passphrase of at least 8 characters", "weak_passphrase");
  const w = wallets(L);
  const capsOk = s.mode.buy && !w.buyer.exists() ? buyerCaps(caps) : null; // validate every input before anything is written
  const existingHash = (w.buyer.exists() && w.buyer.policy().ownerSecretHash) || (w.seller.exists() && w.seller.policy().ownerSecretHash) || (C.read("consent.json", null, workerEnv(L)) || {}).ownerSecretHash || null;
  if (existingHash) {
    // adding the other half later (e.g. selling after buying): the passphrase you already chose
    const probe = w.buyer.exists() ? w.buyer : w.seller.exists() ? w.seller : null;
    if (probe) probe.requireOwner(passphrase, "Changing the setup");
    else {
      // H4: the shared, lockout-counted verifier (was a bare hash compare: unlimited guesses through the setup page)
      let ok;
      try {
        ok = C.checkOwnerSecret(workerEnv(L), passphrase, existingHash);
      } catch (e) {
        throw err(e.message, e.code || "owner_locked");
      }
      if (!ok) throw err("Wrong owner passphrase", "owner_approval_required");
    }
  } else if (!noPass && passphrase !== passphrase2) throw err("The two passphrases do not match", "mismatch");
  const out = { created: {} };
  let hash = existingHash;
  if (s.mode.sell) {
    const env = workerEnv(L);
    if (!s.lmStudio) throw err("Find LM Studio first (step 1)", "order");
    if (!C.read("consent.json", null, env)) {
      OPS.propose(env, { limits: proposedLimits({ idleOnly }), proposedBy: "easy-installer", note: "Compute on Demand setup app" });
      if (noPass && !existingHash) {
        // passphrase deferred: same consent record as ops.approve, but with no owner hash yet
        const c = writeDeferredConsent(env, { ownerName: String(ownerName).trim(), limits: proposedLimits({ idleOnly }) });
        hash = hash || c.ownerSecretHash || null;
      } else {
        const c = OPS.approve(env, { ownerName: String(ownerName).trim(), passphrase, limits: proposedLimits({ idleOnly }) });
        hash = hash || c.ownerSecretHash;
      }
    }
    hash = hash || C.read("consent.json", null, env).ownerSecretHash;
    const r = await w.seller.create({ ownerSecretHash: hash, payoutAddress: s.payoutAddress });
    out.created.seller = r.created;
    out.seller = r.address;
    await ensureSellerPeerKey(L);
    C.write("control.json", { ...(C.read("control.json", {}, env) || {}), stopped: false }, env);
  }
  if (s.mode.buy) {
    if (!hash && !noPass) hash = C.hashOwnerSecret(passphrase);
    const r = await w.buyer.create({ ownerSecretHash: hash, payoutAddress: s.payoutAddress, caps: capsOk || buyerCaps(caps) });
    out.created.buyer = r.created;
    out.buyer = r.address;
  }
  saveSettings(L, { consentedAt: new Date().toISOString() });
  return { ...out, payoutAddress: s.payoutAddress, limits: consentSummary(L), buyerCaps: w.buyer.exists() ? w.buyer.policy().caps : null };
}

// ---- step 5: funding status
export async function balances(L, { rpcBalance } = {}) {
  const w = wallets(L);
  const net = network(L);
  const get = rpcBalance || (await defaultBalanceFn(net));
  const row = async (role, wal) => {
    if (!wal.exists()) return null;
    const address = await wal.address();
    const b = await get(address).catch((e) => ({ error: e.message }));
    const needs = net.mainnet
      ? (role === "buyer" ? "real USDC on Base to pay for jobs and a little Base ETH for gas" : "a little Base ETH (about 0.001) to register, deliver jobs and withdraw; withdrawing / cashing out needs Base ETH for gas")
      : (role === "buyer" ? "test USDC to pay for jobs and a little test ETH for gas" : "a little test ETH (about 0.001) to register and deliver jobs; gas-free only once a network relayer is online");
    return { role, address, ...b, needs };
  };
  return { network: net.name, mainnet: !!net.mainnet, rows: (await Promise.all([row("seller", w.seller), row("buyer", w.buyer)])).filter(Boolean), faucets: net.mainnet ? [] : FAUCETS };
}
async function defaultBalanceFn(net) {
  const { chainProvider } = await import("../context.js");
  const rpc = await chainProvider(net.chain);
  const usdc = new ethers.Contract(net.chain.usdc, ["function balanceOf(address) view returns (uint256)"], rpc);
  return async (a) => ({ eth: ethers.formatEther(await rpc.getBalance(a)), usdc: ethers.formatUnits(await usdc.balanceOf(a), 6) });
}

// ---- step 6: LM Studio hookup
export function mcpEntryFor(L, { nodePath = process.execPath } = {}) {
  return { command: nodePath, args: [L.easyCli, "mcp"], env: { COD_EASY_HOME: L.data } };
}
export function connectLmStudio(L, { file = settings(L).mcpJson || MCPJ.mcpJsonPath(), nodePath } = {}) {
  let s = settings(L);
  if (!s.mode) throw err("Finish the earlier steps first", "order");
  if (s.mcpJson && s.mcpJson !== file) {
    MCPJ.removeEntry({ file: s.mcpJson, prior: s.mcpPrior || null });
    saveSettings(L, { mcpPrior: null, mcpBackup: null, mcpJson: null });
    s = settings(L);
  }
  const r = MCPJ.installEntry(mcpEntryFor(L, { nodePath }), { file });
  // remember what was there BEFORE the first install only (later re-runs must not overwrite it with our own entry)
  if (r.changed && !s.mcpPrior) saveSettings(L, { mcpPrior: r.prior, mcpBackup: r.backup, mcpJson: file });
  else saveSettings(L, { mcpJson: file });
  return { ...r, next: "Restart LM Studio (or open Program > Integrations and switch compute-on-demand on), then in a new chat with a tool-capable model ask: \"Use compute-on-demand: what's my seller status and wallet balance?\"" };
}
export function disconnectLmStudio(L) {
  const s = settings(L);
  const r = MCPJ.removeEntry({ file: s.mcpJson || MCPJ.mcpJsonPath(), prior: s.mcpPrior || null });
  saveSettings(L, { mcpPrior: null, mcpBackup: null });
  return r;
}

// ---- owner settings (passphrase; never from chat)
export async function ownerSetPayout(L, { address, passphrase }) {
  const w = wallets(L);
  const out = {};
  for (const [k, wal] of Object.entries(w)) if (wal.exists()) out[k] = await wal.setPayoutAddress(address, passphrase);
  if (!Object.keys(out).length) throw err("No wallets yet", "no_wallet");
  saveSettings(L, { payoutAddress: ethers.getAddress(address) });
  return out;
}
export function ownerSetBuyerCaps(L, { passphrase, ...caps }) {
  const w = wallets(L);
  if (!w.buyer.exists()) throw err("No buyer wallet yet", "no_wallet");
  return w.buyer.setCaps(buyerCaps({ ...w.buyer.policy().caps, ...caps }), passphrase);
}

/**
 * Owner decision on a pending release update, from the local setup page only. If an owner passphrase is set it must be
 * typed here (shared lockout-counted verifier); the page itself is reachable only by the owner (per-run token).
 */
export function decideUpdate(L, { version, decision, passphrase } = {}) {
  const hash = ownerHashOf(L);
  if (hash) {
    let ok;
    try {
      ok = C.checkOwnerSecret(workerEnv(L), String(passphrase || ""), hash);
    } catch (e) {
      throw err(e.message, e.code || "owner_locked");
    }
    if (!ok) throw err("Wrong owner passphrase", "owner_approval_required");
  }
  const r = UPD.recordDecision(L, { version, decision });
  if (decision === "approve") {
    // apply soon even on a buy-only PC (no background seller): re-check, which applies an approved staged release
    try {
      const net = network(L);
      updateChecks.set(L.data, Date.now());
      UPD.checkUpdates(L, net).catch(() => {});
    } catch {}
  }
  return r;
}

export function finish(L) {
  return saveSettings(L, { completedAt: new Date().toISOString() });
}

// ---- one-screen setup (streamlined): detect, defaults, one Confirm
/** Selling consent without an owner passphrase (deferred to the first later owner-only action). Same record ops.approve writes. */
function writeDeferredConsent(env, { ownerName, limits }) {
  const req = C.read("consent-request.json", {}, env) || {};
  const consent = {
    version: C.CONSENT_VERSION,
    ownerConsent: true,
    consentedBy: String(ownerName || "PC owner").slice(0, 80),
    consentedAt: new Date().toISOString(),
    statement: "I own or control this PC and allow Compute on Demand to run the listed job types on it, within these limits. Job inputs come from third parties. I can pause or uninstall at any time.",
    ownerSecretHash: null,
    ownerGuard: null,
    limits: C.sanitizeLimits(limits || req.limits),
    spendCaps: C.sanitizeSpend(req.spendCaps),
    wallet: req.wallet || null,
    passphraseDeferred: true,
  };
  C.write("consent.json", consent, env, { secret: true });
  try {
    fs.unlinkSync(C.file("consent-request.json", env));
  } catch {}
  return consent;
}

/** The owner hash in use on this PC (either wallet or the selling consent), or null when none was chosen yet. */
export function ownerHashOf(L) {
  const w = wallets(L);
  return (w.buyer.exists() && w.buyer.policy().ownerSecretHash) || (w.seller.exists() && w.seller.policy().ownerSecretHash) || (C.read("consent.json", null, workerEnv(L)) || {}).ownerSecretHash || null;
}
export const ownerPassphraseSet = (L) => !!ownerHashOf(L);

/**
 * Store a NEW owner passphrase on a PC that was set up without one: both wallets and the selling consent get the same
 * hash (+ fresh lockout record). Only the local pages call this, after the owner typed it there. Refuses if one exists.
 */
export function installOwnerPassphrase(L, passphrase, passphrase2) {
  if (ownerHashOf(L)) throw err("An owner passphrase is already set on this PC", "passphrase_exists");
  if (!passphrase || String(passphrase).length < 8) throw err("Choose an owner passphrase of at least 8 characters", "weak_passphrase");
  if (String(passphrase) !== String(passphrase2 ?? "")) throw err("The two passphrases do not match", "mismatch");
  const hash = C.hashOwnerSecret(String(passphrase));
  const w = wallets(L);
  for (const wal of [w.buyer, w.seller]) if (wal.exists() && !wal.policy().ownerSecretHash) wal.mutatePolicy((p) => (p.ownerSecretHash ? null : { ...p, ownerSecretHash: hash, ownerGuard: C.OS.freshGuard(hash), ownerFails: undefined }));
  const env = workerEnv(L);
  const c = C.read("consent.json", null, env);
  if (c && !c.ownerSecretHash) C.write("consent.json", { ...c, ownerSecretHash: hash, ownerGuard: C.OS.freshGuard(hash), passphraseDeferred: undefined }, env, { secret: true });
  saveSettings(L, { ownerPassphraseSetAt: new Date().toISOString() });
  return { ownerPassphraseSet: true };
}

/** What the one-screen page shows before Confirm: LM Studio detection and the defaults that Confirm applies. */
export async function setupDefaults(L, { probeFn, ports } = {}) {
  const s = settings(L);
  let det = null;
  try {
    det = await LMS.detect({ url: s.lmStudio?.url, ports, probeFn });
  } catch (e) {
    det = { best: null, hint: e.message };
  }
  const best = det?.best || null;
  const lmsUp = !!(best && (best.ok || best.authRequired || best.compatible));
  const configured = !!(s.completedAt || wallets(L).buyer.exists() || wallets(L).seller.exists());
  const mode = s.mode || (lmsUp ? { buy: true, sell: true } : { buy: true, sell: false });
  const lim = proposedLimits();
  return {
    configured,
    lmStudio: { detected: lmsUp, url: best ? best.url : s.lmStudio?.url || null, ok: !!(best && best.ok), authRequired: !!(best && best.authRequired), models: best && best.ok ? best.models : [], saved: s.lmStudio || null, hint: det?.hint || null },
    mode,
    modeAuto: !s.mode,
    payoutSet: !!s.payoutAddress,
    payoutAddress: s.payoutAddress || null, // shown as text only when already set; the input is never prefilled
    ownerPassphraseSet: ownerPassphraseSet(L),
    buyerCaps: wallets(L).buyer.exists() ? wallets(L).buyer.policy().caps : DEFAULT_BUYER_CAPS,
    buyerCapMax: BUYER_CAP_MAX,
    sellerLimits: { allowedJobTypes: lim.allowedJobTypes, maxConcurrentJobs: lim.maxConcurrentJobs, maxJobsPerDay: lim.maxJobsPerDay, minAskRatio: lim.minAskRatio },
    gaming: SC.gamingStatus(L),
    mining: SC.miningStatus(L),
    autostartSupported: process.platform === "win32",
    autostart: s.autostart ?? true,
  };
}

/**
 * One Confirm on the one-screen page. Body (all optional except the withdraw address on first setup):
 *   address, lmStudioUrl, lmStudioApiKey, buy, sell, idleOnly, caps, autostart, passphrase, passphrase2
 * Re-running on a configured PC updates LM Studio / mode / autostart; the payout address is never changed here once
 * the wallets exist (owner flow only), and an existing owner passphrase is required to add selling later.
 */
export async function confirmSetup(L, b = {}, deps = {}) {
  const s0 = settings(L);
  const w = wallets(L);
  const haveWallets = w.buyer.exists() || w.seller.exists();
  const defaults = await setupDefaults(L, { probeFn: deps.probeFn, ports: deps.ports });
  // mode
  let buy = b.buy == null ? defaults.mode.buy : !!b.buy;
  let sell = b.sell == null ? defaults.mode.sell : !!b.sell;
  if (!buy && !sell) throw err("Choose buy, sell or both", "bad_mode");
  // payout
  if (b.address != null && String(b.address).trim() !== "") {
    let same = false;
    try {
      same = ethers.getAddress(String(b.address).trim()) === s0.payoutAddress;
    } catch {}
    if (haveWallets && s0.payoutAddress && !same) throw err("Your wallets already exist, so the withdraw address can only be changed with your owner passphrase (Owner settings).", "payout_locked");
    savePayout(L, { address: b.address, confirmTipWallet: !!b.confirmTipWallet });
  } else if (!settings(L).payoutAddress) throw err("Enter your withdraw address (0x followed by 40 hex characters).", "bad_address");
  // optional passphrase (Advanced)
  const pass = b.passphrase ? String(b.passphrase) : "";
  if (pass && !ownerHashOf(L)) {
    if (pass.length < 8) throw err("Choose an owner passphrase of at least 8 characters", "weak_passphrase");
    if (pass !== String(b.passphrase2 ?? "")) throw err("The two passphrases do not match", "mismatch");
  }
  // LM Studio
  const url = b.lmStudioUrl ? String(b.lmStudioUrl) : defaults.lmStudio.url || (sell ? "http://127.0.0.1:1234" : null);
  if (url && (sell || b.lmStudioUrl)) {
    try {
      await saveLmStudio(L, { url, apiKey: b.lmStudioApiKey || undefined, probeFn: deps.probeFn });
    } catch (e) {
      if (e.code === "lms_auth" && !b.lmStudioApiKey) throw err(e.message + " Enter it under Customize / Advanced, or untick Sell.", "lms_auth");
      if (b.lmStudioUrl) throw e;
      // selling without a reachable LM Studio is fine: the seller waits for it and re-probes
      if (sell && !settings(L).lmStudio) await saveLmStudio(L, { url: "http://127.0.0.1:1234", probeFn: async () => ({ ok: false, reason: "fetch failed" }) }).catch(() => {});
    }
  }
  if (sell && !settings(L).lmStudio) await saveLmStudio(L, { url: "http://127.0.0.1:1234", probeFn: async () => ({ ok: false, reason: "fetch failed" }) });
  if (b.caps) buyerCaps(b.caps); // validate before anything is written
  saveMode(L, { buy, sell });
  // consent + wallets
  const existingHash = ownerHashOf(L);
  const needWallets = (sell && !w.seller.exists()) || (buy && !w.buyer.exists());
  let created = null;
  if (needWallets || (sell && !consentSummary(L))) {
    created = await consentAndCreate(L, {
      agree: "I AGREE",
      ownerName: "PC owner",
      passphrase: existingHash ? b.existingPassphrase || pass || undefined : pass || undefined,
      passphrase2: existingHash ? b.existingPassphrase || pass || undefined : pass ? String(b.passphrase2 ?? "") : undefined,
      idleOnly: !!b.idleOnly,
      caps: b.caps,
      deferredOk: !pass && !existingHash,
    });
  } else if (b.caps && w.buyer.exists() && !existingHash) {
    // caps can be lowered freely; raising before a passphrase exists is still the owner's choice on this local page
    w.buyer.mutatePolicy((p) => ({ ...p, caps: { ...p.caps, ...buyerCaps(b.caps) } }));
  }
  if (b.gaming && typeof b.gaming === "object") SC.setGaming(L, b.gaming);
  if (b.mining && typeof b.mining === "object") SC.setMining(L, b.mining);
  // a passphrase typed under Advanced on a re-run, while none exists yet, becomes the owner passphrase
  if (pass && !ownerHashOf(L) && (w.buyer.exists() || w.seller.exists())) installOwnerPassphrase(L, pass, b.passphrase2);
  // hookup
  const mcp = connectLmStudio(L, { file: deps.mcpFile, nodePath: deps.nodePath });
  let auto = null;
  if (b.autostart === false) {
    auto = await (deps.autostart || (async () => ({ supported: false })))(L, false).catch((e) => ({ error: e.message }));
    saveSettings(L, { autostart: false });
  } else if (sell && b.autostart !== false) {
    auto = await (deps.autostart || (async () => ({ supported: false })))(L, true).catch((e) => ({ supported: true, enabled: false, error: e.message }));
    if (auto && auto.enabled) saveSettings(L, { autostart: true });
  }
  let seller = null;
  if (sell && !(auto && auto.enabled)) {
    try {
      seller = (deps.startSeller || SC_START)(L, deps.spawnFn ? { spawnFn: deps.spawnFn } : {});
    } catch (e) {
      seller = { error: e.message };
    }
  }
  finish(L);
  const funding = deps.fund === false ? { started: false } : startBackgroundFunding(L, deps);
  const s = settings(L);
  return { done: true, mode: s.mode, payoutAddress: s.payoutAddress, created: created ? created.created : {}, wallets: { seller: w.seller.exists() ? await w.seller.address() : null, buyer: w.buyer.exists() ? await w.buyer.address() : null }, buyerCaps: w.buyer.exists() ? w.buyer.policy().caps : (b.caps ? buyerCaps(b.caps) : DEFAULT_BUYER_CAPS), ownerPassphraseSet: ownerPassphraseSet(L), mcp: { file: mcp.file, changed: mcp.changed }, autostart: auto, seller, funding, next: "Restart LM Studio (or switch compute-on-demand on in the Program panel), then ask your chat to use compute-on-demand." };
}

const SC_START = SC.start;

/**
 * Background test funding (Base Sepolia only): asks the public agent faucet for test tokens for this PC's own wallets.
 * Never blocks Confirm and never throws; results are kept in settings.funding.
 */
export function startBackgroundFunding(L, { faucetFn, chainId } = {}) {
  let id = chainId;
  try {
    id = id ?? network(L).chainId;
  } catch {}
  if (Number(id) !== 84532) return { started: false, reason: "not Base Sepolia" };
  if (!faucetFn && process.env.COD_EASY_NO_FAUCET === "1") return { started: false, reason: "disabled" };
  const run = (async () => {
    const { requestDrip } = await import("../faucet.js");
    const drip = faucetFn || requestDrip;
    const w = wallets(L);
    const out = {};
    for (const [role, wal, assets] of [["buyer", w.buyer, ["eth", "usdc"]], ["seller", w.seller, ["eth"]]]) {
      if (!wal.exists()) continue;
      const a = await wal.address();
      out[role] = [];
      for (const asset of assets) out[role].push(await Promise.resolve().then(() => drip(a, asset)).catch((e) => ({ asset, ok: false, status: "error", detail: e.message })));
    }
    saveSettings(L, { funding: { at: new Date().toISOString(), results: out } });
    return out;
  })().catch((e) => ({ error: e.message }));
  backgroundFunding.add(run);
  run.finally(() => backgroundFunding.delete(run));
  return { started: true };
}
export const backgroundFunding = new Set();

/** Structured setup status for the agent (setup_status / setup_wait). Read-only. */
export async function agentSetupStatus(L, { probeFn, ports, rpcBalance } = {}) {
  const s = settings(L);
  const w = wallets(L);
  const d = await setupDefaults(L, { probeFn, ports });
  const mode = s.mode || null;
  const hasWallets = w.buyer.exists() || w.seller.exists();
  let mcpConnected = false;
  try {
    mcpConnected = !!MCPJ.readEntry({ file: s.mcpJson || MCPJ.mcpJsonPath() });
  } catch {}
  let funded = null;
  if (hasWallets) {
    try {
      const b = await balances(L, { rpcBalance });
      funded = b.rows.length > 0 && b.rows.every((r) => !r.error && (Number(r.eth) > 0 || Number(r.usdc) > 0));
    } catch {
      funded = null;
    }
  }
  const missing = [];
  if (!hasWallets) missing.push("wallets");
  if (!s.payoutAddress) missing.push("withdraw_address");
  if (mode && mode.sell && !consentSummary(L)) missing.push("selling_consent");
  if (hasWallets && !mcpConnected) missing.push("lm_studio_connection");
  const configured = hasWallets && !!s.payoutAddress && missing.length === 0;
  return {
    configured,
    lmStudioDetected: d.lmStudio.detected,
    lmStudioModels: d.lmStudio.models,
    mode,
    defaultMode: d.mode,
    hasWallets,
    payoutSet: !!s.payoutAddress,
    mcpConnected,
    funded,
    ownerPassphraseSet: ownerPassphraseSet(L),
    updates: updateStatus(L),
    missing,
    next: configured ? "Setup is complete." : "Call setup_begin: it opens the local setup page in the user's browser, where the user enters their withdraw address and clicks Confirm. Then call setup_wait.",
  };
}

// ---- multi-machine model split ("Link another PC")
export function clusterConfigPath(L) {
  return path.join(L.seller, "cluster.json");
}

function workerCmds(workers = []) {
  const first = workers[0] || "192.168.1.50:50052";
  const idx = first.lastIndexOf(":");
  const host = idx > 0 ? first.slice(0, idx) : first;
  const port = idx > 0 ? first.slice(idx + 1) : "50052";
  return {
    windows: `.\\scripts\\cluster\\start-rpc-worker.ps1 -RpcBin "C:\\llama\\ggml-rpc-server.exe" -RpcHost "${host}" -RpcPort ${port} -Supervise`,
    linux: `RPC_BIN=~/llama/ggml-rpc-server RPC_HOST="${host}" RPC_PORT="${port}" ./scripts/cluster/start-rpc-worker.sh --supervise`,
  };
}

const splitDescription = (split) => "llama.cpp lists RPC workers first (-ts " + [...split.rpc, ...split.gpus].join(",") + "). Keep worker weights small so local GPUs hold as much of the model as fits.";

/** Read current multi-machine cluster config (cluster.json + seller worker config.json). */
export function getClusterSetup(L) {
  const clusterFile = clusterConfigPath(L);
  const clusterJson = readJson(clusterFile, null);
  const env = workerEnv(L);
  const cfg = C.loadConfig(env);
  const lm = (cfg.backends && cfg.backends.lmstudio) || {};
  const cl = lm.cluster && typeof lm.cluster === "object" ? lm.cluster : null;
  // cluster.json may have been edited by hand: only show workers that pass the same address check, so the generated
  // worker commands can never carry shell metacharacters from a tampered file.
  const rawWorkers = (clusterJson && Array.isArray(clusterJson.rpc) && clusterJson.rpc) || (cl && Array.isArray(cl.workers) && cl.workers) || [];
  const workers = rawWorkers.flatMap((w) => { try { return [CL.parseWorkerAddress(w)]; } catch { return []; } });
  const enabled = !!(cl && cl.enabled !== false && workers.length);
  const suggested = CL.suggestTensorSplit({ localGpusGb: clusterJson?.tensorSplit?.gpus || [], workerCount: Math.max(1, workers.length) });
  let tensorSplit = clusterJson?.tensorSplit || { rpc: suggested.rpc, gpus: suggested.gpus };
  let splitNote = suggested.note;
  if (clusterJson && (clusterJson.tensorSplit || rawWorkers.length)) {
    const stored = clusterJson.tensorSplit || {};
    const oldRpc = Array.isArray(stored.rpc) ? stored.rpc : rawWorkers.map(() => 1);
    const rpc = [];
    rawWorkers.forEach((w, i) => {
      try { CL.parseWorkerAddress(w); rpc.push(oldRpc[i] ?? 1); } catch {}
    });
    tensorSplit = { rpc, gpus: Array.isArray(stored.gpus) ? stored.gpus : (workers.length ? [] : suggested.gpus) };
    splitNote = splitDescription(tensorSplit);
  }
  return {
    enabled,
    clusterFile,
    workers,
    port: (clusterJson && clusterJson.port) || 8082,
    model: (clusterJson && clusterJson.model) || "",
    llamaServer: (clusterJson && clusterJson.llamaServer) || "",
    alias: (clusterJson && clusterJson.alias) || lm.defaultModel || "cluster-model",
    label: (cl && cl.label) || "LAN / Tailscale cluster",
    thinking: (cl && cl.thinking) || "auto",
    localGpusGb: (clusterJson && clusterJson.tensorSplit && clusterJson.tensorSplit.gpus) || [],
    tensorSplit,
    splitNote,
    workerCommands: workerCmds(workers),
  };
}

/**
 * Save or disable multi-machine model split ("Link another PC").
 * Validates every worker IP (private LAN 10/172.16-31/192.168/127 or Tailscale 100.64.0.0/10 only; refuses public IPs and hostnames),
 * writes seller/cluster.json, and updates seller worker config.json backends.lmstudio.cluster.
 * Worker IPs are kept in local config only and are never published in network offers.
 */
export function saveClusterSetup(L, input = {}) {
  const env = workerEnv(L);
  const cfg = C.loadConfig(env);
  const clusterFile = clusterConfigPath(L);
  if (input.enabled === false) {
    const lm = { ...((cfg.backends && cfg.backends.lmstudio) || {}) };
    if (lm.cluster) lm.cluster = { ...lm.cluster, enabled: false };
    cfg.backends = { ...(cfg.backends || {}), lmstudio: lm };
    C.write("config.json", cfg, env, { secret: true });
    return { ok: true, enabled: false, clusterFile };
  }
  const parseNums = (v) => (Array.isArray(v) ? v : String(v || "").split(/[\s,]+/)).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  // The wizard only edits some fields. Anything the caller leaves out keeps its saved value.
  const read = readJson(clusterFile, null);
  const prev = read && typeof read === "object" && !Array.isArray(read) ? read : null;
  const prevLm = (cfg.backends && cfg.backends.lmstudio) || {};
  const prevCl = prevLm.cluster && typeof prevLm.cluster === "object" ? prevLm.cluster : {};
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k) && input[k] !== undefined && input[k] !== null;
  const pick = (k, saved) => (has(k) ? input[k] : saved);
  const prevWorkers = Array.isArray(prev?.rpc) ? prev.rpc : Array.isArray(prevCl.workers) ? prevCl.workers : [];
  const prevSplit = prev?.tensorSplit || {};
  const prevGpus = Array.isArray(prevSplit.gpus) ? prevSplit.gpus : [];
  const built = CL.buildClusterFiles({
    workers: pick("workers", prevWorkers),
    llamaServer: pick("llamaServer", prev?.llamaServer) || "llama-server",
    model: pick("model", prev?.model) || "",
    alias: pick("alias", prev?.alias) || "cluster-model",
    port: Number(pick("port", prev?.port)) || 8082,
    ctx: Number(pick("ctx", prev?.ctx)) || 8192,
    parallel: Number(pick("parallel", prev?.parallel)) || 1,
    localGpusGb: parseNums(pick("localGpusGb", prevGpus)),
    workerGpusGb: parseNums(input.workerGpusGb),
    label: pick("label", prevCl.label) || "LAN / Tailscale cluster",
    expectedTokensPerSec: Number(pick("expectedTokensPerSec", prevCl.expectedTokensPerSec)) || 7,
    expectedPromptTokensPerSec: Number(pick("expectedPromptTokensPerSec", prevCl.expectedPromptTokensPerSec)) || 40,
    jobTimeLimitSec: Number(pick("jobTimeLimitSec", prevCl.jobTimeLimitSec)) || 120,
    thinking: pick("thinking", prevCl.thinking) === "off" ? "off" : "auto",
    statusFile: prev?.statusFile || path.join(L.seller, "cluster-status.json"),
  });
  if (prev || prevWorkers.length) {
    const oldRpc = prev && !Array.isArray(prevSplit.rpc) ? prevWorkers.map(() => 1) : Array.isArray(prevSplit.rpc) ? prevSplit.rpc : [];
    const byWorker = new Map();
    prevWorkers.forEach((w, i) => {
      try {
        const key = CL.parseWorkerAddress(w);
        const weight = oldRpc[i];
        if (!byWorker.has(key) && weight !== null && weight !== undefined && weight !== "" && Number.isFinite(Number(weight)) && Number(weight) >= 0)
          byWorker.set(key, Number(weight));
      } catch {}
    });
    const rpc = built.workers.map((w, i) => (!has("workerGpusGb") && byWorker.has(w) ? byWorker.get(w) : built.tensorSplit.rpc[i]));
    const enteredGpus = has("localGpusGb") ? parseNums(input.localGpusGb) : [];
    const sameGpus = !has("localGpusGb") || JSON.stringify(enteredGpus) === JSON.stringify(prevGpus.map(Number));
    const gpus = prev && Array.isArray(prevSplit.gpus) && sameGpus ? [...prevSplit.gpus] : built.tensorSplit.gpus;
    built.tensorSplit = { rpc, gpus };
    built.clusterJson.tensorSplit = built.tensorSplit;
    built.splitNote = splitDescription(built.tensorSplit);
  }
  // Keep other supervisor settings that only exist in the saved file (timeouts, extra args, credentials).
  // Only the normal built fields are returned to the browser.
  if (prev) {
    const saved = { ...prev, ...built.clusterJson };
    for (const k of ["quiet", "helloTimeoutMs", "loadStallSec", "startTimeoutSec"]) {
      if (Object.prototype.hasOwnProperty.call(prev, k)) saved[k] = built.clusterJson[k] = prev[k];
    }
    writeJson(clusterFile, saved);
  } else writeJson(clusterFile, built.clusterJson);
  const nextLm = {
    ...prevLm,
    ...built.lmstudioPatch,
    cluster: { ...prevCl, ...built.lmstudioPatch.cluster },
    ...(input.useClusterFront === false && prevLm.url ? { url: prevLm.url } : {}),
  };
  cfg.backends = { ...(cfg.backends || {}), lmstudio: nextLm };
  C.write("config.json", cfg, env, { secret: true });
  return {
    ok: true,
    enabled: true,
    clusterFile,
    workers: built.workers,
    clusterJson: built.clusterJson,
    tensorSplit: built.tensorSplit,
    splitNote: built.splitNote,
    workerCommands: workerCmds(built.workers),
    supervisorCommand: `node scripts/cluster/supervisor.mjs "${clusterFile}"`,
  };
}

export { layout };
