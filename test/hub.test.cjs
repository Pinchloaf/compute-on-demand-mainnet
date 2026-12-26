"use strict";
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const B = require("../hub/lib/billing.cjs");
const S = require("../hub/lib/safety.cjs");
const { Hub, CONSENT_VERSION, erc20TransferCalldata } = require("../hub/lib/market.cjs");
const { png } = require("../mock/png.cjs");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-hub-"));
const env = { COD_X402_FACILITATOR_URL: "mock", COD_EARNINGS_HOLD_HOURS: "0", COD_SPOT_CHECK_RATE: "0" };
const consent = (over = {}) => ({
  version: CONSENT_VERSION, ownerConsent: true, consentedBy: "Owner", consentedAt: new Date().toISOString(),
  ownerSecretHash: B.hashOwnerSecret("owner-pass-123"),
  limits: { allowedJobTypes: ["generate_image", "llm_chat", "run_cpu_task"], maxConcurrentJobs: 2 },
  spendCaps: { allowAgentSpend: true, dailySpendCapUsd: 1, maxJobUsd: 0.05 }, ...over,
});
const caps = {
  gpus: [{ name: "RTX 5070", vramGb: 12 }],
  backends: { comfyui: { ok: true, models: ["sdxl.safetensors"], features: ["txt2img"] }, lmstudio: { ok: true, models: ["m"] }, cpu: { ok: true } },
};
function setup() {
  const hub = new Hub({ dir: tmp(), env });
  const owner = hub.createAccount({ ip: "1" });
  const key = hub.ledger.findKey(owner.apiKey);
  const reg = hub.registerProvider(key, { name: "pc", wallet: "0x1111111111111111111111111111111111111111", consent: consent(), capabilities: caps, policy: { allowedJobTypes: ["generate_image", "llm_chat", "run_cpu_task"], maxConcurrentJobs: 2 } });
  // sec-2 #2: the owner passphrase + payout wallet are set with the one-time owner setup code (cod-worker register does this)
  hub.claimOwner(key, { setup_code: owner.ownerSetupCode, owner_secret_hash: consent().ownerSecretHash, payout_wallet: "0x1111111111111111111111111111111111111111", spend_caps: consent().spendCaps });
  const prov = () => hub.providerByToken(reg.providerToken);
  const status = { accepting: true, freeSlots: 2, capabilities: caps, policy: { allowedJobTypes: ["generate_image", "llm_chat", "run_cpu_task"], maxConcurrentJobs: 2 } };
  return { hub, owner, key, reg, prov, status };
}
async function drainCanary(hub, prov, status) {
  const r = await hub.poll(prov(), status, 0);
  const job = r.jobs[0];
  const row = hub.getJob(job.id);
  assert.ok(row.canary === 1, "first poll is a canary");
  // sec-2 #4: the canary can be for any tool the provider offers (cpu, llm, transcription); answer it right
  const exp = row.canary_expect ? JSON.parse(row.canary_expect) : null;
  const result = job.tool === "run_cpu_task" ? { type: "json", value: S.cpuTask(job.args.task, job.args.input) } : { type: "text", text: exp.kind === "echo" ? exp.code : exp.kind === "sum" ? String(exp.value) : exp.digits.join(" ") };
  hub.complete(prov(), job.id, { ok: true, result });
}

test("mainnet x402 is off unless explicitly allowed", () => {
  const pricing = B.loadPricing();
  assert.throws(() => B.paymentRequirements(pricing, { usd: 0.01, env: { COD_X402_NETWORK: "eip155:8453" } }), /disabled/);
  const r = B.paymentRequirements(pricing, { usd: 0.01, env: { COD_X402_NETWORK: "eip155:8453", COD_X402_ALLOW_MAINNET: "true" } });
  assert.equal(r.payTo, "0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3");
  assert.equal(B.paymentRequirements(pricing, { usd: 0.01, env: {} }).network, "eip155:84532");
});

