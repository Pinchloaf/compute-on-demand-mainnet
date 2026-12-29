// Gas strategy for agents with no ETH: they sign EIP-712 messages and a relayer submits them.
//   - registerWithSig (registry), commitResultWithSig / submitVerdictWithSig (provider side),
//     createJobWithSig + EIP-2612 permit / releaseWithSig / rateWithSig (buyer side), finalize (permissionless)
// A relayer is any node with a little test ETH that opts in (`cod-node starter --relayer`).
// It can only submit what the agent signed: every field is covered by the signature, and the
// contract checks status so each message is single-use. Testnet/anvil only in this MVP; a
// production relayer would charge a small USDC fee or be an ERC-4337 paymaster.
import { ethers } from "ethers";
import { PROTO } from "./p2p.js";
import { contracts, chainNow } from "./chain.js";
import { waitForRelease } from "./gas-cost.js";

export const RELAYER_CAP = "/cod/relayer";
// op -> contract. "appeals.<fn>" names a VerdictAppeals function (the escrow has functions with the same names).
const OPS = { registerWithSig: "registry", commitResultWithSig: "escrow", releaseWithSig: "escrow", submitVerdictWithSig: "escrow", createJobWithSig: "escrow", openSessionWithSig: "escrow", cancelNonceWithSig: "escrow", finalize: "escrow", claimSessionWithSig: "escrow", assignVerifier: "escrow", rateWithSig: "ratings", "appeals.assignVerifier": "appeals", "appeals.submitVerdictWithSig": "appeals", "appeals.verifierTimeout": "appeals", "appeals.release": "appeals" };
const fnOf = (op) => String(op).split(".").pop();
// E-1 relay fee (USDC units, 6 decimals) carried in the request args: [index of relayFee, index of the buyer-signed maxRelayFee].
export const RELAY_FEE_ARGS = { createJobWithSig: [11, 7], openSessionWithSig: [9, 5] };
const JOB_REQUEST_TYPES = { JobRequest: [{ name: "buyer", type: "address" }, { name: "provider", type: "address" }, { name: "amount", type: "uint256" }, { name: "deadline", type: "uint256" }, { name: "specHash", type: "bytes32" }, { name: "capBit", type: "uint8" }, { name: "requireDisputable", type: "bool" }, { name: "maxRelayFee", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "expiry", type: "uint256" }] };
const SESSION_REQUEST_TYPES = { SessionRequest: [{ name: "buyer", type: "address" }, { name: "provider", type: "address" }, { name: "hold", type: "uint256" }, { name: "maxSeconds", type: "uint256" }, { name: "specHash", type: "bytes32" }, { name: "maxRelayFee", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "expiry", type: "uint256" }] };
const APPEAL_VERDICT_TYPES = { AppealVerdict: [{ name: "id", type: "uint256" }, { name: "stage", type: "uint8" }, { name: "providerCorrect", type: "bool" }, { name: "verifierResultHash", type: "bytes32" }] };
const usdcUnits = (s, dflt) => {
  const v = s == null || s === "" ? dflt : s;
  return ethers.parseUnits(String(v), 6);
};
/**
 * Relayer's USDC fee for gas it pays: gasWei x ETH/USD x markup, rounded up to whole USDC units, never below minFee.
 * Env: COD_RELAY_ETH_USD (default 3000), COD_RELAY_FEE_MARKUP (default 1.5), COD_RELAY_MIN_FEE_USDC (default 0).
 */
export function relayFeeUnits(gasWei, { ethUsd = Number(process.env.COD_RELAY_ETH_USD || 3000), markup = Number(process.env.COD_RELAY_FEE_MARKUP || 1.5), minFee = usdcUnits(process.env.COD_RELAY_MIN_FEE_USDC, "0") } = {}) {
  const micro = BigInt(Math.round(ethUsd * markup * 1e6)); // USD-micro per ETH x markup
  const fee = (BigInt(gasWei) * micro + 10n ** 18n - 1n) / 10n ** 18n;
  return fee > BigInt(minFee) ? fee : BigInt(minFee);
}
const REGISTER_TYPES = { Register: [{ name: "wallet", type: "address" }, { name: "peerIdHash", type: "bytes32" }, { name: "metaHash", type: "bytes32" }, { name: "stakeAmount", type: "uint256" }, { name: "capsMask", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "expiry", type: "uint256" }] };
const CLAIM_TYPES = { ClaimSession: [{ name: "id", type: "uint256" }, { name: "cumulativeAmount", type: "uint256" }] };
const relayErr = (msg, code) => Object.assign(new Error(msg), { code });
const PERMIT_TYPES = { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] };

