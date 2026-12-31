// Shared runtime for the CLI and the MCP server: config files, chain, wallet, p2p node.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ethers } from "ethers";
import { createCodNode, safeLogText } from "./p2p.js";
import { assertSafeChain, FailoverJsonRpcProvider, rpcUrlsOf, chainNow, JOB_STATUS, contracts } from "./chain.js";
import { readOnchainSeeds } from "./seeds.js";
import { ResultStore } from "./job-results.js";
import { AgentWallet } from "./wallet.js";
import { Buyer } from "./buyer.js";
import { ProviderNode } from "./provider.js";
import { C } from "./shared.js";
import { restrictToOwner } from "./acl.js";

export function home(env = process.env) {
  return env.COD_NODE_HOME || path.join(os.homedir(), ".cod-node");
}
export function readJson(f, d = null) {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return d;
  }
}
// node.json: { bootstrap: [multiaddr], relays: [multiaddr], listen: [multiaddr], relay: bool, mdns: bool, lan: bool }
export function nodeConfig(env = process.env) {
  const c = readJson(path.join(home(env), "node.json"), {}) || {};
  const list = (v) => (v ? String(v).split(",").map((s) => s.trim()).filter(Boolean) : undefined);
  // Default bootstrap/relay list for a network: "bootstrap": [multiaddr, ...] in its chain.json (so the public
  // relay of networks/base-sepolia is picked up by every node using that file); node.json / COD_BOOTSTRAP override it.
  const chainJ = readJson(env.COD_CHAIN_FILE || path.join(home(env), "chain.json"), null);
  const netBootstrap = chainJ?.bootstrap;
  const arr = (v) => (Array.isArray(v) ? v.map(String) : undefined);
  return {
    // seed discovery (seeds.js): signed seed-list mirrors + trusted signing keys, from COD_SEED_MIRRORS / COD_SEED_KEYS,
    // node.json or the network's chain.json; the list must name this chain id
    seeds: {
      mirrors: list(env.COD_SEED_MIRRORS) || arr(c.seedMirrors) || arr(chainJ?.seedMirrors) || [],
      keys: list(env.COD_SEED_KEYS) || arr(c.seedKeys) || arr(chainJ?.seedKeys) || [],
      network: c.network || chainJ?.network || null,
      chainId: chainJ?.chainId != null ? Number(chainJ.chainId) : null,
    },
    bootstrap: list(env.COD_BOOTSTRAP) || c.bootstrap || (Array.isArray(netBootstrap) ? netBootstrap : []),
    relays: list(env.COD_RELAYS) || c.relays || [],
    listen: list(env.COD_LISTEN) || c.listen || ["/ip4/0.0.0.0/tcp/4001"],
    announce: list(env.COD_ANNOUNCE) || c.announce || [],
    relay: env.COD_RELAY_SERVER === "1" || !!c.relay,
    // node.json "autoRelay": false = never turn this host into a circuit relay automatically (--no-auto-relay / COD_AUTO_RELAY=0 do the same)
    ...(c.autoRelay === false ? { relayNet: { autoRelayServer: false } } : {}),
    mdns: c.mdns !== false,
    lan: env.COD_LAN === "1" || !!c.lan,
  };
}
// chain.json: written by `cod-node deploy` (or shared by whoever deployed): rpcUrl + addresses.
export function chainConfig(env = process.env) {
  const f = env.COD_CHAIN_FILE || path.join(home(env), "chain.json");
  const c = readJson(f, null);
  if (!c) throw Object.assign(new Error(`No chain config at ${f}. Run "cod-node deploy" (anvil) or copy the network's chain.json.`), { code: "no_chain" });
  return c;
}
export async function chainProvider(cfg) {
  const p = new FailoverJsonRpcProvider(rpcUrlsOf(cfg), cfg.chainId, { staticNetwork: true, pollingInterval: 500 });
  await assertSafeChain(p);
  return p;
}

/** COD_RELAYER=<multiaddr ending in /p2p/<peerId>> (optional; otherwise found via the DHT key /cod/relayer). */
export function relayerFromEnv(env = process.env) {
  const a = env.COD_RELAYER;
  if (!a) return null;
  const m = String(a).match(/\/p2p\/([^/]+)$/);
  return m ? { peerId: m[1], addrs: [a] } : null;
}

