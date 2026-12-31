// App-layer bundled jobs (bundle v1): pack many small tasks into ONE JobEscrow job so gas is
// paid once per bundle instead of once per task. No contract changes required.
//
// Invariants:
// - specHash commits to the canonical JSON of the ordered task list: changing order, any task,
//   or any argument changes the on-chain specHash.
// - Payout is all-or-nothing: the provider runs every task in order and commits one result
//   containing results[] plus a canonical digest. Failure or expiry of any task aborts the
//   bundle without committing, so the buyer requeue path routes it to another provider.
// - Per-task prices are rounded individually to 6 decimals (micro-USDC) and summed in integer
//   micro-USDC so floating-point rounding cannot flip a net-of-gas profitability decision.
import { ethers } from "ethers";
import { S } from "./shared.js";
import { canonical, specHash, units, usd, CAP, capBitForTool } from "./chain.js";
import { netPayout, isBelowGasCost } from "./gas-cost.js";

export const BUNDLE_PROTO = "1.0";
export const BUNDLE_TOOL = "bundle";
export const MAX_BUNDLE_TASKS = 50;
export const MAX_BUNDLE_JOB_USD = 50;
export const BUNDLE_ALLOWED_TOOLS = [
  "generate_image",
  "upscale_image",
  "remove_background",
  "llm_chat",
  "transcribe_audio",
  "run_cpu_task",
];

const ALLOWED_SET = new Set(BUNDLE_ALLOWED_TOOLS);
const GPU_PRIORITY = [CAP.image, CAP.llm, CAP.audio, CAP.cpu];

export function maxBundleTasks() {
  const raw = Number(process.env.COD_BUNDLE_MAX_TASKS);
  if (Number.isFinite(raw) && raw >= 1) return Math.min(MAX_BUNDLE_TASKS, Math.floor(raw));
  return MAX_BUNDLE_TASKS;
}

const round6 = (x) => Math.round(Number(x) * 1e6) / 1e6;
const ceil6 = (x) => Math.ceil(Number(x) * 1e6 - 1e-6) / 1e6;

/**
 * Sum individual task prices in integer micro-USDC (6-decimal rounding per task).
 * Summing per-task micro-USDC avoids floating-point drift when deciding whether net payout covers gas.
 */
export function sumTaskPricesUnits(taskPricesUsd, { mode = "round6" } = {}) {
  if (!Array.isArray(taskPricesUsd)) throw new Error("taskPricesUsd must be an array");
  const fn = mode === "ceil6" ? ceil6 : round6;
  const perTaskUnits = [];
  const perTaskUsd = [];
  let totalUnits = 0n;
  for (let i = 0; i < taskPricesUsd.length; i++) {
    const raw = Number(taskPricesUsd[i]);
    if (!Number.isFinite(raw) || raw < 0) throw new Error("bad task price at index " + i);
    const rounded = fn(raw);
    const u = units(rounded);
    perTaskUnits.push(u);
    perTaskUsd.push(usd(u));
    totalUnits += u;
  }
  return { totalUnits, totalUsd: usd(totalUnits), perTaskUnits, perTaskUsd };
}

/** Validate and normalize an ordered list of tasks for a bundle. */
export function normalizeBundleTasks(tasks, pricing, { maxTasks = maxBundleTasks() } = {}) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw Object.assign(new Error("bundle requires at least 1 task"), { code: "bad_bundle" });
  }
  if (tasks.length > maxTasks) {
    throw Object.assign(new Error("bundle has " + tasks.length + " tasks, exceeding cap of " + maxTasks), { code: "bundle_too_large" });
  }
  return tasks.map((t, i) => {
    if (!t || typeof t !== "object" || Array.isArray(t)) {
      throw Object.assign(new Error("bundle task #" + i + " must be an object { tool, args }"), { code: "bad_bundle" });
    }
    const tool = String(t.tool || "");
    if (!ALLOWED_SET.has(tool)) {
      throw Object.assign(new Error("bundle task #" + i + ": unsupported tool \"" + tool + "\" (host and nested bundles are not allowed)"), { code: "bad_bundle" });
    }
    const norm = S.normalizeArgs(tool, t.args || {}, pricing);
    return { tool, args: norm };
  });
}

/** Deterministic on-chain capability bit for a bundle (uses bits providers already register on-chain). */
export function capBitForBundle(tasks = []) {
  if (!Array.isArray(tasks) || !tasks.length) return CAP.cpu;
  const bits = new Set(tasks.map((t) => capBitForTool(t.tool)));
  for (const b of GPU_PRIORITY) if (bits.has(b)) return b;
  return CAP.cpu;
}

/** On-chain capability bit for any job (single tool or bundle). */
export function capBitForJob(tool, args) {
  if (tool === BUNDLE_TOOL) return capBitForBundle(args && args.tasks);
  return capBitForTool(tool);
}

