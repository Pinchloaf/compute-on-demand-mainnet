import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { S, loadPricing } from "../src/shared.js";
import { specHash } from "../src/chain.js";
import { reference, publicArgs } from "../src/market.js";
import { isEmptyLlmText, shouldRelease, Buyer } from "../src/buyer.js";
import { plausible } from "../src/audit.js";
import { judge } from "../src/verify.js";
import { cleanOffer } from "../src/offer-shape.js";
import { modelCatalog, normalizeWant, unmet, inferSupportsTools } from "../src/models.js";
import { createOpenAiProxy, ProxySpendLedger, openclawConfigSnippet } from "../src/easy/proxy.js";
import { createCodNode, PROTO } from "../src/p2p.js";
import * as SEAL from "../src/seal.js";

const pricing = loadPricing();

test("Phase 1: all 5 empty-result validation sites accept tool_calls with empty text and reject empty without tool_calls", () => {
  const toolResult = {
    type: "text",
    text: "",
    model: "qwen2.5-7b-instruct",
    finish_reason: "tool_calls",
    tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } }],
    usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
  };
  const emptyResult = { type: "text", text: "   ", model: "qwen2.5-7b-instruct", finish_reason: "stop" };

  // 1. safety.validateResult
  assert.equal(S.validateResult("llm_chat", {}, toolResult, pricing).ok, true);
  assert.equal(S.validateResult("llm_chat", {}, { ...toolResult, tool_calls: [{ bad: true }] }, pricing).ok, false);

  // 2. buyer.isEmptyLlmText & shouldRelease
  assert.equal(isEmptyLlmText(toolResult), false);
  assert.equal(shouldRelease("llm_chat", toolResult, true), true);
  assert.equal(isEmptyLlmText(emptyResult), true);
  assert.equal(shouldRelease("llm_chat", emptyResult, true), false);

  // 3. audit.plausible
  assert.equal(plausible("llm_chat", {}, toolResult).ok, true);
  assert.equal(plausible("llm_chat", {}, emptyResult).ok, false);

  // 4. verify.judge (temperature = 0 and temperature > 0)
  const j0 = judge("llm_chat", { temperature: 0 }, toolResult, { ...toolResult });
  assert.equal(j0.providerCorrect, true);
  const j0Diff = judge("llm_chat", { temperature: 0 }, toolResult, {
    ...toolResult,
    tool_calls: [{ id: "call_2", type: "function", function: { name: "other_fn", arguments: "{}" } }],
  });
  assert.equal(j0Diff.providerCorrect, false);
  const jSampled = judge("llm_chat", { temperature: 0.7 }, toolResult, emptyResult);
  assert.equal(jSampled.providerCorrect, true);
  const jEmpty = judge("llm_chat", { temperature: 0.7 }, emptyResult, emptyResult);
  assert.equal(jEmpty.providerCorrect, false);
});

test("Phase 1: specHash determinism across buyer and provider for v1.1 tools, and v1.0 backwards compatibility", () => {
  const rawArgs = {
    messages: [
      { role: "user", content: "Check disk" },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "df", arguments: { path: "/" } } }] },
      { role: "tool", tool_call_id: "c1", content: "50% free" },
    ],
    tools: [{ type: "function", function: { name: "df", description: "Disk free", parameters: { type: "object", properties: { path: { type: "string" } } } } }],
    tool_choice: "auto",
    max_tokens: 512,
    temperature: 0,
    model: "qwen2.5-7b-instruct",
  };
  const buyerRef = reference(pricing, "llm_chat", rawArgs);
  const providerRef = reference(pricing, "llm_chat", buyerRef.args);
  assert.equal(buyerRef.specHash, providerRef.specHash);
  assert.equal(buyerRef.specHash, specHash({ tool: "llm_chat", args: providerRef.args }));
  const pub = publicArgs("llm_chat", buyerRef.args);
  assert.ok(pub.input_chars > 50);
  assert.equal("tools" in pub, false); // tools never leak onto public gossip
});

