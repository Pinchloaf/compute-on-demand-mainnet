"use strict";
// Account creation over HTTP must not return the owner setup code; cod-worker register keeps a code it made itself.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { Hub } = require("../hub/lib/market.cjs");
const { createServer } = require("../hub/server.cjs");
const Mcp = require("../hub/lib/mcp.cjs");
const C = require("../worker/lib/config.cjs");
const ops = require("../worker/lib/ops.cjs");

const PASS = "owner-pass-123";
const tmp = (p = "cod-setup-") => fs.mkdtempSync(path.join(os.tmpdir(), p));
const hubEnv = { COD_X402_FACILITATOR_URL: "mock", COD_EARNINGS_HOLD_HOURS: "0", COD_SPOT_CHECK_RATE: "0" };

async function withHub(fn, envOver = {}) {
  const env = { ...hubEnv, ...envOver };
  const hub = new Hub({ dir: tmp(), env });
  const srv = createServer({ hub, env });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  try {
    return await fn("http://127.0.0.1:" + srv.address().port, hub);
  } finally {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(r));
    hub.close();
  }
}
function workerHome(hubUrl) {
  const env = { ...process.env, COD_WORKER_HOME: tmp(), COD_NO_OPEN: "1" };
  delete env.COD_OWNER_PASSPHRASE;
  C.write("config.json", { ...C.defaultConfig(), hubUrl, nvidiaSmi: "/nonexistent/nvidia-smi", backends: { comfyui: { enabled: false }, lmstudio: { enabled: false }, whisper: { enabled: false } } }, env);
  ops.approve(env, { ownerName: "Owner", passphrase: PASS, limits: { allowedJobTypes: ["run_cpu_task"], maxJobsPerDay: 5 }, wallet: "0x1111111111111111111111111111111111111111" });
  return env;
}
const post = async (url, body, headers = {}) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body || {}) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

test("POST /api/v1/accounts never returns the owner setup code, and the caller cannot claim owner", async () => {
  await withHub(async (base, hub) => {
    const r = await post(base + "/api/v1/accounts", { label: "agent" });
    assert.equal(r.status, 201);
    assert.ok(r.body.apiKey);
    assert.equal(r.body.ownerSetupCode, undefined, "no setup code in the response");
    assert.ok(!JSON.stringify(r.body).includes("cod_os_"));
    const key = hub.ledger.findKey(r.body.apiKey);
    // guessing / empty codes fail: the stored digest belongs to a code nobody received
    for (const code of [undefined, "", "cod_os_" + "0".repeat(64)]) {
      const c = await post(base + "/api/v1/account/owner", { setup_code: code, new_owner_passphrase: "agent-chosen-pass" }, { authorization: "Bearer " + r.body.apiKey });
      assert.equal(c.status, 403);
    }
    assert.equal(hub.ledger.caps(key.id).ownerPassphraseSet, false);
  });
});

test("MCP create_account still hides the setup code", async () => {
  const hub = new Hub({ dir: tmp(), env: hubEnv });
  try {
    const out = await Mcp.handleMessage(hub, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_account", arguments: {} } }, { ip: "9" });
    assert.ok(!JSON.stringify(out).includes("cod_os_"));
    assert.ok(!JSON.stringify(out).includes("ownerSetupCode"));
  } finally {
    hub.close();
  }
});

test("admin owner-setup-code route needs the admin token", async () => {
  await withHub(async (base, hub) => {
    const a = await post(base + "/api/v1/accounts", {});
    const p = base + "/api/admin/v1/accounts/" + a.body.accountId + "/owner-setup-code";
    assert.equal((await post(p, {})).status, 401);
    assert.equal((await post(p, {}, { "x-cod-admin": "wrong-token" })).status, 401);
  }, { COD_ADMIN_TOKEN: crypto.randomBytes(24).toString("hex") });
  await withHub(async (base) => {
    const a = await post(base + "/api/v1/accounts", {});
    assert.equal((await post(base + "/api/admin/v1/accounts/" + a.body.accountId + "/owner-setup-code", {})).status, 503);
  }, { COD_ADMIN_TOKEN: "" });
});

test("cod-worker register --create-account: agent registers, owner finishes later with the saved code", async () => {
  await withHub(async (base, hub) => {
    const env = workerHome(base);
    const reg = await ops.register(env, { createAccount: true });
    assert.match(reg.ownerSetup, /waiting for the PC owner/);
    const saved = C.read("credentials.json", null, env).ownerSetupCode;
    assert.match(String(saved || ""), /^cod_os_[a-f0-9]{64}$/, "code kept on the PC");
    assert.equal(hub.ledger.caps(reg.accountId).ownerPassphraseSet, false);
    assert.equal((await ops.ownerSetup(env, PASS)).claimed, true);
    assert.equal(hub.ledger.caps(reg.accountId).ownerPassphraseSet, true);
    assert.ok(hub.ledger.ownerCheck(reg.accountId, PASS).ok);
  });
});

test("cod-worker register with the owner passphrase sets the owner right away", async () => {
  await withHub(async (base, hub) => {
    const env = workerHome(base);
    const reg = await ops.register(env, { createAccount: true, ownerPassphrase: PASS });
    assert.match(reg.ownerSetup, /owner passphrase set/);
    assert.equal(hub.ledger.caps(reg.accountId).ownerPassphraseSet, true);
    assert.equal(C.read("credentials.json", null, env).ownerSetupCode, undefined);
  });
});

test("a bad owner_setup_hash is refused", async () => {
  await withHub(async (base) => {
    assert.equal((await post(base + "/api/v1/accounts", { owner_setup_hash: "nope" })).status, 400);
  });
});
