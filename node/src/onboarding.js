// One-step onboarding for an agent: start_earning / earnings_summary.
//   wallet (create if missing) -> detect hardware/backends -> read the market -> set asks
//   (never below the owner's floor) -> register on-chain (relayed if the wallet has no ETH)
//   -> join p2p and take jobs. Owner consent is still required and is never bypassed.
import path from "node:path";
import { ethers } from "ethers";
import { TOPICS } from "./p2p.js";
import { contracts, usd, RESOLUTION, logs, retryRead } from "./chain.js";
import { C, HW, BK, H, loadPricing } from "./shared.js";
import { MarketBook, reference, fetchMarketSnapshot, chainFillVerifier } from "./market.js";
import { ProviderNode, saveAsk } from "./provider.js";
import { modelCatalog, modelKind, modelLabel } from "./models.js";

const SAMPLE_ARGS = { generate_image: { prompt: "sample", width: 512, height: 512, steps: 20 }, upscale_image: { image_base64: "", scale: 2 }, remove_background: { image_base64: "" }, llm_chat: { messages: [{ role: "user", content: "sample" }], max_tokens: 256 }, transcribe_audio: { audio_base64: "", duration_seconds: 60 }, run_cpu_task: { task: "sha256", input: "sample" } };

/** Proposed asks from live market data: undercut the median fill (or best ask) slightly, never below the owner floor. */
export function proposeAsks(book, tools, { markdown = 0.95, floor = 0.5, hosting = false, models = null } = {}) {
  const out = {};
  const keys = [];
  for (const t of hosting ? [...tools, "host"] : tools) {
    keys.push([t, t, null]);
    // per exact model, when the market has fills for that model (e.g. a 70B model fetches more than a 1B one)
    const kind = modelKind(t);
    if (kind && models) for (const m of models[kind] || []) if (book.stats(t, { model: m.id })[t].medianFillRatio != null) keys.push([`${t}@${m.id}`, t, m.id]);
  }
  for (const [key, t, model] of keys) {
    const st = book.stats(t, { model })[t];
    let base = 1, basis = "no market data: list price";
    if (st.medianFillRatio != null) (base = st.medianFillRatio), (basis = `median fill ${st.medianFillRatio}x over ${st.fills24h} fill(s)`);
    else if (st.bestAskRatio != null) (base = st.bestAskRatio), (basis = `cheapest live ask ${st.bestAskRatio}x`);
    let ratio = Math.round(base * markdown * 1000) / 1000;
    if (ratio < floor) {
      ratio = floor;
      basis += `; clamped to the owner floor ${floor}x`;
      out[key] = { askRatio: ratio, basis };
    } else out[key] = { askRatio: ratio, basis: `${basis} x ${markdown}` };
  }
  return out;
}

/**
 * @param o.env worker env (consent lives in COD_WORKER_HOME), o.wallet AgentWallet, o.chain, o.cfg,
 *        o.p2p CodNode, o.home node home (market.json), o.relayer optional relayer peer {peerId, addrs}
 */
