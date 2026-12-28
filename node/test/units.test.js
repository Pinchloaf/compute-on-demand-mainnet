// Unit tests (no network): exact-model catalog + matching, per-model market stats/quotes,
// dispute judging (model mismatch, swap via similarity), tip bounds.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ethers } from "ethers";
import { modelCatalog, modelKeys, pickModel, unmet, paramsB, slug, imageFamily } from "../src/models.js";
import { capabilityKeys } from "../src/p2p.js";
import { MarketBook, reference, publicArgs } from "../src/market.js";
import { signOffer } from "../src/sig.js";
import { judge, textSimilarity } from "../src/verify.js";
import { checkTipBps, TIP_BPS, TIP_ADDRESS } from "../src/chain.js";
import { loadPricing, S } from "../src/shared.js";
import { shouldRelease, isEmptyLlmText } from "../src/buyer.js";
import { ResultStore, waitFor, waitMsOf, newRunId, DEFAULT_WAIT_SEC, safeResultId } from "../src/job-results.js";
import { startProgress, progressTokenOf, PROGRESS_INTERVAL_MS } from "../src/mcp.js";

const backends = {
  lmstudio: { ok: true, models: ["qwen2.5-7b-instruct", "llama-3.2-1b-instruct"], details: { "qwen2.5-7b-instruct": { quant: "Q4_K_M", contextLength: 32768, arch: "qwen2" }, "llama-3.2-1b-instruct": { quant: "Q8_0", contextLength: 131072, arch: "llama" } } },
  comfyui: { ok: true, features: ["txt2img"], models: ["sdxl_base_1.0.safetensors", "dreamshaper_8.safetensors", "flux1-dev-fp8.safetensors"], loras: ["detail_tweaker_xl.safetensors"] },
  whisper: { ok: true, models: ["whisper-large-v3"] },
};

test("model catalog: ids, params, quant, context, image family/resolution/LoRAs, DHT keys", () => {
  const cat = modelCatalog(backends, {}, { "qwen2.5-7b-instruct": 41.26 });
  assert.deepEqual(cat.llm[0], { id: "qwen2.5-7b-instruct", family: "qwen", paramsB: 7, quant: "Q4_K_M", contextLength: 32768, tokensPerSec: 41.3, supportsTools: true });
  assert.equal(cat.llm[1].paramsB, 1);
  assert.deepEqual(cat.image.map((m) => [m.family, m.maxResolution]), [["sdxl", 1536], ["sd1.5", 768], ["flux", 1536]]);
  assert.deepEqual(cat.image[0].loras, ["detail_tweaker_xl.safetensors"]);
  assert.deepEqual(cat.audio, [{ id: "whisper-large-v3" }]);
  assert.ok(modelKeys(cat).includes("/cod/llm/qwen2.5-7b-instruct") && modelKeys(cat).includes("/cod/image/flux1-dev-fp8") && modelKeys(cat).includes("/cod/audio/whisper-large-v3"));
  assert.ok(capabilityKeys({ runnable: ["llm_chat"], models: cat }).includes("/cod/llm/llama-3.2-1b-instruct"));
  // owner can restrict which models are offered
  const only = modelCatalog(backends, { backends: { lmstudio: { offerModels: ["qwen2.5-7b-instruct"] } } });
  assert.deepEqual(only.llm.map((m) => m.id), ["qwen2.5-7b-instruct"]);
  assert.equal(paramsB("mixtral-8x7b-instruct"), 56);
  assert.equal(slug("My Model/v2.gguf"), "my-model-v2");
  assert.equal(imageFamily("ponyDiffusionV6XL.safetensors"), "sdxl");
});

test("pickModel: exact model, constraints, image resolution", () => {
  const cat = modelCatalog(backends, {});
  assert.equal(pickModel(cat, "llm_chat", {}, {}).id, "qwen2.5-7b-instruct"); // first / default
  assert.equal(pickModel(cat, "llm_chat", {}, {}, { llm: "llama-3.2-1b-instruct" }).id, "llama-3.2-1b-instruct");
  assert.equal(pickModel(cat, "llm_chat", {}, { minContext: 100000 }).id, "llama-3.2-1b-instruct");
  assert.equal(pickModel(cat, "llm_chat", {}, { minParamsB: 7, quant: "q4_k_m" }).id, "qwen2.5-7b-instruct");
  assert.equal(pickModel(cat, "llm_chat", {}, { minParamsB: 70 }), null);
  assert.equal(pickModel(cat, "llm_chat", { model: "mistral-7b" }, {}), null);
  assert.equal(pickModel(cat, "generate_image", { width: 1024, height: 1024 }, { family: "flux" }).id, "flux1-dev-fp8.safetensors");
  assert.equal(pickModel(cat, "generate_image", { width: 1024, height: 1024 }, { model: "dreamshaper_8.safetensors" }), null); // sd1.5 max 768
  assert.equal(pickModel(cat, "run_cpu_task", {}, {}), null);
  assert.match(unmet(cat.llm[0], { minContext: 65536 }), /context/);
});

