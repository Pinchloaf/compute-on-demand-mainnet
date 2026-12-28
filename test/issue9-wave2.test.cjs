"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const PRIV = require("../worker/lib/privacy.cjs");
const JOBS = require("../worker/lib/jobs.cjs");
const { inHours, validHours } = require("../worker/lib/daemon-hours.cjs");
const C = require("../worker/lib/config.cjs");
const H = require("../worker/lib/hosting.cjs");
const B = require("../hub/lib/billing.cjs");
const { Hub, CONSENT_VERSION } = require("../hub/lib/market.cjs");
const S = require("../hub/lib/safety.cjs");

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test("hub commandResult marks truncated stderr, and worker appendCapped flags combined overflow", () => {
  const hub = new Hub({ dir: tmp("cod-w2-hub-"), env: { COD_X402_FACILITATOR_URL: "mock", COD_EARNINGS_HOLD_HOURS: "0", COD_SPOT_CHECK_RATE: "0" } });
  const acct = hub.createAccount({ ip: "1" });
  const key = hub.ledger.findKey(acct.apiKey);
  const consent = { version: CONSENT_VERSION, ownerConsent: true, consentedBy: "Owner", consentedAt: new Date().toISOString(), ownerSecretHash: B.hashOwnerSecret("owner-pass-123"), limits: { allowedJobTypes: ["run_cpu_task"], maxConcurrentJobs: 1 }, spendCaps: { allowAgentSpend: true, dailySpendCapUsd: 5, maxJobUsd: 1 } };
  const reg = hub.registerProvider(key, { name: "pc", consent, capabilities: { gpus: [], backends: { cpu: { ok: true } } }, policy: { allowedJobTypes: ["run_cpu_task"], maxConcurrentJobs: 1 } });
  hub.claimOwner(key, { setup_code: acct.ownerSetupCode, owner_secret_hash: consent.ownerSecretHash, spend_caps: consent.spendCaps });
  const prov = hub.providerByToken(reg.providerToken);
  hub.db.prepare("INSERT INTO host_sessions(id, renter_key_id, provider_id, spec_json, status, rate_micro, hold_micro, minutes, created) VALUES(?,?,?,?,?,?,?,?,?)").run("hs1", key.id, prov.id, "{}", "running", 1, 1, 1, Date.now());
  hub.db.prepare("INSERT INTO host_commands(id, session_id, argv_json, status, timeout_sec, created) VALUES(?,?,?,?,?,?)").run("hc1", "hs1", "[]", "running", 5, Date.now());
  const max = hub.pricing.hosting.exec.maxOutputBytes;
  hub.hosting.commandResult(prov, "hc1", { stderr: "x".repeat(max + 1), stdout: "" });
  const saved = JSON.parse(hub.db.prepare("SELECT result_json FROM host_commands WHERE id=?").get("hc1").result_json);
  assert.equal(saved.truncated, true);
  hub.close();

  for (const parts of [[11], [6, 5], [10, 1]]) {
    let buf = Buffer.alloc(0), truncated = false;
    for (const n of parts) {
      const next = H.appendCapped(buf, Buffer.alloc(n), 10);
      buf = next.buf;
      truncated = truncated || next.truncated;
    }
    assert.equal(buf.length, 10);
    assert.equal(truncated, true, String(parts));
  }
});

test("Windows Path is kept case-insensitively; Linux PATH stays exact", () => {
  assert.deepEqual(PRIV.minimalEnv({ Path: "example" }, {}, { platform: "win32" }), { Path: "example" });
  assert.deepEqual(PRIV.minimalEnv({ PATH: "example" }, {}, { platform: "linux" }), { PATH: "example" });
  assert.deepEqual(PRIV.minimalEnv({ Path: "example" }, {}, { platform: "linux" }), {});
});

