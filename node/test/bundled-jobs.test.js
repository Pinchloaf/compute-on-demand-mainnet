import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import {
  BUNDLE_PROTO,
  BUNDLE_TOOL,
  MAX_BUNDLE_TASKS,
  normalizeBundleTasks,
  bundleSpecHash,
  bundleResultDigest,
  buildBundleResult,
  verifyBundleEnvelope,
  sumTaskPricesUnits,
  evaluateBundleEconomics,
  recheckOrRefillBundle,
  sizeBundles,
  capBitForBundle,
  capBitForJob,
  estimateGasSavingsPerTask,
} from "../src/bundle.js";
import { CAP } from "../src/chain.js";
import { cleanOffer } from "../src/offer-shape.js";
import { MarketBook, reference, publicArgs, priceRef } from "../src/market.js";
import { signOffer } from "../src/sig.js";
import { judge } from "../src/verify.js";
import { Buyer } from "../src/buyer.js";
import { loadPricing, ROOT } from "../src/shared.js";
import { COMMIT_GAS, DEFAULT_ETH_USD } from "../src/gas-cost.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pricing = loadPricing();

test("bundle specHash commits to ordered task list, rejects >50 tasks and disallowed tools", () => {
  const t1 = { tool: "run_cpu_task", args: { task: "sha256", input: "alpha" } };
  const t2 = { tool: "run_cpu_task", args: { task: "sha256", input: "beta" } };
  const normA = normalizeBundleTasks([t1, t2], pricing);
  const normB = normalizeBundleTasks([t2, t1], pricing);
  const normAKeyOrder = normalizeBundleTasks([
    { tool: "run_cpu_task", args: { input: "alpha", task: "sha256" } },
    { tool: "run_cpu_task", args: { input: "beta", task: "sha256" } },
  ], pricing);

  assert.equal(bundleSpecHash(normA), bundleSpecHash(normAKeyOrder), "canonical JSON ignores key order");
  assert.notEqual(bundleSpecHash(normA), bundleSpecHash(normB), "specHash must commit to task order");

  assert.throws(() => normalizeBundleTasks([], pricing), /at least 1 task/);
  assert.throws(() => normalizeBundleTasks(Array.from({ length: MAX_BUNDLE_TASKS + 1 }, () => t1), pricing), /exceeding cap/);
  assert.throws(() => normalizeBundleTasks([{ tool: "host", args: {} }], pricing), /unsupported tool/);
  assert.throws(() => normalizeBundleTasks([{ tool: BUNDLE_TOOL, args: { tasks: [t1] } }], pricing), /unsupported tool/);
});

test("capBitForBundle picks deterministic on-chain capability bit without contract changes", () => {
  assert.equal(capBitForBundle([{ tool: "run_cpu_task" }]), CAP.cpu);
  assert.equal(capBitForBundle([{ tool: "run_cpu_task" }, { tool: "llm_chat" }]), CAP.llm);
  assert.equal(capBitForBundle([{ tool: "llm_chat" }, { tool: "generate_image" }]), CAP.image);
  assert.equal(capBitForJob(BUNDLE_TOOL, { tasks: [{ tool: "run_cpu_task" }] }), CAP.cpu);
  assert.equal(capBitForJob("llm_chat", {}), CAP.llm);
});

test("bundle result digest and G-10 deterministic replay verification are all-or-nothing", () => {
  const tasks = normalizeBundleTasks([
    { tool: "run_cpu_task", args: { task: "sha256", input: "one" } },
    { tool: "run_cpu_task", args: { task: "sha256", input: "two" } },
  ], pricing);
  const sh = bundleSpecHash(tasks);
  const results = [
    { type: "json", value: { sha256: "aaa" } },
    { type: "json", value: { sha256: "bbb" } },
  ];
  const env = buildBundleResult(sh, results);
  assert.equal(verifyBundleEnvelope(sh, 2, env).ok, true);

  // Tamper with one result without updating digest
  const badDigest = { ...env, results: [results[0], { type: "json", value: { sha256: "zzz" } }] };
  assert.equal(verifyBundleEnvelope(sh, 2, badDigest).ok, false);

  // G-10 replay judge: exact match passes
  const passVerdict = judge(BUNDLE_TOOL, { v: 1, tasks }, env, buildBundleResult(sh, results));
  assert.equal(passVerdict.providerCorrect, true);
  assert.equal(passVerdict.method, "bundle");

  // Single wrong task fails the whole bundle (all-or-nothing)
  const wrongMine = buildBundleResult(sh, [results[0], { type: "json", value: { sha256: "different" } }]);
  const failVerdict = judge(BUNDLE_TOOL, { v: 1, tasks }, env, wrongMine);
  assert.equal(failVerdict.providerCorrect, false);
  assert.equal(failVerdict.failedIndex, 1);
});

