// On-chain side: load compiled contracts (forge build -> contracts/artifacts), deploy (local anvil
// or Base Sepolia only; mainnet is refused), and typed helpers.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";

const here = path.dirname(fileURLToPath(import.meta.url));
export const CONTRACTS_DIR = path.resolve(here, "..", "..", "contracts");
export const TIP_ADDRESS = "0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3";
// Same bounds as JobEscrow: 0.5% hard floor (the tip can never be 0), 10% hard cap, 2% default.
export const TIP_BPS = { min: 50, max: 1000, default: 200 };
export function checkTipBps(bps) {
  const n = Number(bps);
  if (!Number.isInteger(n) || n < TIP_BPS.min || n > TIP_BPS.max) throw new Error(`tipBps must be an integer between ${TIP_BPS.min} (0.5%) and ${TIP_BPS.max} (10%); got ${bps}`);
  return n;
}
export const USDC = { 84532: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", 8453: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" }; // Base Sepolia (testnet) / Base mainnet (native Circle USDC)
export const BASE_MAINNET = 8453;
// Never deploy to or transact on these from this codebase until an audit + explicit go-live.
export const MAINNETS = new Set([1, 10, 56, 100, 137, 8453, 42161, 43114, 59144, 534352, 324, 7777777]);
export const ALLOWED = new Map([[31337, "anvil (local)"], [84532, "Base Sepolia (testnet)"]]);

/** ABIs committed in node/abi so a node runs from a fresh clone without Foundry (keep in sync: npm run abi). */
export const ABI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "abi");
const _artifacts = new Map();
/**
 * ABI (+ bytecode when compiled) of a contract. The committed node/abi is the source of truth for the ABI:
 * a local forge build (contracts/artifacts) is used only when its ABI matches it, so a stale build left over
 * from an older checkout can't be deployed or talked to with the wrong interface.
 */
export function artifact(name) {
  if (_artifacts.has(name)) return _artifacts.get(name);
  const f = path.join(CONTRACTS_DIR, "artifacts", `${name}.sol`, `${name}.json`);
  const a = path.join(ABI_DIR, `${name}.json`);
  const committed = fs.existsSync(a) ? JSON.parse(fs.readFileSync(a, "utf8")).abi : null;
  let r = null;
  if (fs.existsSync(f)) {
    const j = JSON.parse(fs.readFileSync(f, "utf8"));
    if (!committed || JSON.stringify(j.abi) === JSON.stringify(committed)) r = { abi: j.abi, bytecode: j.bytecode.object };
    else r = { abi: committed, bytecode: null, stale: true }; // stale build: ABI from node/abi; deploying needs a fresh forge build
  } else if (committed) r = { abi: committed, bytecode: null }; // ABI only: enough to use deployed contracts
  if (!r) throw new Error(`Missing ${f}. Run: (cd contracts && forge build)`);
  _artifacts.set(name, r);
  return r;
}

/**
 * Chains this code will touch. Base mainnet (8453) only with the explicit opt-in COD_ALLOW_MAINNET=8453
 * (launch: the operator sets it on purpose); every other mainnet is always refused.
 */
export function mainnetAllowed(id, env = process.env) {
  return Number(id) === BASE_MAINNET && String(env.COD_ALLOW_MAINNET || "") === String(BASE_MAINNET);
}
export async function assertSafeChain(provider, env = process.env) {
  const { chainId } = await provider.getNetwork();
  const id = Number(chainId);
  if (mainnetAllowed(id, env)) return id;
  if (MAINNETS.has(id)) throw new Error(`Refusing chain ${id}: mainnet is off unless COD_ALLOW_MAINNET=8453 (Base mainnet only, set on purpose at launch).`);
  if (!ALLOWED.has(id)) throw new Error(`Refusing unknown chain ${id}; allowed: ${[...ALLOWED].map(([k, v]) => `${k} ${v}`).join(", ")}`);
  return id;
}

async function deployOne(signer, name, args) {
  const { abi, bytecode } = artifact(name);
  if (!bytecode) throw new Error(`Deploying ${name} needs a current forge build (contracts/artifacts is ${artifact(name).stale ? "stale: its ABI differs from node/abi" : "missing"}). Run: (cd contracts && forge build)`);
  const c = await new ethers.ContractFactory(abi, bytecode, signer).deploy(...args);
  await c.waitForDeployment();
  return c;
}