test("market: per-model stats and quotes from signed asks and fills", async () => {
  const pricing = loadPricing();
  const book = new MarketBook({ pricing, chainId: 31337 });
  const [p1, p2, buyer] = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
  const ask = (w, peerId, ratios, models) => signOffer(w, { v: 1, kind: "ask", peerId, wallet: w.address, chainId: 31337, ratios, models, trusted: true, ts: Date.now() });
  assert.ok(book.ingest(await ask(p1, "peerA", { llm_chat: 1, "llm_chat@llama-3.2-1b-instruct": 0.5 }, { llm_chat: ["qwen2.5-7b-instruct", "llama-3.2-1b-instruct"] }), "peerA"));
  assert.ok(book.ingest(await ask(p2, "peerB", { llm_chat: 0.8 }, { llm_chat: ["qwen2.5-7b-instruct"] }), "peerB"));
  const args = { messages: [{ role: "user", content: "hi" }], max_tokens: 64 };
  const ref = reference(pricing, "llm_chat", args);
  let n = 0;
  for (const [model, ratio] of [["qwen2.5-7b-instruct", 0.8], ["qwen2.5-7b-instruct", 0.9], ["llama-3.2-1b-instruct", 0.5]]) {
    const fill = await signOffer(buyer, { v: 1, kind: "fill", bidId: "b" + n++, tool: "llm_chat", model, priceUsd: ref.refUsd * ratio, price: publicArgs("llm_chat", { ...ref.args, model }), provider: p1.address, jobId: String(n), peerId: "buyerPeer", wallet: buyer.address, chainId: 31337, ts: Date.now() });
    assert.ok(book.ingest(fill, "buyerPeer"));
  }
  const st = book.stats("llm_chat").llm_chat;
  assert.equal(st.fills24h, 3);
  assert.equal(st.byModel["qwen2.5-7b-instruct"].providersAsking, 2);
  assert.equal(st.byModel["qwen2.5-7b-instruct"].medianFillRatio, 0.85);
  assert.equal(st.byModel["llama-3.2-1b-instruct"].bestAskRatio, 0.5); // per-model ask
  assert.equal(book.stats("llm_chat", { model: "llama-3.2-1b-instruct" }).llm_chat.fills24h, 1);
  const q = book.quote("llm_chat", args, { model: "qwen2.5-7b-instruct" });
  assert.equal(q.model, "qwen2.5-7b-instruct");
  assert.match(q.basis, /median of 2 qwen2.5-7b-instruct fill/);
  // the median (0.85) is above the cheapest qwen ask (0.8): suggestion stays at the median
  assert.ok(Math.abs(q.suggestedUsd - Math.ceil(ref.refUsd * 0.85 * 1e6) / 1e6) < 1e-9);
});

test("judge: model mismatch and model swap are provider-wrong; same model is correct", () => {
  const args = { model: "qwen2.5-7b-instruct", temperature: 0 }; // H3: a swap is only judged by comparison at temperature 0
  const mine = { type: "text", text: "gutufu sete penuki tucise napowa huru bavo", model: "qwen2.5-7b-instruct" };
  assert.equal(judge("llm_chat", args, { ...mine, model: "llama-3.2-1b-instruct" }, mine).method, "model");
  assert.equal(judge("llm_chat", args, { ...mine, model: "llama-3.2-1b-instruct" }, mine).providerCorrect, false);
  const swapped = { type: "text", text: "dafesu cade linitu nisebi huhulu tabi zumo", model: "qwen2.5-7b-instruct" }; // labelled right, other model's words
  assert.equal(judge("llm_chat", args, swapped, mine).providerCorrect, false);
  assert.equal(judge("llm_chat", args, mine, mine).providerCorrect, true);
  assert.equal(judge("llm_chat", { ...args, temperature: 0.7 }, swapped, mine).method, "not-verifiable", "sampled output is not judged by similarity");
  assert.equal(judge("llm_chat", { ...args, temperature: 0.7 }, { ...mine, model: "llama-3.2-1b-instruct" }, mine).providerCorrect, false, "a wrong model label still loses");
  assert.ok(textSimilarity("the quick brown fox", "the quick brown fox") > 0.99);
});

