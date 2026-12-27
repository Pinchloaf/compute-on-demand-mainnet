#!/usr/bin/env node
// Base mainnet deploy of Compute on Demand: Core + Governance (the same stack as Base Sepolia), with a full dry run
// against a local fork first.
//
//   Dry run (default; no real funds; only reads from the mainnet RPC, never sends to it):
//     node scripts/mainnet-deploy.mjs --fork --tip 0xTIP [--fork-url https://mainnet.base.org] [--safe 0xSAFE] [--sentinel 0xHOT]
//   Starts anvil --fork-url (chain id 8453), deploys the core set with the launch parameters, wires the launch-guard
//   arbiter (the Safe) and the REAL Base sequencer uptime feed, deploys the governance stack (mainnet profile, the Safe
//   as veto-only guardian for 12 months) and hands the core set to ParamRegistry. Then it verifies the wiring and runs a
//   smoke test with real-USDC balances (job, release, dispute with 3 verifiers, appeal window, limits, sentinel pause),
//   and prints gas + an ETH estimate at today's Base gas prices (L2 execution + L1 data fee).
//
//   Broadcast (REAL mainnet; only when Darren has said go):
//     COD_DEPLOYER_KEY=0x… COD_MAINNET_CONFIRM=deploy-base-mainnet COD_ALLOW_MAINNET=8453 \
//       node scripts/mainnet-deploy.mjs --broadcast --rpc https://mainnet.base.org --safe 0xSAFE --tip 0xTIP [--sentinel 0xHOT] [--confirmations 2]
//   --tip is REQUIRED: the mainnet tip / slash recipient (JobEscrow.tipRecipient + slashSink, Governor.tip, ReviewerBook.tip),
//   e.g. the 2-of-3 Safe. On --broadcast the Base Sepolia testnet tip wallet 0x9050…75b3 is refused.
//   Refuses unless the Safe is a deployed Safe with threshold >= 2, the deployer has enough ETH, the sequencer feed
//   answers "up", and both confirmation env vars are set. The deployer keeps ownership only until governance adopts the
//   set (same run), so there is NO Safe accept-ownership step: the Safe is the veto-only guardian (and the arbiter).
//   Writes networks/base/chain.json and networks/base/mainnet-verify.json (the post-deploy verification result).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { deployAll, contracts, USDC, TIP_ADDRESS, artifact } from "../src/chain.js";
import { SafeNonceManager } from "../src/wallet.js";
import { deployGovernance, PILOT_TIMES } from "../src/gov/deploy.js";
import { TIMES } from "../src/gov/decode.js";

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(fs.readFileSync(new URL(import.meta.url), "utf8").split("\n").slice(1, 22).map((l) => l.replace(/^\/\/ ?/, "")).join("\n"));
  process.exit(0);
}
const flag = (k) => { const i = args.indexOf("--" + k); return i < 0 ? null : args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : true; };
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const FOUNDRY = process.env.FOUNDRY_BIN || path.join(os.homedir(), ".foundry", "bin");
const MAINNET_RPC = flag("fork-url") || flag("rpc") || process.env.BASE_RPC_URL || "https://base-rpc.publicnode.com";
const USDC_BASE = USDC[8453];
const GAS_ORACLE = "0x420000000000000000000000000000000000000F"; // OP-stack GasPriceOracle (L1 data fee)
/** Chainlink L2 Sequencer Uptime Status Feed on Base mainnet (docs.chain.link). Base Sepolia has none (mock there). */
export const SEQUENCER_FEED_BASE = "0xBCF85224fc0756B9Fa45aA7892530B47e10b6433";
/** Base Sepolia (testnet) tip wallet: never a mainnet tip recipient. */
export const TESTNET_TIP_ADDRESS = TIP_ADDRESS;
/**
 * Parse the required --tip <address>. Returns the checksummed address or throws.
 * broadcast: also refuse the testnet tip wallet.
 */
export function parseTip(v, { broadcast = false } = {}) {
  if (v == null) throw new Error("--tip <address> is required (the mainnet tip / slash recipient, e.g. the 2-of-3 Safe)");
  if (v === true) throw new Error("--tip needs an address");
  if (!ethers.isAddress(v)) throw new Error(`--tip ${v} is not a valid Ethereum address`);
  const a = ethers.getAddress(v);
  if (a === ethers.ZeroAddress) throw new Error("--tip must not be the zero address");
  if (broadcast && eq(a, TESTNET_TIP_ADDRESS)) throw new Error(`--tip ${a} is the Base Sepolia testnet tip wallet; refusing to use it on Base mainnet`);
  return a;
}
export const GUARDIAN_LIFE_SEC = 365 * 86400; // GD3: about 12 months; the Safe may renounce earlier (10+ operators)
const CORE_CONTRACTS = ["ProviderRegistry", "Reputation", "JobEscrow", "PeerKeyVerifier", "QualityRatings", "VerdictAppeals"];
const GOV_CONTRACTS = ["Governor", "Timelock", "ParamRegistry", "ReleaseRegistry", "ReviewerBook", "StakeSnapshot"];