test("Phase 2: offer-shape & models.js advertise supportsTools, llmProto, llmStream while preserving COD-23 cluster fields", () => {
  const cat = modelCatalog(
    {
      lmstudio: {
        ok: true,
        models: ["qwen2.5-7b-instruct", "tiny-1.5b-chat", "llama-3.1-8b-base"],
        details: { "qwen2.5-7b-instruct": { contextLength: 32768 } },
        cluster: { nodes: 2, label: "home-split" },
      },
    },
    {},
    {}
  );
  assert.equal(cat.llm[0].supportsTools, true);
  assert.equal(cat.llm[0].cluster.nodes, 2);
  assert.equal(cat.llm[1].supportsTools, false); // < 3B
  assert.equal(cat.llm[2].supportsTools, false); // -base
  assert.equal(inferSupportsTools("custom-model", null, { toolModels: { "custom-model": true } }), true);

  const want = normalizeWant({ tools: true, minParamsB: 7, llmProto: "1.1" });
  assert.equal(unmet(cat.llm[0], want), null);
  assert.match(unmet(cat.llm[1], want), /params|tools/);
  assert.match(unmet(cat.llm[2], want), /does not support tools/);

  const cleaned = cleanOffer({
    kind: "offer",
    peerId: "12D3KooWTest",
    wallet: "0x0000000000000000000000000000000000000001",
    ts: Date.now(),
    llmProto: "1.1",
    llmStream: true,
    models: cat,
  });
  assert.equal(cleaned.llmProto, "1.1");
  assert.equal(cleaned.llmStream, true);
  assert.equal(cleaned.models.llm[0].supportsTools, true);
  assert.equal(cleaned.models.llm[0].cluster.nodes, 2);
});