test("provider registration requires owner consent", () => {
  const hub = new Hub({ dir: tmp(), env });
  const key = hub.ledger.findKey(hub.createAccount({ ip: "x" }).apiKey);
  assert.throws(() => hub.registerProvider(key, { consent: {} }), /consent/i);
  // audit t346 #2: the hub neither needs nor keeps the owner's passphrase hash or lockout record
  const reg = hub.registerProvider(key, { consent: consent({ ownerGuard: { fails: [] } }) });
  assert.doesNotMatch(hub.getProvider(reg.providerId).consent_json, /ownerSecretHash|ownerGuard|scrypt/);
  assert.ok(hub.registerProvider(key, { consent: consent({ ownerSecretHash: undefined }) }).providerId);
  hub.close();
});

test("canary, routing, credit charge, earnings with platform fee", async () => {
  const { hub, prov, status, key } = setup();
  await drainCanary(hub, prov, status);
  assert.ok(prov().reputation > 0.6);
  const buyer = hub.createAccount({ ip: "2" });
  hub.ledger.grant(hub.ledger.findKey(buyer.apiKey).id, 1);
  const sub = hub.submit({ tool: "run_cpu_task", args: { task: "text_stats", input: "a b c" }, headers: { authorization: "Bearer " + buyer.apiKey }, waitSeconds: 5 });
  const polled = await hub.poll(prov(), status, 2);
  const job = polled.jobs[0];
  assert.equal(job.tool, "run_cpu_task");
  hub.complete(prov(), job.id, { ok: true, result: { type: "json", value: S.cpuTask("text_stats", "a b c") } });
  const out = await sub;
  assert.equal(out.status, 200);
  assert.deepEqual(out.body.result.value, { chars: 5, words: 3, lines: 1 });
  const bal = hub.balance(key);
  const price = B.usdToMicro(out.body.priceUsd);
  const tip = Math.floor((price * 2) / 100);
  assert.equal(B.usdToMicro(bal.earnedTotalUsd), price - tip);
  assert.equal(B.usdToMicro(hub.stats().tipsUsd), tip);
  const tipLine = out.body.receipt.lines.find((l) => l.kind === "tip");
  assert.equal(B.usdToMicro(tipLine.usd), tip);
  assert.match(tipLine.label, /^tip 2% to 0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3$/);
  hub.close();
});

test("wrong results are rejected, penalized, and the buyer is refunded after retries", async () => {
  const { hub, prov, status } = setup();
  await drainCanary(hub, prov, status);
  const buyer = hub.createAccount({ ip: "3" });
  const bk = hub.ledger.findKey(buyer.apiKey);
  hub.ledger.grant(bk.id, 1);
  const sub = hub.submit({ tool: "generate_image", args: { prompt: "cat", width: 512, height: 512, steps: 10 }, headers: { authorization: "Bearer " + buyer.apiKey }, waitSeconds: 5 });
  const rep0 = prov().reputation;
  const j1 = (await hub.poll(prov(), status, 2)).jobs[0];
  const r1 = hub.complete(prov(), j1.id, { ok: true, result: { type: "image", mime: "image/png", base64: png(256, 256).toString("base64") } });
  assert.equal(r1.accepted, false);
  assert.match(r1.reason, /wrong size/);
  assert.ok(prov().reputation < rep0 - 0.25);
  // Requeued but excluded for this provider; force the final failure to check the refund.
  const job = hub.getJob(j1.id);
  assert.equal(job.status, "queued");
  hub.db.prepare("UPDATE jobs SET status='running', attempts=2, provider_id=? WHERE id=?").run(prov().id, j1.id);
  hub.complete(prov(), j1.id, { ok: false, error: "oom" });
  const out = await sub;
  assert.equal(out.status, 502);
  assert.equal(hub.ledger.getKey(bk.id).credit_micro, 1_000_000, "refunded in full");
  hub.close();
});

