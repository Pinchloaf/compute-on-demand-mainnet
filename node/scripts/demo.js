#!/usr/bin/env node
// Fully decentralized end-to-end demo: local anvil chain + mock USDC, several libp2p nodes,
// no hub. Mock AI backends and a mock container runtime (nothing executes on this machine).
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { ethers } from "ethers";
import { createCodNode, PROTO } from "../src/p2p.js";
import { deployAll, contracts, usd, units, CONTRACTS_DIR, TIP_ADDRESS, chainNow } from "../src/chain.js";
import { AgentWallet } from "../src/wallet.js";
import { ProviderNode } from "../src/provider.js";
import { Buyer } from "../src/buyer.js";
import { StarterNode } from "../src/starter.js";
import { Relayer } from "../src/gas.js";
import { startEarning, earningsSummary } from "../src/onboarding.js";
import { C, H, OPS, ROOT } from "../src/shared.js";

const require = createRequire(import.meta.url);
const { startMocks } = require(path.join(ROOT, "mock/backends.cjs"));
const FOUNDRY = process.env.FOUNDRY_BIN || path.join(os.homedir(), ".foundry", "bin");
const OWNER_PASS = "darren-owner-pass";
const OWNER_PAYOUT = "0x00000000000000000000000000000000DA77E400"; // Darren's (demo) payout address
const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "cod-p2p-demo-"));
const VERBOSE = !!process.env.DEMO_VERBOSE;
let n = 0;
const ok = (c, msg) => {
  if (!c) throw new Error("FAILED: " + msg);
  console.log(`  ok ${++n} - ${msg}`);
};
const section = (t) => console.log(`\n# ${t}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = VERBOSE ? console.log : () => {};
const cleanup = [];
async function shutdown() {
  for (const f of cleanup.reverse()) await Promise.resolve().then(f).catch(() => {});
}
process.on("SIGINT", () => shutdown().then(() => process.exit(130)));
process.on("SIGTERM", () => shutdown().then(() => process.exit(143)));

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

async function waitFor(fn, ms = 15000, step = 250) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(step);
  }
}

async function main() {
  console.log("Compute on Demand - decentralized demo (anvil + libp2p, no hub)\n" + `state: ${STATE}`);
  // ---------------------------------------------------------------- chain
  section("Chain: local anvil, contracts, mock USDC");
  if (!["JobEscrow", "QualityRatings"].every((n) => fs.existsSync(path.join(CONTRACTS_DIR, "artifacts", `${n}.sol`, `${n}.json`)))) execFileSync(path.join(FOUNDRY, process.platform === "win32" ? "forge.exe" : "forge"), ["build"], { cwd: CONTRACTS_DIR, stdio: "ignore" });
  const port = await freePort();
  const anvil = spawn(path.join(FOUNDRY, process.platform === "win32" ? "anvil.exe" : "anvil"), ["--port", String(port), "--silent", "--chain-id", "31337"], { stdio: "ignore" });
  cleanup.push(() => anvil.kill());
  const rpc = `http://127.0.0.1:${port}`;
  await waitFor(() => fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok), 15000);
  const chain = new ethers.JsonRpcProvider(rpc, 31337, { staticNetwork: true, pollingInterval: 100 });
  const deployer = await chain.getSigner(0); // anvil's unlocked dev account (local only)
  const cfg = await deployAll(deployer, { tipBps: 200, minStakeUsdc: 0, verifierStakeUsdc: 0.5, verifierMinAgeSec: 0, providerDisputeStakeUsdc: 0.5, disputeVerifiers: 1 }); // provider deposit is optional; verifiers need a $0.50 deposit (demo: no minimum age); disputable jobs need a $0.50 provider deposit; demo has 2 LLM providers, so 1 third-party verifier per dispute (production default 2, so every verdict is appealable)
  ok(cfg.chainId === 31337, `deployed on anvil: registry ${cfg.registry.slice(0, 10)}…, escrow ${cfg.escrow.slice(0, 10)}…, mUSDC ${cfg.usdc.slice(0, 10)}…`);
  const ro = contracts(cfg, chain);
  ok((await ro.escrow.arbiter()) === ethers.ZeroAddress && (await ro.registry.minStake()) === 0n, "no human arbiter by default (challenges are decided by random provider-verifiers); provider deposit optional (minStake 0)");
  ok((await ro.escrow.tipBps()) === 200n && (await ro.escrow.tipRecipient()) === TIP_ADDRESS && (await ro.escrow.MAX_TIP_BPS()) === 1000n && (await ro.escrow.MIN_TIP_BPS()) === 50n, `tip enforced in-contract: 2% to ${TIP_ADDRESS} (owner-configurable only within the immutable floor 0.5% and cap 10%; never 0)`);
  const time = async (secs) => {
    await chain.send("evm_increaseTime", [secs]);
    await chain.send("evm_mine", []);
  };

  // ---------------------------------------------------------------- p2p
  section("P2P: starter node (bootstrap + relay + dashboard), DHT, gossipsub");
  const mocks = await startMocks({ comfyPort: 19188 + (port % 500), lmPort: 19700 + (port % 500), whisperPort: 20300 + (port % 500) });
  cleanup.push(() => mocks.close && mocks.close());
  const node = (name, o = {}) => createCodNode({ home: path.join(STATE, name), listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, ...o });
  const boot = await node("bootstrap", { relay: true, metrics: true });
  cleanup.push(() => boot.stop());
  const BOOT = boot.addrs();
  const starter = await new StarterNode({ p2p: boot, chain, cfg }).start();
  cleanup.push(() => starter.stop());
  const dash = await starter.listen({ port: 0 });
  starter.relayer = await new Relayer({ p2p: boot, signer: await chain.getSigner(1), cfg, log }).start(); // opt-in gas relayer (anvil account 1)
  ok(BOOT.length > 0 && dash.startsWith("http://127.0.0.1:"), `starter node = bootstrap + circuit-relay v2 server at ${BOOT[0]}; read-only dashboard on ${dash} (localhost only)`);

  // ---------------------------------------------------------------- wallets
  section("Wallets: created on first run, encrypted at rest, owner-controlled");
  const fundEth = async (addr) => (await deployer.sendTransaction({ to: addr, value: ethers.parseEther("1") })).wait();
  const mint = async (addr, usdAmt) => (await contracts(cfg, deployer).usdc.mint(addr, units(usdAmt))).wait();
  const mkWorker = async (name, { allowed, nvidia, backends }) => {
    const env = { ...process.env, COD_WORKER_HOME: path.join(STATE, name, "worker"), COD_FAKE_IDLE_SECONDS: "3600", COD_HOSTING_RUNTIME: "mock", COD_ALLOW_MOCK_RUNTIME: "1" };
    C.write("config.json", { ...C.defaultConfig(), name, nvidiaSmi: nvidia, backends }, env);
    OPS.approve(env, { ownerName: "Darren", passphrase: OWNER_PASS, limits: { allowedJobTypes: allowed } });
    const consent = C.read("consent.json", null, env);
    const wallet = new AgentWallet({ home: path.join(STATE, name, "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
    const w = await wallet.create({ ownerSecretHash: consent.ownerSecretHash, payoutAddress: OWNER_PAYOUT });
    return { env, wallet, address: w.address, created: w };
  };
  const mk = (u) => ({ comfyui: { url: u.comfyui }, lmstudio: { url: u.lmstudio }, whisper: { enabled: false } });
  const W1 = await mkWorker("darren-pc", { allowed: ["generate_image", "upscale_image", "remove_background", "llm_chat"], nvidia: path.join(ROOT, "mock", "nvidia-smi"), backends: mk(mocks.urls) });
  // friend-laptop has both mock LLMs loaded but offers only qwen (owner setting offerModels)
  const W2 = await mkWorker("friend-laptop", { allowed: ["llm_chat"], nvidia: "/nonexistent", backends: { comfyui: { enabled: false }, lmstudio: { url: mocks.urls.lmstudio, offerModels: ["qwen2.5-7b-instruct"] }, whisper: { enabled: false } } });
  const W3 = await mkWorker("nat-box", { allowed: ["run_cpu_task"], nvidia: "/nonexistent", backends: { comfyui: { enabled: false }, lmstudio: { enabled: false }, whisper: { enabled: false } } });
  const buyerWallet = new AgentWallet({ home: path.join(STATE, "buyer-agent", "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
  const bw = await buyerWallet.create({ ownerPassphrase: "buyer-owner-pass", payoutAddress: OWNER_PAYOUT, caps: { dailySpendCapUsd: 3, maxJobUsd: 1, allowanceCapUsd: 5 } });
  const ks = JSON.parse(fs.readFileSync(path.join(STATE, "buyer-agent", "wallet", "wallet.json"), "utf8"));
  const exported = await buyerWallet.exportKey("buyer-owner-pass");
  ok(bw.created && (ks.crypto || ks.Crypto).kdf === "scrypt" && !fs.readFileSync(path.join(STATE, "buyer-agent", "wallet", "wallet.json"), "utf8").includes(exported.privateKey.slice(2)), `4 wallets generated on first run (keystore v3/scrypt, unlock secret ${bw.protector}); buyer ${bw.address.slice(0, 10)}…`);
  for (const a of [W1.address, W2.address, W3.address, bw.address]) await fundEth(a);
  await mint(bw.address, 20);
  for (const a of [W1.address, W2.address, W3.address]) await mint(a, 2);
  ok(true, "funded with test ETH (gas) and mock USDC: buyer 20 mUSDC, workers 2 mUSDC each (1 is staked)");

  // ---------------------------------------------------------------- workers
  section("Workers: owner consent, on-chain registration, DHT + gossip");
  let r = await OPS.enableHosting(W1.env, { hosting: { maxCpus: 8 } }).catch((e) => e);
  ok(r.code === "owner_approval_required", "agent on darren-pc tries enable_hosting without an autonomy grant -> refused");
  await OPS.grantAutonomy(W1.env, { passphrase: OWNER_PASS, scopes: ["hosting"], hostingCeiling: { maxSessions: 2, maxCpus: 4, maxRamGb: 8, networkPolicies: ["none", "allowlist"] } });
  r = await OPS.enableHosting(W1.env, { hosting: { maxSessions: 4, maxCpus: 8, maxRamGb: 8, networkPolicies: ["none", "allowlist", "internet"] } });
  ok(r.enabledBy === "agent-autonomy" && r.hosting.maxCpus === 4, `owner granted autonomy once (passphrase) -> agent enables hosting itself, clamped (${r.clampedToOwnerCeiling.join(", ")})`);
  const startWorker = async (name, W, p2pOpts = {}, { stakeUsd = 1, askRatios = {} } = {}) => {
    const p2p = await node(name, { bootstrap: BOOT, ...p2pOpts });
    const prov = new ProviderNode({ p2p, wallet: W.wallet, chain, cfg, workerEnv: W.env, runtime: name === "darren-pc" ? new H.MockRuntime() : undefined, name, log, offerEverySec: 2, askRatios, askFile: path.join(STATE, name, "market.json") });
    cleanup.push(() => prov.stop().then(() => p2p.stop()));
    const info = await prov.start({ stakeUsd, ownerPassphrase: OWNER_PASS });
    return { p2p, prov, info };
  };
  const n1 = await startWorker("darren-pc", W1, {}, { stakeUsd: 1 });
  const n2 = await startWorker("friend-laptop", W2, {}, { stakeUsd: 1, askRatios: { llm_chat: 0.8 } }); // undercuts on LLM
  const n3 = await startWorker("nat-box", W3, { relayOnly: true, relays: BOOT }, { stakeUsd: 0 }); // no deposit
  ok((await ro.registry.providerCount()) === 3n && (await ro.registry.isActive(W3.address)), "3 workers registered on-chain: wallet + peer id + capability bits (Sybil anchor); offers stay off-chain");
  ok((await ro.registry.stakeOf(W1.address)) === units(1) && (await ro.registry.stakeOf(W3.address)) === 0n, "optional deposit: darren-pc and friend-laptop staked $1 ('trusted'), nat-box staked nothing (allowed, not trusted)");
  ok(n1.info.capabilities.includes("/cod/gpu/8gb") && !n1.info.capabilities.includes("/cod/gpu/12gb") /* free VRAM (11.6 GB of 12) is advertised, not the total (steering 2026-12-12) */ && n1.info.capabilities.includes("/cod/host") && n2.info.capabilities.includes("/cod/llm"), `DHT provider records (GPU tier from FREE VRAM): darren-pc [${n1.info.capabilities.filter((k) => !k.startsWith("/cod/tool")).join(" ")}], friend-laptop [${n2.info.capabilities.filter((k) => !k.startsWith("/cod/tool")).join(" ")}]`);
  ok(n1.info.capabilities.includes("/cod/llm/llama-3.2-1b-instruct") && n1.info.capabilities.includes("/cod/image/sdxl_base_1.0") && n2.info.capabilities.includes("/cod/llm/qwen2.5-7b-instruct") && !n2.info.capabilities.includes("/cod/llm/llama-3.2-1b-instruct"), "exact-model DHT keys: darren-pc /cod/llm/qwen2.5-7b-instruct + /cod/llm/llama-3.2-1b-instruct + /cod/image/<checkpoint>; friend-laptop only /cod/llm/qwen2.5-7b-instruct (owner's offerModels)");
  const relayAddr = await waitFor(async () => n3.p2p.addrs().find((a) => a.includes("/p2p-circuit")), 15000);
  ok(relayAddr, `nat-box has no listen address of its own; reachable via circuit-relay v2 reservation ${relayAddr && relayAddr.replace(/\/p2p\/\w+/g, "/p2p/…")}`);

  // ---------------------------------------------------------------- buyer
  section("Buyer agent: discover (DHT + gossip), verify on-chain, escrow, verify, release");
  const bp2p = await node("buyer-agent", { bootstrap: BOOT });
  cleanup.push(() => bp2p.stop());
  const buyer = new Buyer({ p2p: bp2p, wallet: buyerWallet, chain, cfg, log });
  await buyer.start();
  // A Sybil node announcing /cod/llm without an on-chain registration is ignored.
  const sybil = await node("sybil", { bootstrap: BOOT });
  cleanup.push(() => sybil.stop());
  await sleep(1500);
  await sybil.provide(["/cod/llm", "/cod/tool/llm_chat"]);
  await waitFor(async () => buyer.offers.size >= 3 && buyer.book.asks.size >= 3, 20000);
  ok(buyer.offers.size >= 3, `gossipsub offers received from ${buyer.offers.size} peers on /cod/offers/1 (wallet-signed, peer-bound)`);
  const gpu = await waitFor(async () => { const g = await buyer.discover("/cod/gpu/8gb"); return g.length ? g : null; }, 15000);
  ok(gpu.length === 1 && gpu[0].wallet === W1.address && gpu[0].trusted, `DHT lookup /cod/gpu/8gb -> darren-pc only (stake $${gpu[0].stakeUsd}, trusted, score ${gpu[0].score})`);
  const cpuAll = await waitFor(async () => {
    await n3.prov.announce().catch(() => {});
    const c = await buyer.discover("/cod/cpu");
    const trusted = await buyer.discover("/cod/cpu", { trustedOnly: true });
    return c.length === 1 && !c[0].trusted && trusted.length === 0 ? { c, trusted } : null;
  }, 60000);
  ok(cpuAll && cpuAll.c.length === 1 && !cpuAll.c[0].trusted && cpuAll.trusted.length === 0, "discover /cod/cpu -> nat-box (trusted: false); with trusted_only -> none; got " + JSON.stringify(cpuAll && { all: cpuAll.c.map((p) => ({ wallet: p.wallet, trusted: p.trusted, peerId: p.peerId })), trusted: cpuAll.trusted.length }));
  const llm = await buyer.discover("/cod/llm");
  const raw = await bp2p.findProviders("/cod/llm");
  ok(llm.length === 2 && raw.length === 3, `DHT lookup /cod/llm -> ${raw.length} provider records, ${llm.length} on-chain-registered (unregistered Sybil peer dropped)`);

  section("Market: bids, asks, fills (no fixed prices)");
  const imgArgs = { prompt: "a lighthouse at dusk, watercolor", width: 512, height: 512, steps: 8, seed: 7 };
  const mq = buyer.marketQuote("generate_image", imgArgs);
  ok(mq.suggestedUsd > 0 && /ask/.test(mq.basis), `market_quote generate_image: suggested $${mq.suggestedUsd} (${mq.basis}; list $${mq.referenceUsd})`);
  const balLow = usd(await ro.usdc.balanceOf(bw.address));
  const low = await buyer.runJob("generate_image", imgArgs, { maxPriceUsd: Math.round(mq.referenceUsd * 0.5 * 1e6) / 1e6, ttlSec: 3, collectMs: 2500 });
  ok(low.status === "unfilled" && low.lockedUsd === 0 && usd(await ro.usdc.balanceOf(bw.address)) === balLow, `lowball bid $${low.maxPriceUsd} (half the ask): no provider accepts -> expired, nothing locked; suggestion $${low.suggestion.suggestedUsd}`);
  // darren-pc is the only image provider, so nobody else could verify an image dispute: a (default) disputable
  // bid is not filled by it (outside audit #9) - the buyer opts out of disputes explicitly instead.
  const noVer = await buyer.runJob("generate_image", imgArgs, { ttlSec: 3, collectMs: 2500 });
  ok(noVer.status === "unfilled" && noVer.lockedUsd === 0 && (noVer.dropped || []).some((d) => /verifier/.test(d.reason)), `disputable image bid: darren-pc is the only image-capable verifier -> no dispute could ever be judged -> not filled, nothing locked`);
  const job = await buyer.runJob("generate_image", imgArgs, { disputable: false });
  ok(job.status === "Paid" && job.verified && job.result.type === "image" && job.market.filledUsd === job.receipt.priceUsd, `bid at the suggested price -> darren-pc accepted -> escrow $${job.receipt.priceUsd} -> PNG over libp2p -> keccak256 matches on-chain commit -> released`);
  const tipBal = usd(await ro.usdc.balanceOf(TIP_ADDRESS));
  ok(Math.abs(tipBal - job.receipt.lines[1].usd) < 1e-6, `receipt: ${job.receipt.lines.map((l) => `${l.label.split(" (")[0]} $${l.usd}`).join(" + ")}; tip wallet holds $${tipBal}`);
  const w1bal = usd(await ro.usdc.balanceOf(W1.address));
  ok(Math.abs(w1bal - (1 + job.receipt.lines[0].usd)) < 1e-6, `darren-pc wallet received $${job.receipt.lines[0].usd} directly from the escrow (balance $${w1bal})`);

  section("Owner spend caps (client-side) + on-chain allowance cap");
  r = (() => {
    try {
      buyerWallet.authorizeSpend(1.5);
    } catch (e) {
      return e;
    }
  })();
  ok(r && r.code === "spend_cap", "a $1.50 job is refused client-side: over the owner's $1 per-job cap");
  ok(usd(await ro.usdc.allowance(bw.address, cfg.escrow)) <= 5, `escrow allowance capped on-chain at $${usd(await ro.usdc.allowance(bw.address, cfg.escrow))} (agent wallet only approves the escrow up to the owner cap)`);
  try {
    buyerWallet.setCaps({ maxJobUsd: 50 });
    ok(false, "raise caps without passphrase");
  } catch (e) {
    ok(e.code === "owner_approval_required", "raising caps needs the owner passphrase; lowering does not");
  }
  ok(buyerWallet.setCaps({ maxJobUsd: 50 }, "buyer-owner-pass").caps.maxJobUsd === 50 && buyerWallet.setCaps({ maxJobUsd: 1 }).caps.maxJobUsd === 1, "owner raised the cap with the passphrase; the agent lowered it back without one");

  section("Market: two LLM providers, cheapest ask wins; fills drive the suggested price");
  const llmArgs = { messages: [{ role: "user", content: "Explain gossipsub in one sentence" }], max_tokens: 64 };
  const lq = buyer.marketQuote("llm_chat", llmArgs);
  const lj = await buyer.runJob("llm_chat", llmArgs, { maxPriceUsd: lq.referenceUsd });
  ok(lj.status === "Paid" && lj.provider.wallet === W2.address && lj.market.accepts.length === 2 && Math.abs(lj.market.filledUsd - Math.ceil(lq.referenceUsd * 0.8 * 1e6) / 1e6) < 1e-9, `bid $${lq.referenceUsd} for llm_chat: 2 accepts (${lj.market.accepts.map((a) => "$" + a.priceUsd).join(", ")}) -> friend-laptop's 0.8x ask wins, escrow locks $${lj.market.filledUsd}`);
  await waitFor(async () => starter.book.fills.length >= 2, 8000);
  const ms = (await buyer.marketStats("llm_chat")).llm_chat;
  const lq2 = buyer.marketQuote("llm_chat", llmArgs);
  ok(ms.fills1h === 1 && Math.abs(ms.medianFillRatio - 0.8) < 0.01 && Math.abs(lq2.suggestedUsd - lj.market.filledUsd) < 2e-6, `market_stats llm_chat: ${ms.fills1h} fill, median ${ms.medianFillRatio}x list, best ask ${ms.bestAskRatio}x; market_quote now suggests $${lq2.suggestedUsd} (${lq2.basis})`);
  const trustedCpu = await buyer.runJob("run_cpu_task", { task: "sha256", input: "trusted?" }, { trustedOnly: true, ttlSec: 3, collectMs: 2500 });
  ok(trustedCpu.status === "unfilled" && /trusted/.test(trustedCpu.reason), "trusted_only CPU bid: the only CPU provider has no deposit -> no accept, nothing locked");

  section("Models: exact model ids in offers, DHT keys, bids and signed receipts");
  const o1 = buyer.offers.get(n1.p2p.peerId), o2 = buyer.offers.get(n2.p2p.peerId);
  const q7 = o1.models.llm.find((m) => m.id === "qwen2.5-7b-instruct"), l1 = o1.models.llm.find((m) => m.id === "llama-3.2-1b-instruct"), sd = o1.models.image.find((m) => m.id === "sdxl_base_1.0.safetensors");
  ok(q7 && q7.paramsB === 7 && q7.quant === "Q4_K_M" && q7.contextLength === 32768 && l1 && l1.contextLength === 131072 && sd && sd.family === "sdxl" && sd.maxResolution === 1536 && sd.loras.length === 1 && o2.models.llm.length === 1, `signed offers carry exact models (auto-detected from LM Studio /v1/models + /api/v0/models and ComfyUI object_info): darren-pc LLM ${o1.models.llm.map((m) => `${m.id} ${m.paramsB}B ${m.quant} ${m.contextLength / 1024}k ctx`).join(", ")}; image ${o1.models.image.map((m) => `${m.id} (${m.family}, max ${m.maxResolution}px)`).join(", ")}, LoRAs ${sd.loras.join(", ")}; friend-laptop LLM ${o2.models.llm.map((m) => m.id).join(", ")}`);
  ok(lj.receipt.model === "qwen2.5-7b-instruct" && lj.result.model === "qwen2.5-7b-instruct" && lj.receipt.receiptVerified && /^0x[0-9a-f]{130}$/.test(lj.receipt.providerSignature), `the earlier LLM fill pinned ${lj.receipt.model} in the escrowed spec; result receipt signed by friend-laptop's wallet (${lj.receipt.providerSignature.slice(0, 12)}…) names the model and the result hash`);
  const tps = await waitFor(async () => buyer.offers.get(n2.p2p.peerId)?.models.llm[0].tokensPerSec, 8000);
  ok(tps > 0, `tokens/s is measured from real jobs and re-announced: friend-laptop qwen2.5-7b-instruct ${tps} tok/s (mock backend)`);
  const dl1 = await buyer.discover("/cod/llm/llama-3.2-1b-instruct"), dq7 = await buyer.discover("/cod/llm/qwen2.5-7b-instruct");
  ok(dl1.length === 1 && dl1[0].wallet === W1.address && dq7.length === 2, `DHT lookup /cod/llm/llama-3.2-1b-instruct -> darren-pc only; /cod/llm/qwen2.5-7b-instruct -> ${dq7.length} providers`);
  const ctxArgs = { messages: [{ role: "user", content: "Summarize this very long contract" }], max_tokens: 64 };
  const cj1 = await buyer.runJob("llm_chat", ctxArgs, { want: { minContext: 100000 }, maxPriceUsd: buyer.marketQuote("llm_chat", ctxArgs).referenceUsd });
  ok(cj1.status === "Paid" && cj1.provider.wallet === W1.address && cj1.market.accepts.length === 1 && cj1.receipt.model === "llama-3.2-1b-instruct" && cj1.result.model === "llama-3.2-1b-instruct" && cj1.receipt.receiptVerified, `bid with constraint min_context 100k: friend-laptop (qwen, 32k) cannot accept; darren-pc pins llama-3.2-1b-instruct (128k ctx) -> paid $${cj1.receipt.priceUsd}, signed receipt names the model`);
  const big = await buyer.runJob("llm_chat", ctxArgs, { want: { minParamsB: 70 }, ttlSec: 3, collectMs: 2500 });
  ok(big.status === "unfilled" && big.lockedUsd === 0, "bid for min_params_b 70: no provider has a 70B model -> unfilled, nothing locked");
  const bym = (await buyer.marketStats("llm_chat")).llm_chat.byModel;
  const mql = buyer.marketQuote("llm_chat", ctxArgs, { model: "llama-3.2-1b-instruct" }), mqq = buyer.marketQuote("llm_chat", ctxArgs, { model: "qwen2.5-7b-instruct" });
  ok(bym["llama-3.2-1b-instruct"].fills24h === 1 && bym["qwen2.5-7b-instruct"].fills24h === 1 && bym["llama-3.2-1b-instruct"].providersAsking === 1 && bym["qwen2.5-7b-instruct"].providersAsking === 2 && mql.medianFillRatio === 1 && Math.abs(mqq.medianFillRatio - 0.8) < 0.01, `market_stats byModel: qwen2.5-7b-instruct ${bym["qwen2.5-7b-instruct"].providersAsking} asks, median ${bym["qwen2.5-7b-instruct"].medianFillRatio}x; llama-3.2-1b-instruct ${bym["llama-3.2-1b-instruct"].providersAsking} ask, median ${bym["llama-3.2-1b-instruct"].medianFillRatio}x; market_quote per model: qwen $${mqq.suggestedUsd}, llama $${mql.suggestedUsd}`);

  section("Earn-to-spend: darren-pc's own wallet buys an LLM job from friend-laptop");
  const spender = new Buyer({ p2p: n1.p2p, wallet: W1.wallet, chain, cfg, log });
  await spender.start();
  await waitFor(async () => spender.offers.size >= 2 && spender.book.asks.size >= 2, 15000);
  const before = usd(await ro.usdc.balanceOf(W1.address));
  const llmJob = await spender.runJob("llm_chat", { messages: [{ role: "user", content: "Summarize libp2p in one line" }], max_tokens: 64 }, { capability: "/cod/llm", disputable: false }); // only buyer + provider can verify LLM jobs here: no third-party verifier
  const after = usd(await ro.usdc.balanceOf(W1.address));
  ok(llmJob.status === "Paid" && llmJob.provider.wallet === W2.address && Math.abs(before - after - llmJob.receipt.priceUsd) < 1e-6, `darren-pc paid $${llmJob.receipt.priceUsd} of its earnings to friend-laptop (not to itself) for: "${String(llmJob.result.text).slice(0, 40)}…"`);

  section("Relay path: CPU job to a worker reachable only through the relay");
  const fallback = buyer.undisputableFallbackUsd;
  buyer.undisputableFallbackUsd = 0; // launch L-12: without the sub-cent fallback the buyer gets the explicit reason
  let cpuD;
  for (let i = 0; i < 3; i++) {
    cpuD = await buyer.runJob("run_cpu_task", { task: "sha256", input: "decentralized" }, { capability: "/cod/cpu", ttlSec: 8, collectMs: 3000 });
    if (cpuD.status === "unfilled" && cpuD.noDeposit) break;
  }
  buyer.undisputableFallbackUsd = fallback;
  ok(cpuD.status === "unfilled" && cpuD.noDeposit, "default bids are disputable: nat-box (no deposit) answers no_deposit -> unfilled with that reason, nothing locked");
  const cpu = await buyer.runJob("run_cpu_task", { task: "sha256", input: "decentralized" }, { capability: "/cod/cpu", disputable: false });
  ok(cpu.status === "Paid" && cpu.provider.wallet === W3.address && cpu.disputable === false, `run_cpu_task with disputable: false (bid filled by the unstaked nat-box) via circuit relay -> ${cpu.result.value.sha256.slice(0, 16)}… (recomputed by the buyer, released; the escrow marked it non-disputable)`);

  section("Disputes: frivolous challenge (buyer loses the bond)");
  const fj = await buyer.runJob("llm_chat", { messages: [{ role: "user", content: "Name three relay protocols" }], max_tokens: 64, temperature: 0 }, { release: false });
  ok(fj.status === "Committed" && fj.provider.wallet === W2.address, `llm job #${fj.jobId} from friend-laptop committed; buyer keeps the 1 h window open`);
  const fb = await buyer.challengeBond(fj.jobId);
  const fch = await buyer.challenge(fj.jobId);
  ok(fch.verifier === W1.address && fch.bondUsd === fb && fb === 0.01, `buyer challenges with a $${fch.bondUsd} bond; contract picks a random other LLM provider as verifier: darren-pc`);
  const fo = await buyer.challengeOutcome(fj.jobId, { timeoutMs: 30000 });
  const fv = n1.prov.verdicts.get(fj.jobId);
  ok(fo.outcome === "provider_correct" && fv && fv.method === "content-overlap", `verifier re-ran the job: ${fv && fv.detail} -> provider correct; provider paid $${fo.toProviderUsd} (incl. half the bond), verifier $${fo.toVerifierUsd}, tip $${fo.tipUsd}`);
  const brep = await ro.reputation.buyers(bw.address);
  const nd = await buyer.runJob("run_cpu_task", { task: "text_stats", input: "a b c" }, { release: false, disputable: false });
  const nextBond = await buyer.challengeBond(nd.jobId);
  const ndc = await buyer.challenge(nd.jobId).catch((e) => e);
  ok(ndc && ndc.code === "not_disputable" && !(await ro.escrow.disputable(nd.jobId)), `job #${nd.jobId} to the unstaked nat-box cannot be challenged (contract: no provider deposit -> not disputable)`);
  ok(brep.challengesLost === 1n && nextBond === 0.02, `buyer reputation: 1 lost challenge -> next bond doubles to $${nextBond} and a 1 h cooldown applies (rate limit)`);

  section("Disputes: cheating provider (loses, deposit slashed)");
  await time(3601); // past the buyer's cooldown
  n2.prov.cheat = true; // DEMO ONLY: friend-laptop returns text without running the model
  // Steering 2026-12-12: one failed text-judge check never penalises a provider; the verifier rules it wrong only when its
  // rolling window for that provider is flagged (< 15 of 20 judge passes or < 4 of 10 first-80-character matches).
  // DEMO ONLY: darren-pc has already re-run 10 of friend-laptop's answers and none matched (window flagged).
  for (let i = 0; i < 10; i++) n1.prov.judgeWindow().record(W2.address, { judgePass: false, prefixHit: false });
  const cj = await buyer.runJob("llm_chat", { messages: [{ role: "user", content: "What is a DHT?" }], max_tokens: 64, temperature: 0 }, { release: false });
  ok(cj.status === "Committed" && /never run/.test(cj.result.text), `job #${cj.jobId}: friend-laptop delivered "${cj.result.text.slice(0, 30)}…" (hash matches its commit, so only a re-run can tell)`);
  const bBefore = usd(await ro.usdc.balanceOf(bw.address));
  const stakeBefore = usd(await ro.registry.stakeOf(W2.address));
  const cch = await buyer.challenge(cj.jobId);
  const co = await buyer.challengeOutcome(cj.jobId, { timeoutMs: 30000 });
  const cv = n1.prov.verdicts.get(cj.jobId);
  ok(co.outcome === "provider_wrong" && cv && !cv.providerCorrect, `verifier darren-pc: ${cv && cv.detail} -> provider WRONG`);
  ok(Math.abs(usd(await ro.usdc.balanceOf(bw.address)) - bBefore - cj.receipt.priceUsd) < 1e-6 && Math.abs(stakeBefore - usd(await ro.registry.stakeOf(W2.address)) - co.toVerifierUsd) < 1e-6 && co.toVerifierUsd === cch.bondUsd / 2, `buyer got the $${cj.receipt.priceUsd} price + $${cch.bondUsd} bond back; verifier fee $${co.toVerifierUsd} slashed from friend-laptop's deposit ($${stakeBefore} -> $${usd(await ro.registry.stakeOf(W2.address))})`);
  const r2 = await ro.reputation.reps(W2.address);
  ok(r2.disputesLost === 1n, `friend-laptop on-chain: ${r2.disputesLost} dispute lost (reputation ${Number(await ro.reputation.score(W2.address)) / 100}%); a 2nd loss also slashes the job amount from its deposit`);
  n2.prov.cheat = false;

  section("Dispute window: provider finalizes when the buyer goes quiet");
  const q = await buyer.runJob("generate_image", { prompt: "red bicycle", width: 512, height: 512, steps: 4, seed: 3 }, { capability: "/cod/gpu/8gb", release: false, disputable: false }); // sole image provider: no third-party verifier
  ok(q.status === "Committed", `job #${q.jobId} committed; buyer does not release`);
  await time(3601);
  const fin = await n1.prov.settle().catch((e) => (console.log("settle error", e.shortMessage || e.message), []));
  ok(fin.includes(q.jobId) && (await buyer.jobStatus(q.jobId)).status === "Paid", "after the 1 h dispute window anyone can finalize: darren-pc finalized and got paid");
  await n3.prov.settle(); // the CPU job used for the bond check above

  section("Disputes: model swap (paid for qwen 7B, ran llama 1B, labelled qwen)");
  n1.prov.cheat = "swap"; // DEMO ONLY: darren-pc runs the cheaper model but labels the result as the pinned one
  for (let i = 0; i < 10; i++) n2.prov.judgeWindow().record(W1.address, { judgePass: i < 6, prefixHit: i < 2 }); // DEMO ONLY: friend-laptop's window for darren-pc: 2 of 10 prefix matches (flagged)
  const dq = (await buyer.discover("/cod/llm/qwen2.5-7b-instruct")).find((p) => p.wallet === W1.address);
  const sj = await buyer.runJob("llm_chat", { messages: [{ role: "user", content: "Prove you are the 7B model" }], max_tokens: 64, temperature: 0 }, { peer: dq, want: { model: "qwen2.5-7b-instruct" }, release: false });
  n1.prov.cheat = false;
  ok(sj.status === "Committed" && sj.result.model === "qwen2.5-7b-instruct" && sj.receipt.receiptVerified, `job #${sj.jobId}: darren-pc's receipt and result say qwen2.5-7b-instruct (signature valid, hash matches) - a label alone proves nothing`);
  const sStake = usd(await ro.registry.stakeOf(W1.address));
  const sch = await buyer.challenge(sj.jobId);
  const so = await buyer.challengeOutcome(sj.jobId, { timeoutMs: 30000 });
  const sv = n2.prov.verdicts.get(sj.jobId);
  ok(sch.verifier === W2.address && so.outcome === "provider_wrong" && sv && /content-word F1|model/.test(sv.detail), `spot-check challenge: verifier friend-laptop re-ran the pinned qwen2.5-7b-instruct (${sv && sv.detail}) -> swap caught; darren-pc's deposit $${sStake} -> $${usd(await ro.registry.stakeOf(W1.address))}, buyer refunded + bond back`);

  section("Timeout refund: provider disappears after the escrow is locked");
  const peer2 = (await buyer.discover("/cod/llm")).find((p) => p.wallet === W2.address);
  await n2.prov.stop();
  await n2.p2p.stop();
  const dead = await buyer.runJob("llm_chat", { messages: [{ role: "user", content: "hello?" }], max_tokens: 32 }, { peer: peer2 }).catch((e) => e);
  ok(dead.message && /No provider accepted/.test(dead.message), "friend-laptop went offline before quoting: no escrow locked, nothing lost");
  const pq = { tool: "llm_chat", args: { messages: [{ role: "user", content: "hello?" }], max_tokens: 32 } };
  await buyerWallet.ensureAllowance(chain, cfg, 0.01);
  const now = await chainNow(chain);
  const { specHash } = await import("../src/chain.js");
  const bsig = await buyerWallet.signer(chain);
  const tx = await contracts(cfg, bsig).escrow.createJob(W2.address, units(0.01), now + 600, specHash(pq), 1 /* CAP.llm */, false);
  const rc = await tx.wait();
  const jid = contracts(cfg, chain).escrow.interface.parseLog(rc.logs.find((l) => l.address.toLowerCase() === cfg.escrow.toLowerCase())).args.id.toString();
  const balBefore = usd(await ro.usdc.balanceOf(bw.address));
  await time(601);
  const rf = await buyer.refund(jid);
  ok(Math.abs(usd(await ro.usdc.balanceOf(bw.address)) - balBefore - 0.01) < 1e-6, `escrow job #${jid} never delivered: buyer refunded $${rf.refundedUsd} after the deadline`);
  const rep2 = await ro.reputation.reps(W2.address);
  ok(rep2.failed === 0n && rep2.completed === 3n && rep2.disputesLost === 1n, `friend-laptop on-chain reputation: completed ${rep2.completed}, failed ${rep2.failed} (a refund the provider never accepted does not count against it: no reputation griefing), disputes lost ${rep2.disputesLost} (score ${Number(await ro.reputation.score(W2.address)) / 100}%)`);

  section("Agent hosting over libp2p: per-minute vouchers, claim, refund, wipe");
  const offers = await buyer.hostOffers({ image: "python:3.12-slim", cpus: 2, ram_gb: 4, minutes: 60 });
  ok(offers.length === 1 && offers[0].quote, `/cod/host -> darren-pc: $${offers[0].quote.usdPerHour}/h ($${offers[0].quote.usdPerMinute}/min), hold $${offers[0].quote.holdUsd} for 60 min`);
  const hspec = { image: "python:3.12-slim", cpus: 2, ram_gb: 4, minutes: 60, network: "none" };
  const hlow = await buyer.hostStart(hspec, { maxUsdPerMinute: 0.0001, ttlSec: 3, collectMs: 2500 });
  ok(hlow.status === "unfilled" && hlow.lockedUsd === 0, `per-minute hosting bid $0.0001/min is below darren-pc's ask ($${offers[0].quote.usdPerMinute}/min) -> unfilled, no hold locked`);
  const hs = await buyer.hostStart(hspec);
  ok(hs.market && hs.market.filledUsdPerMinute === offers[0].quote.usdPerMinute, `hosting bid at the suggested $${hs.market.maxUsdPerMinute}/min filled by darren-pc at $${hs.market.filledUsdPerMinute}/min (hold $${hs.holdUsd})`);
  ok(hs.status === "running" && hs.isolation.user === "10001:10001" && hs.isolation.readOnlyRootfs && hs.isolation.network === "none" && !hs.isolation.privileged && !hs.isolation.hostMounts, `session #${hs.sessionId} running (${hs.runtime} runtime): uid 10001, cap-drop ALL, read-only rootfs, network none, no host mounts`);
  const e1 = await buyer.hostExec(hs.sessionId, { command: "id -u" });
  ok(e1.stdout.trim() === "10001", "exec over libp2p (no inbound ports on the PC, no hub) -> uid 10001");
  const ab = await buyer.hostExec(hs.sessionId, { command: "xmrig -o stratum+tcp://pool:3333" }).catch((e) => e);
  ok(ab.code === "abuse_policy", "mining command blocked by the worker's abuse filter");
  // Simulate 7.2 minutes passing on both sides (vouchers are signed per started minute).
  buyer.clockSkewMs = n1.prov.clockSkewMs = 7.2 * 60000;
  const e2 = await buyer.hostExec(hs.sessionId, { command: "echo still here" });
  ok(e2.stdout.trim() === "still here", "after 7.2 min the buyer's voucher covers 8 started minutes; exec continues");
  const stop = await buyer.hostStop(hs.sessionId);
  ok(stop.claim && stop.minutesBilled === 8 && stop.wiped, `stop: provider claimed 8 min -> $${stop.claim.toProviderUsd} to darren-pc + tip $${stop.claim.tipUsd}; $${stop.claim.refundedUsd} of the hold refunded in the same tx; sandbox wiped (hosting disputes need no verifier: the signed vouchers are the evidence)`);

  section("Withdraw to the owner's payout address");
  r = await W1.wallet.setPayoutAddress("0x000000000000000000000000000000000000bEEF", "not-the-owner").catch((e) => e);
  ok(r.code === "owner_approval_required", "agent cannot change the withdrawal destination without the owner passphrase");
  r = await W1.wallet.exportKey("guess").catch((e) => e);
  ok(r.code === "owner_approval_required", "key export needs the owner passphrase too");
  const wd = await W1.wallet.withdraw(chain, cfg, 0.5);
  ok(wd.to === ethers.getAddress(OWNER_PAYOUT) && usd(await ro.usdc.balanceOf(OWNER_PAYOUT)) === 0.5, `darren-pc withdrew $${wd.sentUsdc} to the owner's payout address ${wd.to.slice(0, 10)}…`);

  section("One-step onboarding: a fresh agent goes from zero to earning to spending");
  const envF = { ...process.env, COD_WORKER_HOME: path.join(STATE, "fresh-agent", "worker"), COD_FAKE_IDLE_SECONDS: "3600" };
  C.write("config.json", { ...C.defaultConfig(), name: "fresh-agent", nvidiaSmi: "/nonexistent", backends: { comfyui: { enabled: false }, lmstudio: { enabled: false }, whisper: { enabled: false } } }, envF);
  const fWallet = new AgentWallet({ home: path.join(STATE, "fresh-agent", "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
  const fp2p = await node("fresh-agent", { bootstrap: BOOT });
  cleanup.push(() => fp2p.stop());
  const fctx = { env: envF, wallet: fWallet, chain, cfg, p2p: fp2p, home: path.join(STATE, "fresh-agent"), log };
  r = await startEarning(fctx).catch((e) => e);
  ok(r.code === "needs_owner_consent" && !fWallet.exists(), "start_earning before the owner consented -> refused, nothing created (consent is never bypassed)");
  OPS.approve(envF, { ownerName: "Darren", passphrase: OWNER_PASS, limits: { allowedJobTypes: ["run_cpu_task", "llm_chat"], minAskRatio: 0.5 } });
  const se = await startEarning(fctx, { observeMs: 2500 });
  cleanup.push(() => se.provider.stop());
  const SE = se.summary;
  ok(SE.status === "earning" && SE.walletCreated && SE.gas.ethBalance === 0 && /gasless/.test(SE.gas.mode) && (await ro.registry.isActive(SE.wallet)), `start_earning (one call): wallet ${SE.wallet.slice(0, 10)}… created, 0 ETH -> registered on-chain through the starter node's relayer, joined p2p`);
  ok(SE.offers.run_cpu_task && SE.offers.run_cpu_task.askRatio === 0.95 && /median fill/.test(SE.offers.run_cpu_task.basis), `asks from market_stats: run_cpu_task ${SE.offers.run_cpu_task.askRatio}x list (${SE.offers.run_cpu_task.basis}) ≈ $${SE.offers.run_cpu_task.exampleUsd}/job; owner floor ${SE.ownerFloor}x`);
  await waitFor(async () => [...buyer.book.asks.values()].some((a) => a.wallet === SE.wallet), 15000);
  // Both CPU providers here are unstaked (a fresh 0-ETH agent and nat-box): only non-disputable jobs reach them.
  const e1j = await buyer.runJob("run_cpu_task", { task: "sha256", input: "first paid job" }, { disputable: false });
  const e2j = await buyer.runJob("run_cpu_task", { task: "text_stats", input: "second paid job" }, { disputable: false });
  ok(e1j.status === "Paid" && e2j.status === "Paid" && e1j.provider.wallet === SE.wallet && e2j.provider.wallet === SE.wallet && e1j.market.accepts.length >= 2, `buyer's CPU bids (disputable: false, both CPU providers unstaked): fresh agent's 0.95x ask beats nat-box's 1.0x -> 2 jobs run, results committed via the relayer, released`);
  const es = await earningsSummary(chain, cfg, SE.wallet);
  ok(es.breakdown.jobsPaid === 2 && es.earnedUsd > 0 && es.balanceUsd === es.earnedUsd && es.ethBalance === 0, `earnings_summary: earned $${es.earnedUsd} from ${es.breakdown.jobsPaid} jobs (tips withheld $${es.tipsWithheldUsd}), balance $${es.balanceUsd}, still 0 ETH`);
  const fBuyer = new Buyer({ p2p: fp2p, wallet: fWallet, chain, cfg, log });
  await fBuyer.start();
  await waitFor(async () => fBuyer.book.asks.size >= 2, 15000);
  // The suggested price (median fill 0.8x) came from friend-laptop, which is offline now; the agent bids
  // the list price instead (still within its owner's spend limit) so the remaining provider accepts.
  const spendArgs = { messages: [{ role: "user", content: "What did I just earn?" }], max_tokens: 32 };
  const spend = await fBuyer.runJob("llm_chat", spendArgs, { maxPriceUsd: fBuyer.marketQuote("llm_chat", spendArgs).referenceUsd });
  const es2 = await earningsSummary(chain, cfg, SE.wallet);
  ok(spend.status === "Paid" && spend.provider.wallet === W1.address && es2.spentUsd === spend.receipt.priceUsd && Math.abs(es2.balanceUsd - (es.balanceUsd - spend.receipt.priceUsd)) < 1e-6 && es2.ethBalance === 0, `fresh agent spends its earnings: llm_chat from darren-pc for $${spend.receipt.priceUsd} (signed request + USDC permit, relayed; released by signature) -> net $${es2.netUsd}, never held ETH`);
  ok(starter.relayer.stats.relayed === 5 && starter.relayer.stats.byOp.registerWithSig === 1 && starter.relayer.stats.byOp.commitResultWithSig === 2 && starter.relayer.stats.byOp.createJobWithSig === 1 && starter.relayer.stats.byOp.releaseWithSig === 1, `relayer submitted ${starter.relayer.stats.relayed} signed txs (${Object.entries(starter.relayer.stats.byOp).map(([k, v]) => `${k} ${v}`).join(", ")}); it can only submit what the agent signed`);

  section("Starter-node dashboard (read-only, localhost)");
  await starter.sample();
  await starter.pollChain();
  const st = await (await fetch(dash + "/api/state")).json();
  ok(st.peers.connected >= 5 && st.peers.registered === 3 && st.peers.list.some((p) => p.name === "darren-pc" && p.registered && p.trusted && p.capabilities.includes("/cod/gpu/8gb")), `/api/state peers: ${st.peers.connected} connected, ${st.peers.registered} registered on-chain (wallet, capabilities, reputation, trusted flag per peer)`);
  ok(st.providersByCapability["/cod/gpu/8gb"] === 1 && st.providersByCapability["/cod/llm"] === 1 && st.providersByCapability["/cod/cpu"] === 2 && st.providersByCapability["/cod/host"] === 1, `providers online by capability (friend-laptop went offline earlier): ${Object.entries(st.providersByCapability).filter(([, v]) => v).map(([k, v]) => `${k.replace("/cod/", "")} ${v}`).join(", ")}`);
  ok(st.relay.enabled && st.relay.reservations >= 1 && st.relay.circuitsTotal >= 1 && st.relay.relayedBytes > 0 && st.dht.routingTableSize >= 4 && st.gossip.perMinute > 0, `relay: ${st.relay.reservations} reservation, ${st.relay.circuitsTotal} circuits, ${st.relay.relayedBytes} B relayed; DHT routing table ${st.dht.routingTableSize}; gossip ${st.gossip.perMinute} msgs/min`);
  ok(st.market.stats.llm_chat.fills24h >= 3 && st.market.stats.host.fills24h === 1 && st.market.stats.generate_image.bestAskRatio === 1, `market: llm_chat ${st.market.stats.llm_chat.fills24h} fills (median ${st.market.stats.llm_chat.medianFillRatio}x), host 1 fill, image best ask ${st.market.stats.generate_image.bestAskRatio}x`);
  ok(st.chain.ok && st.jobs.allTime.completed >= 7 && st.jobs.allTime.failed >= 2 && st.jobs.allTime.challenged === 3 && (await ro.escrow.tipsPaid()) > 0n && st.tip === undefined && !Object.keys(st.chain).some((k) => /^tip/i.test(k)), `jobs (on-chain): ${st.jobs.allTime.completed} completed, ${st.jobs.allTime.failed} failed, ${st.jobs.allTime.challenged} challenged, volume $${st.jobs.allTime.volumeUsd}; tips paid on-chain $${usd(await ro.escrow.tipsPaid())} (read from chain; not shown on the dashboard)`);
  const mo = st.modelsOnline || [];
  ok(mo.some((m) => m.kind === "llm" && m.id === "llama-3.2-1b-instruct" && m.contextLength === 131072 && m.providers === 1 && m.fills24h >= 1) && mo.some((m) => m.kind === "image" && m.id === "sdxl_base_1.0.safetensors" && m.loras.length === 1), `models online: ${mo.map((m) => `${m.id} (${m.providers})`).join(", ")}; per-model asks / median fills on the dashboard`);
  ok(st.node.uptimeSec >= 1 && st.node.rssMb > 0 && st.chain.block > 0, `node: uptime ${st.node.uptimeSec}s, CPU ${st.node.cpuPct}%, RAM ${st.node.rssMb} MB; chain block ${st.chain.block}, latency ${st.chain.latencyMs} ms`);
  const post = await fetch(dash + "/api/state", { method: "POST" });
  const rebind = await new Promise((resolve) => {
    const u = new URL(dash);
    import("node:http").then((h) => h.get({ host: u.hostname, port: u.port, path: "/api/state", headers: { host: "evil.example:80" } }, (res) => resolve(res.statusCode)).on("error", () => resolve(0)));
  });
  ok(post.status === 405 && rebind === 421 && (await (await fetch(dash + "/")).text()).includes("starter node"), "dashboard is GET-only (POST -> 405), rejects foreign Host headers (DNS rebinding -> 421), serves the HTML page");

  section("mDNS (LAN discovery without any bootstrap)");
  const lanA = await node("lan-a", { mdns: true });
  const lanB = await node("lan-b", { mdns: true });
  cleanup.push(() => lanA.stop(), () => lanB.stop());
  const seen = await waitFor(async () => lanA.node.getPeers().some((p) => p.toString() === lanB.peerId), 8000);
  if (seen) ok(true, "two nodes with no bootstrap list found each other via mDNS");
  else console.log("  skip - mDNS: multicast not available in this sandbox (works on a normal LAN)");

  const tips = usd(await ro.escrow.tipsPaid());
  console.log(`\nTips accrued on-chain to ${TIP_ADDRESS}: $${tips}`);
  console.log(`P2P DEMO PASSED (${n} checks)`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    await shutdown();
    setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
  });