test("empty llm_chat fails preflight the same way as the handler; fractional max_tokens is rounded", async () => {
  const pre = await JOBS.preflightLlm({ messages: [] }, {});
  assert.equal(pre.ok, false);
  await assert.rejects(() => JOBS.handlers.llm_chat({ messages: [] }, { config: { backends: { lmstudio: {} } }, caps: { backends: { lmstudio: { models: [] } } } }), /non-empty messages/);

  let seen;
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen = JSON.parse(body);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    const ctx = { config: { ...C.defaultConfig(), backends: { ...C.defaultConfig().backends, lmstudio: { enabled: true, url } } }, caps: { backends: { lmstudio: { ok: true, models: ["q"], server: "LM Studio" } } }, policy: { allowedJobTypes: ["llm_chat"] } };
    await JOBS.runJob({ tool: "llm_chat", args: { model: "q", messages: [{ role: "user", content: "hi" }], max_tokens: 1.5 } }, ctx);
    assert.equal(seen.max_tokens, 2);
  } finally {
    srv.close();
  }
});

test("hour windows reject 25:00 and keep the 24:00 end", () => {
  assert.equal(validHours("25:00-26:00"), false);
  assert.equal(validHours("09:00-10:00"), true);
  assert.equal(validHours("00:00-24:00"), true);
  assert.equal(C.sanitizeLimits({ activeHours: "25:00-26:00" }).activeHours, "00:00-24:00");
  assert.equal(H.sanitize({ allowedHours: "25:00-26:00" }).hosting.allowedHours, "00:00-24:00");
  assert.equal(inHours("00:00-24:00", { getHours: () => 23, getMinutes: () => 59 }), true);
  assert.equal(inHours("25:00-26:00", { getHours: () => 12, getMinutes: () => 0 }), false);
});

test("hub done jobs clear a previous attempt error", async () => {
  const env = { COD_X402_FACILITATOR_URL: "mock", COD_EARNINGS_HOLD_HOURS: "0", COD_SPOT_CHECK_RATE: "0" };
  const hub = new Hub({ dir: tmp("cod-w2-mkt-"), env });
  const owner = hub.createAccount({ ip: "1" });
  const key = hub.ledger.findKey(owner.apiKey);
  const consent = { version: CONSENT_VERSION, ownerConsent: true, consentedBy: "Owner", consentedAt: new Date().toISOString(), ownerSecretHash: B.hashOwnerSecret("owner-pass-123"), limits: { allowedJobTypes: ["run_cpu_task"], maxConcurrentJobs: 2 }, spendCaps: { allowAgentSpend: true, dailySpendCapUsd: 1, maxJobUsd: 0.05 } };
  const caps = { gpus: [], backends: { cpu: { ok: true } } };
  const reg = hub.registerProvider(key, { name: "pc", wallet: "0x1111111111111111111111111111111111111111", consent, capabilities: caps, policy: { allowedJobTypes: ["run_cpu_task"], maxConcurrentJobs: 2 } });
  hub.claimOwner(key, { setup_code: owner.ownerSetupCode, owner_secret_hash: consent.ownerSecretHash, payout_wallet: "0x1111111111111111111111111111111111111111", spend_caps: consent.spendCaps });
  const prov = () => hub.providerByToken(reg.providerToken);
  const status = { accepting: true, freeSlots: 2, capabilities: caps, policy: { allowedJobTypes: ["run_cpu_task"], maxConcurrentJobs: 2 } };
  const canary = (await hub.poll(prov(), status, 0)).jobs[0];
  hub.complete(prov(), canary.id, { ok: true, result: { type: "json", value: S.cpuTask(canary.args.task, canary.args.input) } });
  const buyer = hub.createAccount({ ip: "3" });
  hub.ledger.grant(hub.ledger.findKey(buyer.apiKey).id, 1);
  hub.submit({ tool: "run_cpu_task", args: { task: "sha256", input: "wave2" }, headers: { authorization: "Bearer " + buyer.apiKey }, waitSeconds: 0 });
  const job = (await hub.poll(prov(), status, 2)).jobs[0];
  hub.complete(prov(), job.id, { ok: false, error: "earlier failure" });
  hub.db.prepare("UPDATE jobs SET status='running', provider_id=?, attempts=2 WHERE id=?").run(prov().id, job.id);
  hub.complete(prov(), job.id, { ok: true, result: { type: "json", value: S.cpuTask("sha256", "wave2") } });
  const done = hub.getJob(job.id);
  assert.equal(done.status, "done");
  assert.equal(done.error, null);
  hub.close();
});