test("x402 settles only after a successful job; replays are refused", async () => {
  const { hub, prov, status } = setup();
  await drainCanary(hub, prov, status);
  const usd = S.priceUsd(hub.pricing, "llm_chat", S.normalizeArgs("llm_chat", { messages: [{ role: "user", content: "hi" }], max_tokens: 100 }, hub.pricing));
  const reqs = B.paymentRequirements(hub.pricing, { usd, env });
  const pay = { x402Version: 2, accepted: reqs, payload: { signature: "0xsig", authorization: { from: "0xabc", to: reqs.payTo, value: reqs.amount, nonce: "0x" + crypto.randomBytes(32).toString("hex") } } };
  const headers = { "payment-signature": B.b64json(pay) };
  const sub = hub.submit({ tool: "llm_chat", args: { messages: [{ role: "user", content: "hi" }], max_tokens: 100 }, headers, waitSeconds: 5 });
  const j = (await hub.poll(prov(), status, 2)).jobs[0];
  assert.equal(hub.facilitator.settles, 0, "not settled before the job finishes");
  hub.complete(prov(), j.id, { ok: true, result: { type: "text", text: "hello" } });
  const out = await sub;
  assert.equal(out.status, 200);
  assert.equal(out.body.paid, "x402");
  assert.equal(hub.facilitator.settles, 1);
  assert.ok(out.headers["PAYMENT-RESPONSE"]);
  const again = await hub.submit({ tool: "llm_chat", args: { messages: [{ role: "user", content: "hi" }], max_tokens: 100 }, headers, waitSeconds: 1 });
  assert.equal(again.status, 409);
  hub.close();
});

test("owner caps: per-job cap, spend off, raise needs passphrase", () => {
  const { hub, key } = setup();
  hub.ledger.grant(key.id, 1);
  assert.equal(hub.ledger.charge(key.id, 0.06, { tool: "x" }).reason, "over-per-job-cap");
  assert.throws(() => hub.setCaps(key, { daily_spend_cap_usd: 100 }), /passphrase/);
  assert.equal(hub.setCaps(key, { spend_enabled: false }).spendEnabled, false);
  assert.equal(hub.ledger.charge(key.id, 0.01, { tool: "x" }).reason, "spending-disabled-by-owner");
  assert.throws(() => hub.setCaps(key, { spend_enabled: true }), /passphrase/);
  assert.equal(hub.setCaps(key, { spend_enabled: true, owner_passphrase: "owner-pass-123" }).spendEnabled, true);
  hub.close();
});

test("audit #1: a non-boolean spend_enabled (\"false\", 1, \"yes\") can't re-enable owner-disabled spend without the passphrase", () => {
  const { hub, key } = setup();
  hub.ledger.grant(key.id, 1);
  assert.equal(hub.setCaps(key, { spend_enabled: false }).spendEnabled, false);
  for (const v of ["false", "true", 1, "yes", {}, []]) {
    assert.throws(() => hub.setCaps(key, { spend_enabled: v }), /true or false/, JSON.stringify(v));
    assert.equal(hub.balance(key).caps?.spendEnabled ?? hub.ledger.caps(key.id).spendEnabled, false, JSON.stringify(v));
  }
  assert.equal(hub.ledger.charge(key.id, 0.01, { tool: "x" }).reason, "spending-disabled-by-owner");
  assert.throws(() => hub.setCaps(key, { daily_spend_cap_usd: "100" }), /non-negative numbers/);
  assert.throws(() => hub.setCaps(key, { max_job_usd: -1 }), /non-negative numbers/);
  hub.close();
});

test("consent is a ceiling: the worker's live policy cannot widen job types", () => {
  const { hub, prov } = setup();
  hub.heartbeat(prov(), { accepting: true, capabilities: { ...caps, backends: { ...caps.backends, whisper: { ok: true } } }, policy: { allowedJobTypes: ["generate_image", "transcribe_audio"], maxConcurrentJobs: 8 } });
  assert.deepEqual(hub.providerTools(prov()), ["generate_image"]);
  hub.close();
});