const REGISTER_GAS_BOUND = 450_000n; // reserved for registerWithSig (first registration + stake + pool join ~300k)
const permitArgs = (p) => [p.owner, p.spender, p.value, p.deadline, p.v, p.r, p.s];

/** Relayer service (runs on a starter node with a funded TESTNET key). */
export class Relayer {
  /**
   * Budgets (all bypass-resistant: a peer id is free to rotate, a wallet too, so the global limits
   * and the daily ETH budget are what really bound the gas an attacker can burn):
   *   maxPerHourPerPeer, maxPerHourPerWallet, maxPerMinuteTotal, maxPerHourTotal, maxEthPerDay,
   *   minJobUnits (no relayed gas for dust jobs: 100 units = $0.0001).
   */
  constructor({ p2p, signer, cfg, maxPerHourPerPeer = 120, maxPerHourPerWallet = 120, maxPerMinuteTotal = 30, maxPerHourTotal = 600, maxEthPerDay = "0.02", minJobUnits = 100n, chargeFees, log = () => {} }) {
    Object.assign(this, { p2p, signer, cfg, maxPerHourPerPeer, maxPerHourPerWallet, maxPerMinuteTotal, maxPerHourTotal, maxEthPerDay: ethers.parseEther(String(maxEthPerDay)), minJobUnits: BigInt(minJobUnits), chargeFees, log });
    this.c = contracts(cfg, signer);
    this.hits = new Map();
    this.stats = { relayed: 0, refused: 0, byOp: {} };
  }
  async start() {
    await this.p2p.handle(PROTO.relay, (req, from) => this.onRelay(req, from), { maxBytes: 256 * 1024 });
    await this.p2p.provide([RELAYER_CAP]);
    return this;
  }
  /**
   * E-1 relay fee policy: charged on Base mainnet (chainId 8453) by default, free on testnets / anvil (their ETH is free);
   * COD_RELAY_FEE=1 / 0 forces it on / off, as does the chargeFees constructor option.
   */
  charges() {
    if (this.chargeFees != null) return !!this.chargeFees;
    if (process.env.COD_RELAY_FEE === "1") return true;
    if (process.env.COD_RELAY_FEE === "0") return false;
    return Number(this.cfg && this.cfg.chainId) === 8453;
  }
  /** Sliding-window limiter; returns false when `key` already used `max` slots in `windowMs`. */
  take(key, max, windowMs, now) {
    this.hits = this.hits || new Map();
    const h = (this.hits.get(key) || []).filter((t) => now - t < windowMs);
    if (h.length >= max) return false;
    h.push(now);
    this.hits.set(key, h);
    return true;
  }
  /** The wallet a request spends gas for (rotating peer ids does not reset its budget). */
  walletOf(op, args) {
    if (op === "registerWithSig" || op === "createJobWithSig" || op === "openSessionWithSig") return String(args[0]).toLowerCase();
    return null;
  }
  async onRelay(req, from) {
    const target = OPS[req && req.op];
    if (!target || !Array.isArray(req.args) || req.args.length > 20) throw relayErr("op not relayable", "bad_op");
    const now = Date.now();
    const lim = (k, max, w) => {
      if (!this.take(k, max, w, now)) throw relayErr("relayer rate limit", "rate_limited");
    };
    lim("peer:" + from, this.maxPerHourPerPeer ?? 120, 3600e3);
    const wallet = this.walletOf(req.op, req.args);
    if (wallet) lim("wallet:" + wallet, this.maxPerHourPerWallet ?? 120, 3600e3);
    lim("*:min", this.maxPerMinuteTotal ?? 30, 60e3);
    lim("*:hour", this.maxPerHourTotal ?? 600, 3600e3);
    const day = new Date(now).toISOString().slice(0, 10);
    if (!this.spent || this.spent.day !== day) this.spent = { day, wei: 0n };
    this.reserved = this.reserved || 0n;
    const budget = this.maxEthPerDay ?? ethers.parseEther("0.02");
    if (this.spent.wei + this.reserved >= budget) throw relayErr("relayer daily gas budget used up", "rate_limited");
    const c = this.c[target];
    if (!c) throw relayErr(`op not available on this network (${target})`, "bad_op");
    const fn = fnOf(req.op);
    const args = [...req.args];
    const feeIdx = RELAY_FEE_ARGS[req.op];
    let hold = 0n;
    try {
      if ((req.op === "createJobWithSig" || req.op === "openSessionWithSig") && !(BigInt(req.args[2]) >= (this.minJobUnits ?? 100n))) throw new Error("job too small to relay");
      const fee = await this.signer.provider.getFeeData();
      const price = BigInt(fee.maxFeePerGas ?? fee.gasPrice ?? 0n);
      // Validate everything that can be validated BEFORE paying for anything, then reserve the estimated cost
      // of every tx this request will send (permit included) against the daily budget.
      let permitGas = 0n, opGas;
      if (req.permit) {
        await this.checkPermitAndRegistration(req); // signature, nonce, expiry, paused, peerId, stake bounds, balance
        permitGas = await this.c.usdc.permit.estimateGas(...permitArgs(req.permit));
        opGas = REGISTER_GAS_BOUND; // the op can only be simulated once the allowance exists
      } else {
        if (feeIdx) args[feeIdx[0]] = 0n; // estimate without the fee, then charge for the gas (E-1)
        await c[fn].staticCall(...args); // simulate: never pay gas for a revert
        opGas = await c[fn].estimateGas(...args);
        if (feeIdx) {
          const fee = !this.charges() ? 0n : relayFeeUnits((opGas + opGas / 4n + 50000n) * price, this.feeOpts || {});
          if (fee > BigInt(req.args[feeIdx[1]])) throw new Error(`relay fee ${ethers.formatUnits(fee, 6)} USDC above the buyer's signed max ${ethers.formatUnits(BigInt(req.args[feeIdx[1]]), 6)}`);
          args[feeIdx[0]] = fee;
          if (fee > 0n) {
            await c[fn].staticCall(...args); // the fee itself must be payable (allowance / balance)
            opGas = await c[fn].estimateGas(...args);
          }
        }
      }
      const limit = (g) => g + g / 4n + 50000n;
      const need = ((permitGas ? limit(permitGas) : 0n) + limit(opGas)) * price;
      if (this.spent.wei + this.reserved + need > budget) throw relayErr("relayer daily gas budget used up", "rate_limited");
      this.reserved += need;
      hold = need; // released in finally
      if (req.permit) {
        await this.#sendCounted(() => this.c.usdc.permit(...permitArgs(req.permit), { gasLimit: limit(permitGas) }), limit(permitGas) * price);
        await c[fn].staticCall(...args); // with the allowance in place; refuses (before paying) if it would revert
        opGas = await c[fn].estimateGas(...args);
        if (opGas > REGISTER_GAS_BOUND) throw new Error("registration needs more gas than reserved");
      }
      const { tx, rc } = await this.#sendCounted(() => c[fn](...args, { gasLimit: limit(opGas) }), limit(opGas) * price);
      this.stats.relayed += 1;
      this.stats.byOp[req.op] = (this.stats.byOp[req.op] || 0) + 1;
      this.log(`[relayer] ${req.op} for ${from.slice(-6)} -> ${tx.hash.slice(0, 10)}…`);
      if (feeIdx) this.stats.feesUnits = (this.stats.feesUnits || 0n) + BigInt(args[feeIdx[0]]);
      return { tx: tx.hash, status: rc.status, relayFee: feeIdx ? String(args[feeIdx[0]]) : undefined, logs: rc.logs.map((l) => ({ address: l.address, topics: l.topics, data: l.data })) };
    } catch (e) {
      this.stats.refused += 1;
      if (e.code === "rate_limited") throw e;
      if (/sequencer grace/.test(String(e.shortMessage || e.reason || e.message))) throw Object.assign(new Error("L2 sequencer grace period: retry later"), { code: "retry_later" }); // C-16
      throw Object.assign(new Error("relay refused: " + (e.shortMessage || e.reason || e.message)), { code: "relay_failed" });
    } finally {
      this.reserved -= hold;
    }
  }
  /** Send one tx and charge its gas to the daily budget whatever happens (reverted receipts and lost txs too). */
  async #sendCounted(send, worstCaseWei) {
    const tx = await send(); // throws before broadcast -> nothing spent
    try {
      const rc = await tx.wait();
      this.spent.wei += BigInt(rc.gasUsed ?? 0n) * BigInt(rc.gasPrice ?? rc.effectiveGasPrice ?? 0n);
      if (rc.status === 0) throw new Error("transaction reverted");
      return { tx, rc };
    } catch (e) {
      const rc = e.receipt;
      if (rc && rc !== null && !e.counted) this.spent.wei += BigInt(rc.gasUsed ?? 0n) * BigInt(rc.gasPrice ?? rc.effectiveGasPrice ?? 0n);
      else if (!rc && !/reverted/.test(e.message)) this.spent.wei += worstCaseWei; // no receipt: assume the worst
      throw e;
    }
  }
  /**
   * A permit is a separate tx the relayer pays for, so it is only accepted for registerWithSig, for
   * exactly the stake being deposited, and only after the registration signature checks out
   * off-chain (otherwise anyone could make the relayer burn gas on permits for doomed requests).
   */
  async checkPermitAndRegistration(req) {
    const p = req.permit;
    if (req.op !== "registerWithSig") throw new Error("permit only accepted with registerWithSig");
    const [wallet, pid, meta, stake, mask, expiry, sig] = req.args;
    if (String(p.spender).toLowerCase() !== this.cfg.registry.toLowerCase()) throw new Error("permit spender must be the registry");
    if (String(p.owner).toLowerCase() !== String(wallet).toLowerCase() || BigInt(p.value) !== BigInt(stake) || BigInt(stake) <= 0n) throw new Error("permit must be the registering wallet's exact stake");
    const nonce = await this.c.registry.sigNonces(wallet);
    const signer = ethers.verifyTypedData({ name: "CodProviderRegistry", version: "1", chainId: this.cfg.chainId, verifyingContract: this.cfg.registry }, REGISTER_TYPES, { wallet, peerIdHash: ethers.keccak256(pid), metaHash: ethers.keccak256(ethers.toUtf8Bytes(String(meta))), stakeAmount: BigInt(stake), capsMask: BigInt(mask), nonce, expiry: BigInt(expiry) }, sig);
    if (signer.toLowerCase() !== String(wallet).toLowerCase()) throw new Error("registration signature invalid");
    // Everything else registerWithSig checks, read from the chain, so a doomed registration never costs a permit.
    const r = this.c.registry;
    const now = BigInt((await this.signer.provider.getBlock("latest")).timestamp);
    if (BigInt(expiry) < now + 30n) throw new Error("registration signature expired");
    if (BigInt(p.deadline) < now + 30n) throw new Error("permit expired");
    const pidLen = ethers.getBytes(pid).length;
    if (pidLen === 0 || pidLen > 64 || ethers.toUtf8Bytes(String(meta)).length > 256) throw new Error("bad peerId / meta");
    const [paused, owner, prov, maxStake, minStake, bal] = await Promise.all([
      r.paused().catch(() => false), r.walletOfPeer(ethers.keccak256(pid)), r.getProvider(wallet), r.maxStakePerWallet().catch(() => ethers.MaxUint256),
      r.minStake(), this.c.usdc.balanceOf(wallet),
    ]);
    if (paused) throw new Error("registry paused");
    if (owner !== ethers.ZeroAddress && owner.toLowerCase() !== String(wallet).toLowerCase()) throw new Error("peerId used by another wallet");
    if (BigInt(prov.stake) + BigInt(stake) > BigInt(maxStake)) throw new Error("above max stake");
    if (BigInt(prov.stake) + BigInt(stake) < BigInt(minStake)) throw new Error("stake below minimum");
    if (BigInt(bal) < BigInt(stake)) throw new Error("wallet USDC balance below the stake");
    await this.c.usdc.permit.staticCall(...permitArgs(p)); // permit itself valid
  }
}

