// Lane G chain access: one object over the governance contracts named in chain.json "governance".
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import { ABI, IFACE, decodeBatch, STATE, CLASS } from "./decode.js";
import { commitHash, newSalt } from "./reviewer.js";

const ERC20 = ["function approve(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)", "function balanceOf(address) view returns (uint256)"];

/** Governor.execute wraps the timelock call in try/catch: an under-estimated gas limit lets the INNER call run out of gas, the
 *  proposal goes to Failed and a second failure is final (found live on Base Sepolia). Always send execute with an explicit,
 *  generous limit: max(floor, 2 x estimate + 500k). */
export const EXECUTE_GAS_FLOOR = 4_000_000n;
export function executeGasLimit(est) {
  const e = est == null ? 0n : BigInt(est);
  const g = e * 2n + 500_000n;
  return g > EXECUTE_GAS_FLOOR ? g : EXECUTE_GAS_FLOOR;
}

/** I5-1: events that change what the policy reads (parameters, governance times, releases). */
export const CHANGE_TOPICS = [IFACE.ParamRegistry.getEvent("ParamSet").topicHash, IFACE.Governor.getEvent("TimeSet").topicHash, IFACE.ReleaseRegistry.getEvent("Endorsed").topicHash, IFACE.ReleaseRegistry.getEvent("Revoked").topicHash];