/** Deploy MockUSDC (anvil only) or use real testnet USDC, then Registry, Reputation, Escrow, QualityRatings. */
export async function deployAll(signer, { owner, tipRecipient = TIP_ADDRESS, tipBps = TIP_BPS.default, minStakeUsdc = 0, usdc, arbiter = ethers.ZeroAddress, windows, verifierStakeUsdc, verifierMinAgeSec, providerDisputeStakeUsdc, disputeVerifiers, appealWindowSec, limits = null, pauser = null, ratings = {}, env = process.env } = {}) {
  const chainId = await assertSafeChain(signer.provider, env);
  tipBps = checkTipBps(tipBps);
  if (!ethers.isAddress(tipRecipient) || tipRecipient === ethers.ZeroAddress) throw new Error("tipRecipient must be a non-zero address");
  owner = owner || (await signer.getAddress());
  let token = usdc || USDC[chainId];
  if (!token) {
    if (chainId !== 31337) throw new Error("MockUSDC is only deployed on local anvil");
    token = await (await deployOne(signer, "MockUSDC", [])).getAddress();
  }
  const me = await signer.getAddress();
  const registry = await deployOne(signer, "ProviderRegistry", [me, token]);
  // RT4-01: Ed25519 peer-key proofs (bindPeer) are checked by a separate PeerKeyVerifier, set once on the registry
  const peerVerifier = await deployOne(signer, "PeerKeyVerifier", []);
  await (await registry.setPeerVerifier(await peerVerifier.getAddress())).wait();
  const reputation = await deployOne(signer, "Reputation", [me]);
  const escrow = await deployOne(signer, "JobEscrow", [me, token, await registry.getAddress(), await reputation.getAddress(), tipRecipient, tipBps, arbiter]);
  // Appeals of verifier verdicts (external review F-3): the registry lets this contract release / slash a
  // verifier's locked cover. Set once; without it a verifier's cover would stay locked after its verdict.
  const appeals = await deployOne(signer, "VerdictAppeals", [await escrow.getAddress()]);
  await (await registry.setAppeals(await appeals.getAddress())).wait();
  // Third-party verifiers a job needs to be disputable (contract default 3 since H1: V1 + an appeal verifier + a
  // tiebreak verifier exist at hire time) and the appeal window (default 1 h).
  if (disputeVerifiers != null || appealWindowSec != null) await (await escrow.setDisputeParams(appealWindowSec ?? 3600, disputeVerifiers ?? 2)).wait();
  if (windows) await (await escrow.setWindows(windows.dispute, windows.verify, windows.claim ?? 86400, windows.cooldown ?? 3600)).wait();
  await (await registry.setParams(ethers.parseUnits(String(minStakeUsdc), 6), 7 * 86400, await escrow.getAddress())).wait();
  await (await reputation.setWriter(await escrow.getAddress())).wait();
  // Dispute verifiers must hold a deposit for a while (default 5 USDC, 1 day) so a buyer cannot
  // register throwaway verifiers to rule on its own challenge.
  if (verifierStakeUsdc != null || verifierMinAgeSec != null) await (await registry.setVerifierParams(ethers.parseUnits(String(verifierStakeUsdc ?? 5), 6), verifierMinAgeSec ?? 86400)).wait();
  // Provider deposit a job needs to be disputable (contract default 1 USDC, floor 0.005).
  if (providerDisputeStakeUsdc != null) await (await escrow.setProviderDisputeStake(ethers.parseUnits(String(providerDisputeStakeUsdc), 6))).wait();
  // Launch limits (contract defaults: 50 USDC per job / session hold, 10,000 USDC in escrow, 100 USDC stake per wallet).
  const u6 = (x) => ethers.parseUnits(String(x), 6);
  if (limits) {
    if (limits.maxJobUsdc != null || limits.maxSessionHoldUsdc != null || limits.maxEscrowBalanceUsdc != null)
      await (await escrow.setLimits(u6(limits.maxJobUsdc ?? 50), u6(limits.maxSessionHoldUsdc ?? 50), u6(limits.maxEscrowBalanceUsdc ?? 10000))).wait();
    if (limits.maxStakePerWalletUsdc != null) await (await registry.setMaxStake(u6(limits.maxStakePerWalletUsdc))).wait();
  }
  if (pauser) {
    if (!ethers.isAddress(pauser)) throw new Error("pauser must be an address");
    await (await escrow.setPauser(pauser)).wait();
    await (await registry.setPauser(pauser)).wait();
  }
  // Ownership: started here, completed by the new owner (a Safe) calling acceptOwnership on each contract
  // (two-step, so a typo can never brick the contracts). See docs/multisig.md.
  if (owner.toLowerCase() !== me.toLowerCase()) {
    if (!ethers.isAddress(owner) || owner === ethers.ZeroAddress) throw new Error("owner must be a non-zero address");
    for (const c of [registry, reputation, escrow]) await (await c.transferOwnership(owner)).wait();
  }
  const dtx = async (c) => c.deploymentTransaction()?.hash;
  const deployBlock = (await registry.deploymentTransaction()?.wait())?.blockNumber ?? 0; // event scans start here
  const q = await deployRatings(signer, { escrow: await escrow.getAddress(), registry: await registry.getAddress() }, ratings, env);
  return { chainId, owner, pendingOwner: owner.toLowerCase() !== me.toLowerCase() ? owner : null, deployer: me, usdc: token, registry: await registry.getAddress(), reputation: await reputation.getAddress(), escrow: await escrow.getAddress(), appeals: await appeals.getAddress(), ratings: q.ratings, ratingsParams: q.ratingsParams, tipRecipient, tipBps, deployBlock, deployedAt: new Date().toISOString(), deployTxs: { registry: await dtx(registry), reputation: await dtx(reputation), escrow: await dtx(escrow), appeals: await dtx(appeals), ratings: q.tx } };
}