/** Launch parameters (see docs/mainnet-deploy.md). */
export const LAUNCH = {
  tipBps: 200, // 2% to TIP_ADDRESS
  minStakeUsdc: 0, // provider deposit optional (but needed for disputable jobs)
  verifierStakeUsdc: 5, // verifier deposit
  verifierMinAgeSec: 86400, // 1 day before a new verifier can be drawn
  providerDisputeStakeUsdc: 1, // deposit a provider needs for disputable jobs (or the verifier fee, if larger)
  limits: { maxJobUsdc: 50, maxSessionHoldUsdc: 50, maxEscrowBalanceUsdc: 10000, maxStakePerWalletUsdc: 100 },
  ratings: {}, // QualityRatings defaults: 0.01 / 5 / 20 / 1 USDC, 30 days
};
/** Governance (mainnet profile): design defaults = the contract floors (GD6 bonds 50 / 500 / 1,000 USDC). */
export const GOV_LAUNCH = { bonds: [50e6, 500e6, 1000e6].map(BigInt), fees: [2e6, 25e6].map(BigInt), minDepositUnits: 10_000_000n, guardianLifeSec: GUARDIAN_LIFE_SEC };

function startAnvil(forkUrl, port, block) {
  // Pinned a few blocks behind the tip: public load-balanced RPCs often don't know the newest block yet.
  const a = spawn(path.join(FOUNDRY, "anvil"), ["--fork-url", forkUrl, ...(block ? ["--fork-block-number", String(block)] : []), "--chain-id", "8453", "--port", String(port), "--silent", "--timeout", "60000", "--retries", "8"], { stdio: "ignore" });
  return a;
}
async function waitRpc(url, ms = 60000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { const p = new ethers.JsonRpcProvider(url, 8453, { staticNetwork: true }); await p.getBlockNumber(); return p; } catch { await new Promise((r) => setTimeout(r, 500)); }
  }
  throw new Error("anvil fork did not start");
}

/** Base mainnet gas: L2 price now + L1 data fee for each tx (GasPriceOracle.getL1Fee on the real chain). */
async function costOf(forkP, hashes) {
  const real = new ethers.JsonRpcProvider(MAINNET_RPC, 8453, { staticNetwork: true });
  const fee = await real.getFeeData();
  const l2Price = fee.gasPrice; // base + typical priority
  const oracle = new ethers.Contract(GAS_ORACLE, ["function getL1Fee(bytes) view returns (uint256)"], real);
  let gas = 0n, l2 = 0n, l1 = 0n;
  const rows = [];
  for (const h of hashes) {
    const [tx, rc] = await Promise.all([forkP.getTransaction(h), forkP.getTransactionReceipt(h)]);
    const unsigned = ethers.Transaction.from({ type: 2, chainId: 8453, nonce: tx.nonce, to: tx.to, data: tx.data, value: tx.value, gasLimit: tx.gasLimit, maxFeePerGas: tx.maxFeePerGas ?? tx.gasPrice, maxPriorityFeePerGas: tx.maxPriorityFeePerGas ?? 0n }).unsignedSerialized;
    const l1Fee = await oracle.getL1Fee(unsigned).catch(() => 0n);
    gas += rc.gasUsed; l2 += rc.gasUsed * l2Price; l1 += l1Fee;
    rows.push({ to: tx.to || "(create)", gasUsed: Number(rc.gasUsed), dataBytes: (tx.data.length - 2) / 2 });
  }
  return { txs: hashes.length, gasUsed: Number(gas), l2GasPriceGwei: Number(ethers.formatUnits(l2Price, "gwei")), l2Eth: ethers.formatEther(l2), l1Eth: ethers.formatEther(l1), totalEth: ethers.formatEther(l2 + l1), rows };
}

async function deployerTxs(p, from, fromBlock, toBlock) {
  const out = [];
  for (let b = fromBlock; b <= toBlock; b++) {
    const blk = await p.getBlock(b, true);
    for (const t of blk.prefetchedTransactions) if (t.from.toLowerCase() === from.toLowerCase()) out.push(t.hash);
  }
  return out;
}

async function safeInfo(p, safe) {
  const code = await p.getCode(safe);
  if (code === "0x") return { deployed: false };
  const s = new ethers.Contract(safe, ["function getThreshold() view returns (uint256)", "function getOwners() view returns (address[])", "function VERSION() view returns (string)"], p);
  const [threshold, owners, version] = await Promise.all([s.getThreshold().catch(() => null), s.getOwners().catch(() => null), s.VERSION().catch(() => null)]);
  return { deployed: true, threshold: threshold == null ? null : Number(threshold), owners, version };
}
const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const reason = (e) => e.reason || e.shortMessage || e.message;

/** The real sequencer feed must exist and say "up" (answer 0) before we wire it. */
async function sequencerFeedStatus(p, feed) {
  if ((await p.getCode(feed)) === "0x") return { ok: false, why: "no code at " + feed };
  const f = new ethers.Contract(feed, ["function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)", "function description() view returns (string)"], p);
  try {
    const [, answer, startedAt, updatedAt] = await f.latestRoundData();
    const description = await f.description().catch(() => "");
    return { ok: answer === 0n && startedAt > 0n, answer: Number(answer), startedAt: Number(startedAt), updatedAt: Number(updatedAt), description, why: answer === 0n ? "" : "sequencer reported down" };
  } catch (e) { return { ok: false, why: "feed did not answer: " + reason(e) }; }
}