export class GovClient {
  /** cfg: chain.json (cfg.governance = { governor, timelock, params, releases, book, snapshot, fromBlock }, cfg.usdc); runner: signer or provider */
  constructor(cfg, runner, { home = null, crossRunner = null } = {}) {
    const g = cfg && cfg.governance;
    if (!g || !g.governor) throw Object.assign(new Error("this network's chain.json has no governance contracts"), { code: "no_governance" });
    this.cfg = cfg;
    this.g = g;
    this.home = home;
    this.runner = runner;
    this.governor = new ethers.Contract(g.governor, ABI.Governor, runner);
    this.params = new ethers.Contract(g.params, ABI.ParamRegistry, runner);
    this.releases = new ethers.Contract(g.releases, ABI.ReleaseRegistry, runner);
    this.book = new ethers.Contract(g.book, ABI.ReviewerBook, runner);
    this.usdc = new ethers.Contract(cfg.usdc, ERC20, runner);
    // RT3-03: a second, independent RPC re-reads the batch hash before any vote (chain.json crossCheckRpc)
    let cr = crossRunner;
    if (!cr && cfg.crossCheckRpc) { try { cr = new ethers.JsonRpcProvider(cfg.crossCheckRpc, cfg.chainId ? Number(cfg.chainId) : undefined, cfg.chainId ? { staticNetwork: true } : undefined); } catch {} }
    this.governor2 = cr ? new ethers.Contract(g.governor, ABI.Governor, cr) : null;
    this.params2 = cr ? new ethers.Contract(g.params, ABI.ParamRegistry, cr) : null; // A2-10: current values on both RPCs
  }
  /** RT3-03: the payload the node judges must be the payload it votes for. keccak(abi.encode(targets, datas)) must equal
   *  the proposal's on-chain batch on this RPC AND on the independent cross-check RPC. Returns { ok, crossChecked, why }. */
  async checkBatch(id, targets, datas, onchain = null) {
    const h = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address[]", "bytes[]"], [targets, datas]));
    const a = onchain || (await this.governor.proposal(id)).batch;
    if (String(a).toLowerCase() !== h.toLowerCase()) return { ok: false, crossChecked: false, why: "the decoded payload does not match the proposal's on-chain batch hash" };
    if (!this.governor2) return { ok: true, crossChecked: false, why: "no second RPC configured (crossCheckRpc): the batch was checked on one RPC only" };
    let b;
    try { b = (await this.governor2.proposal(id)).batch; } catch (e) { return { ok: true, crossChecked: false, why: "the cross-check RPC did not answer: " + e.message }; }
    if (String(b).toLowerCase() !== h.toLowerCase()) return { ok: false, crossChecked: true, why: "the cross-check RPC reports a different batch hash" };
    // A2-10: the class (and thresholds the policy keys on) must agree as well
    try {
      const [c1, c2] = await Promise.all([this.governor.proposal(id), this.governor2.proposal(id)]);
      if (Number(c1.cls) !== Number(c2.cls)) return { ok: false, crossChecked: true, why: "the two RPCs report a different proposal class" };
    } catch (e) { return { ok: true, crossChecked: false, why: "the cross-check RPC did not answer: " + e.message }; }
    return { ok: true, crossChecked: true, why: "" };
  }
  _now() { return this.nowMs ? this.nowMs() : Date.now(); }
  get addrs() { return { params: this.g.params, releases: this.g.releases, governor: this.g.governor }; }
  /** A2-10: every current value the policy uses (get, rule, times) is read on BOTH RPCs at the same block. After decoding,
   *  reader.stateCheck() = { crossChecked, mismatches[] }; the policy never auto-votes unless crossChecked and no mismatch. */
  reader() {
    const one = { rule: (p) => this.params.rule(p), get: (s, p) => this.params.get(s, p), time: (i) => this.governor.times(i) };
    if (!this.governor2) return { ...one, stateCheck: () => ({ crossChecked: false, mismatches: [], why: "no second RPC configured (crossCheckRpc)" }) };
    const mismatches = [];
    let failed = null;
    let tag = null, blockWhy = null;
    // A3-04: the block is chosen from BOTH heads (A4-05: min minus a confirmation margin, with a lag limit), never from one RPC alone. Heads that
    // are far apart, a block hash the two disagree on, or an old block timestamp: not cross-checked (ask / abstain).
    const sc = (this.cfg && this.cfg.governance && this.cfg.governance.stateCheck) || {};
    const MARGIN = sc.margin ?? 2, MAX_LAG = sc.maxLag ?? 8, MAX_AGE = sc.maxAgeSec ?? 900;
    const block = async () => {
      if (tag == null) {
        const p1 = this.governor.runner.provider || this.governor.runner, p2 = this.governor2.runner.provider || this.governor2.runner;
        const [h1, h2] = await Promise.all([p1.getBlockNumber(), p2.getBlockNumber()]).then((x) => x.map(Number));
        // A4-05: min(heads) - margin, so lags up to MAX_LAG really cross-check (max - margin made any lag above the margin
        // fail). A lying low head cannot pick an old block: heads more than MAX_LAG apart are refused, the block's hash
        // must match on both RPCs and its timestamp must be recent, so the read is at most MAX_LAG + margin blocks stale.
        // Heads too far apart are never cross-checked; the values shown to the owner are then read at max - margin (the
        // further head), so a lying low head cannot make a halving look like a raise on the approval page.
        const lagOk = Math.abs(h1 - h2) <= MAX_LAG;
        tag = Math.max(0, (lagOk ? Math.min(h1, h2) : Math.max(h1, h2)) - MARGIN);
        if (!lagOk) blockWhy = "the two RPC heads are " + Math.abs(h1 - h2) + " blocks apart (max " + MAX_LAG + ")";
        else {
          try {
            const [b1, b2] = await Promise.all([p1.getBlock(tag), p2.getBlock(tag)]);
            if (!b1 || !b2 || !b1.hash || String(b1.hash).toLowerCase() !== String(b2.hash).toLowerCase()) mismatches.push("block hash at " + tag);
            else if (Number(b1.timestamp) < Math.floor(this._now() / 1000) - MAX_AGE) blockWhy = "block " + tag + " is older than " + MAX_AGE + " s";
            else {
              // I5-1: a parameter, timing or release event between the read block and the further head (on the cross RPC)
              // means the values may already have changed: re-read at that head (both RPCs must serve it, same hash)
              // I6-1: clamp each provider's getLogs toBlock to its own head (h2 for p2, h1 for p1 when h1 > h2) so normal
              // lag <= MAX_LAG does not query past a strict RPC's head and trigger false abstains.
              const top = Math.max(h1, h2);
              if (top > tag) {
                const q = (to) => ({ address: [this.g.params, this.g.governor, this.g.releases], fromBlock: tag + 1, toBlock: to, topics: [CHANGE_TOPICS] });
                const scans = [];
                if (h2 > tag) scans.push(p2.getLogs(q(h2)));
                if (h1 > h2 && h1 > tag) scans.push(p1.getLogs(q(h1)));
                const logs = (await Promise.all(scans)).flat().filter(Boolean);
                if (logs.length) {
                  tag = top;
                  const [c1, c2] = await Promise.all([p1.getBlock(tag), p2.getBlock(tag)]);
                  if (!c1 || !c2 || !c1.hash || String(c1.hash).toLowerCase() !== String(c2.hash).toLowerCase()) blockWhy = "a governance change landed after the read block and block " + tag + " is not served identically by both RPCs";
                }
              }
            }
          } catch (e) { blockWhy = "could not read or scan block " + tag + " on both RPCs: " + e.message; }
        }
      }
      return tag;
    };
    const norm = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));
    const both = async (what, f1, f2) => {
      const blockTag = await block();
      const a = await f1({ blockTag });
      let b2;
      try { b2 = await f2({ blockTag }); } catch (e) { failed = failed || what + ": " + e.message; return a; }
      const A = a && typeof a.toArray === "function" ? a.toArray() : a, B = b2 && typeof b2.toArray === "function" ? b2.toArray() : b2;
      if (norm(A) !== norm(B)) mismatches.push(what);
      return a;
    };
    return {
      rule: (p) => both("rule(" + p + ")", (o) => this.params.rule(p, o), (o) => this.params2.rule(p, o)),
      get: (s, p) => both("get(" + s + "," + p + ")", (o) => this.params.get(s, p, o), (o) => this.params2.get(s, p, o)),
      time: (i) => both("times(" + i + ")", (o) => this.governor.times(i, o), (o) => this.governor2.times(i, o)),
      stateCheck: () => ({ crossChecked: !failed && !blockWhy, mismatches: [...mismatches], why: mismatches.length ? "the two RPCs disagree on " + mismatches.join(", ") : failed ? "the cross-check RPC did not answer: " + failed : blockWhy || "", block: tag }),
    };
  }
  /** decodeBatch with the two-RPC state check attached (decoded.stateCheck). */
  async decode(targets, datas) {
    const r = this.reader();
    const decoded = await decodeBatch(targets, datas, this.addrs, r);
    decoded.stateCheck = r.stateCheck();
    return decoded;
  }
  /** Proposed events (id, proposer, cls, targets, datas, descHash, windows). */
  async proposals({ fromBlock = this.g.fromBlock || 0, toBlock = "latest", step = 190 } = {}) {
    const prov = this.governor.runner.provider || this.governor.runner;
    const head = toBlock === "latest" ? await prov.getBlockNumber() : toBlock;
    const out = [];
    for (let b = Number(fromBlock); b <= head; b += step + 1) {
      const logs = await this.governor.queryFilter(this.governor.filters.Proposed(), b, Math.min(head, b + step));
      for (const l of logs) out.push({ id: l.args.id, proposer: l.args.proposer, cls: Number(l.args.cls), tier: Number(l.args.tier), targets: [...l.args.targets], datas: [...l.args.datas], descHash: l.args.descHash, block: l.blockNumber, tx: l.transactionHash });
    }
    return out;
  }
  async summary(p) {
    const [st, pr, t, ok, ch, win] = await Promise.all([this.governor.state(p.id), this.governor.proposal(p.id), this.book.tally(p.id), this.book.reviewOk(p.id), this.book.challenged(p.id), this.governor.reviewWindow(p.id)]);
    const decoded = await this.decode(p.targets, p.datas);
    const batchCheck = await this.checkBatch(p.id, p.targets, p.datas, pr.batch);
    return {
      batchCheck,
      id: p.id, state: STATE[Number(st)], cls: Number(pr.cls), class: CLASS[Number(pr.cls)], tier: Number(pr.tier), proposer: pr.proposer,
      votes: { for: pr.forV.toString(), against: pr.againstV.toString(), abstain: pr.abstainV.toString(), voters: Number(pr.voters) },
      reviewers: { pass: Number(t[0]), fail: Number(t[1]), evidenceFails: Number(t[2]), families: Number(t[3]) }, reviewOk: ok, challenged: ch,
      windows: { reviewEnd: Number(win[0]), voteEnd: Number(pr.voteEnd), eta: Number(pr.eta), lifeEnd: Number(win[2]) }, decoded, descHash: p.descHash,
    };
  }
  async costOf(targets, datas) {
    let cls = 0;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i].toLowerCase();
      let c = 1;
      if (t === this.g.params.toLowerCase()) c = Number((await this.params.classOf(datas[i]))[0]);
      else if (t === this.g.releases.toLowerCase()) c = 2;
      else if (t === this.g.governor.toLowerCase()) {
        const [ti, v] = ethers.AbiCoder.defaultAbiCoder().decode(["uint256", "uint256"], ethers.dataSlice(datas[i], 4));
        c = v >= (await this.governor.times(ti)) ? 1 : 3;
      }
      if (c > cls) cls = c;
    }
    const [bS, bR, bG, fS, fR] = await Promise.all([this.governor.bondS(), this.governor.bondR(), this.governor.bondG(), this.governor.feeS(), this.governor.feeR()]);
    const bond = cls === 1 ? bS : cls === 2 ? bR : bG;
    const fee = cls === 1 ? fS : fR;
    return { cls, bond, fee, total: bond + fee };
  }
  /** Exact-amount approve, then propose (RT-08b: never an unlimited allowance). */
  async propose(targets, datas, descHash = ethers.ZeroHash) {
    const c = await this.costOf(targets, datas);
    await (await this.usdc.approve(this.g.governor, c.total)).wait();
    const tx = await this.governor.propose(targets, datas, descHash);
    const rc = await tx.wait();
    const ev = rc.logs.map((l) => { try { return this.governor.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "Proposed");
    return { id: ev && ev.args.id, tx: tx.hash, cost: { bond: c.bond.toString(), fee: c.fee.toString() } };
  }
  /** Queue a Succeeded proposal (permissionless). */
  async queue(id) {
    const tx = await this.governor.queue(id);
    await tx.wait();
    return { tx: tx.hash };
  }
  /** Execute a Queued proposal whose timelock has passed (permissionless). Passes an explicit gas limit (see executeGasLimit)
   *  and checks the proposal really reached Executed: a Failed state is returned as failed (it can be re-queued once). */
  async execute(id, targets = null, datas = null) {
    if (!targets || !datas) {
      const p = (await this.proposals()).find((x) => String(x.id).toLowerCase() === String(id).toLowerCase());
      if (!p) throw new Error("no such proposal in the Proposed events");
      targets = p.targets;
      datas = p.datas;
    }
    let est = null;
    try { est = await this.governor.execute.estimateGas(id, targets, datas); } catch {}
    const gasLimit = executeGasLimit(est);
    const tx = await this.governor.execute(id, targets, datas, { gasLimit });
    await tx.wait();
    const state = STATE[Number(await this.governor.state(id))];
    return { tx: tx.hash, state, executed: state === "Executed", gasLimit: gasLimit.toString(), ...(state === "Failed" ? { note: "the batch reverted inside the timelock; the proposal can be queued and executed once more" } : {}) };
  }
  async vote(id, support) {
    const tx = await this.governor.castVote(id, support);
    await tx.wait();
    return { tx: tx.hash };
  }
  async flag(target, evidenceHash) {
    const p = await this.governor.proposal(target);
    await (await this.usdc.approve(this.g.governor, p.bond)).wait();
    const tx = await this.governor.proposeFlag(target, evidenceHash);
    const rc = await tx.wait();
    const ev = rc.logs.map((l) => { try { return this.governor.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "Proposed");
    return { id: ev && ev.args.id, tx: tx.hash };
  }
  // ---- G-10 bounty hunter: exact-amount bond approval, then hunt(); payout through claimHunt after confirmation / vote end
  async huntBond() { return this.book.huntBond(); }
  /** RT1-05: commit-reveal. huntCommit(keccak(id, hunter, proof, salt)) in one block, hunt(id, proof, salt, ref) in a
   *  later one, so a watcher of the mempool cannot copy the proof hash; the proof is bound to this hunter. */
  async hunt(id, proofHash, ref = "", { salt = newSalt() } = {}) {
    const me = await this.runner.getAddress();
    const bond = await this.book.huntBond();
    const c = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["bytes32", "address", "bytes32", "bytes32"], [id, me, proofHash, salt]));
    const ctx = await this.book.huntCommit(id, c);
    const crc = await ctx.wait();
    const prov = this.runner.provider || this.runner;
    for (let i = 0; i < 120 && (await prov.getBlockNumber()) <= crc.blockNumber; i++) await new Promise((r) => setTimeout(r, 500));
    await (await this.usdc.approve(this.g.book, bond)).wait();
    const tx = await this.book.hunt(id, proofHash, salt, ethers.toUtf8Bytes(String(ref).slice(0, 200)));
    await tx.wait();
    return { tx: tx.hash, commitTx: ctx.hash, bond: bond.toString() };
  }
  async claimHunt(id, proofHash) {
    const tx = await this.book.claimHunt(id, proofHash);
    await tx.wait();
    return { tx: tx.hash };
  }
  async huntStatus(id, proofHash) {
    const [h, confirms, confirmed] = await Promise.all([this.book.hunts(id, proofHash), this.book.huntConfirms(id, proofHash), this.book.huntConfirmed(id)]);
    return { hunter: h[0], bond: h[1].toString(), paid: h[2], confirms: Number(confirms), proposalHasConfirmedHunt: confirmed };
  }
  // ---- reviewer commit / reveal (salt kept locally, 0600)
  #commitsFile() { return this.home ? path.join(this.home, "gov-commits.json") : null; }
  #load() { try { return JSON.parse(fs.readFileSync(this.#commitsFile(), "utf8")); } catch { return {}; } }
  #save(o) { const f = this.#commitsFile(); if (!f) return; fs.writeFileSync(f + ".tmp", JSON.stringify(o), { mode: 0o600 }); fs.renameSync(f + ".tmp", f); }
  async commitReview(id, result) {
    const me = await this.runner.getAddress();
    const salt = newSalt();
    const h = commitHash(id, me, result, salt);
    const rec = { bits: result.bits, family: result.family, buildHash: result.buildHash, evidenceHash: result.evidenceHash, salt, ...(result.buildMs ? { buildMs: result.buildMs } : {}) };
    // I8-1: persist the salt BEFORE broadcasting, so a crash between broadcast and confirmation cannot lose it (and with
    // it the reveal, costing the no-reveal penalty). If the send fails before a tx exists, the previous record is restored.
    const all = this.#load(), prev = all[id];
    all[id] = { ...rec, pending: true };
    this.#save(all);
    this._mem = { ...(this._mem || {}), [id]: all[id] };
    let tx;
    try { tx = await this.book.commit(id, h); } catch (e) {
      const back = this.#load();
      if (prev) back[id] = prev; else delete back[id];
      this.#save(back);
      this._mem = { ...(this._mem || {}) };
      if (prev) this._mem[id] = prev; else delete this._mem[id];
      throw e;
    }
    await tx.wait();
    const done = this.#load();
    done[id] = rec;
    this.#save(done);
    this._mem = { ...(this._mem || {}), [id]: rec };
    return { tx: tx.hash, commit: h };
  }
  async revealReview(id) {
    const c = this.#load()[id] || (this._mem || {})[id];
    if (!c) throw new Error("no stored commitment for " + id);
    const tx = await this.book.reveal(id, c.bits, c.family, c.buildHash, c.evidenceHash, c.salt);
    await tx.wait();
    return { tx: tx.hash };
  }
  /** The locally stored review (bits, buildMs ...) for a proposal, or null. Never includes the salt. */
  storedReview(id) {
    const c = this.#load()[id] || (this._mem || {})[id];
    if (!c) return null;
    const { salt, ...rest } = c;
    return rest;
  }
  /** A3-07b: turn this reviewer's revealed pass into a fail that confirms a registered proof (after re-running it). */
  /** A3-07b + I6-3: turn this reviewer's revealed pass into a confirming fail and update local storedReview for idempotency. */
  async revokePass(id, proofHash) {
    const tx = await this.book.revokePass(id, proofHash);
    await tx.wait();
    const all = this.#load();
    const cur = all[id] || (this._mem || {})[id];
    if (cur) {
      const updated = { ...cur, bits: 0, evidenceHash: proofHash, revoked: true };
      all[id] = updated;
      this.#save(all);
      this._mem = { ...(this._mem || {}), [id]: updated };
    }
    return { tx: tx.hash };
  }
  /** A5-01 / reviewProofs inputs, all read from chain: the committed reviewer set (Committed events), the registered hunts
   *  (Hunted events: proofHash -> hunter), each hunter's aged stake (StakeSnapshot.minStakeOver over STAKE_AGE, capped by
   *  proofSchedule), on-chain confirmations, and the seed: the hash of the first block at or after reviewEnd (hunts close at
   *  reviewEnd, so no hunter can know it when it registers). Only available once the review phase is over. */
  async proofContext(id, { fromBlock = this.g.fromBlock || 0 } = {}) {
    const prov = this.runner.provider || this.runner;
    const [win, head] = await Promise.all([this.governor.reviewWindow(id), prov.getBlockNumber()]);
    const reviewEnd = Number(win[0]);
    const headBlock = await prov.getBlock(head);
    if (Number(headBlock.timestamp) < reviewEnd) throw Object.assign(new Error("the review phase is still open: hunts are not final yet"), { code: "review_open" });
    let lo = Number(fromBlock), hi = head; // first block with timestamp >= reviewEnd
    while (lo < hi) { const mid = (lo + hi) >> 1; const b = await prov.getBlock(mid); if (Number(b.timestamp) >= reviewEnd) hi = mid; else lo = mid + 1; }
    const seed = (await prov.getBlock(lo)).hash;
    const [commits, hunts] = await Promise.all([this.book.queryFilter(this.book.filters.Committed(id), fromBlock, head), this.book.queryFilter(this.book.filters.Hunted(id), fromBlock, head)]);
    const reviewers = [...new Set(commits.map((l) => String(l.args.r).toLowerCase()))];
    const onchain = new Map(hunts.map((l) => [String(l.args.proofHash).toLowerCase(), String(l.args.hunter).toLowerCase()]));
    const snap = this.g.snapshot ? new ethers.Contract(this.g.snapshot, ABI.StakeSnapshot, this.runner) : null;
    const age = Number(await this.governor.times(1)); // STAKE_AGE
    const now = Number(headBlock.timestamp);
    const weights = new Map(), confirms = new Map();
    for (const [h, who] of onchain) {
      let wgt = 0n;
      if (snap) { try { wgt = BigInt(await snap.minStakeOver(who, Math.max(0, now - age), now)); } catch {} }
      weights.set(h, wgt);
      confirms.set(h, Number(await this.book.huntConfirms(id, h)));
    }
    const me = String(await this.runner.getAddress()).toLowerCase();
    return { proposalId: id, reviewer: me, reviewers, onchain, seed, weightOf: (p) => weights.get(String(p.proofHash).toLowerCase()) || 0n, confirmsOf: (p) => confirms.get(String(p.proofHash).toLowerCase()) || 0 };
  }
}