/** Defaults for QualityRatings (USDC): no rating below 0.01, weight capped at 5 per job and 20 per buyer. */
export const RATINGS_DEFAULTS = { minRatedUsdc: 0.01, maxWeightPerJobUsdc: 5, maxWeightPerBuyerUsdc: 20, diversityMinStakeUsdc: 1, rateWindowSec: 30 * 86400 }; // diversity only counts providers with >= 1 USDC staked (sham providers cost a locked deposit)
/**
 * Deploy only QualityRatings next to an existing escrow + registry (no redeploy of the rest: it reads
 * JobEscrow.jobs() and the registry). Returns { ratings, ratingsParams, tx }.
 */
export async function deployRatings(signer, { escrow, registry }, o = {}, env = process.env) {
  await assertSafeChain(signer.provider, env);
  const p = { ...RATINGS_DEFAULTS, ...Object.fromEntries(Object.entries(o || {}).filter(([, v]) => v != null)) };
  const u = (x) => ethers.parseUnits(String(x), 6);
  const c = await deployOne(signer, "QualityRatings", [escrow, registry, u(p.minRatedUsdc), u(p.maxWeightPerJobUsdc), u(p.maxWeightPerBuyerUsdc), u(p.diversityMinStakeUsdc), p.rateWindowSec]);
  return { ratings: await c.getAddress(), ratingsParams: p, tx: c.deploymentTransaction()?.hash };
}

export function contracts(cfg, runner) {
  return {
    usdc: new ethers.Contract(cfg.usdc, artifact("MockUSDC").abi, runner),
    registry: new ethers.Contract(cfg.registry, artifact("ProviderRegistry").abi, runner),
    reputation: new ethers.Contract(cfg.reputation, artifact("Reputation").abi, runner),
    escrow: new ethers.Contract(cfg.escrow, artifact("JobEscrow").abi, runner),
    appeals: cfg.appeals ? new ethers.Contract(cfg.appeals, artifact("VerdictAppeals").abi, runner) : null, // 2026-12-03 external review sets
    ratings: cfg.ratings ? new ethers.Contract(cfg.ratings, artifact("QualityRatings").abi, runner) : null, // optional (older chain.json)
    staleDrawReseeds: cfg.staleDrawReseeds === true, // lane C C-05 sets (lane G rewiring)
    fromBlock: Number(cfg.fromBlock || cfg.deployBlock || 0),
  };
}