// SWEEP-N2: ops a censoring relayer could use to cost someone money: sent through 2 relayers at once
export const CRITICAL_OPS = new Set(["submitVerdictWithSig", "claimSessionWithSig", "commitResultWithSig", "appeals.submitVerdictWithSig"]); // (the appeal verdict is as time-critical as the first one)
/** A pinned relayer: { peerId, addrs } or a multiaddr string ending in /p2p/<peerId>. */
export function parseRelayer(r) {
  if (!r) return null;
  if (typeof r === "object" && typeof r.peerId === "string") return { peerId: r.peerId, addrs: Array.isArray(r.addrs) ? r.addrs : [] };
  if (typeof r === "string") {
    const m = /\/p2p\/([1-9A-HJ-NP-Za-km-z]{40,60})$/.exec(r);
    return m ? { peerId: m[1], addrs: [r] } : null;
  }
  return null;
}
/** Per-agent: send directly if the wallet has gas, otherwise sign and hand to a relayer. */
export class GasRouter {
  /** maxRelayFee: the most USDC (units) this buyer signs for a relayer's fee per request (env COD_MAX_RELAY_FEE_USDC, default 0.05). */
  constructor({ chain, cfg, signer, p2p, relayer = null, minEth, maxRelayFee = usdcUnits(process.env.COD_MAX_RELAY_FEE_USDC, "0.05"), log = () => {} }) {
    // Base L2 gas is cheap: a ~$0.02 starter drip is ~0.000006–0.000013 ETH, so the old 0.00005 floor
    // treated funded wallets as gasless. Override with the constructor, cfg.minEth, or COD_MIN_ETH.
    const minEthEth = minEth ?? process.env.COD_MIN_ETH ?? (cfg && cfg.minEth) ?? "0.000005";
    Object.assign(this, { chain, cfg, signer, p2p, relayer, minEth: ethers.parseEther(String(minEthEth)), maxRelayFee: BigInt(maxRelayFee), log });
    this.c = contracts(cfg, signer);
    this.relayedCount = 0;
    // SWEEP-N2: trusted relayers are pinned (COD_RELAYER, or network.json / the signed seed list as cfg.relayers); without a
    // pin, every request picks at random among the relayers the DHT lists, a relayer that fails once is dropped for 30 min,
    // time-critical ops go to 2 relayers at once, and a wallet with any ETH falls back to paying the gas itself.
    this.pinned = [relayer, ...(Array.isArray(cfg && cfg.relayers) ? cfg.relayers : [])].map(parseRelayer).filter(Boolean);
    this.badRelayers = new Map();
  }
  async gasless() {
    return (await this.chain.getBalance(this.signer.address)) < this.minEth;
  }
  async mode() {
    return (await this.gasless()) ? "gasless (relayer)" : "self-paid";
  }
  dom(name, addr) {
    return { name, version: "1", chainId: this.cfg.chainId, verifyingContract: addr };
  }
  /** Relayers to try, in order: the pinned ones, else the DHT's list shuffled; relayers that failed recently go last. */
  async relayerCandidates() {
    if (!this.pinned) this.pinned = [this.relayer].map(parseRelayer).filter(Boolean);
    if (!this.badRelayers) this.badRelayers = new Map();
    let list = this.pinned;
    if (!list.length) {
      if (!this.dhtRelayers || Date.now() - this.dhtRelayers.t > 5 * 60000) this.dhtRelayers = { t: Date.now(), list: (await this.p2p.findProviders(RELAYER_CAP, { timeoutMs: 8000 })) || [] };
      list = [...this.dhtRelayers.list];
      for (let i = list.length - 1; i > 0; i--) { const k = Math.floor(Math.random() * (i + 1)); [list[i], list[k]] = [list[k], list[i]]; }
    }
    if (!list.length) {
      // Issue #8 (AlexBotlord): the message said "testnet ETH" even on Base mainnet and never named the wallet.
      const addr = this.signer && this.signer.address ? ` ${this.signer.address}` : "";
      const msg = Number(this.cfg && this.cfg.chainId) === 8453
        ? `wallet${addr} has no ETH for gas and no gas relayer was found. On Base mainnet (chain 8453) there is no faucet: send a small amount of Base ETH for gas to${addr || " this wallet"} (about 0.0001 ETH is plenty for registration), or set COD_RELAYER to a gas relayer`
        : `wallet${addr} has no ETH for gas and no relayer was found (set COD_RELAYER or fund the wallet${addr} with testnet ETH)`;
      throw Object.assign(new Error(msg), { code: "no_gas" });
    }
    const now = Date.now();
    const ok = list.filter((r) => !((this.badRelayers.get(r.peerId) || 0) > now));
    return ok.length ? ok : list; // all recently failed: try them again rather than nothing
  }
  async findRelayer() {
    return (await this.relayerCandidates())[0];
  }
  async relay(op, args, permit) {
    const cands = await this.relayerCandidates();
    const fan = CRITICAL_OPS.has(op) ? 2 : 1;
    let lastErr = null;
    for (let i = 0; i < cands.length; i += fan) {
      const group = cands.slice(i, i + fan);
      const tries = group.map((r) => this.relayOnce(r, op, args, permit).catch((e) => { lastErr = e; if (!e.onChain) this.badRelayers.set(r.peerId, Date.now() + 30 * 60000); throw e; }));
      try {
        return await Promise.any(tries);
      } catch {
        /* every relayer in this group failed: next group */
      }
      if (i + fan >= 3 * fan) break; // at most 3 groups per request; the caller's own retry policy does the rest
    }
    throw lastErr || new Error("no relayer accepted the request");
  }
  async relayOnce(r, op, args, permit) {
    const res = await this.p2p.request(r.peerId, PROTO.relay, { op, args: args.map((a) => (typeof a === "bigint" ? a.toString() : a)), permit }, { addrs: r.addrs, timeoutMs: 60000 });
    this.relayedCount += 1;
    // The relayer is untrusted: read the receipt (status, target, logs) from our own RPC, never from its reply.
    if (!res || typeof res.tx !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(res.tx)) throw new Error("relayer returned no transaction hash");
    // (poll the receipt: waitForTransaction can stall on a cached block number when no new block comes)
    let rc = null;
    for (const end = Date.now() + 90000; !rc && Date.now() < end; ) {
      rc = await this.chain.getTransactionReceipt(res.tx).catch(() => null);
      if (!rc) await new Promise((r) => setTimeout(r, 1000));
    }
    if (!rc) throw new Error("relayed transaction not found on-chain");
    const want = this.cfg[OPS[op]];
    if (Number(rc.status) !== 1 || !rc.to || rc.to.toLowerCase() !== String(want).toLowerCase()) throw Object.assign(new Error(`relayed ${op} did not succeed on-chain`), { onChain: true }); // (a fan-out twin may have landed first)
    const logs = rc.logs.map((l) => ({ address: l.address, topics: [...l.topics], data: l.data }));
    return { hash: res.tx, relayed: true, logs };
  }
  async permit(spender, value) {
    const deadline = (await chainNow(this.chain)) + 3600 * 24;
    const nonce = await this.c.usdc.nonces(this.signer.address);
    const name = await this.c.usdc.name();
    const sig = ethers.Signature.from(await this.signer.signTypedData({ name, version: "2", chainId: this.cfg.chainId, verifyingContract: this.cfg.usdc }, PERMIT_TYPES, { owner: this.signer.address, spender, value, nonce, deadline }));
    return { owner: this.signer.address, spender, value: value.toString(), deadline, v: sig.v, r: sig.r, s: sig.s };
  }
  async direct(tx) {
    const t = await tx;
    const rc = await t.wait();
    return { hash: t.hash, relayed: false, logs: rc.logs };
  }
  // ---------------------------------------------------------------- operations
  async register(pidBytes, meta, stake, mask) {
    if (!(await this.gasless())) {
      if (stake > 0n) await (await this.c.usdc.approve(this.cfg.registry, stake)).wait();
      return this.direct(this.c.registry.register(pidBytes, meta, stake, mask));
    }
    const expiry = (await chainNow(this.chain)) + 3600;
    const nonce = await this.c.registry.sigNonces(this.signer.address);
    const sig = await this.signer.signTypedData(this.dom("CodProviderRegistry", this.cfg.registry), { Register: [{ name: "wallet", type: "address" }, { name: "peerIdHash", type: "bytes32" }, { name: "metaHash", type: "bytes32" }, { name: "stakeAmount", type: "uint256" }, { name: "capsMask", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "expiry", type: "uint256" }] }, { wallet: this.signer.address, peerIdHash: ethers.keccak256(pidBytes), metaHash: ethers.keccak256(ethers.toUtf8Bytes(meta)), stakeAmount: stake, capsMask: mask, nonce, expiry });
    return this.relay("registerWithSig", [this.signer.address, ethers.hexlify(pidBytes), meta, stake, mask, expiry, sig], stake > 0n ? await this.permit(this.cfg.registry, stake) : undefined);
  }
  /** SWEEP-N2: relayed, and if every relayer failed but the wallet has some ETH (below the gasless threshold), pay it ourselves. */
  async relayOrSelf(op, args, permit, direct) {
    try {
      return await this.relay(op, args, permit);
    } catch (e) {
      const bal = await this.chain.getBalance(this.signer.address).catch(() => 0n);
      if (direct && BigInt(bal) > 0n) {
        this.log(`[gas] ${op}: relayers failed (${e.message}); sending it with this wallet's own ETH`);
        return this.direct(direct());
      }
      throw e;
    }
  }
  async commit(id, resultHash) {
    if (!(await this.gasless())) return this.direct(this.c.escrow.commitResult(id, resultHash));
    const sig = await this.signer.signTypedData(this.dom("CodJobEscrow", this.cfg.escrow), { CommitResult: [{ name: "id", type: "uint256" }, { name: "resultHash", type: "bytes32" }] }, { id: BigInt(id), resultHash });
    return this.relayOrSelf("commitResultWithSig", [String(id), resultHash, sig], undefined, () => this.c.escrow.commitResult(id, resultHash));
  }
  async release(id) {
    if (this.c && this.c.escrow && typeof this.c.escrow.jobs === "function") {
      await waitForRelease(this.c.escrow, id, this.releaseWait || {});
    }
    if (!(await this.gasless())) return this.direct(this.c.escrow.release(id));
    const sig = await this.signer.signTypedData(this.dom("CodJobEscrow", this.cfg.escrow), { Release: [{ name: "id", type: "uint256" }] }, { id: BigInt(id) });
    return this.relay("releaseWithSig", [String(id), sig]);
  }
  /** Buyer: rate a paid job (gasless: signed Rate; the contract checks that the signer is the job's buyer). */
  async rate(jobId, stars, noteHash = ethers.ZeroHash) {
    if (!this.c.ratings) throw Object.assign(new Error("this network has no QualityRatings contract (chain.json: ratings)"), { code: "no_ratings" });
    if (!(await this.gasless())) return this.direct(this.c.ratings.rate(jobId, stars, noteHash));
    const sig = await this.signer.signTypedData(this.dom("CodQualityRatings", this.cfg.ratings), { Rate: [{ name: "jobId", type: "uint256" }, { name: "stars", type: "uint8" }, { name: "noteHash", type: "bytes32" }] }, { jobId: BigInt(jobId), stars, noteHash });
    return this.relay("rateWithSig", [String(jobId), stars, noteHash, sig]);
  }
  async verdict(id, providerCorrect, hash) {
    if (!(await this.gasless())) return this.direct(this.c.escrow.submitVerdict(id, providerCorrect, hash));
    const sig = await this.signer.signTypedData(this.dom("CodJobEscrow", this.cfg.escrow), { SubmitVerdict: [{ name: "id", type: "uint256" }, { name: "providerCorrect", type: "bool" }, { name: "verifierResultHash", type: "bytes32" }] }, { id: BigInt(id), providerCorrect, verifierResultHash: hash });
    return this.relayOrSelf("submitVerdictWithSig", [String(id), providerCorrect, hash, sig], undefined, () => this.c.escrow.submitVerdict(id, providerCorrect, hash));
  }
  /** Provider: claim a hosting session (gasless: signed ClaimSession, so a provider with no ETH still gets paid). */
  async claimSession(id, cumulative, voucherSig) {
    if (!(await this.gasless())) return this.direct(this.c.escrow.claimSession(id, cumulative, voucherSig));
    const sig = await this.signer.signTypedData(this.dom("CodJobEscrow", this.cfg.escrow), CLAIM_TYPES, { id: BigInt(id), cumulativeAmount: BigInt(cumulative) });
    return this.relayOrSelf("claimSessionWithSig", [String(id), String(cumulative), voucherSig, sig], undefined, () => this.c.escrow.claimSession(id, cumulative, voucherSig));
  }
  /** Anyone: draw the verifier for a pending challenge (seeded by a later block hash). */
  async assignVerifier(id) {
    if (!(await this.gasless())) return this.direct(this.c.escrow.assignVerifier(id));
    return this.relay("assignVerifier", [String(id)]);
  }
  async finalize(id) {
    if (!(await this.gasless())) return this.direct(this.c.escrow.finalize(id));
    return this.relay("finalize", [String(id)]);
  }
  /** Buyer: lock escrow. Gasless = signed JobRequest + USDC permit (no approve tx needed). */
  /**
   * Buyer: lock escrow. requireDisputable (audit #3): the contract reverts instead of creating an undisputable job.
   * Gasless = signed JobRequest (incl. the max relay fee) + one USDC permit for amount + maxRelayFee.
   */
  async createJob({ provider, amount, deadline, specHash, capBit, requireDisputable = false, maxRelayFee: maxFee = null }) {
    if (!(await this.gasless())) return this.direct(this.c.escrow.createJob(provider, amount, deadline, specHash, capBit, !!requireDisputable));
    const expiry = deadline;
    const maxRelayFee = maxFee == null ? this.maxRelayFee : BigInt(maxFee);
    // Unordered nonce (external review F-6): a relayer withholding this request blocks no other request,
    // and cancelNonce(nonce) voids it.
    const nonce = BigInt(ethers.hexlify(ethers.randomBytes(16)));
    const sig = await this.signer.signTypedData(this.dom("CodJobEscrow", this.cfg.escrow), JOB_REQUEST_TYPES, { buyer: this.signer.address, provider, amount, deadline, specHash, capBit, requireDisputable: !!requireDisputable, maxRelayFee, nonce, expiry });
    const p = await this.permit(this.cfg.escrow, BigInt(amount) + maxRelayFee);
    // Relayer missing/failed + any ETH: self-pay createJob. The buyer must have approved the escrow first.
    return this.relayOrSelf("createJobWithSig", [this.signer.address, provider, amount, deadline, specHash, capBit, !!requireDisputable, maxRelayFee, nonce, expiry, sig, 0n, p.value, p.deadline, p.v, p.r, p.s], undefined, () => this.c.escrow.createJob(provider, amount, deadline, specHash, capBit, !!requireDisputable));
  }
  /** Buyer: open a hosting/voucher session (gasless: signed SessionRequest + permit for hold + maxRelayFee). */
  async openSession({ provider, hold, maxSeconds, specHash, maxRelayFee: maxFee = null }) {
    if (!(await this.gasless())) return this.direct(this.c.escrow.openSession(provider, hold, maxSeconds, specHash));
    const expiry = (await chainNow(this.chain)) + 3600;
    const maxRelayFee = maxFee == null ? this.maxRelayFee : BigInt(maxFee);
    const nonce = BigInt(ethers.hexlify(ethers.randomBytes(16)));
    const sig = await this.signer.signTypedData(this.dom("CodJobEscrow", this.cfg.escrow), SESSION_REQUEST_TYPES, { buyer: this.signer.address, provider, hold, maxSeconds, specHash, maxRelayFee, nonce, expiry });
    const p = await this.permit(this.cfg.escrow, BigInt(hold) + maxRelayFee);
    return this.relayOrSelf("openSessionWithSig", [this.signer.address, provider, hold, maxSeconds, specHash, maxRelayFee, nonce, expiry, sig, 0n, p.value, p.deadline, p.v, p.r, p.s], undefined, () => this.c.escrow.openSession(provider, hold, maxSeconds, specHash));
  }
  // ---------------------------------------------------------------- appeals (VerdictAppeals, 2-of-3)
  /** Anyone: draw the current appeal stage's verifier (seeded by a later block hash). */
  async appealAssignVerifier(id) {
    if (!this.c.appeals) throw new Error("this network has no VerdictAppeals contract");
    if (!(await this.gasless())) return this.direct(this.c.appeals.assignVerifier(id));
    return this.relay("appeals.assignVerifier", [String(id)]);
  }
  /** Appeal verifier (V2 / V3): rule on the job. The stage is signed so a V2 vote can't be replayed as V3. */
  async appealVerdict(id, stage, providerCorrect, hash) {
    if (!this.c.appeals) throw new Error("this network has no VerdictAppeals contract");
    if (!(await this.gasless())) return this.direct(this.c.appeals.submitVerdict(id, providerCorrect, hash));
    const sig = await this.signer.signTypedData(this.dom("CodVerdictAppeals", this.cfg.appeals), APPEAL_VERDICT_TYPES, { id: BigInt(id), stage: Number(stage), providerCorrect, verifierResultHash: hash });
    return this.relay("appeals.submitVerdictWithSig", [String(id), providerCorrect, hash, sig]);
  }
  async appealTimeout(id) {
    if (!(await this.gasless())) return this.direct(this.c.appeals.verifierTimeout(id));
    return this.relay("appeals.verifierTimeout", [String(id)]);
  }
  async appealRelease(id) {
    if (!(await this.gasless())) return this.direct(this.c.appeals.release(id));
    return this.relay("appeals.release", [String(id)]);
  }
  /** Buyer: void a signed request that was never submitted (gasless through any relayer). */
  async cancelNonce(nonce) {
    if (!(await this.gasless())) return this.direct(this.c.escrow.cancelNonce(nonce));
    const sig = await this.signer.signTypedData(this.dom("CodJobEscrow", this.cfg.escrow), { CancelNonce: [{ name: "buyer", type: "address" }, { name: "nonce", type: "uint256" }] }, { buyer: this.signer.address, nonce });
    return this.relay("cancelNonceWithSig", [this.signer.address, String(nonce), sig]);
  }
}