/**
 * Deploy Core + Governance on the signer's chain (a local Base mainnet fork, or Base mainnet on --broadcast).
 * The deployer owns the core set only until deployGovernance hands it to ParamRegistry in the same run.
 */
export async function deployMainnetStack(signer, { safe, sentinel, feed = SEQUENCER_FEED_BASE, tipRecipient }) {
  const tipAddr = parseTip(tipRecipient ?? null);
  const me = await signer.getAddress();
  const env = { COD_ALLOW_MAINNET: "8453" }; // this script is the launch tool; --broadcast needs COD_ALLOW_MAINNET=8453 from the operator
  const core = await deployAll(signer, { owner: me, arbiter: safe, ...LAUNCH, tipRecipient: tipAddr, env });
  const reg = new ethers.Contract(core.registry, artifact("ProviderRegistry").abi, signer);
  const esc = new ethers.Contract(core.escrow, artifact("JobEscrow").abi, signer);
  core.peerVerifier = await reg.peerVerifier();
  await (await esc.setSequencerFeed(feed)).wait();
  core.sequencerFeed = await esc.sequencerFeed();
  core.sequencerFeedMock = false;
  core.arbiter = await esc.arbiter();
  const prev = process.env.COD_ALLOW_MAINNET;
  process.env.COD_ALLOW_MAINNET = "8453"; // deployGovernance reads process.env (assertSafeChain)
  let gov;
  try {
    // deployGovernance takes Governor.tip and ReviewerBook.tip from core.tipRecipient (= tipAddr).
    if (!eq(core.tipRecipient, tipAddr)) throw new Error(`core tipRecipient ${core.tipRecipient} != --tip ${tipAddr}`);
    gov = await deployGovernance(signer, core, { testnet: false, times: PILOT_TIMES, ...GOV_LAUNCH, guardian: safe, sentinel: sentinel || safe, canary: safe });
  } finally {
    if (prev === undefined) delete process.env.COD_ALLOW_MAINNET; else process.env.COD_ALLOW_MAINNET = prev;
  }
  return { ...core, owner: gov.params, pendingOwner: null, governance: gov, staleDrawReseeds: true };
}

/**
 * Read-only post-deploy verification of a Core + Governance mainnet set. Returns { ok, checks: [{ ok, what }] }.
 * expect: { safe, sentinel, tip } (optional). The tip defaults to cfg.tipRecipient (written by the deploy).
 */
