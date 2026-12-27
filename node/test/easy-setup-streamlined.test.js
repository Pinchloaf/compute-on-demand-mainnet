// Streamlined one-screen setup: one Confirm with only the withdraw address, agent setup tools that never leak the page
// link/token, wizard Origin hardening, and the deferred owner passphrase created on the local approval page.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";

process.env.COD_KEYSTORE_SCRYPT_N = "1024";
process.env.COD_EASY_NO_FAUCET = "1";
const P = await import("../src/easy/paths.js");
const SU = await import("../src/easy/setup.js");
const CM = await import("../src/easy/mcp-combined.js");
const { createWizard } = await import("../src/easy/wizard.js");
const { tools } = await import("../src/mcp.js");
const { AgentGate } = await import("../src/agent-gate.js");
const { Runtime } = await import("../src/context.js");
const { C } = await import("../src/shared.js");
const { approvalServer } = createRequire(import.meta.url)("../../worker/lib/approval-server.cjs");
const { ethers } = await import("ethers");

const PAYOUT = ethers.getAddress("0x00000000000000000000000000000000da77e400");
const BEEF = ethers.getAddress("0x00000000000000000000000000000000000be5ef");
const TIP = "0x6709f4F58B8fA178Ded5195B28068EAb806D1dcB"; // Base mainnet tip recipient (the Safe)
const ABSENT = [1]; // nothing listens on port 1
const present = async () => ({ ok: true, models: ["qwen3-4b-instruct"] });
const absent = async () => ({ ok: false, reason: "fetch failed" });