test("Proxy security: mainnet guard, loopback-only enforcement, bearer auth, Host/Origin CSRF checks, spend caps", async () => {
  const mockBuyer = {
    cfg: { chainId: 84532 },
    offers: new Map(),
    discover: async () => [],
    runJob: async () => ({}),
  };

  // 1. Base mainnet refused unless COD_ALLOW_MAINNET=8453; allowed with it
  assert.throws(
    () => createOpenAiProxy({ buyer: mockBuyer, chainId: 8453, env: {} }),
    (e) => e.code === "mainnet_refused" && /COD_ALLOW_MAINNET=8453/.test(e.message)
  );
  for (const bad of [{ COD_ALLOW_MAINNET: "1" }, { COD_PROXY_ALLOW_MAINNET: "1" }, { COD_ALLOW_MAINNET: "true" }]) {
    assert.throws(
      () => createOpenAiProxy({ buyer: mockBuyer, chainId: 8453, env: bad }),
      (e) => e.code === "mainnet_refused",
      `must refuse with ${JSON.stringify(bad)}`
    );
  }
  const allowedMainnet = createOpenAiProxy({ buyer: mockBuyer, chainId: 8453, env: { COD_ALLOW_MAINNET: "8453" } });
  assert.ok(allowedMainnet);
  // other mainnets stay refused even with the Base opt-in
  for (const other of [1, 10, 42161, 137]) {
    assert.throws(
      () => createOpenAiProxy({ buyer: mockBuyer, chainId: other, env: { COD_ALLOW_MAINNET: "8453" } }),
      (e) => e.code === "mainnet_refused"
    );
  }

  // 2. Non-loopback refused without allowLan
  assert.throws(
    () => createOpenAiProxy({ buyer: mockBuyer, chainId: 84532, host: "0.0.0.0" }),
    (e) => e.code === "not_loopback"
  );

  // 3. Start proxy on ephemeral loopback port and test auth, Host, Origin, spend caps
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-proxy-test-"));
  let runCalls = 0;
  const offers = new Map([
    ["peerV11", {
      peerId: "peerV11",
      wallet: "0x0000000000000000000000000000000000000011",
      addrs: [],
      ts: Date.now(),
      llmProto: "1.1",
      llmStream: false,
      models: { llm: [{ id: "qwen2.5-7b-instruct", family: "qwen", paramsB: 7, quant: "Q4_K_M", contextLength: 8192, supportsTools: true }] },
    }],
  ]);
  const liveBuyer = {
    cfg: { chainId: 84532 },
    offers,
    discover: async () => [...offers.values()],
    marketQuote: () => ({ bidUsd: 0.001 }),
    runJob: async (tool, args) => {
      runCalls += 1;
      return {
        jobId: String(runCalls),
        status: "Committed",
        releasing: true,
        provider: { peerId: "peerV11", wallet: "0x0000000000000000000000000000000000000011" },
        receipt: { priceUsd: 0.001 },
        result: {
          type: "text",
          text: "",
          model: "qwen2.5-7b-instruct",
          finish_reason: "tool_calls",
          tool_calls: [{ id: "call_1", type: "function", function: { name: "ping", arguments: "{}" } }],
          usage: { prompt_tokens: 15, completion_tokens: 5, total_tokens: 20 },
        },
      };
    },
  };

  const proxy = createOpenAiProxy({
    buyer: liveBuyer,
    chainId: 84532,
    port: 0,
    tokenFile: path.join(tmpDir, "proxy-token"),
    spendFile: path.join(tmpDir, "proxy-spend.json"),
    maxUsdPerRequest: 0.002,
    maxUsdPerHour: 0.0025,
    maxUsdPerSession: 0.0025,
    maxRpm: 10,
    maxConcurrent: 2,
  });
  const url = await proxy.listen(0);
  try {
    // Missing auth -> 401
    const r401 = await fetch(url + "/v1/models");
    assert.equal(r401.status, 401);

    // Spoofed Host header (DNS rebinding) -> 421
    const http = await import("node:http");
    const status421 = await new Promise((resolve, reject) => {
      const r = http.default.request({ host: "127.0.0.1", port: proxy.port, path: "/v1/models", headers: { host: "evil.example:4141", authorization: "Bearer " + proxy.token } }, (res) => { res.resume(); resolve(res.statusCode); });
      r.on("error", reject);
      r.end();
    });
    assert.equal(status421, 421);

    // Browser Origin -> 403
    const r403 = await fetch(url + "/v1/models", { headers: { authorization: "Bearer " + proxy.token, origin: "https://evil.example" } });
    assert.equal(r403.status, 403);

    // GET /v1/models -> 200 with cod metadata
    const rModels = await fetch(url + "/v1/models", { headers: { authorization: "Bearer " + proxy.token } });
    assert.equal(rModels.status, 200);
    const modelsJson = await rModels.json();
    assert.equal(modelsJson.data.length, 1);
    assert.equal(modelsJson.data[0].id, "qwen2.5-7b-instruct");
    assert.equal(modelsJson.data[0].cod.toolProviders, 1);

    // Oversized prompt (> 8192 ctx) -> 413 before locking
    const huge = "x".repeat(40000);
    const r413 = await fetch(url + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + proxy.token },
      body: JSON.stringify({ model: "cod/auto-tools", messages: [{ role: "user", content: huge }], tools: [{ type: "function", function: { name: "ping", parameters: { type: "object" } } }] }),
    });
    assert.equal(r413.status, 413);
    assert.equal(runCalls, 0);

    // Valid tool-calling completion -> 200 with tool_calls and null content
    const rOk = await fetch(url + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + proxy.token },
      body: JSON.stringify({ model: "cod/auto-tools", messages: [{ role: "user", content: "ping" }], tools: [{ type: "function", function: { name: "ping", parameters: { type: "object" } } }] }),
    });
    assert.equal(rOk.status, 200);
    const jOk = await rOk.json();
    assert.equal(jOk.choices[0].finish_reason, "tool_calls");
    assert.equal(jOk.choices[0].message.content, null);
    assert.equal(jOk.choices[0].message.tool_calls[0].function.name, "ping");
    assert.equal(jOk.cod.releasing, true);

    // Second call succeeds (total $0.002 <= $0.0025), third hits hourly/session cap -> 402
    const rOk2 = await fetch(url + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + proxy.token },
      body: JSON.stringify({ model: "cod/auto-tools", messages: [{ role: "user", content: "ping 2" }], tools: [{ type: "function", function: { name: "ping", parameters: { type: "object" } } }] }),
    });
    assert.equal(rOk2.status, 200);
    const r402 = await fetch(url + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + proxy.token },
      body: JSON.stringify({ model: "cod/auto-tools", messages: [{ role: "user", content: "ping 3" }], tools: [{ type: "function", function: { name: "ping", parameters: { type: "object" } } }] }),
    });
    assert.equal(r402.status, 402);

    // OpenClaw config snippet helper
    const snip = openclawConfigSnippet({ port: proxy.port });
    assert.equal(snip.config.models.providers["compute-on-demand"].api, "openai-completions");
    assert.match(snip.onboardCmd, /--custom-compatibility openai/);
  } finally {
    await proxy.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Backwards compatibility: v1.1 tool request refuses v1.0-only hosts with 503 (never silently drops tools)", async () => {
  const offers = new Map([
    ["peerOldV10", {
      peerId: "peerOldV10",
      wallet: "0x0000000000000000000000000000000000000010",
      ts: Date.now(),
      // no llmProto field (v1.0 provider)
      models: { llm: [{ id: "qwen2.5-7b-instruct", paramsB: 7, contextLength: 32768 }] },
    }],
  ]);
  let ran = false;
  const proxy = createOpenAiProxy({
    buyer: { cfg: { chainId: 84532 }, offers, discover: async () => [...offers.values()], runJob: async () => { ran = true; return {}; } },
    chainId: 84532,
    port: 0,
  });
  const url = await proxy.listen(0);
  try {
    const r = await fetch(url + "/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + proxy.token },
      body: JSON.stringify({ model: "cod/auto-tools", messages: [{ role: "user", content: "hi" }], tools: [{ type: "function", function: { name: "ping", parameters: { type: "object" } } }] }),
    });
    assert.equal(r.status, 503);
    assert.equal(ran, false);
  } finally {
    await proxy.close();
  }
});