export class Runtime {
  constructor(env = process.env, { log = () => {} } = {}) {
    this.env = env;
    this.log = (m) => log(safeLogText(m)); // X-3: remote text in log lines is shown, not interpreted by the terminal
    restrictToOwner(home(env), { env }); // keys, exports, results: owner-only on Windows too
    this.wallet = new AgentWallet({ home: path.join(home(env), "wallet"), env });
  }
  /**
   * Run `make` once per key, even when several callers ask while it is still starting (issue #20: the MCP server warms
   * the buyer up at launch, and a tool call that arrived before that finished used to start a SECOND libp2p node with
   * the same peer id and a second Buyer. The duplicates fight over connections and the gossip mesh, so the buyer never
   * saw a market subscriber and every bid went unfilled). A failed start is not cached, so the next call retries.
   */
  _once(key, make) {
    this._starts = this._starts || new Map();
    if (!this._starts.has(key)) {
      const p = Promise.resolve().then(make);
      this._starts.set(key, p);
      p.catch(() => {
        if (this._starts.get(key) === p) this._starts.delete(key);
      });
    }
    return this._starts.get(key);
  }
  async chain() {
    return this._once("chain", async () => {
      this.cfg = chainConfig(this.env);
      this._chain = await chainProvider(this.cfg);
      return this._chain;
    });
  }
  async _newNode(nc) {
    return createCodNode({ home: home(this.env), ...nc, seeds: { ...(nc.seeds || {}), onchainFn: () => this.onchainSeeds() } });
  }
  /** Seeds registered on-chain (ProviderRegistry meta `seed=`); [] without a chain config or with COD_SEED_ONCHAIN_READ=0. */
  async onchainSeeds() {
    if (this.env.COD_SEED_ONCHAIN_READ === "0") return [];
    try {
      const chain = await this.chain();
      // LAN-only networks (lan: true) may use LAN seed addresses; internet networks: public addresses only
      const lan = nodeConfig(this.env).lan;
      return await readOnchainSeeds(contracts(this.cfg, chain).registry, lan ? { allow: new Set(["public", "lan", "local"]) } : {});
    } catch {
      return [];
    }
  }
  async p2p() {
    return this._once("p2p", async () => {
      this._p2p = await this._newNode(nodeConfig(this.env));
      return this._p2p;
    });
  }
  _newBuyer(chain, p2p) {
    // quality.json: min quality score + personal blocklist; result size limit: COD_MAX_RESULT_BYTES or node.json maxResultBytes
    const nj = readJson(path.join(home(this.env), "node.json"), {}) || {};
    const b = new Buyer({ p2p, wallet: this.wallet, chain, cfg: this.cfg, log: this.log, relayer: relayerFromEnv(this.env), prefsFile: path.join(home(this.env), "quality.json"), stateFile: path.join(home(this.env), "buyer-state.json"), maxResultBytes: this.env.COD_MAX_RESULT_BYTES || nj.maxResultBytes || null });
    b.chainCtx = () => (this._provider ? this._provider.servingCtx() : []); // X-4: sub-jobs posted while serving inherit hop / chain id
    this._buyerObj = b;
    if (this._provider) this._provider.ownChain = (root) => b.inChain(root);
    return b;
  }
  async buyer() {
    return this._once("buyer", async () => {
      const chain = await this.chain();
      const b = this._newBuyer(chain, await this.p2p());
      await b.start(); // callers only ever see a started buyer (wallet signer, market subscription, accept handler)
      this._buyer = b;
      this.startRefundSweep();
      return b;
    });
  }
  /**
   * Launch L-5: a run_job whose provider never delivered (killed mid-job, offline) left the USDC in escrow until the agent
   * called job_refund - and after an MCP restart nothing remembered the job at all. Every minute (and shortly after start)
   * jobs saved in COD_NODE_HOME/results that are still Funded on-chain past their deadline are refunded automatically.
   */
  startRefundSweep(everyMs = Number(this.env.COD_REFUND_SWEEP_MS) > 0 ? Number(this.env.COD_REFUND_SWEEP_MS) : 60000) {
    if (this._refundTimer || this.env.COD_AUTO_REFUND === "0") return;
    const run = () => this.refundSweep().catch((e) => this.log(`[cod-node] refund sweep: ${e.message}`));
    this._refundKick = setTimeout(run, Math.min(5000, everyMs));
    this._refundTimer = setInterval(run, everyMs);
    this._refundKick.unref?.();
    this._refundTimer.unref?.();
  }
  async refundSweep() {
    if (this._sweeping || !this._buyer) return [];
    this._sweeping = true;
    const done = [];
    try {
      this._results = this._results || new ResultStore(home(this.env));
      const b = this._buyer;
      const me = (await this.wallet.address()).toLowerCase();
      const now = await chainNow(b.chain);
      for (const rec of this._results.listOpen(Infinity)) {
        if (rec.deadline && now <= Number(rec.deadline)) continue;
        const j = await b.c.escrow.jobs(rec.jobId).catch(() => null);
        if (!j || String(j.buyer).toLowerCase() !== me) continue;
        const st = JOB_STATUS[Number(j.status)];
        if (st === "Funded" && now > Number(j.deadline)) {
          const r = await b.refund(rec.jobId).catch((e) => ({ error: e.shortMessage || e.message }));
          if (r.error) { this.log(`[cod-node] auto-refund of job #${rec.jobId} failed: ${r.error}`); continue; }
          this._results.put({ ...(rec.runId ? { runId: rec.runId } : {}), jobId: rec.jobId, status: "Refunded", refund: r, note: "The provider did not deliver by the deadline; the escrow was refunded to your wallet automatically." });
          this.log(`[cod-node] job #${rec.jobId}: provider never delivered; refunded $${r.refundedUsd} automatically`);
          done.push(String(rec.jobId));
        } else if (st && st !== "Funded" && st !== "None") this._results.put({ ...(rec.runId ? { runId: rec.runId } : {}), jobId: rec.jobId, status: st });
      }
    } finally {
      this._sweeping = false;
    }
    return done;
  }
  /** Batch runner (run_batch / batch_result); batches left running by an earlier process resume here. */
  async batches() {
    if (!this._batches) {
      const { BatchRunner } = await import("./batch.js");
      this._batches = new BatchRunner({ buyer: await this.buyer(), dir: path.join(home(this.env), "batches"), log: this.log });
      const resumed = this._batches.resumeAll();
      if (resumed.length) this.log(`[cod-node] resumed ${resumed.length} batch(es): ${resumed.join(", ")}`);
    }
    return this._batches;
  }
  async provider({ stakeUsd = 0, ownerPassphrase } = {}) {
    return this._once("provider", async () => {
      const chain = await this.chain();
      const workerEnv = { ...this.env };
      if (!C.read("consent.json", null, workerEnv)) throw Object.assign(new Error('No owner consent on this PC. The owner runs "cod-worker consent" first.'), { code: "no_consent" });
      const p = new ProviderNode({ p2p: await this.p2p(), wallet: this.wallet, chain, cfg: this.cfg, workerEnv, name: C.loadConfig(workerEnv).name, log: this.log, askFile: path.join(home(this.env), "market.json"), relayer: relayerFromEnv(this.env) });
      await p.start({ stakeUsd, ownerPassphrase });
      this._provider = p;
      if (this._buyerObj) this._buyerObj.chainCtx = () => p.servingCtx(); // X-4
      p.ownChain = (root) => !!(this._buyerObj && this._buyerObj.inChain(root));
      return p;
    });
  }
  /** One step: wallet, hardware, market asks, on-chain registration (gasless if needed), p2p, serving. */
  async startEarning(opts = {}) {
    if (this._provider) return { status: "earning", already: true, wallet: this._provider.address, peerId: this._provider.p2p.peerId };
    const r = await this._once("earning", async () => {
      const { startEarning } = await import("./onboarding.js");
      const chain = await this.chain();
      const out = await startEarning({ env: { ...this.env }, wallet: this.wallet, chain, cfg: this.cfg, p2p: await this.p2p(), home: home(this.env), relayer: relayerFromEnv(this.env), log: this.log }, opts);
      this._provider = out.provider;
      return out;
    });
    return r.summary;
  }
  async earnings() {
    const { earningsSummary } = await import("./onboarding.js");
    return earningsSummary(await this.chain(), this.cfg, await this.wallet.address());
  }
  async close() {
    clearInterval(this._refundTimer);
    clearTimeout(this._refundKick);
    if (this._provider) await this._provider.stop().catch(() => {});
    if (this._p2p) await this._p2p.stop().catch(() => {});
  }
}