test("self-served jobs are refunded and never withdrawable; withdrawals batch as dry-run", async () => {
  const { hub, prov, status, key } = setup();
  await drainCanary(hub, prov, status);
  hub.ledger.grant(key.id, 0.5);
  const own = hub.createJob({ tool: "run_cpu_task", args: { task: "sha256", input: "y" }, payerKeyId: key.id, payUnit: "credit", micro: 1000 });
  hub.db.prepare("UPDATE api_keys SET credit_micro=credit_micro-1000 WHERE id=?").run(key.id);
  hub.db.prepare("UPDATE jobs SET created=created-5000 WHERE id=?").run(own.id);
  let j;
  for (let i = 0; i < 3 && (!j || j.id !== own.id); i++) {
    j = (await hub.poll(prov(), status, 1)).jobs[0];
    if (j && j.id !== own.id) hub.complete(prov(), j.id, { ok: true, result: { type: "json", value: S.cpuTask(j.args.task, j.args.input) } });
  }
  hub.complete(prov(), own.id, { ok: true, result: { type: "json", value: S.cpuTask("sha256", "y") } });
  assert.equal(hub.withdrawableMicro(key.id), 0, "self-serve refund is not withdrawable");
  assert.throws(() => hub.requestWithdrawal(key, { amount_usd: 0.1 }), /withdrawable/);
  // Real earnings from another buyer become withdrawable and batch as dry-run.
  const buyer = hub.createAccount({ ip: "9" });
  hub.ledger.grant(hub.ledger.findKey(buyer.apiKey).id, 5);
  hub.pricing.payouts.minWithdrawUsd = 0.0001;
  const sub2 = hub.submit({ tool: "llm_chat", args: { messages: [{ role: "user", content: "hi" }], max_tokens: 4000 }, headers: { authorization: "Bearer " + buyer.apiKey }, waitSeconds: 5 });
  const j2 = (await hub.poll(prov(), status, 2)).jobs[0];
  hub.complete(prov(), j2.id, { ok: true, result: { type: "text", text: "ok" } });
  await sub2;
  const wd = hub.requestWithdrawal(key, {});
  assert.equal(wd.status, "requested");
  const batch = hub.buildPayoutBatch();
  assert.equal(batch.mode, "dry-run");
  assert.equal(batch.transfers[0].to, "0x1111111111111111111111111111111111111111");
  assert.equal(hub.approveBatch(batch.batchId).status, "approved-not-sent");
  hub.close();
});

test("llm_chat args: coerce message, prompt, and string forms into messages[]", () => {
  const pricing = B.loadPricing();
  const want = [{ role: "user", content: "Write a haiku" }];
  const cases = [
    { messages: want },
    { message: want },
    { message: { role: "user", content: "Write a haiku" } },
    { message: "Write a haiku" },
    { prompt: "Write a haiku" },
    { input: "Write a haiku" },
    { text: "Write a haiku" },
    { content: "Write a haiku" },
    { messages: "Write a haiku" },
    { messages: JSON.stringify(want) },
    { message: JSON.stringify(want) },
  ];
  for (const args of cases) {
    const n = S.normalizeArgs("llm_chat", { ...args, max_tokens: 64 }, pricing);
    assert.deepEqual(n.messages, want, JSON.stringify(args));
  }
  assert.deepEqual(S.coerceLlmChatMessages({ message: "Write a haiku" }), want);
  assert.throws(() => S.normalizeArgs("llm_chat", {}, pricing), /messages must be a non-empty array/);
  assert.throws(() => S.normalizeArgs("llm_chat", { messages: [] }, pricing), /messages must be a non-empty array/);
  assert.throws(() => S.normalizeArgs("llm_chat", { message: "" }, pricing), /messages must be a non-empty array/);
  const sys = S.normalizeArgs("llm_chat", { messages: [{ role: "system", content: "be brief" }, { role: "user", content: "hi" }] }, pricing);
  assert.equal(sys.messages[0].role, "system");
  assert.equal(sys.messages[1].content, "hi");
  assert.equal(S.normalizeArgs("llm_chat", { messages: [{ role: "user", content: "hi" }] }, pricing).max_tokens, S.DEFAULT_LLM_MAX_TOKENS);
  assert.equal(S.DEFAULT_LLM_MAX_TOKENS, 2048);
});