test("Phase 2: sticky host routing + automatic fallback when sticky host enters Gaming Mode pause (COD-130)", async () => {
  const offers = new Map([
    ["peerA", { peerId: "peerA", wallet: "0x000000000000000000000000000000000000000a", addrs: [], ts: Date.now(), llmProto: "1.1", llmStream: true, models: { llm: [{ id: "qwen2.5-7b-instruct", paramsB: 7, contextLength: 32768, supportsTools: true }] } }],
    ["peerB", { peerId: "peerB", wallet: "0x000000000000000000000000000000000000000b", addrs: [], ts: Date.now(), llmProto: "1.1", llmStream: false, models: { llm: [{ id: "qwen2.5-7b-instruct", paramsB: 7, contextLength: 32768, supportsTools: true }] } }],
  ]);
  let peerAGamingPaused = false;
  const callLog = [];
  const buyer = {
    cfg: { chainId: 84532 },
    offers,
    discover: async () => [...offers.values()],
    marketQuote: () => ({ bidUsd: 0.001 }),
    runJob: async (tool, args, opts) => {
      callLog.push({ directPeer: opts.peer ? opts.peer.peerId : null });
      if (opts.peer && opts.peer.peerId === "peerA" && peerAGamingPaused) {
        throw Object.assign(new Error("not accepting: gaming mode paused"), { code: "policy" });
      }
      const chosen = opts.peer ? opts.peer.peerId : (peerAGamingPaused ? "peerB" : "peerA");
      if (opts.onDelta && chosen === "peerA") {
        opts.onDelta({ content: "Live " });
        opts.onDelta({ content: "stream" });
      }
      return {
        jobId: String(callLog.length),
        status: "Committed",
        releasing: true,
        provider: { peerId: chosen, wallet: offers.get(chosen).wallet },
        receipt: { priceUsd: 0.001 },
        result: { type: "text", text: chosen === "peerA" ? "Live stream" : "Fallback answer", model: "qwen2.5-7b-instruct", finish_reason: "stop", usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } },
      };
    },
  };

  const proxy = createOpenAiProxy({ buyer, chainId: 84532, port: 0, maxUsdPerRequest: 0.01, maxUsdPerHour: 0.1, maxUsdPerSession: 0.1 });
  const url = await proxy.listen(0);
  try {
    const hdr = { "content-type": "application/json", authorization: "Bearer " + proxy.token, "x-cod-session": "sess-1" };
    // Turn 1: market discovery -> picks peerA, streams real SSE chunks
    const r1 = await fetch(url + "/v1/chat/completions", { method: "POST", headers: hdr, body: JSON.stringify({ model: "cod/auto-tools", messages: [{ role: "user", content: "t1" }], stream: true, stream_options: { include_usage: true } }) });
    assert.equal(r1.status, 200);
    const sse1 = await r1.text();
    assert.match(sse1, /"content":"Live "/);
    assert.match(sse1, /"content":"stream"/);
    assert.match(sse1, /"total_tokens":14/);
    assert.match(sse1, /[DONE]/);
    assert.equal(callLog[0].directPeer, null);

    // Turn 2: sticky -> hits peerA directly (skips market bid)
    const r2 = await fetch(url + "/v1/chat/completions", { method: "POST", headers: hdr, body: JSON.stringify({ model: "cod/auto-tools", messages: [{ role: "user", content: "t2" }] }) });
    assert.equal(r2.status, 200);
    assert.equal(callLog[1].directPeer, "peerA");

    // Turn 3: peerA enters Gaming Mode pause -> direct attempt fails with policy -> falls back seamlessly to peerB (synthetic SSE)
    peerAGamingPaused = true;
    const r3 = await fetch(url + "/v1/chat/completions", { method: "POST", headers: hdr, body: JSON.stringify({ model: "cod/auto-tools", messages: [{ role: "user", content: "t3" }], stream: true }) });
    assert.equal(r3.status, 200);
    const sse3 = await r3.text();
    assert.match(sse3, /"content":"Fallback answer"/);
    assert.equal(callLog[2].directPeer, "peerA");
    assert.equal(callLog[3].directPeer, null); // fallback to market discovery
    assert.equal(proxy.stickyMap.get("sess-1|auto-tools").peerId, "peerB");
  } finally {
    await proxy.close();
  }
});