export async function startEarning({ env, wallet, chain, cfg, p2p, home, relayer = null, log = () => {}, runtime, providerOpts = {} }, { stakeUsd = 0, ownerPassphrase, markdown = 0.95, observeMs = 3000 } = {}) {
  const consent = C.read("consent.json", null, env);
  if (!consent) throw Object.assign(new Error('The PC owner has not consented yet. Ask the owner to run "cod-worker consent" once (sets limits, allowed job types and the owner passphrase); the agent cannot do this itself.'), { code: "needs_owner_consent" });
  const policy = C.effectivePolicy(env);
  const steps = [];
  // 1. wallet
  const w = await wallet.create({ ownerSecretHash: consent.ownerSecretHash });
  steps.push(w.created ? `wallet created ${w.address} (encrypted at rest)` : `wallet ${w.address} (existing)`);
  // 2. hardware + backends
  const config = C.loadConfig(env);
  const [hw, backends] = await Promise.all([HW.detect(config), BK.probeAll(config)]);
  const runnable = BK.runnableTypes(backends).filter((t) => policy.allowedJobTypes.includes(t));
  const hosting = !!H.localHosting(env);
  steps.push(`hardware: ${hw.gpus.length ? hw.gpus.map((g) => `${g.name} ${g.vramGb}GB`).join(", ") : "no GPU"}, ${hw.cpu?.cores ?? "?"} CPU cores, ${hw.ramGb} GB RAM; can run: ${runnable.join(", ") || "nothing"}${hosting ? " + hosting" : ""}`);
  if (!runnable.length && !hosting) throw Object.assign(new Error("Nothing this PC can run is allowed by the owner's consent."), { code: "nothing_to_offer" });
  // 3. market -> asks
  const pricing = loadPricing();
  const book = new MarketBook({ pricing, chainId: cfg.chainId, verifyFill: chainFillVerifier(() => contracts(cfg, chain), pricing) }); // fake gossiped fills must not set our asks
  p2p.subscribe(TOPICS.market, (m, from) => book.ingest(m, from));
  const snap = await fetchMarketSnapshot(p2p, book).catch((e) => ({ loaded: 0, error: e.message }));
  await new Promise((r) => setTimeout(r, observeMs));
  steps.push(`market: ${snap.loaded} signed fills/asks from a starter node + ${observeMs / 1000}s of live gossip`);
  const models = modelCatalog(backends, config);
  const asks = proposeAsks(book, runnable, { markdown, floor: policy.minAskRatio ?? 0.5, hosting, models });
  const file = path.join(home, "market.json");
  for (const [t, a] of Object.entries(asks)) saveAsk(file, t, a.askRatio);
  // 4. register + 5. serve
  const askRatios = Object.fromEntries(Object.entries(asks).filter(([t]) => t !== "host").map(([t, a]) => [t, a.askRatio]));
  const prov = new ProviderNode({ p2p, wallet, chain, cfg, workerEnv: env, runtime, name: config.name, log, askFile: file, askRatios, hostAskRatio: asks.host?.askRatio ?? 1, relayer, pricing, ...providerOpts });
  const info = await prov.start({ stakeUsd, ownerPassphrase });
  const gasMode = prov.registration?.relayed ? "gasless (registered through a relayer; jobs are committed the same way)" : "self-paid";
  steps.push(prov.registration ? `registered on-chain (${gasMode}), deposit $${prov.registration.stakeUsd}${prov.registration.trusted ? " -> trusted" : " (optional; add one later to get the trusted flag)"}` : "already registered on-chain");
  steps.push(`joined p2p as ${p2p.peerId.slice(0, 12)}…, announced ${info.capabilities.filter((k) => !k.startsWith("/cod/tool/")).join(" ")}, auto-accepting bids at or above the asks`);
  const offers = Object.fromEntries(Object.entries(asks).map(([t, a]) => {
    let listUsd = null;
    try {
      const tool = t.includes("@") ? t.slice(0, t.indexOf("@")) : t;
      listUsd = tool === "host" ? reference(pricing, "host", { image: "node:22-bookworm-slim" }).refUsd : reference(pricing, tool, SAMPLE_ARGS[tool]).refUsd;
    } catch {}
    const at = t.indexOf("@");
    const tool = at < 0 ? t : t.slice(0, at);
    const modelId = at < 0 ? null : t.slice(at + 1);
    const kind = modelKind(tool);
    const offered = kind ? (prov.capsNow.models[kind] || []).filter((m) => modelId == null || m.id === modelId) : null;
    return [t, { ...a, ...(offered ? { models: offered, modelsLabel: offered.map(modelLabel) } : {}), exampleUsd: listUsd != null ? Math.ceil(listUsd * a.askRatio * 1e6) / 1e6 : null, exampleListUsd: listUsd, unit: t === "host" ? "per minute (1 vCPU, 2 GB)" : "per sample job" }];
  }));
  return { provider: prov, summary: { status: "earning", wallet: w.address, walletCreated: !!w.created, payoutAddress: wallet.policy().payoutAddress || null, peerId: p2p.peerId, gas: { mode: gasMode, ethBalance: Number(ethers.formatEther(await chain.getBalance(w.address))) }, hardware: { gpus: hw.gpus.map(({ name, vramGb }) => ({ name, vramGb })), ramGb: hw.ramGb }, capabilities: info.capabilities.filter((k) => !k.startsWith("/cod/tool/")), offers, ownerFloor: policy.minAskRatio ?? 0.5, steps, next: "Jobs are accepted automatically. Check earnings_summary; spend earnings with run_job; withdraw to the owner's payout address with withdraw." } };
}