/** Primary tool representative for AdmissionGate resource & GPU-minute accounting. */
export function bundlePrimaryTool(tasks = []) {
  if (!Array.isArray(tasks) || !tasks.length) return "run_cpu_task";
  for (const pref of ["generate_image", "upscale_image", "remove_background", "llm_chat", "transcribe_audio", "run_cpu_task"]) {
    const hit = tasks.find((t) => t.tool === pref);
    if (hit) return hit.tool;
  }
  return tasks[0].tool;
}

/** Canonical specHash committing to the exact ordered task list. */
export function bundleSpecHash(tasks) {
  return specHash({ v: 1, kind: "bundle", tasks });
}

/** Canonical digest over the bundle specHash and ordered results array. */
export function bundleResultDigest(specHashHex, results) {
  return ethers.keccak256(ethers.toUtf8Bytes(canonical({ v: 1, kind: "bundle_result", specHash: specHashHex, results })));
}

/** Build the single committed result object for a completed bundle. */
export function buildBundleResult(specHashHex, results) {
  return {
    v: 1,
    kind: "bundle_result",
    specHash: specHashHex,
    taskCount: results.length,
    results,
    digest: bundleResultDigest(specHashHex, results),
  };
}

/** Verify the structural integrity and canonical digest of a bundle result envelope. */
export function verifyBundleEnvelope(specHashHex, expectedCount, result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return { ok: false, reason: "bundle result is not an object" };
  }
  if (result.kind !== "bundle_result" || result.v !== 1) {
    return { ok: false, reason: "unexpected bundle result kind or version" };
  }
  if (result.specHash !== specHashHex) {
    return { ok: false, reason: "bundle result specHash mismatch" };
  }
  if (!Array.isArray(result.results) || result.results.length !== expectedCount || result.taskCount !== expectedCount) {
    return { ok: false, reason: "expected " + expectedCount + " task results, got " + (Array.isArray(result.results) ? result.results.length : "none") };
  }
  const want = bundleResultDigest(specHashHex, result.results);
  if (result.digest !== want) {
    return { ok: false, reason: "bundle result digest mismatch" };
  }
  return { ok: true, digest: want };
}

/**
 * Evaluate whether a bundle of priced tasks clears commit gas after the 2% tip,
 * staying within task count and per-job USDC caps.
 *
 * commitCost is { wei: BigInt, ethUsd: number } (from gas-cost.js) or { costUsd: number }.
 */
export function evaluateBundleEconomics(taskPricesUsd, {
  commitCost = null,
  maxTasks = maxBundleTasks(),
  maxJobUsd = MAX_BUNDLE_JOB_USD,
  mode = "round6",
} = {}) {
  const prices = Array.isArray(taskPricesUsd) ? taskPricesUsd : [];
  if (prices.length === 0) {
    return { ok: false, reason: "empty_bundle", taskCount: 0, grossUnits: 0n, grossUsd: 0, netUnits: 0n, netUsd: 0, sumPerTaskNetUnits: 0n, sumPerTaskNetUsd: 0, commitCostUsd: 0, marginUsd: 0 };
  }
  const { totalUnits: grossUnits, totalUsd: grossUsd, perTaskUnits } = sumTaskPricesUnits(prices, { mode });
  const netUnits = netPayout(grossUnits);
  const netUsd = usd(netUnits);
  const sumPerTaskNetUnits = perTaskUnits.reduce((acc, u) => acc + netPayout(u), 0n);
  const sumPerTaskNetUsd = usd(sumPerTaskNetUnits);

  let costObj = null;
  let commitCostUsd = 0;
  if (commitCost && commitCost.wei != null && commitCost.ethUsd != null) {
    costObj = { wei: BigInt(commitCost.wei), ethUsd: Number(commitCost.ethUsd) };
    commitCostUsd = (Number(costObj.wei) / 1e18) * costObj.ethUsd;
  } else if (commitCost && Number.isFinite(Number(commitCost.costUsd)) && Number(commitCost.costUsd) >= 0) {
    const costMicro = units(round6(commitCost.costUsd));
    costObj = { wei: costMicro * 10n ** 12n, ethUsd: 1 };
    commitCostUsd = usd(costMicro);
  }

  const marginUsd = round6(netUsd - commitCostUsd);

  if (prices.length > maxTasks) {
    return { ok: false, reason: "exceeds_max_tasks", taskCount: prices.length, grossUnits, grossUsd, netUnits, netUsd, sumPerTaskNetUnits, sumPerTaskNetUsd, commitCostUsd, marginUsd };
  }
  if (grossUsd > maxJobUsd) {
    return { ok: false, reason: "exceeds_max_job_usd", taskCount: prices.length, grossUnits, grossUsd, netUnits, netUsd, sumPerTaskNetUnits, sumPerTaskNetUsd, commitCostUsd, marginUsd };
  }
  if (costObj) {
    const belowSingle = isBelowGasCost(grossUnits, costObj);
    const belowPerTask = sumPerTaskNetUnits * 10n ** 18n < costObj.wei * BigInt(Math.round(costObj.ethUsd * 1e6));
    if (belowSingle || belowPerTask) {
      return { ok: false, reason: "below_gas_cost", taskCount: prices.length, grossUnits, grossUsd, netUnits, netUsd, sumPerTaskNetUnits, sumPerTaskNetUsd, commitCostUsd, marginUsd };
    }
  }
  return { ok: true, reason: null, taskCount: prices.length, grossUnits, grossUsd, netUnits, netUsd, sumPerTaskNetUnits, sumPerTaskNetUsd, commitCostUsd, marginUsd };
}