test("Phase 2: real token streaming over libp2p /cod/job-stream/1.1.0 with sealed deltas", async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "cod-p2p-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "cod-p2p-b-"));
  const nodeProv = await createCodNode({ home: dirA, listen: ["/ip4/127.0.0.1/tcp/0"], lan: true });
  const nodeBuyer = await createCodNode({ home: dirB, listen: ["/ip4/127.0.0.1/tcp/0"], lan: true });
  try {
    const rk = SEAL.newKeyPair();
    await nodeProv.handleStream(PROTO.jobStream, async (req, from, { send }) => {
      assert.equal(req.type, "run");
      await send({ type: "delta", seq: 0, sealed: SEAL.seal({ content: "Tok1 " }, rk.pub, SEAL.resultAad("99", "delta:0")) });
      await send({ type: "delta", seq: 1, sealed: SEAL.seal({ content: "Tok2" }, rk.pub, SEAL.resultAad("99", "delta:1")) });
      return { ok: true, resultHash: "0xabc" };
    });

    const got = [];
    const finalRes = await nodeBuyer.requestStream(nodeProv.peerId, PROTO.jobStream, { type: "run", jobId: "99" }, {
      addrs: nodeProv.addrs(),
      onFrame: (f) => {
        const d = SEAL.open(f.sealed, rk.priv, SEAL.resultAad("99", "delta:" + f.seq));
        got.push(d.content);
      },
    });
    assert.deepEqual(got, ["Tok1 ", "Tok2"]);
    assert.equal(finalRes.ok, true);
    assert.equal(finalRes.resultHash, "0xabc");
  } finally {
    await nodeBuyer.stop();
    await nodeProv.stop();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test("Phase 2: Buyer asyncRelease returns immediately while background release completes and flushReleases awaits it", async () => {
  let releasedId = null;
  let releaseResolve;
  const releaseGate = new Promise((r) => { releaseResolve = r; });

  const b = Object.create(Buyer.prototype);
  b.cfg = { chainId: 84532, escrow: "0x0000000000000000000000000000000000000099" };
  b.pricing = pricing;
  b.maxResultBytes = 12_000_000;
  b.log = () => {};
  b.jobs = new Map([["77", { peer: { peerId: "p1", addrs: [] }, quote: {} }]]);
  b.p2p = { peerId: "buyer1", request: async () => ({ result: { type: "text", text: "fast answer", model: "qwen2.5-7b-instruct" }, commitTx: "0xcommit", receipt: null }) };
  b.signer = { address: "0x0000000000000000000000000000000000000001", signMessage: async () => "0x" + "11".repeat(65) };
  const expectedResult = { type: "text", text: "fast answer", model: "qwen2.5-7b-instruct" };
  const { ethers } = await import("ethers");
  const expectedHash = ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(expectedResult)));
  b.waitForCommittedJob = async () => ({ status: 2, resultHash: expectedHash, amount: 1000n, tipBps: 200n });
  b.commitmentVisible = () => true;
  b.openDelivery = async (r) => r;
  b.jobStateChecked = async () => ({ ok: true });
  b.c = { escrow: { jobs: async () => ({ status: 2, resultHash: expectedHash, amount: 1000n, tipBps: 200n }), disputable: async () => true, tipRecipient: async () => "0x0000000000000000000000000000000000000002" } };
  b.gas = {
    release: async (id) => {
      await releaseGate;
      releasedId = id;
      return { hash: "0xrelease77" };
    },
  };

  const out = await b.deliver(
    { peerId: "p1", addrs: [] },
    { tool: "llm_chat", args: { model: "qwen2.5-7b-instruct", max_tokens: 128 }, priceUsd: 0.001, wallet: "0x0000000000000000000000000000000000000011", specHash: "0x" + "22".repeat(32), requireEncryption: false },
    "77",
    { release: true, asyncRelease: true, deadline: Math.floor(Date.now() / 1000) + 300 }
  );

  // Returned BEFORE releaseGate resolved!
  assert.equal(out.releasing, true);
  assert.equal(out.result.text, "fast answer");
  assert.equal(releasedId, null);

  // Now let release finish and flush
  releaseResolve();
  const settled = await b.flushReleases();
  assert.equal(releasedId, "77");
  assert.equal(settled[0].ok, true);
  assert.equal(settled[0].releaseTx, "0xrelease77");
});

test("ProxySpendLedger: atomic reservations prevent concurrent overshoot", () => {
  const led = new ProxySpendLedger({ maxUsdPerRequest: 0.005, maxUsdPerHour: 0.008, maxUsdPerSession: 0.008 });
  const h1 = led.reserve(0.005);
  assert.throws(() => led.reserve(0.005), (e) => e.code === "proxy_hour_cap");
  h1.cancel();
  const h2 = led.reserve(0.005);
  h2.commit(0.004);
  assert.equal(led.summary().sessionSpentUsd, 0.004);
});