export async function verifyMainnetStack(p, cfg, expect = {}) {
  const checks = [];
  const ck = (ok, what) => checks.push({ ok: !!ok, what });
  const A = (n) => artifact(n).abi;
  const g = cfg.governance || {};
  const safe = expect.safe || cfg.safe || g.guardian;
  const sentinel = expect.sentinel || cfg.sentinel || g.sentinel;
  ck(Number(cfg.chainId) === 8453, "chain id 8453");
  ck(eq(cfg.usdc, USDC_BASE), "real Base USDC " + USDC_BASE);
  for (const [k, n] of [["registry", "ProviderRegistry"], ["reputation", "Reputation"], ["escrow", "JobEscrow"], ["appeals", "VerdictAppeals"], ["ratings", "QualityRatings"], ["peerVerifier", "PeerKeyVerifier"], ["governor", "Governor"], ["timelock", "Timelock"], ["params", "ParamRegistry"], ["releases", "ReleaseRegistry"], ["book", "ReviewerBook"], ["snapshot", "StakeSnapshot"]]) {
    const a = cfg[k] || g[k];
    ck(a && (await p.getCode(a)) !== "0x", `${n} deployed at ${a}`);
  }
  const reg = new ethers.Contract(cfg.registry, A("ProviderRegistry"), p), rep = new ethers.Contract(cfg.reputation, A("Reputation"), p);
  const esc = new ethers.Contract(cfg.escrow, A("JobEscrow"), p), app = new ethers.Contract(cfg.appeals, A("VerdictAppeals"), p);
  ck(eq(await reg.peerVerifier(), cfg.peerVerifier), "PeerKeyVerifier set on the registry");
  ck(eq(await reg.appeals(), cfg.appeals) && eq(await app.escrow(), cfg.escrow), "VerdictAppeals linked to the registry and escrow");
  // Ownership: ParamRegistry owns the core set; nobody is pending; no legacy pauser.
  for (const [n, c] of [["ProviderRegistry", reg], ["Reputation", rep], ["JobEscrow", esc]]) {
    ck(eq(await c.owner(), g.params) && (await c.pendingOwner()) === ethers.ZeroAddress, `${n} owned by ParamRegistry (no pending owner)`);
  }
  ck((await esc.pauser()) === ethers.ZeroAddress && (await reg.pauser()) === ethers.ZeroAddress, "legacy pauser keys cleared (sentinel pause only)");
  ck(eq(await esc.arbiter(), safe), "launch-guard arbiter = the Safe");
  ck(await app.launchGuard(), "launch guard on (arbiter backstop until ended by governance)");
  ck(eq(await esc.sequencerFeed(), SEQUENCER_FEED_BASE) && cfg.sequencerFeedMock !== true, "real Base sequencer uptime feed wired (no mock)");
  // Launch parameters
  ck((await esc.tipBps()) === 200n, "tip 2%");
  // Tip / slash recipient: all four on-chain slots must equal the expected --tip (recorded as tipRecipient in chain.json).
  const tipWant = expect.tip || cfg.tipRecipient;
  const tipOk = !!tipWant && ethers.isAddress(tipWant) && !eq(tipWant, ethers.ZeroAddress);
  ck(tipOk, "tip recipient recorded (chain.json tipRecipient) = " + (tipWant || "(missing)"));
  ck(tipOk && !eq(tipWant, TESTNET_TIP_ADDRESS), "tip recipient is not the Base Sepolia testnet tip wallet " + TESTNET_TIP_ADDRESS);
  const govTip = new ethers.Contract(g.governor, A("Governor"), p), bookTip = new ethers.Contract(g.book, A("ReviewerBook"), p);
  for (const [what, c, f] of [["JobEscrow.tipRecipient()", esc, "tipRecipient"], ["JobEscrow.slashSink()", esc, "slashSink"], ["Governor.tip()", govTip, "tip"], ["ReviewerBook.tip()", bookTip, "tip"]]) {
    const got = await c[f]().catch(() => null);
    ck(tipOk && got && eq(got, tipWant), `${what} = tip recipient ${tipWant} (on-chain ${got})`);
  }
  ck((await esc.maxJobAmount()) === 50_000000n && (await esc.maxSessionHold()) === 50_000000n && (await esc.maxEscrowBalance()) === 10_000_000000n, "caps 50 USDC/job, 50 USDC/session, 10,000 USDC escrow");
  ck((await reg.maxStakePerWallet()) === 100_000000n, "stake cap 100 USDC per wallet");
  ck((await esc.providerDisputeStake()) === 1_000000n, "provider dispute deposit 1 USDC");
  ck((await reg.verifierStake()) === 5_000000n && (await reg.verifierMinAge()) === 86400n, "verifier deposit 5 USDC, min age 1 day");
  ck((await esc.minDisputeVerifiers()) === 3n, "a disputable job needs 3 eligible third-party verifiers");
  // Governance wiring (mainnet profile)
  ck(g.profile === "mainnet", "governance profile mainnet");
  const gov = new ethers.Contract(g.governor, A("Governor"), p), tl = new ethers.Contract(g.timelock, A("Timelock"), p);
  const pr = new ethers.Contract(g.params, A("ParamRegistry"), p), rr = new ethers.Contract(g.releases, A("ReleaseRegistry"), p);
  const book = new ethers.Contract(g.book, A("ReviewerBook"), p), snap = new ethers.Contract(g.snapshot, A("StakeSnapshot"), p);
  ck(!(await gov.testnet()) && !(await pr.testnet()), "Governor and ParamRegistry on the mainnet profile (not testnet)");
  for (const [n, c] of [["Governor", gov], ["ParamRegistry", pr], ["ReleaseRegistry", rr], ["ReviewerBook", book], ["StakeSnapshot", snap]]) ck((await c.admin()) === ethers.ZeroAddress, `${n} bootstrap admin cleared`);
  ck(eq(await gov.guardian(), safe) && (await gov.guardianActive()), "guardian = the Safe (veto-only) and active");
  const exp = Number(await gov.guardianExpiresAt());
  const dep = cfg.deployedAt ? Math.floor(Date.parse(cfg.deployedAt) / 1000) : exp - GUARDIAN_LIFE_SEC;
  ck(Math.abs(exp - dep - GUARDIAN_LIFE_SEC) < 86400, `guardian expires ~12 months after deploy (${new Date(exp * 1000).toISOString()})`);
  ck(eq(await gov.timelock(), g.timelock) && eq(await tl.governor(), g.governor) && eq(await gov.params(), g.params), "Governor <-> Timelock <-> ParamRegistry linked");
  ck(eq(await pr.timelock(), g.timelock) && eq(await pr.governor(), g.governor) && eq(await rr.timelock(), g.timelock), "ParamRegistry / ReleaseRegistry controlled by the Timelock");
  ck((await tl.minDelay()) === 86400n, "Timelock minimum delay 24 h");
  ck(eq(await pr.sentinel(), sentinel), "sentinel (72 h pause) = " + sentinel);
  ck(eq(await book.canaryKey(), safe), "canary key = the guardian (Safe)");
  ck(eq(await reg.snapshot(), g.snapshot) && eq(await snap.registry0(), cfg.registry), "StakeSnapshot wired to the registry (before anyone staked)");
  ck(eq(await gov.snapshot(), g.snapshot) && eq(await book.snapshot(), g.snapshot), "Governor and ReviewerBook read the StakeSnapshot");
  const bonds = await Promise.all([gov.bondS(), gov.bondR(), gov.bondG()]);
  ck(bonds.map(String).join() === GOV_LAUNCH.bonds.map(String).join(), "proposal bonds 50 / 500 / 1,000 USDC (S / R / G)");
  const times = await Promise.all(TIMES.map((_, i) => gov.times(i)));
  ck(times.map(Number).join() === PILOT_TIMES.join(), "governance times = mainnet pilot values (floors)");
  const [e0] = await pr.sets(0);
  ck(eq(e0, cfg.escrow) && (await pr.setCount()) === 1n, "ParamRegistry set 0 = this core set");
  if (safe) {
    const si = await safeInfo(p, safe);
    ck(si.deployed && si.threshold >= 2, `Safe ${safe} deployed with threshold >= 2 (${si.threshold}-of-${si.owners?.length})`);
  }
  return { ok: checks.every((c) => c.ok), checks };
}

