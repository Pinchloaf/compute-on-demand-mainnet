// Lane G: deploy the governance stack over a freshly deployed core set (owned by the deployer) and hand the set to
// ParamRegistry. Order matters: the registry's StakeSnapshot must be wired BEFORE anyone stakes (voting weight is the
// minimum stake over the stake-age window, from checkpoints). The deployer keeps NO admin role afterwards (bootstrap()
// clears it); the guardian is veto-only and expires.
import { ethers } from "ethers";
import { artifact, assertSafeChain } from "../chain.js";
import { TIMES } from "./decode.js";

// Testnet SHORT constants (s): proposerAge, stakeAge, review S/R/G, vote S/R/G/F, timelock T0..T3, flag, grace, cooldown, swing, raiseInterval
export const TESTNET_TIMES = [600, 300, 300, 300, 300, 600, 600, 600, 600, 300, 300, 420, 600, 600, 1800, 300, 60, 300];
// Pilot values (design 4.1 / 2.1 doc values; = the mainnet floors): proposer age 30 d etc.
export const PILOT_TIMES = [30 * 86400, 7 * 86400, 2 * 86400, 5 * 86400, 7 * 86400, 3 * 86400, 5 * 86400, 7 * 86400, 5 * 86400, 86400, 2 * 86400, 7 * 86400, 14 * 86400, 30 * 86400, 14 * 86400, 3 * 86400, 86400, 7 * 86400];

async function deploy(signer, name, args) {
  const { abi, bytecode } = artifact(name);
  if (!bytecode) throw new Error("deploying " + name + " needs a current forge build");
  const c = await new ethers.ContractFactory(abi, bytecode, signer).deploy(...args);
  await c.waitForDeployment();
  return c;
}
const w = async (p) => (await p).wait();

/**
 * cfg: core set chain.json (registry, reputation, escrow, appeals, usdc, tipRecipient) owned by signer.
 * o: { testnet = true, times, bonds: [S,R,G] units, fees: [S,R] units, guardian, guardianLifeSec, sentinel, canary, minDepositUnits, minDelaySec }
 * Returns cfg.governance (addresses + params + tx hashes).
 */
export async function deployGovernance(signer, cfg, o = {}) {
  const chainId = await assertSafeChain(signer.provider);
  const testnet = o.testnet !== false;
  if (testnet && chainId === 8453) throw new Error("testnet governance profile on Base mainnet");
  const me = await signer.getAddress();
  const times = o.times || TESTNET_TIMES;
  const bonds = o.bonds || [50e6, 500e6, 1000e6].map(BigInt);
  const fees = o.fees || [2e6, 25e6].map(BigInt);
  const guardian = o.guardian || me, sentinel = o.sentinel || me, canary = o.canary || guardian;
  const tip = cfg.tipRecipient;
  const txs = {};
  const reg = new ethers.Contract(cfg.registry, artifact("ProviderRegistry").abi, signer);
  const esc = new ethers.Contract(cfg.escrow, artifact("JobEscrow").abi, signer);
  const rep = new ethers.Contract(cfg.reputation, artifact("Reputation").abi, signer);

  const snap = await deploy(signer, "StakeSnapshot", []);
  await w(reg.setSnapshot(await snap.getAddress()));
  const gov = await deploy(signer, "Governor", [cfg.usdc, testnet, guardian, o.guardianLifeSec ?? 365 * 86400, bonds, fees, times, tip]);
  const pr = await deploy(signer, "ParamRegistry", [testnet]);
  const rr = await deploy(signer, "ReleaseRegistry", []);
  const book = await deploy(signer, "ReviewerBook", [cfg.usdc, o.minDepositUnits ?? 10_000_000n]);
  const [G, P, R] = [await gov.getAddress(), await pr.getAddress(), await rr.getAddress()];
  const sel = (c, f) => c.interface.getFunction(f).selector;
  const pairs = [[P, sel(pr, "set")], [P, sel(pr, "endLaunchGuard")], [P, sel(pr, "extendPause")], [P, sel(pr, "unpause")], [P, sel(pr, "handOver")], [P, sel(pr, "unwire")], [R, sel(rr, "endorse")], [R, sel(rr, "revoke")], [R, sel(rr, "setSignerKey")], [G, sel(gov, "setTime")], [G, sel(gov, "applyFlag")]];
  const tl = await deploy(signer, "Timelock", [G, o.minDelaySec ?? (testnet ? 300 : 86400), pairs.map((x) => x[0]), pairs.map((x) => x[1])]);
  const T = await tl.getAddress(), S = await snap.getAddress(), B = await book.getAddress();
  await w(snap.bootstrap(cfg.registry, P, G));
  await w(gov.bootstrap(T, P, R, B, S, cfg.registry));
  await w(pr.bootstrap(T, G, S, R, sentinel, [cfg.escrow, cfg.registry, cfg.reputation, cfg.appeals]));
  await w(rr.bootstrap(T, G, P));
  await w(book.bootstrap(G, S, tip, canary));
  for (const c of [esc, reg, rep]) await w(c.transferOwnership(P));
  const ad = await pr.adopt(0);
  await ad.wait();
  txs.adopt = ad.hash;
  // A2-11 / A2-17: a partial or mis-ordered run must not leave any bootstrap admin, owner or legacy pauser behind
  for (const [n, c] of [["Governor", gov], ["ParamRegistry", pr], ["ReleaseRegistry", rr], ["ReviewerBook", book], ["StakeSnapshot", snap]]) {
    if ((await c.admin()) !== ethers.ZeroAddress) throw new Error("deployGovernance: " + n + ".admin() is not zero after bootstrap");
  }
  for (const [n, c] of [["JobEscrow", esc], ["ProviderRegistry", reg], ["Reputation", rep]]) {
    if ((await c.owner()).toLowerCase() !== P.toLowerCase()) throw new Error("deployGovernance: " + n + " is not owned by ParamRegistry");
  }
  for (const [n, c] of [["JobEscrow", esc], ["ProviderRegistry", reg]]) {
    if ((await c.pauser()) !== ethers.ZeroAddress) throw new Error("deployGovernance: " + n + ".pauser() survived the hand-over");
  }
  const block = await signer.provider.getBlockNumber();
  return {
    profile: testnet ? "testnet" : "mainnet", governor: G, timelock: T, params: P, releases: R, book: B, snapshot: S, guardian, guardianExpiresAt: Number(await gov.guardianExpiresAt()), sentinel, canary,
    bonds: bonds.map(String), fees: fees.map(String), minDeposit: String(o.minDepositUnits ?? 10_000_000n), times: Object.fromEntries(TIMES.map((k, i) => [k, times[i]])), fromBlock: block,
    deployTxs: { governor: gov.deploymentTransaction()?.hash, params: pr.deploymentTransaction()?.hash, releases: rr.deploymentTransaction()?.hash, book: book.deploymentTransaction()?.hash, snapshot: snap.deploymentTransaction()?.hash, timelock: tl.deploymentTransaction()?.hash, ...txs },
  };
}
