// Estimate what committing one result costs the provider, using only the configured chain RPC.
import { ethers } from "ethers";
import { PROTO } from "./p2p.js";

export const COMMIT_GAS = 62_000n;
export const DEFAULT_ETH_USD = 1600;
const ORACLE = "0x420000000000000000000000000000000000000F";
const ETH_USD_FEED = "0x71041dddad3595F9CEd3DcCFBe3D1F4b0a16Bb70";
const commitAbi = new ethers.Interface(["function commitResult(uint256 id, bytes32 resultHash)"]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function positive(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n < 1e9 ? n : null;
}

export function gasCostCheckEnabled(cfg) {
  if (process.env.COD_GAS_COST_CHECK === "1") return true;
  if (process.env.COD_GAS_COST_CHECK === "0") return false;
  return Number(cfg && cfg.chainId) === 8453; // real ETH; test networks use free test ETH
}

async function bounded(p, ms = 5000) {
  let t;
  try {
    return await Promise.race([p, new Promise((_, reject) => { t = setTimeout(() => reject(new Error("RPC timed out")), ms); })]);
  } finally { clearTimeout(t); }
}

async function ethUsd(gas) {
  const cfg = gas.cfg || {};
  const fixed = positive(process.env.COD_ETH_USD) ?? positive(cfg.ethUsd) ?? positive(process.env.COD_RELAY_ETH_USD);
  if (fixed) return fixed;
  const hit = gas._ethUsd;
  if (hit && Date.now() - hit.t < (hit.live ? 10 * 60e3 : 60e3)) return hit.v;
  let v = null;
  if (Number(cfg.chainId) === 8453) {
    try {
      const feed = new ethers.Contract(ETH_USD_FEED, ["function latestRoundData() view returns (uint80 roundId, int256 answer, uint256 startedAt, uint256 updatedAt, uint80 answeredInRound)"], gas.chain);
      const [, answer, , updatedAt] = await bounded(feed.latestRoundData());
      if (answer > 0n && Date.now() / 1000 - Number(updatedAt) < 3 * 86400) v = positive(Number(answer) / 1e8);
    } catch {}
  }
  gas._ethUsd = { t: Date.now(), v: v ?? DEFAULT_ETH_USD, live: v != null };
  return gas._ethUsd.v;
}

export async function commitCost(gas) {
  const now = Date.now();
  if (gas._commitCost && now - gas._commitCost.t < 15000) return gas._commitCost.p;
  const p = bounded((async () => {
    const cfg = gas.cfg || {};
    const chain = gas.chain;
    const price = BigInt(await chain.send("eth_gasPrice", []));
    let l1 = 0n;
    if ([8453, 84532].includes(Number(cfg.chainId))) {
      const data = commitAbi.encodeFunctionData("commitResult", [1_000_000n, ethers.id("commit result estimate")]);
      const tx = ethers.Transaction.from({ type: 2, chainId: Number(cfg.chainId), nonce: 1, to: cfg.escrow, data, gasLimit: 100_000n, maxFeePerGas: price, maxPriorityFeePerGas: 0n });
      const oracle = new ethers.Contract(ORACLE, ["function getL1Fee(bytes data) view returns (uint256)"], chain);
      l1 = BigInt(await oracle.getL1Fee(tx.unsignedSerialized));
    }
    return { wei: COMMIT_GAS * price + l1, ethUsd: await ethUsd(gas) };
  })());
  gas._commitCost = { t: now, p };
  p.catch(() => { if (gas._commitCost && gas._commitCost.p === p) gas._commitCost = null; });
  return p;
}

// Net USDC payout after the 2% tip (rounded up, as in the escrow contract).
export function netPayout(amount) {
  const a = BigInt(amount);
  return a - (a * 200n + 9999n) / 10000n;
}

export function isBelowGasCost(amount, cost) {
  return netPayout(amount) * 10n ** 18n < cost.wei * BigInt(Math.round(cost.ethUsd * 1e6));
}

async function reachableRelayer(gas) {
  const now = Date.now();
  if (gas._relayReach && now - gas._relayReach.t < 15000) return gas._relayReach.p;
  const p = (async () => {
    const cands = await bounded(gas.relayerCandidates(), 5000).catch(() => []);
    const live = cands.filter((r) => !((gas.badRelayers?.get(r.peerId) || 0) > Date.now()));
    for (const r of live.slice(0, 3)) {
      try {
        // Unsupported operation: the relayer answers without submitting anything or spending gas.
        await bounded(gas.p2p.request(r.peerId, PROTO.relay, { op: "ping", args: [] }, { addrs: r.addrs, timeoutMs: 3000 }), 3500);
        return true;
      } catch (e) {
        if (e && e.remote && e.code === "bad_op") return true;
      }
    }
    return false;
  })();
  gas._relayReach = { t: now, p };
  return p;
}

// Returns null when the job is acceptable, else the estimated costs for the decline log.
export async function belowGasCost(gas, amount) {
  if (!gas || !gas.chain || !gasCostCheckEnabled(gas.cfg)) return null;
  let cost;
  try {
    cost = await commitCost(gas);
  } catch (e) {
    gas.log?.("[gas] could not estimate commit cost: " + String(e && (e.shortMessage || e.message) || e).slice(0, 160));
    return null;
  }
  if (!isBelowGasCost(amount, cost)) return null;
  try {
    if ((await gas.gasless()) && (await reachableRelayer(gas))) return null;
  } catch {}
  return { net: netPayout(amount), costUsd: Number(cost.wei) / 1e18 * cost.ethUsd };
}

// Wait until the RPC used to send the release shows the provider's commitment.
export async function waitForRelease(escrow, id, { timeoutMs = 10000, initialMs = 300 } = {}) {
  const end = Date.now() + Math.max(0, timeoutMs);
  let delay = initialMs;
  for (;;) {
    let j = null, readError = null;
    try {
      j = await bounded(escrow.jobs(id), Math.max(1, Math.min(5000, end - Date.now())));
    } catch (e) { readError = e; }
    if (j) {
      const st = Number(j.status);
      if (st === 2) return j;
      if (st !== 0 && st !== 1) throw Object.assign(new Error("job #" + id + " cannot be released: escrow status is " + st), { code: "not_committed", jobId: String(id) });
    }
    const left = end - Date.now();
    if (left <= 0) throw Object.assign(new Error("job #" + id + ": commitment not visible on this RPC; payment not released"), { code: "not_final", jobId: String(id), cause: readError || undefined });
    await sleep(Math.min(delay, left));
    delay = Math.min(delay * 2, 2000);
  }
}