async function forkDryRun() {
  const port = 18545 + Math.floor(Math.random() * 1000);
  const tip = Number(await (new ethers.JsonRpcProvider(MAINNET_RPC, 8453, { staticNetwork: true })).send("eth_blockNumber", []));
  const anvil = startAnvil(MAINNET_RPC, port, tip - 5);
  const url = `http://127.0.0.1:${port}`;
  const report = { mode: "fork dry run (Core + Governance)", forkOf: MAINNET_RPC.replace(/\/\/([^/]*)\/.*/, "//$1"), startedAt: new Date().toISOString(), checks: [] };
  const ok = (c, m) => { if (!c) throw new Error("FAILED: " + m); report.checks.push(m); console.log("  ok - " + m); };
  try {
    const p = await waitRpc(url);
    report.forkBlock = await p.getBlockNumber();
    const send = (m, a) => p.send(m, a);
    const signerOf = async (addr) => { await send("anvil_impersonateAccount", [addr]); await send("anvil_setBalance", [addr, "0x56BC75E2D63100000"]); return p.getSigner(addr); };
    const deployerAddr = flag("deployer") || ethers.Wallet.createRandom().address; // fresh address: same nonce/costs as a new deploy key
    // A real 2-of-3 Safe is not needed for the impersonated dry run; the broadcast rehearsal uses a real Safe v1.4.1.
    let safe = flag("safe") && flag("safe") !== true ? ethers.getAddress(flag("safe")) : null;
    if (!safe) {
      safe = ethers.getAddress("0x" + "5afe".repeat(10));
      // give the placeholder the shape verify expects: a Safe needs code; deploy a real one instead
      const FACT = "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67", SING = "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762", FALLBACK = "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99";
      const owners = [1, 2, 3].map(() => ethers.Wallet.createRandom().address);
      const init = new ethers.Interface(["function setup(address[],uint256,address,bytes,address,address,uint256,address)"]).encodeFunctionData("setup", [owners, 2, ethers.ZeroAddress, "0x", FALLBACK, ethers.ZeroAddress, 0, ethers.ZeroAddress]);
      const f = new ethers.Contract(FACT, ["function createProxyWithNonce(address,bytes,uint256) returns (address)", "event ProxyCreation(address indexed proxy, address singleton)"], await signerOf(deployerAddr));
      const rc = await (await f.createProxyWithNonce(SING, init, Date.now())).wait();
      safe = rc.logs.map((l) => { try { return f.interface.parseLog(l); } catch { return null; } }).find(Boolean).args.proxy;
    }
    const sentinel = flag("sentinel") && flag("sentinel") !== true ? ethers.getAddress(flag("sentinel")) : flag("pauser") && flag("pauser") !== true ? ethers.getAddress(flag("pauser")) : ethers.Wallet.createRandom().address;
    const tipAddr = parseTip(flag("tip"));
    const dep = await signerOf(deployerAddr);
    const bn = async () => Number(await send("eth_blockNumber", [])); // raw: ethers caches getBlockNumber
    const fs0 = await sequencerFeedStatus(p, SEQUENCER_FEED_BASE);
    ok(fs0.ok, `real Base sequencer uptime feed ${SEQUENCER_FEED_BASE} answers "${fs0.description}" = up (fork block ${report.forkBlock})`);
    const b0 = await bn();
    const cfg = await deployMainnetStack(dep, { safe, sentinel, tipRecipient: tipAddr });
    const b1 = await bn();
    const g = cfg.governance;
    report.deployed = { registry: cfg.registry, reputation: cfg.reputation, escrow: cfg.escrow, peerVerifier: cfg.peerVerifier, appeals: cfg.appeals, ratings: cfg.ratings, governor: g.governor, timelock: g.timelock, params: g.params, releases: g.releases, book: g.book, snapshot: g.snapshot, sequencerFeed: cfg.sequencerFeed, safe, sentinel, tipRecipient: tipAddr };
    console.log("  deployed: " + JSON.stringify(report.deployed));
    const v = await verifyMainnetStack(p, { ...cfg, safe, sentinel }, { safe, sentinel, tip: tipAddr });
    for (const c of v.checks) ok(c.ok, "verify: " + c.what);
    const hashes = await deployerTxs(p, deployerAddr, b0 + 1, b1);
    const c = contracts({ ...cfg, rpcUrl: url }, p);
    const gov = new ethers.Contract(g.governor, artifact("Governor").abi, p), pr = new ethers.Contract(g.params, artifact("ParamRegistry").abi, p);
    const safeS = await signerOf(safe);
    const rev = async (call) => call.then(() => "ok").catch(reason);

    // Real-USDC balances for test wallets (FiatToken balance slot 9).
    const usdc = new ethers.Contract(USDC_BASE, ["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)"], p);
    const fund = async (a, amt) => { const slot = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [a, 9])); await send("anvil_setStorageAt", [USDC_BASE, slot, ethers.toBeHex(amt, 32)]); };
    const W = {}; for (const k of ["buyer", "prov", "ver", "ver2", "ver3"]) { W[k] = ethers.Wallet.createRandom().address; await fund(W[k], 200_000000n); }
    ok((await usdc.balanceOf(W.buyer)) === 200_000000n, "fork test wallets funded with real-USDC balances (storage write, fork only)");
    const S = {}; for (const k in W) S[k] = await signerOf(W[k]);
    const as = (k, ct) => ct.connect(S[k]);
    await (await as("prov", usdc).approve(cfg.registry, 10_000000n)).wait();
    await (await as("prov", c.registry).register(ethers.hexlify(ethers.randomBytes(38)), "cpu", 10_000000n, 1n << 3n)).wait();
    // H1: a disputable job needs minDisputeVerifiers = 3 third-party verifiers, each with free stake >= the cover
    // 2 x job + 2 x bond = 22 USDC for a 10 USDC job. Stake cap is 100 USDC per wallet.
    const VERS = ["ver", "ver2", "ver3"];
    for (const k of VERS) {
      await (await as(k, usdc).approve(cfg.registry, 30_000000n)).wait();
      await (await as(k, c.registry).register(ethers.hexlify(ethers.randomBytes(38)), "cpu", 30_000000n, 1n << 3n)).wait();
    }
    await send("evm_increaseTime", [86401]); await send("evm_mine", []);
    await (await as("buyer", usdc).approve(cfg.escrow, ethers.MaxUint256)).wait();
    const now = async () => (await p.getBlock("latest")).timestamp;
    const job = async (amt) => { const r = await (await as("buyer", c.escrow).createJob(W.prov, amt, (await now()) + 3600, ethers.id("spec"), 3, false)).wait(); return r.logs.map((l) => { try { return c.escrow.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "JobCreated").args.id; };
    const tip0 = await usdc.balanceOf(tipAddr), pv0 = await usdc.balanceOf(W.prov);
    const j1 = await job(10_000000n);
    ok(await c.escrow.disputable(j1), "10 USDC job to a provider with a 10 USDC deposit is disputable (3 verifiers with >= 22 USDC free stake)");
    await (await as("prov", c.escrow).commitResult(j1, ethers.id("r"))).wait();
    await (await as("buyer", c.escrow).release(j1)).wait();
    ok((await usdc.balanceOf(W.prov)) - pv0 === 9_800000n && (await usdc.balanceOf(tipAddr)) - tip0 === 200000n, `release: provider +9.80 USDC, tip +0.20 USDC to the tip recipient ${tipAddr} (real USDC transfers)`);
    const j2 = await job(10_000000n);
    await (await as("prov", c.escrow).commitResult(j2, ethers.id("bad"))).wait();
    await (await as("buyer", c.escrow).challenge(j2)).wait();
    await send("evm_mine", []);
    await (await c.escrow.connect(S.buyer).assignVerifier(j2)).wait();
    const ch = await c.escrow.challenges(j2);
    const vk = VERS.find((k) => W[k] === ch.verifier) || null;
    const cover = 2n * 10_000000n + 2n * 1_000000n;
    ok(vk && (await c.registry.locked(ch.verifier)) === cover, "challenge: verifier drawn from the pool of aged staked wallets; its 22 USDC cover locked");
    const b0b = await usdc.balanceOf(W.buyer);
    await (await as(vk, c.escrow).submitVerdict(j2, false, ethers.ZeroHash)).wait();
    ok((await usdc.balanceOf(W.buyer)) - b0b === 11_000000n && (await c.registry.stakeOf(W.prov)) === 9_500000n, "provider wrong: buyer gets 10 + 1 bond back; 0.5 verifier fee slashed from the provider deposit");
    ok((await c.registry.locked(ch.verifier)) === cover, "after the verdict the verifier's cover stays locked through the appeal window");
    const appeals = new ethers.Contract(cfg.appeals, artifact("VerdictAppeals").abi, p);
    const [apOk] = await appeals.appealable(j2);
    ok(apOk, "the losing provider can appeal the verdict (VerdictAppeals)");
    let r = await as("buyer", c.escrow).createJob.staticCall(W.prov, 50_000001n, (await now()) + 3600, ethers.id("x"), 3, false).then(() => "ok").catch(reason);
    ok(r === "above launch limit", "a 50.000001 USDC job is refused (launch limit)");
    // Governance: the Safe is veto-only; it cannot change limits or own anything. Limits change only by staker vote.
    r = await rev(c.escrow.connect(safeS).setLimits.staticCall(100_000000n, 100_000000n, 20_000_000000n));
    ok(r !== "ok", `the Safe cannot change limits directly (setLimits -> "${r}")`);
    r = await rev(c.escrow.connect(dep).setLimits.staticCall(1n, 1n, 1n));
    const rDep = await rev(new ethers.Contract(cfg.escrow, ["function acceptOwnership()"], dep).acceptOwnership.staticCall());
    ok(r !== "ok" && rDep !== "ok", "the deployer key has no powers left after the hand-over to ParamRegistry");
    r = await rev(gov.connect(dep).veto.staticCall(ethers.ZeroHash));
    ok(r !== "ok", `only the guardian can veto (deployer veto -> "${r}")`);
    r = await rev(gov.connect(safeS).veto.staticCall(ethers.ZeroHash));
    ok(r !== "ok" && !/not guardian/.test(r), `the Safe is accepted as guardian; veto only applies to a queued proposal ("${r}")`);
    // Sentinel pause: 72 h, and the sentinel cannot lift it early (only a vote or expiry).
    const pz = await signerOf(sentinel);
    await (await pr.connect(pz).pause()).wait();
    r = await as("buyer", c.escrow).createJob.staticCall(W.prov, 1_000000n, (await now()) + 3600, ethers.id("x"), 3, false).then(() => "ok").catch(reason);
    const un = await rev(c.escrow.connect(pz).setPaused.staticCall(false));
    const un2 = await rev(pr.connect(safeS).unpause.staticCall());
    ok(r === "paused" && un !== "ok" && un2 !== "ok", "sentinel pauses new jobs; neither the sentinel nor the Safe can unpause directly (vote or 72 h expiry)");
    r = await rev(pr.connect(dep).pause.staticCall());
    ok(r !== "ok", "the deployer cannot pause");
    report.cost = await costOf(p, hashes);
    report.deploy = { ...cfg, rpcUrl: undefined };
    report.verify = v;
    ok(report.cost.txs > 0, `deployment: ${report.cost.txs} txs, ${report.cost.gasUsed.toLocaleString()} gas; at ${report.cost.l2GasPriceGwei} gwei L2 + L1 data fee = ${Number(report.cost.totalEth).toFixed(6)} ETH`);
    return report;
  } finally {
    anvil.kill("SIGTERM");
  }
}