/** What this wallet earned (jobs, hosting, verifier fees) and spent, from on-chain events. */
export async function earningsSummary(chain, cfg, address, { fromBlock = cfg.deployBlock || 0 } = {}) {
  const { escrow: e, usdc, registry, reputation } = contracts(cfg, chain);
  const q = (f) => logs(e, f, fromBlock, "latest");
  const [asProvider, asBuyer, paid, resolved, sOpen, sOpenBuyer, sClaim, assigned] = await Promise.all([q(e.filters.JobCreated(null, null, address)), q(e.filters.JobCreated(null, address)), q(e.filters.JobPaid()), q(e.filters.JobResolved()), q(e.filters.SessionOpened(null, null, address)), q(e.filters.SessionOpened(null, address)), q(e.filters.SessionClaimed()), q(e.filters.Verdict(null, address))]);
  const mine = new Set(asProvider.map((x) => x.args.id.toString()));
  const myV = new Set(assigned.map((x) => x.args.id.toString()));
  const mySess = new Set(sOpen.map((x) => x.args.id.toString()));
  let jobsUsd = 0, jobs = 0, tips = 0, verifierUsd = 0, hostingUsd = 0, sessions = 0;
  for (const p of paid) if (mine.has(p.args.id.toString())) (jobsUsd += usd(p.args.toProvider)), (tips += usd(p.args.tip)), jobs++;
  for (const r of resolved) {
    const id = r.args.id.toString();
    if (mine.has(id) && r.args.toProvider > 0n) (jobsUsd += usd(r.args.toProvider)), (tips += usd(r.args.tip)), jobs++;
    if (myV.has(id)) verifierUsd += usd(r.args.toVerifier);
  }
  for (const c of sClaim) if (mySess.has(c.args.id.toString())) (hostingUsd += usd(c.args.toProvider)), (tips += usd(c.args.tip)), sessions++;
  const spent = asBuyer.reduce((a, x) => a + usd(x.args.amount), 0) + sOpenBuyer.reduce((a, x) => a + usd(x.args.hold), 0);
  const r6 = (x) => Math.round(x * 1e6) / 1e6;
  const [bal, eth, p, rep] = await Promise.all([retryRead(() => usdc.balanceOf(address)), chain.getBalance(address), retryRead(() => registry.getProvider(address)), retryRead(() => reputation.reps(address))]);
  const earned = jobsUsd + hostingUsd + verifierUsd;
  return { wallet: address, earnedUsd: r6(earned), breakdown: { jobsUsd: r6(jobsUsd), jobsPaid: jobs, hostingUsd: r6(hostingUsd), sessions, verifierFeesUsd: r6(verifierUsd) }, tipsWithheldUsd: r6(tips), spentUsd: r6(spent), jobsBought: asBuyer.length, netUsd: r6(earned - spent), balanceUsd: usd(bal), ethBalance: Number(ethers.formatEther(eth)), depositUsd: usd(p.stake), trusted: p.stake > 0n, reputation: { completed: Number(rep.completed), failed: Number(rep.failed), disputesLost: Number(rep.disputesLost) }, note: "Read from the escrow's on-chain events. Spent includes amounts later refunded." };
}