/**
 * Recheck a bundle after one or more tasks drop out. If the remaining tasks no longer clear
 * commit gas, refill from reserveTasks (respecting maxTasks and maxJobUsd). If it still
 * cannot clear commit gas, reject the bundle instead of offering an unprofitable job.
 */
export function recheckOrRefillBundle(bundleTasks, reserveTasks = [], opts = {}) {
  const maxTasks = opts.maxTasks ?? maxBundleTasks();
  const maxJobUsd = opts.maxJobUsd ?? MAX_BUNDLE_JOB_USD;
  const priceOf = opts.priceOf || ((t) => Number(t.priceUsd));

  const current = [...bundleTasks];
  const reserve = [...reserveTasks];
  let econ = evaluateBundleEconomics(current.map(priceOf), { ...opts, maxTasks, maxJobUsd });
  if (econ.ok) return { status: "ok", tasks: current, refilled: 0, unusedReserve: reserve, economics: econ };
  if (econ.reason !== "below_gas_cost" && econ.reason !== "empty_bundle") {
    return { status: "rejected", reason: econ.reason, tasks: current, refilled: 0, unusedReserve: reserve, economics: econ };
  }

  let refilled = 0;
  const skipped = [];
  while (reserve.length > 0 && current.length < maxTasks) {
    const cand = reserve.shift();
    const trial = [...current, cand];
    const trialEcon = evaluateBundleEconomics(trial.map(priceOf), { ...opts, maxTasks, maxJobUsd });
    if (trialEcon.reason === "exceeds_max_job_usd") {
      skipped.push(cand);
      continue;
    }
    current.push(cand);
    refilled += 1;
    econ = trialEcon;
    if (econ.ok) {
      return { status: "refilled", tasks: current, refilled, unusedReserve: [...skipped, ...reserve], economics: econ };
    }
  }
  return { status: "rejected", reason: econ.reason || "below_gas_cost", tasks: current, refilled, unusedReserve: [...skipped, ...reserve], economics: econ };
}

/** Pack an ordered queue of priced tasks into gas-profitable bundles within maxTasks and maxJobUsd. */
export function sizeBundles(tasks, opts = {}) {
  const maxTasks = opts.maxTasks ?? maxBundleTasks();
  const maxJobUsd = opts.maxJobUsd ?? MAX_BUNDLE_JOB_USD;
  const priceOf = opts.priceOf || ((t) => Number(t.priceUsd));

  const bundles = [];
  let cur = [];
  for (const t of tasks) {
    const trial = [...cur, t];
    const trialGross = sumTaskPricesUnits(trial.map(priceOf), { mode: opts.mode }).totalUsd;
    if (cur.length > 0 && (trial.length > maxTasks || trialGross > maxJobUsd)) {
      const econ = evaluateBundleEconomics(cur.map(priceOf), { ...opts, maxTasks, maxJobUsd });
      bundles.push({ tasks: cur, economics: econ });
      cur = [t];
    } else {
      cur = trial;
    }
  }
  if (cur.length) {
    const econ = evaluateBundleEconomics(cur.map(priceOf), { ...opts, maxTasks, maxJobUsd });
    bundles.push({ tasks: cur, economics: econ });
  }
  const accepted = bundles.filter((b) => b.economics.ok);
  const rejected = bundles.filter((b) => !b.economics.ok);
  return { bundles: accepted, rejected };
}

/** Estimate gas savings when settling taskCount tasks in one escrow instead of taskCount escrows. */
export function estimateGasSavingsPerTask(taskCount, commitCostUsd) {
  const n = Math.max(1, Math.floor(Number(taskCount) || 1));
  const c = Math.max(0, Number(commitCostUsd) || 0);
  return {
    taskCount: n,
    commitCostUsd: c,
    unbundledTotalGasUsd: c * n,
    bundledTotalGasUsd: c,
    gasPerTaskUsd: c / n,
    savedTotalUsd: c * (n - 1),
    savedPerTaskUsd: c - c / n,
    reductionPct: ((n - 1) / n) * 100,
  };
}