export const usd = (units) => Number(ethers.formatUnits(units, 6));
export const units = (usdAmount) => ethers.parseUnits((Math.round(Number(usdAmount) * 1e6) / 1e6).toFixed(6), 6);
// Canonical JSON (sorted keys) so both sides hash the same job spec.
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join(",")}}`;
  return JSON.stringify(v);
}
export const specHash = (obj) => ethers.keccak256(ethers.toUtf8Bytes(canonical(obj)));
export const JOB_STATUS = ["None", "Funded", "Committed", "Challenged", "Paid", "Refunded", "Resolved"];
export const RESOLUTION = { 1: "provider_correct", 2: "provider_wrong", 3: "split_50_50", 4: "withdrawn", 5: "no_verifier_refund" };
// Capability bits stored in ProviderRegistry.capsMask; a job's capBit selects who may verify it.
export const CAP = { image: 0, llm: 1, audio: 2, cpu: 3, host: 4, gpu8: 5, gpu12: 6, gpu16: 7, gpu24: 8, gpu48: 9, gpu80: 10 };
// Steering 2026-12-12: GPU tiers come from FREE VRAM when the reading has it (another app may hold the rest), else the total.
export const advertisedVramGb = (g) => (g && g.vramFreeGb != null && Number.isFinite(Number(g.vramFreeGb)) ? Math.max(0, Number(g.vramFreeGb)) : Number((g && (g.vramGb ?? g.memoryGb)) || 0));
export function capsMaskFrom({ runnable = [], hosting = false, gpus = [] } = {}) {
  let m = 0n;
  const set = (b) => (m |= 1n << BigInt(b));
  for (const t of runnable) {
    if (/image/.test(t)) set(CAP.image);
    else if (/llm|chat|text/.test(t)) set(CAP.llm);
    else if (/audio|transcri/.test(t)) set(CAP.audio);
    else set(CAP.cpu);
  }
  if (hosting) set(CAP.host);
  for (const g of gpus) for (const [k, gb] of [["gpu8", 8], ["gpu12", 12], ["gpu16", 16], ["gpu24", 24], ["gpu48", 48], ["gpu80", 80]]) if (advertisedVramGb(g) >= gb) set(CAP[k]);
  return m;
}
export function capsFromMask(mask) {
  const m = BigInt(mask);
  return Object.entries(CAP).filter(([, b]) => (m >> BigInt(b)) & 1n).map(([k]) => k);
}
export const capBitForTool = (tool) => (/image/.test(tool) ? CAP.image : /llm|chat/.test(tool) ? CAP.llm : /audio|transcri/.test(tool) ? CAP.audio : CAP.cpu);
// Current chain time without ethers' block cache (matters right after evm_increaseTime/mine).
export async function chainNow(provider) {
  const b = await provider.send("eth_getBlockByNumber", ["latest", false]);
  return Number(BigInt(b.timestamp));
}

/** True for an RPC "slow down" answer (HTTP 429, or a JSON-RPC error such as sepolia.base.org's
 *  -32007 "25/second request limit reached"). These are NOT block-range limits. */
export function isRateLimited(x) {
  const code = x && (x.code ?? x.error?.code ?? x.info?.error?.code);
  if (code === -32007 || code === -32005 || code === 429) return true;
  const msg = typeof x === "string" ? x : String(x?.message || "") + " " + JSON.stringify(x?.error || x?.info?.error || {});
  return /request limit reached|rate.?limit|too many requests|\b429\b|requests? per second|\/second (request )?limit|exceeded .*capacity|compute units per second/i.test(msg);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const backoff = (i) => Math.min(8000, 250 * 2 ** i) * (0.75 + Math.random() / 2);

/**
 * JsonRpcProvider that retries only the calls a public RPC rejected for rate limiting (JSON-RPC
 * -32007 / -32005 / "request limit reached"), with jittered exponential backoff. ethers already
 * retries HTTP 429, but sepolia.base.org answers HTTP 200 with a JSON-RPC error, which ethers
 * turns into a hard failure ("could not coalesce error") in every eth_call / getLogs / receipt poll.
 * Only the rate-limited entries of a batch are re-sent, so a sendRawTransaction that went through
 * is never re-sent.
 */
export class RetryingJsonRpcProvider extends ethers.JsonRpcProvider {
  constructor(url, network, options = {}) {
    super(url, network, options);
    this.rateLimitRetries = options.rateLimitRetries ?? 8;
    this.rateLimited = 0; // counter (dashboard / tests)
  }
  async _send(payload) {
    const list = Array.isArray(payload) ? payload : [payload];
    let res = await super._send(payload);
    for (let i = 0; i < this.rateLimitRetries; i++) {
      // whole batch refused with one id-less error: nothing in it ran, re-send all of it
      if (res.length === 1 && res[0] && res[0].error && res[0].id == null && isRateLimited(res[0].error)) {
        this.rateLimited += list.length;
        await sleep(backoff(i));
        res = await super._send(payload);
        continue;
      }
      const byId = new Map(res.map((r) => [r.id, r]));
      const again = list.filter((p) => { const r = byId.get(p.id); return r && r.error && isRateLimited(r.error); });
      if (!again.length) break;
      this.rateLimited += again.length;
      await sleep(backoff(i));
      const more = await super._send(again.length === 1 ? again[0] : again);
      for (const r of more) byId.set(r.id, r);
      res = list.map((p) => byId.get(p.id)).filter(Boolean);
    }
    return res;
  }
}

/**
 * RPC failover (launch L-4): chain.json `rpcUrls` (or COD_RPC_URLS, comma-separated) are fallbacks for `rpcUrl`. A transport
 * failure (connection refused / reset, timeout, HTTP 5xx) moves to the next endpoint for 60 s; JSON-RPC errors (reverts) do not.
 * A raw transaction re-sent to a fallback that already has it ("already known") counts as sent (same hash), so the nonce
 * manager never re-signs it with a new nonce (that would duplicate the action).
 */
export class FailoverJsonRpcProvider extends RetryingJsonRpcProvider {
  constructor(urls, network, options = {}) {
    const list = [...new Set((Array.isArray(urls) ? urls : [urls]).filter(Boolean).map(String))];
    super(list[0], network, options);
    this.fallbacks = list.slice(1).map((u) => new RetryingJsonRpcProvider(u, network, { ...options, staticNetwork: true }));
    this.active = 0; // 0 = primary (this), i = fallbacks[i - 1]
    this.activeSince = 0;
    this.stickMs = options.stickMs ?? 60000;
    this.failovers = 0;
  }
  /**
   * Launch L-9 (chaos C6): with ONE endpoint (the default) a single HTTP 503 / reset / dropped answer failed the call outright -
   * a provider died at start, a commit was lost. Transport failures are retried (all endpoints, `transportRetries` rounds with
   * backoff). A raw transaction whose answer was lost may already be in: on a re-send, "already known" / "nonce too low" /
   * "underpriced" for the SAME bytes is answered with its hash when the node knows that hash (never a second signature).
   */
  async _send(payload) {
    const rounds = this.transportRetries ?? 4;
    let lastErr;
    for (let r = 0; r <= rounds; r++) {
      if (r) await sleep(backoff(r - 1));
      try {
        return await this.#sendAll(payload, r > 0);
      } catch (e) {
        if (!isTransportError(e)) throw e;
        lastErr = e;
        this.transportRetried = (this.transportRetried || 0) + 1;
      }
    }
    throw lastErr;
  }
  async #sendAll(payload, resent) {
    const n = 1 + this.fallbacks.length;
    if (this.active && Date.now() - this.activeSince > this.stickMs) this.active = 0; // try the primary again
    let lastErr;
    for (let k = 0; k < n; k++) {
      const i = (this.active + k) % n;
      const ep = i === 0 ? (p) => super._send(p) : (p) => this.fallbacks[i - 1]._send(p);
      try {
        const res = await ep(payload);
        if (k > 0 || resent) await fixResent(payload, res, ep);
        if (i !== this.active) { this.active = i; this.activeSince = Date.now(); this.failovers++; }
        return res;
      } catch (e) {
        if (!isTransportError(e)) throw e;
        lastErr = e;
      }
    }
    throw lastErr;
  }
  destroy() {
    for (const f of this.fallbacks) f.destroy();
    super.destroy();
  }
}
function isTransportError(e) {
  if (e && ["TIMEOUT", "NETWORK_ERROR", "SERVER_ERROR"].includes(e.code)) return true; // no answer, or HTTP 4xx/5xx from the endpoint
  const m = String((e && (e.shortMessage || e.message)) || "");
  return /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EHOSTUNREACH|socket hang up|fetch failed/i.test(m);
}
async function fixResent(payload, res, ep) {
  const list = Array.isArray(payload) ? payload : [payload];
  for (const r of res) {
    const p = list.find((x) => x.id === r.id);
    if (!p || p.method !== "eth_sendRawTransaction" || !r.error) continue;
    const msg = String(r.error.message);
    const hash = ethers.keccak256(p.params[0]);
    let known = /already known|known transaction|already imported/i.test(msg);
    if (!known && /nonce too low|nonce has already been used|underpriced|replacement/i.test(msg)) {
      // the first send went through and its answer was lost: the node has (or mined) exactly these bytes
      // (a transport failure here propagates: the caller's retry re-sends the same bytes and asks again - never "not sent")
      let q, err;
      for (let a = 0; a < 5 && !q; a++) {
        if (a) await sleep(backoff(a - 1));
        q = await ep({ method: "eth_getTransactionByHash", params: [hash], id: 2 ** 31 - 7, jsonrpc: "2.0" }).catch((e) => { if (!isTransportError(e)) throw e; err = e; return null; });
      }
      if (!q) throw err;
      known = !!(q && q[0] && q[0].result);
    }
    if (known) {
      delete r.error;
      r.result = hash;
    }
  }
}
export function rpcUrlsOf(cfg, env = process.env) {
  const extra = String(env.COD_RPC_URLS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return [cfg.rpcUrl, ...(Array.isArray(cfg.rpcUrls) ? cfg.rpcUrls : []), ...extra].filter(Boolean);
}

/**
 * queryFilter that survives public RPCs which cap eth_getLogs ranges (sepolia.base.org: 200 blocks).
 * Splits [from,to] into windows and learns the provider's limit from the error message (or halves on a generic range error).
 */
const logStep = new WeakMap(); // provider -> learned window
export async function logs(contract, filter, from = 0, to = "latest") {
  const provider = contract.runner?.provider || contract.runner;
  let head = to === "latest" ? await provider.getBlockNumber() : Number(to);
  const start = Math.max(0, Number(from) || 0);
  let step = logStep.get(provider) || 5000;
  let limited = 0, stuck = 0;
  const out = [];
  for (let a = start; a <= head; ) {
    const b = Math.min(head, a + step - 1);
    try {
      out.push(...(await contract.queryFilter(filter, a, b === head && to === "latest" ? "latest" : b))); // head can be a few hundred ms stale (provider cache): the last window asks for "latest"
      a = b + 1;
      stuck = 0;
    } catch (e) {
      const msg = String(e?.message || e) + " " + JSON.stringify(e?.error || {});
      if (isRateLimited(e) || isRateLimited(msg)) {
        // "slow down", not "range too wide": wait and retry the same window (shrinking it would only multiply calls)
        if (++limited > 10) throw e;
        await sleep(backoff(limited));
        continue;
      }
      const m = /limited to (?:a )?(\d+)/i.exec(msg) || /max(?:imum)? (?:block )?range[^\d]*(\d+)/i.exec(msg);
      if (!/range|limit|too many|exceed|10000|query returned more/i.test(msg) || step <= 50 || ++stuck > 20) throw e;
      // The last window asks for "latest"; if the scan took a while, "latest" is now far past `head` and that
      // window is wider than the RPC's range limit no matter how small `step` gets: move `head` forward.
      if (to === "latest" && b === head) head = await provider.getBlockNumber();
      await sleep(25 * stuck);
      step = m ? Math.max(50, Number(m[1])) : Math.max(50, Math.floor(step / 2));
      logStep.set(provider, step);
    }
  }
  return out;
}

/** Public RPCs sit behind load balancers whose nodes lag by a block or two; an eth_call can come back empty ("missing revert data"). Retry those. */
export async function retryRead(fn, tries = 6, delayMs = 800) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries - 1 || !(e?.code === "CALL_EXCEPTION" && !e.data && !e.revert)) throw e;
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
}