test("per-task 6-decimal rounding and net-of-gas sizing / refill / reject", () => {
  // 5 tasks @ $0.005 = $0.025 gross -> 2% tip = $0.0005 -> $0.0245 net >= $0.02 commit gas
  const econ5 = evaluateBundleEconomics([0.005, 0.005, 0.005, 0.005, 0.005], { commitCost: { costUsd: 0.02 } });
  assert.equal(econ5.ok, true);
  assert.equal(econ5.grossUsd, 0.025);
  assert.equal(econ5.netUsd, 0.0245);

  // One task drops out: 4 tasks @ $0.005 = $0.020 gross -> $0.0196 net < $0.02 commit gas
  const econ4 = evaluateBundleEconomics([0.005, 0.005, 0.005, 0.005], { commitCost: { costUsd: 0.02 } });
  assert.equal(econ4.ok, false);
  assert.equal(econ4.reason, "below_gas_cost");
  assert.equal(econ4.netUsd, 0.0196);

  // Refill from reserve tasks restores profitability
  const refilled = recheckOrRefillBundle(
    [{ priceUsd: 0.005 }, { priceUsd: 0.005 }, { priceUsd: 0.005 }, { priceUsd: 0.005 }],
    [{ priceUsd: 0.005 }, { priceUsd: 0.005 }],
    { commitCost: { costUsd: 0.02 } },
  );
  assert.equal(refilled.status, "refilled");
  assert.equal(refilled.refilled, 1);
  assert.equal(refilled.tasks.length, 5);
  assert.equal(refilled.unusedReserve.length, 1);

  // Reject if reserve is empty
  const rejected = recheckOrRefillBundle(
    [{ priceUsd: 0.005 }, { priceUsd: 0.005 }, { priceUsd: 0.005 }, { priceUsd: 0.005 }],
    [],
    { commitCost: { costUsd: 0.02 } },
  );
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.reason, "below_gas_cost");

  // Per-task 6-decimal rounding: summing 0.0000014 x 10 individually rounds each to 0.000001 (0.000010 total),
  // never 0.000014 from unrounded floating-point summation.
  const summed = sumTaskPricesUnits(Array(10).fill(0.0000014));
  assert.equal(summed.totalUnits, 10n);
  assert.equal(summed.totalUsd, 0.00001);

  // Pack queue into bundles capped by maxTasks and maxJobUsd
  const packed = sizeBundles(Array.from({ length: 12 }, (_, i) => ({ id: i, priceUsd: 0.005 })), {
    commitCost: { costUsd: 0.02 },
    maxTasks: 5,
  });
  assert.equal(packed.bundles.length, 2, "two full 5-task bundles clear gas");
  assert.equal(packed.rejected.length, 1, "leftover 2-task bundle rejected as below_gas_cost");
  assert.equal(packed.rejected[0].economics.reason, "below_gas_cost");
});