async function broadcast() {
  if (process.env.COD_MAINNET_CONFIRM !== "deploy-base-mainnet") throw new Error("Refusing: set COD_MAINNET_CONFIRM=deploy-base-mainnet to broadcast to Base mainnet");
  if (process.env.COD_ALLOW_MAINNET !== "8453") throw new Error("Refusing: set COD_ALLOW_MAINNET=8453 (mainnet opt-in) to broadcast to Base mainnet");
  if (!process.env.COD_DEPLOYER_KEY) throw new Error("COD_DEPLOYER_KEY (a fresh deploy-only key) is required");
  for (const n of [...CORE_CONTRACTS, ...GOV_CONTRACTS])
    if (!artifact(n).bytecode) throw new Error(`${n}: no current forge build (contracts/artifacts missing or stale vs node/abi). Run: cd contracts && forge build && forge test`);
  if (fs.existsSync(path.join(REPO, "networks", "base", "chain.json")) && !flag("replace"))
    throw new Error("networks/base/chain.json already exists (a mainnet set is deployed). Move it to its \"deprecated\" list first, or pass --replace");
  const rpc = flag("rpc"); const safe = flag("safe");
  const sentinelFlag = flag("sentinel") || flag("pauser");
  if (!rpc || !ethers.isAddress(safe)) throw new Error("--rpc and --safe are required");
  if (sentinelFlag && !ethers.isAddress(sentinelFlag)) throw new Error("--sentinel must be an address");
  const sentinel = sentinelFlag ? ethers.getAddress(sentinelFlag) : ethers.getAddress(safe);
  const tipAddr = parseTip(flag("tip"), { broadcast: true });
  const p = new ethers.JsonRpcProvider(rpc, undefined, { cacheTimeout: -1 }); // no request cache: fresh nonces
  if (Number((await p.getNetwork()).chainId) !== 8453) throw new Error("not Base mainnet");
  // Base fees: ethers' default priority fee is 1 gwei, ~100x what Base needs (it would cost ~0.01 ETH instead of ~0.0001).
  // Use the node's suggested priority fee (capped by --max-priority-gwei, default 0.01) and maxFee = 2 x base + priority.
  // --confirmations N (default 1): wait for N blocks after each tx, so a load-balanced public RPC never estimates the next
  // step against a node that has not seen the previous one.
  const conf = Number(flag("confirmations") || 1);
  if (!Number.isInteger(conf) || conf < 1 || conf > 20) throw new Error("--confirmations must be 1..20");
  if (conf > 1) {
    const wait1 = ethers.TransactionResponse.prototype.wait;
    ethers.TransactionResponse.prototype.wait = function (c, t) { return wait1.call(this, Math.max(conf, c ?? 1), t); };
  }
  const capPrio = ethers.parseUnits(String(flag("max-priority-gwei") || "0.01"), "gwei");
  p.getFeeData = async () => {
    const base = (await p.getBlock("latest")).baseFeePerGas ?? 0n;
    let prio = BigInt(await p.send("eth_maxPriorityFeePerGas", []).catch(() => "0xf4240")); // fallback 0.001 gwei
    if (prio > capPrio) prio = capPrio;
    if (prio < 1000n) prio = 1000n;
    return new ethers.FeeData(base + prio, base * 2n + prio, prio);
  };
  const si = await safeInfo(p, safe);
  if (!si.deployed || !(si.threshold >= 2)) throw new Error(`--safe ${safe} is not a deployed Safe with threshold >= 2 (${JSON.stringify(si)})`);
  const feed = flag("sequencer-feed") && flag("sequencer-feed") !== true ? ethers.getAddress(flag("sequencer-feed")) : SEQUENCER_FEED_BASE;
  if (feed !== SEQUENCER_FEED_BASE && !flag("allow-other-feed")) throw new Error(`--sequencer-feed must be the Base mainnet feed ${SEQUENCER_FEED_BASE}`);
  const fst = await sequencerFeedStatus(p, feed);
  if (!fst.ok) throw new Error(`sequencer feed ${feed} not usable: ${fst.why}`);
  const w = new ethers.Wallet(process.env.COD_DEPLOYER_KEY, p);
  const bal = await p.getBalance(w.address);
  const need = ethers.parseEther(String(flag("min-eth") || "0.004"));
  if (bal < need) throw new Error(`deployer ${w.address} has ${ethers.formatEther(bal)} ETH; fund at least ${ethers.formatEther(need)} (see the dry-run estimate)`);
  const fd = await p.getFeeData();
  console.log(`Fees: base+priority ${ethers.formatUnits(fd.gasPrice, "gwei")} gwei (priority ${ethers.formatUnits(fd.maxPriorityFeePerGas, "gwei")}, max ${ethers.formatUnits(fd.maxFeePerGas, "gwei")})`);
  console.log(`Deploying Core + Governance to Base mainnet from ${w.address} (${ethers.formatEther(bal)} ETH); guardian/arbiter = Safe ${safe} (${si.threshold}-of-${si.owners.length}); sentinel ${sentinel}; tip/slash recipient ${tipAddr}`);
  // Explicit nonces (ethers would otherwise re-read the same pending nonce for back-to-back txs on a fast chain).
  const cfg = await deployMainnetStack(new SafeNonceManager(w), { safe, sentinel, feed, tipRecipient: tipAddr });
  const out = { rpcUrl: "https://base-rpc.publicnode.com", rpcUrls: ["https://mainnet.base.org"], ...cfg, network: "Base mainnet", launchLimits: LAUNCH.limits, verifierStakeUsdc: LAUNCH.verifierStakeUsdc, verifierMinAgeSec: LAUNCH.verifierMinAgeSec, providerDisputeStakeUsdc: LAUNCH.providerDisputeStakeUsdc, safe, sentinel, tipRecipient: tipAddr, crossCheckRpc: "https://mainnet.base.org", confirmations: 2, ownerNote: "Core contracts are owned by ParamRegistry (governance). The deployer kept no admin role; guardian (veto-only, expires after 12 months) and launch-guard arbiter = the Safe. No Safe accept-ownership step." };
  const dir = path.join(REPO, "networks", "base");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "chain.json"), JSON.stringify(out, null, 2) + "\n");
  const v = await verifyMainnetStack(p, out, { safe, sentinel, tip: tipAddr });
  fs.writeFileSync(path.join(dir, "mainnet-verify.json"), JSON.stringify(v, null, 2) + "\n");
  console.log(JSON.stringify(out, null, 2));
  for (const c of v.checks) console.log((c.ok ? "  ok - " : "  FAIL - ") + c.what);
  console.log(v.ok ? "Post-deploy verification PASSED (networks/base/mainnet-verify.json)" : "Post-deploy verification FAILED: see networks/base/mainnet-verify.json");
  if (!v.ok) process.exitCode = 2;
  console.log("Next: verify sources on Basescan; the Safe has nothing to accept (it is the guardian). Empty the deployer key.");
}

const main = async () => {
  if (flag("verify")) {
    const f = flag("chain") && flag("chain") !== true ? flag("chain") : path.join(REPO, "networks", "base", "chain.json");
    const cfg = JSON.parse(fs.readFileSync(f, "utf8"));
    const p = new ethers.JsonRpcProvider(flag("rpc") || cfg.rpcUrl, 8453, { staticNetwork: true });
    const v = await verifyMainnetStack(p, cfg, {});
    for (const c of v.checks) console.log((c.ok ? "  ok - " : "  FAIL - ") + c.what);
    console.log(v.ok ? "VERIFY PASSED" : "VERIFY FAILED");
    if (!v.ok) process.exitCode = 1;
    return;
  }
  if (flag("broadcast")) return broadcast();
  const r = await forkDryRun();
  const out = flag("out") && flag("out") !== true ? flag("out") : path.join(os.tmpdir(), "cod-mainnet-dryrun.json");
  fs.writeFileSync(out, JSON.stringify(r, null, 2));
  console.log(`\nFORK DRY RUN PASSED (${r.checks.length} checks). Report: ${out}`);
};
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) main().catch((e) => { console.error(e.message || e); process.exit(1); });