test("content filter, arg limits, cpu verification, calldata", async () => {
  const pricing = B.loadPricing();
  const f = S.makeContentFilter({});
  assert.equal((await f({ tool: "generate_image", args: { prompt: "naked child" } })).ok, false);
  assert.equal((await f({ tool: "generate_image", args: { prompt: "a red fox in snow" } })).ok, true);
  assert.equal(S.normalizeArgs("generate_image", { prompt: "x", width: 4000 }, pricing, { free: true }).width, 512);
  assert.throws(() => S.normalizeArgs("run_cpu_task", { task: "rm -rf /", input: "x" }, pricing), /task must be/);
  assert.equal(S.validateResult("run_cpu_task", { task: "sha256", input: "a" }, { type: "json", value: { sha256: "bad" } }, pricing).hard, true);
  assert.equal(erc20TransferCalldata("0x1111111111111111111111111111111111111111", 1500000), "0xa9059cbb" + "1".repeat(40).padStart(64, "0") + (1500000).toString(16).padStart(64, "0"));
});

test("tip percent and address are configurable; tips batch to a separate address", () => {
  const hub = new Hub({ dir: tmp(), env: { ...env, COD_TIP_PERCENT: "5", COD_TIP_ADDRESS: "0x3333333333333333333333333333333333333333" } });
  const q = hub.quote(0.1);
  assert.equal(q.tipUsd, 0.005);
  assert.equal(q.lines[0].usd, 0.095);
  assert.equal(hub.catalog().tip.percent, 5);
  assert.equal(hub.quote(0.1, { payUnit: "free" }).tipUsd, 0);
  hub.ledger.record("platform", { tool: "t", amountMicro: 5000, unit: "tip", ref: "j" });
  const batch = hub.buildPayoutBatch();
  assert.equal(batch.transfers[0].kind, "tip");
  assert.equal(batch.transfers[0].to, "0x3333333333333333333333333333333333333333");
  assert.equal(hub.tipsUnbatchedMicro(), 0);
  for (const bad of ["90", "10.5", "0", "0.49", "-1", "abc"]) assert.throws(() => new Hub({ dir: tmp(), env: { ...env, COD_TIP_PERCENT: bad } }), /between 0.5 and 10/, `COD_TIP_PERCENT=${bad} refused`);
  assert.equal(new Hub({ dir: tmp(), env: { ...env, COD_TIP_PERCENT: "0.5" } }).pricing.tipPercent, 0.5, "0.5% floor allowed");
  assert.equal(new Hub({ dir: tmp(), env: { ...env, COD_TIP_PERCENT: "10" } }).pricing.tipPercent, 10, "10% cap allowed");
  hub.close();
});

test("audit #2: a malformed request target (//[) gets 400 and the hub process keeps running", async () => {
  const { spawn } = require("node:child_process");
  const net = require("node:net");
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, [path.join(__dirname, "..", "hub", "server.cjs")], {
    env: { ...process.env, ...env, COD_DATA_DIR: tmp(), COD_PORT: String(port), COD_HOST: "127.0.0.1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let exited = null;
  child.on("exit", (c) => (exited = c));
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("hub did not start")), 15000);
      child.stdout.on("data", (b) => { if (String(b).includes("listening")) { clearTimeout(t); resolve(); } });
    });
    const raw = (target) => new Promise((resolve) => {
      const s = net.connect(port, "127.0.0.1", () => s.write(`GET ${target} HTTP/1.1\r\nhost: x\r\nconnection: close\r\n\r\n`));
      let out = "";
      s.on("data", (b) => (out += b));
      s.on("close", () => resolve(out));
      s.on("error", () => resolve(out));
    });
    for (const target of ["//[", "//[::1", "http://[", "/%"]) {
      const r = await raw(target);
      assert.match(r.split("\r\n")[0], /^HTTP\/1\.1 (400|404)/, target + " -> " + r.split("\r\n")[0]);
    }
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(exited, null, "hub exited");
    const h = await raw("/health");
    assert.match(h, /^HTTP\/1\.1 200/);
  } finally {
    child.kill();
  }
});