test("capability advertisement in cleanOffer and MarketBook ask/bid ingestion", async () => {
  const wallet = ethers.Wallet.createRandom();
  const offer = cleanOffer({
    kind: "offer",
    peerId: "12D3KooWBundleHost",
    wallet: wallet.address,
    ts: Date.now(),
    capabilities: ["/cod/tool/run_cpu_task"],
    tools: ["run_cpu_task"],
    bundleProto: BUNDLE_PROTO,
    bundleMaxTasks: MAX_BUNDLE_TASKS,
  });
  assert.equal(offer.bundleProto, BUNDLE_PROTO);
  assert.equal(offer.bundleMaxTasks, MAX_BUNDLE_TASKS);

  const book = new MarketBook({ pricing, chainId: 31337 });
  const ask = await signOffer(wallet, {
    v: 1,
    kind: "ask",
    peerId: "12D3KooWBundleHost",
    wallet: wallet.address,
    chainId: 31337,
    ratios: { run_cpu_task: 1.0 },
    models: {},
    trusted: false,
    bundleProto: BUNDLE_PROTO,
    bundleMaxTasks: MAX_BUNDLE_TASKS,
    ts: Date.now(),
  });
  assert.ok(book.ingest(ask, "12D3KooWBundleHost"));
  const bundleAsks = book.asksFor(BUNDLE_TOOL);
  assert.equal(bundleAsks.length, 1);
  assert.equal(bundleAsks[0].bundleProto, BUNDLE_PROTO);

  const tasks = [
    { tool: "run_cpu_task", args: { task: "sha256", input: "secret-1" } },
    { tool: "run_cpu_task", args: { task: "sha256", input: "secret-2" } },
  ];
  const ref = reference(pricing, BUNDLE_TOOL, { v: 1, tasks });
  const pub = publicArgs(BUNDLE_TOOL, ref.args);
  assert.equal(JSON.stringify(pub).includes("secret-1"), false, "private task inputs must not leak in publicArgs");
  const pref = priceRef(pricing, BUNDLE_TOOL, pub);
  assert.equal(pref.refUsd, ref.refUsd);
});

test("buyer.runBundle falls back to BatchRunner when no bundle-capable provider is available", async () => {
  const buyer = Object.create(Buyer.prototype);
  buyer.pricing = pricing;
  buyer.cfg = { chainId: 31337 };
  buyer.offers = new Map([
    ["12D3KooWLegacyHost", { peerId: "12D3KooWLegacyHost", wallet: "0x1111111111111111111111111111111111111111", tools: ["run_cpu_task"] }],
  ]);
  buyer.book = new MarketBook({ pricing, chainId: 31337 });
  buyer.failedProviders = new Map();

  let startedSpec = null;
  const fakeBatchRunner = {
    start(spec) { startedSpec = spec; return { batchId: "b_fallback_1" }; },
    async wait() {},
    get(id) { return { batchId: id, status: "done", results: [{ ok: 1 }, { ok: 2 }] }; },
  };

  const out = await buyer.runBundle([
    { tool: "run_cpu_task", args: { task: "sha256", input: "a" } },
    { tool: "run_cpu_task", args: { task: "sha256", input: "b" } },
  ], { batchRunner: fakeBatchRunner, fallback: true });

  assert.equal(out.status, "fallback");
  assert.equal(out.mode, "batch");
  assert.equal(out.fallbackReason, "no_bundle_providers");
  assert.equal(out.batchId, "b_fallback_1");
  assert.equal(startedSpec.pieces.length, 2);
});

