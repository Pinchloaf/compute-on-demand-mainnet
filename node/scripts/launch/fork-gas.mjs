#!/usr/bin/env node
// Phase 2 E-1 rehearsal: per-job gas on a LOCAL anvil fork of Base mainnet with real USDC and real gas prices.
//   node fork-gas.mjs [--fork-url https://mainnet.base.org] [--jobs 6] [--out fork-gas.json]
// Nothing is sent to the real chain: every tx goes to the local fork (127.0.0.1). Only reads touch the mainnet RPC
// (block number, fee history, priority fee). Wallets are random throwaways; USDC balances are fork storage writes.
// Measures, steady state (after the first warm-up job): direct path (buyer and provider pay their own gas) and the gasless
// relayer path (createJobWithSig + permit, commitResultWithSig, releaseWithSig), plus a hosting-style session
// (openSessionWithSig + claimSessionWithSig) that can carry many jobs between one buyer and one provider.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { ethers } from "ethers";
import { deployAll, contracts, USDC } from "../../src/chain.js";
const argv = process.argv.slice(2);
const flag = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const RPC = flag("--fork-url", "https://mainnet.base.org");
const JOBS = Number(flag("--jobs", 6));
const OUT = flag("--out", "fork-gas.json");
const FOUNDRY = process.env.FOUNDRY_BIN || path.join(os.homedir(), ".foundry", "bin");
const USDC_BASE = USDC[8453];
const ORACLE = "0x420000000000000000000000000000000000000F";
const CHAINLINK_ETH_USD = "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70"; // Base mainnet ETH/USD
const LAUNCH = { tipBps: 200, minStakeUsdc: 0, verifierStakeUsdc: 5, verifierMinAgeSec: 86400, providerDisputeStakeUsdc: 1, limits: { maxJobUsdc: 50, maxSessionHoldUsdc: 50, maxEscrowBalanceUsdc: 10000, maxStakePerWalletUsdc: 100 }, ratings: {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const real = new ethers.JsonRpcProvider(RPC, 8453, { staticNetwork: true });
const tipBlock = Number(await real.send("eth_blockNumber", []));
const port = 19545 + Math.floor(Math.random() * 1000);
const anvil = spawn(path.join(FOUNDRY, "anvil"), ["--fork-url", RPC, "--fork-block-number", String(tipBlock - 5), "--chain-id", "8453", "--port", String(port), "--host", "127.0.0.1", "--silent", "--timeout", "60000", "--retries", "8"], { stdio: "ignore" });
const url = `http://127.0.0.1:${port}`;
let p;
try {
  for (let i = 0; i < 120; i++) { try { p = new ethers.JsonRpcProvider(url, 8453, { staticNetwork: true }); await p.getBlockNumber(); break; } catch { p = null; await sleep(500); } }
  if (!p) throw Error("fork did not start");
  const send = (m, a) => p.send(m, a);
  const funded = async (w) => { await send("anvil_setBalance", [w.address, "0x56BC75E2D63100000"]); const m = new ethers.NonceManager(w.connect(p)); m.address = w.address; return m; };
  const fundUsdc = async (a, amt) => send("anvil_setStorageAt", [USDC_BASE, ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [a, 9])), ethers.toBeHex(amt, 32)]);
  const dep = await funded(ethers.Wallet.createRandom());
  const cfg = await deployAll(dep, { owner: dep.address, pauser: dep.address, ...LAUNCH, env: { COD_ALLOW_MAINNET: "8453" } });
  const c = contracts({ ...cfg, rpcUrl: url }, p);
  const W = {}; for (const k of ["buyer", "gbuyer", "sbuyer", "prov", "gprov", "relayer"]) W[k] = await funded(ethers.Wallet.createRandom());
  for (const k of ["buyer", "gbuyer", "sbuyer"]) await fundUsdc(W[k].address, 100_000000n);
  for (const k of ["prov", "gprov"]) await (await c.registry.connect(W[k]).register(ethers.hexlify(ethers.randomBytes(38)), "llm", 0, 1n << 1n)).wait();
  const now = async () => (await p.getBlock("latest")).timestamp;
  const rows = {}; const add = (k, rc, tx) => (rows[k] ||= []).push({ gas: Number(rc.gasUsed), data: tx.data, to: tx.to });
  const dom = { name: "CodJobEscrow", version: "1", chainId: 8453, verifyingContract: cfg.escrow };
  const usdc = new ethers.Contract(USDC_BASE, ["function nonces(address) view returns (uint256)", "function name() view returns (string)", "function approve(address,uint256) returns (bool)"], p);
  const usdcName = await usdc.name();
  const permit = async (w, value) => { const deadline = (await now()) + 86400; const nonce = await usdc.nonces(w.address); const s = ethers.Signature.from(await w.signTypedData({ name: usdcName, version: "2", chainId: 8453, verifyingContract: USDC_BASE }, { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] }, { owner: w.address, spender: cfg.escrow, value, nonce, deadline })); return [value, deadline, s.v, s.r, s.s]; };
  const idOf = (rc, ev) => rc.logs.map((l) => { try { return c.escrow.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === ev).args.id;
  const run = async (k, w, fn) => { const tx = await fn(); const rc = await tx.wait(); add(k, rc, tx); return rc; };
  const AMT = 500n; // $0.0005, the typical llm_chat price today
  // direct: one approve (amortized), then createJob, commitResult, release
  await run("direct.approve(once)", W.buyer, () => usdc.connect(W.buyer).approve(cfg.escrow, ethers.MaxUint256));
  for (let i = 0; i < JOBS; i++) {
    const rc = await run("direct.createJob", W.buyer, async () => c.escrow.connect(W.buyer).createJob(W.prov.address, AMT, (await now()) + 600, ethers.id("spec" + i), 1, false));
    const id = idOf(rc, "JobCreated");
    await run("direct.commitResult", W.prov, () => c.escrow.connect(W.prov).commitResult(id, ethers.id("r" + i)));
    await run("direct.release", W.buyer, () => c.escrow.connect(W.buyer).release(id));
  }
  // gasless: everything submitted by the relayer
  const JR = { JobRequest: [{ name: "buyer", type: "address" }, { name: "provider", type: "address" }, { name: "amount", type: "uint256" }, { name: "deadline", type: "uint256" }, { name: "specHash", type: "bytes32" }, { name: "capBit", type: "uint8" }, { name: "requireDisputable", type: "bool" }, { name: "maxRelayFee", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "expiry", type: "uint256" }] };
  for (let i = 0; i < JOBS; i++) {
    const deadline = (await now()) + 600, nonce = BigInt(ethers.hexlify(ethers.randomBytes(16))), spec = ethers.id("gspec" + i);
    const sig = await W.gbuyer.signTypedData(dom, JR, { buyer: W.gbuyer.address, provider: W.gprov.address, amount: AMT, deadline, specHash: spec, capBit: 1, requireDisputable: false, maxRelayFee: 0n, nonce, expiry: deadline });
    const pm = await permit(W.gbuyer, AMT);
    const rc = await run("gasless.createJobWithSig+permit", W.relayer, () => c.escrow.connect(W.relayer).createJobWithSig(W.gbuyer.address, W.gprov.address, AMT, deadline, spec, 1, false, 0n, nonce, deadline, sig, 0n, ...pm));
    const id = idOf(rc, "JobCreated");
    const rh = ethers.id("gr" + i);
    const csig = await W.gprov.signTypedData(dom, { CommitResult: [{ name: "id", type: "uint256" }, { name: "resultHash", type: "bytes32" }] }, { id, resultHash: rh });
    await run("gasless.commitResultWithSig", W.relayer, () => c.escrow.connect(W.relayer).commitResultWithSig(id, rh, csig));
    const rsig = await W.gbuyer.signTypedData(dom, { Release: [{ name: "id", type: "uint256" }] }, { id });
    await run("gasless.releaseWithSig", W.relayer, () => c.escrow.connect(W.relayer).releaseWithSig(id, rsig));
  }
  // session: one open + one claim, any number of jobs paid by off-chain vouchers in between
  for (let i = 0; i < 3; i++) {
    const hold = 50_000n, maxSeconds = 3600, nonce = BigInt(ethers.hexlify(ethers.randomBytes(16))), expiry = (await now()) + 600, spec = ethers.id("sess" + i);
    const sig = await W.sbuyer.signTypedData(dom, { SessionRequest: [{ name: "buyer", type: "address" }, { name: "provider", type: "address" }, { name: "hold", type: "uint256" }, { name: "maxSeconds", type: "uint256" }, { name: "specHash", type: "bytes32" }, { name: "nonce", type: "uint256" }, { name: "expiry", type: "uint256" }] }, { buyer: W.sbuyer.address, provider: W.gprov.address, hold, maxSeconds, specHash: spec, nonce, expiry });
    const pm = await permit(W.sbuyer, hold);
    const rc = await run("session.openSessionWithSig+permit", W.relayer, () => c.escrow.connect(W.relayer).openSessionWithSig(W.sbuyer.address, W.gprov.address, hold, maxSeconds, spec, nonce, expiry, sig, ...pm));
    const id = idOf(rc, "SessionOpened");
    const cum = 100n * AMT / 10n; // e.g. 10 jobs of $0.0005 = $0.005 (well under the hold)
    const vsig = await W.sbuyer.signTypedData(dom, { SessionVoucher: [{ name: "sessionId", type: "uint256" }, { name: "cumulativeAmount", type: "uint256" }] }, { sessionId: id, cumulativeAmount: cum });
    const psig = await W.gprov.signTypedData(dom, { ClaimSession: [{ name: "id", type: "uint256" }, { name: "cumulativeAmount", type: "uint256" }] }, { id, cumulativeAmount: cum });
    await run("session.claimSessionWithSig", W.relayer, () => c.escrow.connect(W.relayer).claimSessionWithSig(id, cum, vsig, psig));
  }
  // prices: L2 from the real chain (reads only), L1 data fee from the OP GasPriceOracle on the fork state, ETH/USD from Chainlink
  const hist = await real.send("eth_feeHistory", ["0x400", "latest", [50, 90]]);
  const base = hist.baseFeePerGas.map((x) => Number(BigInt(x))).sort((a, b) => a - b);
  const q = (a, f) => a[Math.min(a.length - 1, Math.floor(f * a.length))];
  const prio = Number(BigInt(await real.send("eth_maxPriorityFeePerGas", [])));
  const oracle = new ethers.Contract(ORACLE, ["function getL1Fee(bytes) view returns (uint256)"], p);
  const feed = new ethers.Contract(CHAINLINK_ETH_USD, ["function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)", "function decimals() view returns (uint8)"], p);
  const [, ans] = await feed.latestRoundData(); const ethUsd = Number(ans) / 10 ** Number(await feed.decimals());
  const med = (a) => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  const summary = {};
  for (const [k, list] of Object.entries(rows)) {
    const steady = list.length > 2 ? list.slice(1) : list;
    const l1 = [];
    for (const r of steady.slice(0, 3)) l1.push(Number(await oracle.getL1Fee(ethers.Transaction.from({ type: 2, chainId: 8453, nonce: 1, to: r.to, data: r.data, gasLimit: 500000, maxFeePerGas: 10n ** 7n, maxPriorityFeePerGas: 10n ** 6n }).unsignedSerialized)));
    summary[k] = { n: list.length, gasFirst: list[0].gas, gasSteady: med(steady.map((r) => r.gas)), l1FeeWei: med(l1) };
  }
  const out = { forkOf: RPC.replace(/\/\/([^/]*)\/.*/, "//$1"), forkBlock: tipBlock - 5, at: new Date().toISOString(), ethUsd, baseFeeWei: { p10: q(base, 0.1), p50: q(base, 0.5), p90: q(base, 0.9), max: base[base.length - 1], blocks: base.length }, priorityFeeWei: prio, summary };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  console.log(JSON.stringify(out, null, 1));
} finally {
  anvil.kill();
}