test("tip bounds: 0.5% floor, 10% cap, default 2%, new tip address", () => {
  assert.deepEqual(TIP_BPS, { min: 50, max: 1000, default: 200 });
  assert.equal(TIP_ADDRESS, "0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3");
  for (const bad of [0, 49, 1001, 1.5, NaN]) assert.throws(() => checkTipBps(bad));
  for (const good of [50, 200, 1000]) assert.equal(checkTipBps(good), good);
});

test("llm_chat: market reference() accepts message/prompt aliases and matches canonical messages", () => {
  const pricing = loadPricing();
  const canonical = { messages: [{ role: "user", content: "Write a haiku" }], max_tokens: 64 };
  const aliases = [
    { message: [{ role: "user", content: "Write a haiku" }], max_tokens: 64 },
    { message: "Write a haiku", max_tokens: 64 },
    { prompt: "Write a haiku", max_tokens: 64 },
    { messages: JSON.stringify([{ role: "user", content: "Write a haiku" }]), max_tokens: 64 },
  ];
  const ref = reference(pricing, "llm_chat", canonical);
  assert.deepEqual(ref.args.messages, canonical.messages);
  for (const args of aliases) {
    const r = reference(pricing, "llm_chat", args);
    assert.deepEqual(r.args.messages, canonical.messages, JSON.stringify(args));
    assert.equal(r.specHash, ref.specHash);
    assert.equal(r.refUsd, ref.refUsd);
  }
  assert.deepEqual(S.coerceLlmChatMessages({ content: "Write a haiku" }), canonical.messages);
});

test("llm_chat empty text is not auto-released; default max_tokens is 2048", () => {
  const pricing = loadPricing();
  assert.equal(S.DEFAULT_LLM_MAX_TOKENS, 2048);
  assert.equal(reference(pricing, "llm_chat", { messages: [{ role: "user", content: "hi" }] }).args.max_tokens, 2048);
  assert.equal(isEmptyLlmText({ type: "text", text: "" }), true);
  assert.equal(isEmptyLlmText({ type: "text", text: "   " }), true);
  assert.equal(isEmptyLlmText({ type: "text", text: "a haiku" }), false);
  assert.equal(shouldRelease("llm_chat", { type: "text", text: "" }, true), false);
  assert.equal(shouldRelease("llm_chat", { type: "text", text: "ok" }, true), true);
  assert.equal(shouldRelease("llm_chat", { type: "text", text: "ok" }, false), false);
  assert.equal(shouldRelease("run_cpu_task", { type: "json", value: {} }, true), true);
});

test("MCP progress notifications increase and stop; waitFor returns running then the late result is stored", async () => {
  assert.equal(DEFAULT_WAIT_SEC, 45);
  assert.equal(waitMsOf({}), 45000);
  assert.equal(waitMsOf({ wait_sec: 10 }), 10000);
  assert.equal(waitMsOf({ wait_sec: 0 }), 0);
  assert.equal(progressTokenOf({ _meta: { progressToken: "tok-1" } }), "tok-1");
  assert.equal(progressTokenOf({ arguments: {} }), null);

  const notes = [];
  const stop = startProgress((m) => notes.push(m), "tok-1", { name: "run_job", intervalMs: 20 });
  await new Promise((r) => setTimeout(r, 50));
  stop();
  assert.ok(notes.length >= 2);
  for (const n of notes) {
    assert.equal(n.method, "notifications/progress");
    assert.equal(n.params.progressToken, "tok-1");
    assert.equal(typeof n.params.progress, "number");
    assert.match(n.params.message, /run_job still running/);
    assert.equal(n.id, undefined);
  }
  const seq = notes.map((n) => n.params.progress);
  for (let i = 1; i < seq.length; i++) assert.ok(seq[i] > seq[i - 1], "progress must increase");
  const after = notes.length;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(notes.length, after, "progress stops after stop()");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-results-"));
  const store = new ResultStore(dir);
  const runId = newRunId();
  store.put({ runId, status: "running" });
  let resolve;
  const work = new Promise((r) => { resolve = r; }).then((value) => store.put({ runId, ...value }));
  const raced = await waitFor(work, 30, () => {
    const cur = store.get(runId);
    return { status: "running", runId, jobId: cur.jobId, bidId: cur.bidId, note: "call job_result" };
  });
  assert.equal(raced.timedOut, true);
  assert.equal(raced.value.status, "running");
  assert.equal(raced.value.runId, runId);
  store.put({ runId, jobId: "11", bidId: "babc", status: "Funded" });
  resolve({ status: "Paid", jobId: "11", bidId: "babc", result: { type: "text", text: "a haiku" } });
  await work;
  const fresh = new ResultStore(dir);
  for (const id of [runId, "11", "babc"]) {
    const rec = fresh.get(id);
    assert.equal(rec.status, "Paid", id);
    assert.equal(rec.result.text, "a haiku", id);
  }
  assert.equal(safeResultId("../etc/passwd"), null);
});