function homeFor(name) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), `cod-stream-${name}-`));
  const env = { ...process.env, COD_EASY_HOME: data };
  return { data, env, L: P.layout(env), mcpFile: path.join(data, "mcp.json") };
}
async function wiz(L, deps = {}) {
  const w = createWizard({ deps: { layout: L, fund: false, autostart: async (_L, on) => ({ supported: true, enabled: on }), spawnFn: () => ({ pid: 1 }), ...deps } });
  await w.listen();
  const origin = `http://127.0.0.1:${w.port}`;
  const call = async (method, p, body, headers = {}) => {
    const r = await fetch(origin + p, { method, headers: { "x-cod-token": w.token, ...(method === "POST" ? { origin } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { w, call, origin };
}

test("one-screen defaults: Both when LM Studio responds, Buy-only when absent; summary carries D4 caps and seller limits", async () => {
  const a = homeFor("def-a");
  const da = await SU.setupDefaults(a.L, { probeFn: present });
  assert.deepEqual(da.mode, { buy: true, sell: true });
  assert.equal(da.lmStudio.detected, true);
  assert.deepEqual(da.buyerCaps, { dailySpendCapUsd: 1, maxJobUsd: 0.05, allowanceCapUsd: 1 });
  assert.deepEqual(da.sellerLimits.allowedJobTypes, ["llm_chat", "run_cpu_task"]);
  assert.equal(da.sellerLimits.maxConcurrentJobs, 1);
  const b = homeFor("def-b");
  const db = await SU.setupDefaults(b.L, { probeFn: absent, ports: ABSENT });
  assert.deepEqual(db.mode, { buy: true, sell: false });
  assert.equal(db.lmStudio.detected, false);
});

test("one-screen confirm end to end: Buy-only without LM Studio, no passphrase, wallets + payout + mcp.json", async () => {
  const { L, mcpFile } = homeFor("buy");
  const { w, call } = await wiz(L, { mcpFile, probeFn: absent, ports: ABSENT });
  try {
    const d = (await call("GET", "/api/defaults")).body;
    assert.deepEqual(d.mode, { buy: true, sell: false });
    assert.match((await call("POST", "/api/confirm", {})).body.error, /withdraw address/);
    assert.match((await call("POST", "/api/confirm", { address: "0x123" })).body.error, /not a valid wallet address/);
    assert.match((await call("POST", "/api/confirm", { address: ethers.ZeroAddress })).body.error, /zero address/);
    assert.match((await call("POST", "/api/confirm", { address: TIP })).body.error, /tip wallet/);
    assert.equal(SU.wallets(L).buyer.exists(), false, "nothing created by failed attempts");
    const r = await call("POST", "/api/confirm", { address: PAYOUT.toLowerCase() });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.done, true);
    assert.deepEqual(r.body.mode, { buy: true, sell: false });
    assert.equal(r.body.payoutAddress, PAYOUT);
    const bw = SU.wallets(L).buyer;
    assert.ok(bw.exists());
    assert.equal(bw.policy().payoutAddress, PAYOUT);
    assert.equal(bw.policy().ownerSecretHash, null, "passphrase deferred");
    assert.deepEqual(bw.policy().caps, { dailySpendCapUsd: 1, maxJobUsd: 0.05, allowanceCapUsd: 1 });
    assert.equal(SU.wallets(L).seller.exists(), false);
    assert.ok(JSON.parse(fs.readFileSync(mcpFile, "utf8")).mcpServers["compute-on-demand"]);
    assert.ok(P.settings(L).completedAt);
    // re-open: change mode / LM Studio without touching the locked payout
    assert.match((await call("POST", "/api/confirm", { address: BEEF, buy: true, sell: false })).body.error, /owner/);
    assert.equal(SU.wallets(L).buyer.policy().payoutAddress, PAYOUT);
    const again = await call("POST", "/api/confirm", { buy: true, sell: false });
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(again.body.created.buyer, undefined);
  } finally {
    await w.close();
  }
});

test("one-screen confirm end to end: Both when LM Studio is present; optional passphrase in Advanced still works", async () => {
  const { L, mcpFile } = homeFor("both");
  const spawned = [], autos = [];
  const { w, call } = await wiz(L, { mcpFile, probeFn: present, spawnFn: () => (spawned.push(1), { pid: 7 }), autostart: async (_L, on) => (autos.push(on), { supported: false }) });
  try {
    const r = await call("POST", "/api/confirm", { address: PAYOUT });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.mode, { buy: true, sell: true });
    assert.ok(r.body.wallets.seller && r.body.wallets.buyer);
    const c = C.read("consent.json", null, { COD_WORKER_HOME: L.sellerWorker });
    assert.ok(c && c.ownerConsent && c.consentedAt);
    assert.equal(c.ownerSecretHash, null);
    assert.deepEqual(c.limits.allowedJobTypes, ["llm_chat", "run_cpu_task"]);
    assert.deepEqual(autos, [true], "start at login requested");
    assert.equal(spawned.length, 1, "seller started");
    assert.equal(SU.wallets(L).seller.policy().payoutAddress, PAYOUT);
  } finally {
    await w.close();
  }
  const p = homeFor("both-pass");
  const { w: w2, call: call2 } = await wiz(p.L, { mcpFile: p.mcpFile, probeFn: present });
  try {
    assert.match((await call2("POST", "/api/confirm", { address: PAYOUT, passphrase: "owner-pass-1", passphrase2: "owner-pass-2" })).body.error, /do not match/);
    const r = await call2("POST", "/api/confirm", { address: PAYOUT, passphrase: "owner-pass-1", passphrase2: "owner-pass-1" });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.ownerPassphraseSet, true);
    assert.ok(SU.wallets(p.L).buyer.ownerOk("owner-pass-1"));
  } finally {
    await w2.close();
  }
});

test("background funding only on Base Sepolia", async () => {
  const { L } = homeFor("fund");
  const calls = [];
  assert.equal(SU.startBackgroundFunding(L, { chainId: 8453, faucetFn: async (...a) => (calls.push(a), { ok: true }) }).started, false);
  assert.equal(SU.startBackgroundFunding(L, { chainId: 31337, faucetFn: async (...a) => (calls.push(a), { ok: true }) }).started, false);
  assert.equal(calls.length, 0);
});

test("wizard hardening: POST without Origin or with a cross-site Origin refused; GET page still works; no address/passphrase from the URL", async () => {
  const { L, mcpFile } = homeFor("sec");
  const { w, call, origin } = await wiz(L, { mcpFile, probeFn: absent, ports: ABSENT });
  try {
    const noOrigin = await fetch(origin + "/api/confirm", { method: "POST", headers: { "x-cod-token": w.token, "content-type": "application/json" }, body: JSON.stringify({ address: PAYOUT }) });
    assert.equal(noOrigin.status, 403);
    assert.equal((await call("POST", "/api/confirm", { address: PAYOUT }, { origin: "http://evil.example" })).status, 403);
    assert.equal(SU.wallets(L).buyer.exists(), false);
    assert.equal((await fetch(w.url)).status, 200);
    assert.equal((await call("GET", "/api/defaults")).status, 200, "GET without Origin still works");
    assert.equal((await fetch(`${origin}/?t=${w.token}&payoutAddress=${BEEF}`)).status, 400);
    assert.equal((await fetch(`${origin}/api/defaults?ownerPassphrase=abcdefgh`, { headers: { "x-cod-token": w.token } })).status, 400);
    const html = await (await fetch(w.url)).text();
    assert.match(html, /Withdraw address \(0x…\)/);
    assert.match(html, /Customize \/ Advanced/);
    assert.match(html, /id="payout" placeholder="0x..."/, "withdraw field is empty");
    assert.ok(!/id="payout"[^>]*value=/.test(html));
    assert.equal((html.match(/<button id="confirm"/g) || []).length, 1);
  } finally {
    await w.close();
  }
});

test("agent setup tools: status, begin never leaks URL/token and ignores address params, wait times out cleanly", async () => {
  const { L, mcpFile } = homeFor("agent");
  const opened = [];
  const opts = { probeFn: absent, ports: ABSENT, mcpFile, wizardDeps: { mcpFile, probeFn: absent, ports: ABSENT }, openBrowser: async (u) => (opened.push(u), true), rpcBalance: async () => ({ eth: "0", usdc: "0" }) };
  const list = CM.combinedTools({ wallet: SU.wallets(L).buyer }, tools({}), L, opts);
  const t = (n) => list.find((x) => x.name === n);
  for (const n of CM.SETUP_TOOLS) {
    assert.ok(t(n), n);
    assert.deepEqual(Object.keys(t(n).inputSchema.properties).filter((k) => /addr|payout|withdraw|pass|cap/i.test(k)), [], `${n} takes no address/caps`);
  }
  let st = await t("setup_status").run({});
  assert.equal(st.configured, false);
  assert.equal(st.lmStudioDetected, false);
  assert.deepEqual(st.defaultMode, { buy: true, sell: false });
  assert.ok(st.missing.includes("withdraw_address"));
  // not_set_up guard does not block setup tools, but still blocks buying
  await assert.rejects(t("wallet_balance").run({}), /setup/);
  const b = await t("setup_begin").run({ address: BEEF, payoutAddress: BEEF, payout_address: BEEF });
  assert.equal(b.status, "setup_page_opened");
  assert.match(b.message, /Opened the local setup page/);
  assert.equal(opened.length, 1);
  const url = new URL(opened[0]);
  const token = url.searchParams.get("t");
  const dump = JSON.stringify(b);
  assert.ok(!dump.includes(token) && !dump.includes(url.port) && !/127\.0\.0\.1|localhost/.test(dump), "no URL or token in the agent result");
  assert.equal(P.settings(L).payoutAddress, undefined, "address params ignored");
  const b2 = await t("setup_begin").run({});
  assert.equal(opened[1], opened[0], "reuses the running setup server");
  assert.ok(!JSON.stringify(b2).includes(token));
  const files = fs.readdirSync(L.data).map((f) => f);
  for (const f of files) { const p = path.join(L.data, f); if (fs.statSync(p).isFile()) assert.ok(!fs.readFileSync(p, "utf8").includes(token), `${f} does not store the token`); }
  const wt = await t("setup_wait").run({ wait_sec: 1 });
  assert.equal(wt.completed, false);
  assert.equal(wt.timedOut, true);
  assert.equal(wt.setup.configured, false);
  // the user confirms on the page
  const r = await fetch(url.origin + "/api/confirm", { method: "POST", headers: { origin: url.origin, "x-cod-token": token, "content-type": "application/json" }, body: JSON.stringify({ address: PAYOUT }) });
  assert.equal(r.status, 200, await r.clone().text());
  const done = await t("setup_wait").run({ wait_sec: 5 });
  assert.equal(done.completed, true, JSON.stringify(done));
  st = await t("setup_status").run({});
  assert.equal(st.configured, true);
  assert.equal(st.payoutSet, true);
  assert.equal(st.mcpConnected, true);
  assert.equal(st.ownerPassphraseSet, false);
  assert.deepEqual(st.missing, []);
  // browser cannot be opened: fallback names the Start menu, still no URL
  const fb = homeFor("agent-fb");
  const l2 = CM.combinedTools({ wallet: SU.wallets(fb.L).buyer }, tools({}), fb.L, { ...opts, mcpFile: fb.mcpFile, wizardDeps: { mcpFile: fb.mcpFile }, openBrowser: async () => false });
  const f = await l2.find((x) => x.name === "setup_begin").run({});
  assert.equal(f.status, "setup_page_not_opened");
  assert.match(f.message, /Start menu > Compute on Demand Setup/);
  assert.ok(!/127\.0\.0\.1|localhost|\?t=/.test(JSON.stringify(f)));
});

async function deferredGate(name, mode) {
  const h = homeFor(name);
  await SU.confirmSetup(h.L, { address: PAYOUT, ...mode }, { mcpFile: h.mcpFile, probeFn: present, fund: false, autostart: async () => ({ supported: false }), spawnFn: () => ({ pid: 1 }) });
  const net = P.network(h.L);
  const benv = { ...(await P.buyerEnv(h.L, net, h.env)), COD_EASY_HOME: h.data };
  const rt = new Runtime(benv);
  return { ...h, rt, benv, gate: new AgentGate(rt) };
}
async function pageFor(benv, id) {
  const srv = approvalServer(benv);
  const r = srv.get(id);
  const url = srv.base() + "/a/" + id;
  const html = await (await fetch(url)).text();
  const post = (body) => fetch(url, { method: "POST", headers: { origin: srv.base(), "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ form: r.form, ...body }).toString() }).then(async (x) => ({ status: x.status, text: await x.text() }));
  return { html, post, form: r.form };
}

test("deferred passphrase: first later owner change creates it on the local approval page; agent cannot set it or bypass the page", async () => {
  const g = await deferredGate("defer", { buy: true, sell: true });
  assert.equal(g.gate.deferredOwner(), true);
  const buyer = SU.wallets(g.L).buyer;
  const raise = { name: "set_spend_caps", run: (a) => buyer.setCaps(a, a.owner_passphrase) };
  // an agent passing a passphrase is ignored: still pending, nothing raised, no passphrase stored
  const res = await g.gate.call(raise, { dailySpendCapUsd: 5, owner_passphrase: "agent-chosen-1", new_passphrase: "agent-chosen-1" }, [raise]);
  assert.equal(res.status, "approval_pending");
  assert.equal(res.url, undefined, "link not handed to the agent when it would let the holder choose the first passphrase");
  assert.ok(!/127\.0\.0\.1/.test(JSON.stringify(res)));
  assert.equal(buyer.policy().caps.dailySpendCapUsd, 1);
  assert.equal(buyer.policy().ownerSecretHash, null);
  const st = await g.gate.status({ approval_id: res.approval_id, wait_sec: 0 });
  assert.equal(st.url, undefined, "approval_status does not leak the link either");
  const pg = await pageFor(g.benv, res.approval_id);
  assert.match(pg.html, /name="new_passphrase"/);
  assert.match((await pg.post({ decision: "approve" })).text, /at least 8/, "a bare click cannot approve");
  assert.match((await pg.post({ decision: "approve", new_passphrase: "short", new_passphrase2: "short" })).text, /at least 8/);
  assert.match((await pg.post({ decision: "approve", new_passphrase: "owner-pass-77", new_passphrase2: "owner-pass-78" })).text, /do not match/);
  assert.equal(buyer.policy().ownerSecretHash, null);
  const noOrigin = await fetch(approvalServer(g.benv).base() + "/a/" + res.approval_id, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ form: pg.form, decision: "approve", new_passphrase: "agent-chosen-1", new_passphrase2: "agent-chosen-1" }).toString() });
  assert.equal(noOrigin.status, 403);
  const ok = await pg.post({ decision: "approve", new_passphrase: "owner-pass-77", new_passphrase2: "owner-pass-77" });
  assert.match(ok.text, /Approved and done/, ok.text.slice(0, 400));
  assert.equal(buyer.policy().caps.dailySpendCapUsd, 5);
  assert.ok(buyer.ownerOk("owner-pass-77"));
  assert.ok(SU.wallets(g.L).seller.ownerOk("owner-pass-77"), "seller wallet shares the new passphrase");
  assert.ok(C.checkOwnerSecret({ COD_WORKER_HOME: g.L.sellerWorker }, "owner-pass-77", C.read("consent.json", null, { COD_WORKER_HOME: g.L.sellerWorker }).ownerSecretHash), "selling consent shares it");
  assert.equal(g.gate.hasPass(), true);
  // afterwards the normal rule applies: the page asks for the existing passphrase
  const res2 = await g.gate.call(raise, { dailySpendCapUsd: 9 }, [raise]);
  assert.equal(res2.status, "approval_pending");
  assert.ok(res2.url);
  const pg2 = await pageFor(g.benv, res2.approval_id);
  assert.ok(!/name="new_passphrase"/.test(pg2.html));
  assert.match((await pg2.post({ decision: "approve", passphrase: "wrong-pass-1" })).text, /Wrong passphrase/);
  assert.equal(buyer.policy().caps.dailySpendCapUsd, 5);
});

test("deferred passphrase: changing the payout address needs the owner to create the passphrase on the local page", async () => {
  const g = await deferredGate("defer-pay", { buy: true, sell: false });
  const buyer = SU.wallets(g.L).buyer;
  const setPay = { name: "set_payout_address", run: (a) => buyer.setPayoutAddress(a.address, a.owner_passphrase) };
  const res = await g.gate.call(setPay, { address: BEEF }, [setPay]);
  assert.equal(res.status, "approval_pending", JSON.stringify(res));
  assert.equal(buyer.policy().payoutAddress, PAYOUT);
  const pg = await pageFor(g.benv, res.approval_id);
  assert.match((await pg.post({ decision: "approve", new_passphrase: "owner-pass-55", new_passphrase2: "owner-pass-55" })).text, /Approved and done/);
  assert.equal(buyer.policy().payoutAddress, BEEF);
  assert.ok(buyer.ownerOk("owner-pass-55"));
  // the combined server still hides set_payout_address from chat entirely
  const names = CM.combinedTools({ wallet: buyer }, tools({}), g.L).map((t) => t.name);
  assert.ok(!names.includes("set_payout_address") && !names.includes("export_key") && !names.includes("wallet_create"));
  const caps = CM.combinedTools({ wallet: buyer }, tools({}), g.L).find((t) => t.name === "set_spend_caps");
  await assert.rejects(caps.run({ dailySpendCapUsd: 20 }), /setup app|owner/);
});

test("setup page Owner settings can create the deferred passphrase locally", async () => {
  const { L, mcpFile } = homeFor("owner-local");
  await SU.confirmSetup(L, { address: PAYOUT, buy: true, sell: false }, { mcpFile, fund: false });
  const { w, call } = await wiz(L, { mcpFile });
  try {
    assert.match((await call("POST", "/api/owner/payout", { address: BEEF, passphrase: "whatever-1" })).body.error, /passphrase/);
    assert.match((await call("POST", "/api/owner/passphrase", { passphrase: "owner-pass-3", passphrase2: "owner-pass-4" })).body.error, /do not match/);
    assert.equal((await call("POST", "/api/owner/passphrase", { passphrase: "owner-pass-3", passphrase2: "owner-pass-3" })).status, 200);
    assert.match((await call("POST", "/api/owner/passphrase", { passphrase: "owner-pass-4", passphrase2: "owner-pass-4" })).body.error, /already set/);
    assert.equal((await call("POST", "/api/owner/payout", { address: BEEF, passphrase: "owner-pass-3" })).status, 200);
    assert.equal(SU.wallets(L).buyer.policy().payoutAddress, BEEF);
  } finally {
    await w.close();
  }
});