test("bundle partial failure / expiry requeues whole bundle to a different provider", async () => {
  const buyer = Object.create(Buyer.prototype);
  buyer.pricing = pricing;
  buyer.cfg = { chainId: 31337 };
  buyer.log = () => {};
  buyer.failedProviders = new Map();
  buyer.offers = new Map([
    ["12D3KooWHostA", { peerId: "12D3KooWHostA", wallet: "0x1111111111111111111111111111111111111111", bundleProto: BUNDLE_PROTO }],
    ["12D3KooWHostB", { peerId: "12D3KooWHostB", wallet: "0x2222222222222222222222222222222222222222", bundleProto: BUNDLE_PROTO }],
  ]);
  buyer.book = new MarketBook({ pricing, chainId: 31337 });

  const tasks = [
    { tool: "run_cpu_task", args: { task: "sha256", input: "x" } },
    { tool: "run_cpu_task", args: { task: "sha256", input: "y" } },
  ];
  const norm = normalizeBundleTasks(tasks, pricing);
  const sh = bundleSpecHash(norm);
  const goodBundleRes = buildBundleResult(sh, [
    { type: "json", value: { sha256: "hash-x" } },
    { type: "json", value: { sha256: "hash-y" } },
  ]);

  buyer.jobs = new Map([
    ["101", { peer: { peerId: "12D3KooWHostA", wallet: "0x1111111111111111111111111111111111111111" } }],
  ]);
  buyer.retryReason = async (o) => o.runError || null;
  const seenExcludes = [];
  let attempt = 0;
  buyer._runJobSpread = async (tool, args, opts) => {
    attempt += 1;
    seenExcludes.push([...(opts.exclude || [])]);
    assert.equal(tool, BUNDLE_TOOL);
    if (attempt === 1) {
      // Host A fails mid-bundle (task #2 expired / timed out -> all-or-nothing abort, job stays Funded without commit)
      return {
        status: "Funded",
        jobId: "101",
        provider: "0x1111111111111111111111111111111111111111",
        priceUsd: 0.01,
        runError: "bundle deadline exceeded before task #1",
      };
    }
    return {
      status: "ok",
      jobId: "102",
      provider: "0x2222222222222222222222222222222222222222",
      priceUsd: 0.01,
      result: goodBundleRes,
    };
  };

  const out = await buyer.runBundle(tasks, { backoffMs: 1, retries: 2 });
  assert.equal(attempt, 2);
  assert.equal(out.status, "ok");
  assert.equal(out.mode, "bundle");
  assert.equal(out.jobId, "102");
  assert.equal(out.taskCount, 2);
  assert.equal(out.results.length, 2);
  assert.equal(out.retries.length, 1);
  assert.ok(seenExcludes[1].includes("0x1111111111111111111111111111111111111111"), "failed provider excluded on requeue");
});

test("offline fixture drop-in (node/test/fixtures/bundle-fixtures.json)", () => {
  const fpath = path.join(__dirname, "fixtures", "bundle-fixtures.json");
  const data = JSON.parse(fs.readFileSync(fpath, "utf8"));
  assert.ok(Array.isArray(data.cases) && data.cases.length >= 4);
  for (const c of data.cases) {
    if (c.kind === "economics") {
      const e = evaluateBundleEconomics(c.taskPricesUsd, { commitCost: { costUsd: c.commitCostUsd } });
      assert.equal(e.ok, c.expectOk, c.name);
      if (c.expectGrossUsd != null) assert.equal(e.grossUsd, c.expectGrossUsd, c.name);
      if (c.expectNetUsd != null) assert.equal(e.netUsd, c.expectNetUsd, c.name);
      if (c.expectReason != null) assert.equal(e.reason, c.expectReason, c.name);
    } else if (c.kind === "refill") {
      const r = recheckOrRefillBundle(
        c.bundlePricesUsd.map((p) => ({ priceUsd: p })),
        (c.reservePricesUsd || []).map((p) => ({ priceUsd: p })),
        { commitCost: { costUsd: c.commitCostUsd } },
      );
      assert.equal(r.status, c.expectStatus, c.name);
      if (c.expectRefilled != null) assert.equal(r.refilled, c.expectRefilled, c.name);
      if (c.expectFinalCount != null) assert.equal(r.tasks.length, c.expectFinalCount, c.name);
      if (c.expectReason != null) assert.equal(r.reason, c.expectReason, c.name);
    }
  }
});

test("gas savings helper matches COMMIT_GAS math", () => {
  const s = estimateGasSavingsPerTask(10, 0.002);
  assert.equal(s.taskCount, 10);
  assert.equal(s.bundledTotalGasUsd, 0.002);
  assert.ok(Math.abs(s.gasPerTaskUsd - 0.0002) < 1e-12);
  assert.equal(s.reductionPct, 90);
  assert.equal(COMMIT_GAS, 62_000n);
  assert.ok(DEFAULT_ETH_USD > 0);
});

test("MCP exposes run_bundle and agent-gate taint-gates it", async () => {
  const { PEER_DATA_TOOLS } = await import("../src/mcp.js");
  assert.equal(PEER_DATA_TOOLS.has("run_bundle"), true);
  const mcpSrc = fs.readFileSync(path.join(__dirname, "..", "src", "mcp.js"), "utf8");
  assert.ok(mcpSrc.includes('name: "run_bundle"'));
  const agSrc = fs.readFileSync(path.join(__dirname, "..", "src", "agent-gate.js"), "utf8");
  assert.ok(agSrc.includes('"run_bundle"'));
});