test("committed ABIs (node/abi) match the forge build, so a fresh clone runs without Foundry", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { ABI_DIR, CONTRACTS_DIR, artifact } = await import("../src/chain.js");
  for (const n of ["MockUSDC", "ProviderRegistry", "Reputation", "JobEscrow", "QualityRatings", "VerdictAppeals"]) {
    const committed = JSON.parse(fs.readFileSync(path.join(ABI_DIR, n + ".json"), "utf8")).abi;
    const built = path.join(CONTRACTS_DIR, "artifacts", n + ".sol", n + ".json");
    // A stale local build (older checkout, no forge to rebuild) is ignored by artifact(); only a current one must match.
    if (fs.existsSync(built) && !artifact(n).stale) assert.deepStrictEqual(committed, JSON.parse(fs.readFileSync(built, "utf8")).abi, `${n}: run npm run abi`);
    assert.ok(committed.length > 0);
  }
});

test("bid griefing: token buckets cap bids per peer / wallet and the total accept rate", async () => {
  const { TokenBuckets } = await import("../src/provider.js");
  const tb = new TokenBuckets();
  let ok = 0;
  for (let i = 0; i < 100; i++) if (tb.take("p:attacker", 10, 1, 1000)) ok++;
  assert.equal(ok, 10, "burst of 10 per peer");
  assert.equal(tb.take("p:attacker", 10, 1, 2000), true, "refills 1/s");
  assert.equal(tb.take("p:attacker", 10, 1, 2000), false);
  let total = 0;
  for (let i = 0; i < 100; i++) if (tb.take("*", 20, 5, 5000)) total++; // 100 fresh Sybil wallets at once
  assert.equal(total, 20);
});

test("mainnet gate: Base mainnet only with COD_ALLOW_MAINNET=8453; other mainnets never; Safe batches encode owner ops", async () => {
  const { assertSafeChain } = await import("../src/chain.js");
  const prov = (id) => ({ getNetwork: async () => ({ chainId: BigInt(id) }) });
  await assert.rejects(assertSafeChain(prov(8453), {}), /COD_ALLOW_MAINNET=8453/);
  assert.equal(await assertSafeChain(prov(8453), { COD_ALLOW_MAINNET: "8453" }), 8453);
  await assert.rejects(assertSafeChain(prov(1), { COD_ALLOW_MAINNET: "8453" }), /Refusing chain 1/, "Ethereum mainnet stays refused");
  await assert.rejects(assertSafeChain(prov(42161), { COD_ALLOW_MAINNET: "42161" }), /Refusing/);
  assert.equal(await assertSafeChain(prov(84532), {}), 84532);
  const { encodeOp, batch, ownerOps } = await import("../scripts/safe.mjs");
  const { ethers } = await import("ethers");
  const data = encodeOp("escrow", "setLimits", "100000000,100000000,20000000000");
  const dec = new ethers.Interface(["function setLimits(uint256,uint256,uint256)"]).decodeFunctionData("setLimits", data);
  assert.deepEqual(dec.map(String), ["100000000", "100000000", "20000000000"]);
  assert.throws(() => encodeOp("escrow", "setLimits", "1,2"), /takes 3 args/);
  const b = batch(8453, "0x" + "5afe".repeat(10), "t", [{ to: "0x" + "1".repeat(40), data }]);
  assert.equal(b.chainId, "8453");
  assert.equal(b.transactions[0].value, "0");
  assert.ok(ownerOps().escrow.includes("setLimits(uint256,uint256,uint256)") && ownerOps().registry.includes("setMaxStake(uint256)"));
});
