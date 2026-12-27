// Easy installer (t239u): mcp.json merge, LM Studio detection, the setup wizard API, the combined buyer+seller MCP
// tools, seller controls, the LM Studio re-probe and the network settings. No chain needed (see easy-install-e2e).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import net from "node:net";
import readline from "node:readline";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

process.env.COD_KEYSTORE_SCRYPT_N = "1024";
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOTDIR = path.resolve(here, "..", "..");
const EASY_CLI = path.join(ROOTDIR, "node", "src", "easy", "cli.js");
const MCPJ = await import("../src/easy/mcpjson.js");
const LMS = await import("../src/easy/lmstudio.js");
const P = await import("../src/easy/paths.js");
const SU = await import("../src/easy/setup.js");
const SC = await import("../src/easy/seller-control.js");
const SEL = await import("../src/easy/seller.js");
const CM = await import("../src/easy/mcp-combined.js");
const { createWizard } = await import("../src/easy/wizard.js");
const { tools } = await import("../src/mcp.js");
const { C } = await import("../src/shared.js");

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `cod-easy-${p}-`));
const { ethers } = await import("ethers");
const PAYOUT = ethers.getAddress("0x00000000000000000000000000000000da77e400");
const BEEF = ethers.getAddress("0x00000000000000000000000000000000000be5ef");
const TIP = "0x6709f4F58B8fA178Ded5195B28068EAb806D1dcB"; // Base mainnet tip recipient (the Safe)

/** Mock LM Studio: mutable loaded-model list, optional API key, OpenAI chat completions. */
function mockLms({ key = null, models = ["qwen3-4b-instruct"] } = {}) {
  const st = { models: [...models], downloaded: ["big-70b"], calls: 0 };
  const server = http.createServer((req, res) => {
    const json = (c, b) => (res.writeHead(c, { "content-type": "application/json" }), res.end(JSON.stringify(b)));
    if (key && req.headers.authorization !== `Bearer ${key}`) return json(401, { error: "unauthorized" });
    if (req.url === "/v1/models") return json(200, { data: [...st.models, ...st.downloaded].map((id) => ({ id })) });
    if (req.url === "/api/v0/models") return json(200, { data: [...st.models.map((id) => ({ id, type: "llm", state: "loaded" })), ...st.downloaded.map((id) => ({ id, type: "llm", state: "not-loaded" }))] });
    json(404, { error: "nf" });
  });
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ server, st, url: `http://127.0.0.1:${server.address().port}`, port: server.address().port, close: () => new Promise((z) => server.close(z)) })));
}
async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}
function homeFor(name, extra = {}) {
  const data = tmp(name);
  const env = { ...process.env, COD_EASY_HOME: data, ...extra };
  return { data, env, L: P.layout(env) };
}

// ---------------------------------------------------------------- mcp.json
test("mcp.json: created when missing, merged without touching other servers, idempotent, backed up, removable", () => {
  const dir = tmp("mcpj");
  const file = path.join(dir, ".lmstudio", "mcp.json");
  const entry = { command: "node", args: ["cli.js", "mcp"], env: { COD_EASY_HOME: "/x" } };
  const a = MCPJ.installEntry(entry, { file });
  assert.equal(a.changed, true);
  assert.equal(a.backup, null, "no backup of a file that did not exist");
  assert.deepEqual(a.prior, { fileExisted: false, entry: null });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { mcpServers: { "compute-on-demand": entry } });
  assert.equal(MCPJ.installEntry(entry, { file }).changed, false, "same entry: file untouched");
  // the user adds a server later; uninstall keeps it and leaves the file
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  doc.mcpServers.other = { url: "https://example.com/mcp" };
  fs.writeFileSync(file, JSON.stringify(doc));
  const r = MCPJ.removeEntry({ file, prior: a.prior });
  assert.equal(r.changed, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")).mcpServers, { other: { url: "https://example.com/mcp" } });
});

test("mcp.json: existing servers + top-level keys kept, original backed up, a prior hand-made entry restored on uninstall", () => {
  const dir = tmp("mcpj2");
  const file = path.join(dir, "mcp.json");
  const orig = { mcpServers: { "hf-mcp-server": { url: "https://huggingface.co/mcp", headers: { Authorization: "Bearer X" } }, "compute-on-demand": { command: "old" } }, extra: 1 };
  fs.writeFileSync(file, JSON.stringify(orig, null, 2));
  const entry = { command: "node", args: ["a"], env: {} };
  const r = MCPJ.installEntry(entry, { file, now: new Date("2026-12-06T12:00:00Z") });
  assert.ok(r.backup && fs.existsSync(r.backup));
  assert.deepEqual(JSON.parse(fs.readFileSync(r.backup, "utf8")), orig, "backup is the untouched original");
  const now = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(now.mcpServers["hf-mcp-server"], orig.mcpServers["hf-mcp-server"]);
  assert.equal(now.extra, 1);
  assert.deepEqual(now.mcpServers["compute-on-demand"], entry);
  assert.deepEqual(r.prior.entry, { command: "old" });
  MCPJ.removeEntry({ file, prior: r.prior });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), orig, "uninstall puts the earlier entry back");
});

test("mcp.json: comments / trailing commas accepted; invalid JSON is refused and left unchanged; uninstall deletes a file it created", () => {
  const dir = tmp("mcpj3");
  const file = path.join(dir, "mcp.json");
  fs.writeFileSync(file, '{\n  // my servers\n  "mcpServers": { "a": { "command": "x", "args": ["http://u"], }, /* b */ },\n}\n');
  MCPJ.installEntry({ command: "n" }, { file });
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(Object.keys(j.mcpServers), ["a", "compute-on-demand"]);
  assert.equal(j.mcpServers.a.args[0], "http://u", "// inside a string is not a comment");
  const bad = path.join(dir, "bad.json");
  fs.writeFileSync(bad, "{ not json");
  assert.throws(() => MCPJ.installEntry({ command: "n" }, { file: bad }), /not valid JSON/);
  assert.equal(fs.readFileSync(bad, "utf8"), "{ not json");
  fs.writeFileSync(bad, '{"mcpServers": []}');
  assert.throws(() => MCPJ.installEntry({ command: "n" }, { file: bad }), /not an object/);
  const fresh = path.join(dir, "sub", "mcp.json");
  const r = MCPJ.installEntry({ command: "n" }, { file: fresh });
  assert.equal(MCPJ.removeEntry({ file: fresh, prior: r.prior }).deletedFile, true);
  assert.equal(fs.existsSync(fresh), false);
});

test("mcp.json default location follows LM Studio's docs (~/.lmstudio/mcp.json, %USERPROFILE% on Windows)", () => {
  assert.equal(MCPJ.mcpJsonPath({ HOME: "/home/u" }).replace(/\\/g, "/"), process.platform === "win32" ? path.join(os.homedir(), ".lmstudio", "mcp.json").replace(/\\/g, "/") : "/home/u/.lmstudio/mcp.json");
  assert.equal(MCPJ.mcpJsonPath({ COD_LMSTUDIO_MCP_JSON: "/x/m.json" }), "/x/m.json");
});

// ---------------------------------------------------------------- LM Studio detection
test("LM Studio detection: default ports + typed URL, loaded models only, API key, offline, not-local refused", async () => {
  const open = await mockLms();
  const locked = await mockLms({ key: "sekrit" });
  const off = await freePort();
  try {
    const r = await LMS.detect({ ports: [off, open.port] });
    assert.equal(r.best.url, open.url);
    assert.deepEqual(r.best.models, ["qwen3-4b-instruct"], "a downloaded-but-not-loaded model is not offered (L-24)");
    assert.equal(r.found.find((x) => x.url.endsWith(":" + off)).offline, true);
    const a = await LMS.detect({ ports: [locked.port] });
    assert.equal(a.best.authRequired, true);
    assert.match(a.hint, /API token/);
    assert.ok(!JSON.stringify(a).includes("sekrit"));
    const b = await LMS.detect({ ports: [], url: `127.0.0.1:${locked.port}`, apiKey: "sekrit" });
    assert.equal(b.best.ok, true);
    assert.ok(!JSON.stringify(b).includes("sekrit"), "the key is never echoed");
    const none = await LMS.detect({ ports: [off] });
    assert.equal(none.best, null);
    assert.match(none.hint, /Start Server/);
    await assert.rejects(LMS.detect({ url: "http://192.168.1.5:1234", ports: [] }), /on this PC/);
  } finally {
    await open.close();
    await locked.close();
  }
});

// ---------------------------------------------------------------- network / env
test("network.json: ships Base mainnet; a network file without the mainnet release channel stays testnet only (even with COD_ALLOW_MAINNET); buyer bootstrap = network list + own seller; seller listens on all interfaces", async () => {
  const { L, data } = homeFor("net");
  const n = P.network(L);
  assert.equal(n.chainId, 8453);
  assert.equal(n.mainnet, true);
  assert.equal(n.lan, false, "public wss relay listed since 2026-12-25: internet mode so NATed PCs reserve a relay slot");
  assert.ok(n.bootstrap.length >= 1 && n.bootstrap.every((a) => /\/wss\/p2p\//.test(a)), "shipped bootstrap is the public wss relay");
  assert.deepEqual(n.relays, n.bootstrap);
  const main = path.join(data, "main-chain.json");
  fs.writeFileSync(main, JSON.stringify({ chainId: 8453, rpcUrl: "https://mainnet.base.org" }));
  const nf = path.join(data, "network.json");
  fs.writeFileSync(nf, JSON.stringify({ chainFile: main }));
  assert.throws(() => P.network(P.layout({ COD_EASY_HOME: data, COD_EASY_NETWORK: nf, COD_ALLOW_MAINNET: "1" })), /only runs on the Base Sepolia testnet/);
  fs.writeFileSync(main, JSON.stringify({ chainId: 31337 }));
  assert.throws(() => P.network(P.layout({ COD_EASY_HOME: data, COD_EASY_NETWORK: nf })), /testnet/);
  assert.equal(P.network(P.layout({ COD_EASY_HOME: data, COD_EASY_NETWORK: nf, COD_EASY_ALLOW_LOCAL_CHAIN: "1" })).chainId, 31337, "local anvil only with the test switch");
  // bootstrap from network.json + this PC's seller, stray env vars dropped
  const relay = "/dns4/relay.example.com/tcp/4001/p2p/12D3KooWAbc";
  fs.writeFileSync(nf, JSON.stringify({ chainFile: path.join(ROOTDIR, "networks/base-sepolia/chain.json"), bootstrap: [relay, "garbage"], relays: [relay], lan: false, sellerPort: 4555 }));
  const L2 = P.layout({ COD_EASY_HOME: data, COD_EASY_NETWORK: nf });
  const n2 = P.network(L2);
  assert.deepEqual(n2.bootstrap, [relay]);
  P.saveSettings(L2, { mode: { buy: true, sell: true } });
  const pid = await P.ensureSellerPeerKey(L2);
  const benv = await P.buyerEnv(L2, n2, { COD_ALLOW_MAINNET: "1", COD_BOOTSTRAP: "/ip4/6.6.6.6/tcp/1/p2p/x", PATH: "p" });
  assert.equal(benv.COD_ALLOW_MAINNET, undefined);
  assert.equal(benv.COD_BOOTSTRAP, `${relay},/ip4/127.0.0.1/tcp/4555/p2p/${pid}`);
  assert.equal(benv.COD_RELAYS, relay);
  assert.equal(benv.COD_LAN, undefined, "lan: false once a public relay exists");
  assert.equal(benv.COD_LISTEN, "/ip4/127.0.0.1/tcp/0", "the buyer only dials out");
  const senv = P.sellerEnv(L2, n2, {});
  assert.equal(senv.COD_LISTEN, "/ip4/0.0.0.0/tcp/4555", "seller reachable from the LAN");
  assert.equal(senv.COD_NODE_HOME, L2.seller);
  assert.equal(senv.COD_WORKER_HOME, L2.sellerWorker);
  // shipped default since 2026-12-25: the public wss relay, internet mode (LAN discovery by mDNS stays on)
  const { L: L3 } = homeFor("net3");
  const n3 = P.network(L3);
  const b3 = await P.buyerEnv(L3, n3, {});
  assert.equal(b3.COD_LAN, undefined);
  assert.equal(b3.COD_BOOTSTRAP, n3.bootstrap.join(","), "buy-only: the public wss relay from network.json");
  assert.equal(b3.COD_RELAYS, n3.relays.join(","));
});

// ---------------------------------------------------------------- wizard API
async function wiz(L, deps = {}) {
  const w = createWizard({ deps: { layout: L, ...deps } });
  await w.listen();
  const call = async (method, p, body, headers = {}) => {
    const r = await fetch(`http://127.0.0.1:${w.port}${p}`, { method, headers: { "x-cod-token": w.token, ...(method === "POST" ? { origin: `http://127.0.0.1:${w.port}` } : {}), ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { w, call };
}

test("wizard: token, Host and Origin checks; page needs the token", async () => {
  const { L } = homeFor("wsec");
  const { w, call } = await wiz(L);
  try {
    assert.equal((await call("GET", "/api/state", null, { "x-cod-token": "nope" })).status, 403);
    assert.equal((await call("GET", "/api/state", null, { origin: "http://evil.example" })).status, 403);
    const rebind = await new Promise((resolve) => http.get({ host: "127.0.0.1", port: w.port, path: "/api/state", headers: { host: "evil.example:" + w.port, "x-cod-token": w.token } }, (r) => resolve(r.statusCode)));
    assert.equal(rebind, 421);
    assert.equal((await fetch(`http://127.0.0.1:${w.port}/`)).status, 403);
    const page = await fetch(w.url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Compute on Demand setup/);
    const st = await call("GET", "/api/state");
    assert.equal(st.status, 200);
    assert.equal(st.body.network.chainId, 8453);
    const nonJson = await fetch(`http://127.0.0.1:${w.port}/api/mode`, { method: "POST", headers: { "x-cod-token": w.token, "content-type": "text/plain", origin: `http://127.0.0.1:${w.port}` }, body: "{}" });
    assert.equal(nonJson.status, 415, "no simple cross-site form posts");
  } finally {
    await w.close();
  }
});

test("wizard: full buy + sell setup with a mock LM Studio (payout before wallets, typed I AGREE, passphrase, mcp.json, autostart)", async () => {
  const { L, data } = homeFor("wflow");
  const lms = await mockLms({ key: "tok-123" });
  const mcpFile = path.join(data, "lmstudio", "mcp.json");
  fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
  fs.writeFileSync(mcpFile, JSON.stringify({ mcpServers: { keepme: { command: "x" } } }));
  const autostarts = [], spawned = [];
  const { w, call } = await wiz(L, { mcpFile, nodePath: "C:/node/node.exe", autostart: async (_L, on) => (autostarts.push(on), { supported: true, enabled: on }), spawnFn: () => (spawned.push(1), { pid: 4242 }), rpcBalance: async (a) => ({ eth: "0.0", usdc: a ? "0.0" : "?" }) });
  try {
    // order is enforced
    assert.match((await call("POST", "/api/consent", { agree: "I AGREE", ownerName: "O", passphrase: "owner-pass-1", passphrase2: "owner-pass-1" })).body.error, /buy and\/or sell first/);
    const d = await call("POST", "/api/lmstudio/detect", { url: lms.url });
    assert.equal(d.body.best.authRequired, true);
    assert.match((await call("POST", "/api/lmstudio/save", { url: lms.url })).body.error, /API token/);
    const saved = await call("POST", "/api/lmstudio/save", { url: lms.url, apiKey: "tok-123" });
    assert.deepEqual(saved.body.models, ["qwen3-4b-instruct"]);
    const cfg = C.read("config.json", null, { COD_WORKER_HOME: L.sellerWorker });
    assert.equal(cfg.backends.lmstudio.apiKey, "tok-123", "key kept in the seller config only");
    assert.notEqual(cfg.name, os.hostname(), "offers do not carry the PC's name");
    assert.ok(!JSON.stringify((await call("GET", "/api/state")).body).includes("tok-123"), "the key is never sent back to the page");
    assert.equal((await call("POST", "/api/mode", { buy: false, sell: false })).status, 400);
    await call("POST", "/api/mode", { buy: true, sell: true });
    assert.match((await call("POST", "/api/consent", { agree: "I AGREE", ownerName: "O", passphrase: "owner-pass-1", passphrase2: "owner-pass-1" })).body.error, /payout address first/);
    assert.match((await call("POST", "/api/payout", { address: "0x123" })).body.error, /not a valid wallet address/);
    assert.match((await call("POST", "/api/payout", { address: TIP })).body.error, /tip wallet, not yours/, "never Darren's tip wallet by accident");
    assert.equal((await call("POST", "/api/payout", { address: PAYOUT.toLowerCase() })).body.payoutAddress, PAYOUT);
    // consent is a deliberate act
    assert.match((await call("POST", "/api/consent", { agree: "i agree", ownerName: "O", passphrase: "owner-pass-1", passphrase2: "owner-pass-1" })).body.error, /I AGREE/);
    assert.match((await call("POST", "/api/consent", { agree: "I AGREE", ownerName: "O", passphrase: "short", passphrase2: "short" })).body.error, /at least 8/);
    assert.match((await call("POST", "/api/consent", { agree: "I AGREE", ownerName: "O", passphrase: "owner-pass-1", passphrase2: "owner-pass-2" })).body.error, /do not match/);
    assert.match((await call("POST", "/api/consent", { agree: "I AGREE", ownerName: "O", passphrase: "owner-pass-1", passphrase2: "owner-pass-1", caps: { maxJobUsd: 9999 } })).body.error, /maxJobUsd/);
    assert.equal(C.read("consent.json", null, { COD_WORKER_HOME: L.sellerWorker }), null, "nothing approved by a failed attempt");
    const c = await call("POST", "/api/consent", { agree: "I AGREE", ownerName: "Owner", passphrase: "owner-pass-1", passphrase2: "owner-pass-1", idleOnly: false, caps: { dailySpendCapUsd: 0.5, maxJobUsd: 0.02 } });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.ok(c.body.seller && c.body.buyer && c.body.seller !== c.body.buyer);
    assert.deepEqual(c.body.limits.allowedJobTypes, ["llm_chat", "run_cpu_task"]);
    assert.equal(c.body.buyerCaps.maxJobUsd, 0.02);
    const W = SU.wallets(L);
    assert.equal(W.seller.policy().payoutAddress, PAYOUT);
    assert.equal(W.buyer.policy().payoutAddress, PAYOUT);
    assert.ok(W.buyer.ownerOk("owner-pass-1") && W.seller.ownerOk("owner-pass-1"));
    assert.ok(fs.existsSync(path.join(L.seller, "peer-key.pb")));
    // payout is now locked to the owner passphrase
    assert.match((await call("POST", "/api/payout", { address: BEEF })).body.error, /owner passphrase/);
    assert.match((await call("POST", "/api/owner/payout", { address: BEEF, passphrase: "wrong-pass!" })).body.error, /passphrase/);
    assert.equal((await call("POST", "/api/owner/payout", { address: BEEF, passphrase: "owner-pass-1" })).status, 200);
    assert.equal(W.buyer.policy().payoutAddress, BEEF);
    assert.match((await call("POST", "/api/owner/caps", { passphrase: "nope-nope", dailySpendCapUsd: 3 })).body.error, /passphrase/);
    assert.equal((await call("POST", "/api/owner/caps", { passphrase: "owner-pass-1", dailySpendCapUsd: 3 })).body.caps.dailySpendCapUsd, 3);
    // funding
    const bal = await call("GET", "/api/balances");
    assert.equal(bal.body.rows.length, 2);
    // hookup
    const con = await call("POST", "/api/connect", { autostart: true });
    assert.equal(con.status, 200, JSON.stringify(con.body));
    const m = JSON.parse(fs.readFileSync(mcpFile, "utf8"));
    assert.deepEqual(m.mcpServers.keepme, { command: "x" });
    assert.deepEqual(m.mcpServers["compute-on-demand"], { command: "C:/node/node.exe", args: [L.easyCli, "mcp"], env: { COD_EASY_HOME: data } });
    assert.ok(con.body.mcp.backup);
    assert.deepEqual(autostarts, [true]);
    assert.equal(P.settings(L).autostart, true);
    assert.equal((await call("POST", "/api/connect", {})).body.mcp.changed, false, "re-running is a no-op");
    assert.deepEqual(P.settings(L).mcpPrior, { fileExisted: true, entry: null }, "the prior state is the one before the FIRST install");
    const s = await call("POST", "/api/seller/start", {});
    assert.equal(s.body.started, true);
    assert.equal(spawned.length, 1);
    const st = (await call("GET", "/api/state")).body;
    assert.equal(st.mcp.connected, true);
    assert.deepEqual(st.wallets, { seller: c.body.seller, buyer: c.body.buyer });
    // uninstall path: entry removed, other servers kept
    SU.disconnectLmStudio(L);
    assert.deepEqual(JSON.parse(fs.readFileSync(mcpFile, "utf8")).mcpServers, { keepme: { command: "x" } });
  } finally {
    await w.close();
    await lms.close();
  }
});

test("wizard: buy-only first, sell added later with the same passphrase", async () => {
  const { L } = homeFor("wlater");
  SU.saveMode(L, { buy: true, sell: false });
  SU.savePayout(L, { address: PAYOUT });
  const a = await SU.consentAndCreate(L, { agree: "I AGREE", ownerName: "O", passphrase: "owner-pass-1", passphrase2: "owner-pass-1" });
  assert.ok(a.buyer && !a.seller);
  assert.equal(C.read("consent.json", null, { COD_WORKER_HOME: L.sellerWorker }), null, "buying alone writes no selling consent");
  await SU.saveLmStudio(L, { url: "http://127.0.0.1:1", probeFn: async () => ({ ok: false, reason: "fetch failed" }) });
  SU.saveMode(L, { buy: true, sell: true });
  await assert.rejects(SU.consentAndCreate(L, { agree: "I AGREE", ownerName: "O", passphrase: "another-pass" }), /passphrase/);
  const b = await SU.consentAndCreate(L, { agree: "I AGREE", ownerName: "O", passphrase: "owner-pass-1" });
  assert.ok(b.seller);
  assert.equal(b.created.buyer, false, "the buyer wallet is kept");
  assert.ok(SU.wallets(L).seller.ownerOk("owner-pass-1"));
});

// ---------------------------------------------------------------- seller controls + combined MCP
async function sellerReady(name) {
  const h = homeFor(name);
  SU.saveMode(h.L, { buy: true, sell: true });
  SU.savePayout(h.L, { address: PAYOUT });
  await SU.saveLmStudio(h.L, { url: "http://127.0.0.1:1", probeFn: async () => ({ ok: false, reason: "fetch failed" }) });
  await SU.consentAndCreate(h.L, { agree: "I AGREE", ownerName: "O", passphrase: "owner-pass-1", passphrase2: "owner-pass-1" });
  return h;
}

test("combined MCP: buyer tools + seller tools, no owner-passphrase tool reachable from chat", async () => {
  const { L } = await sellerReady("cm");
  const buyerList = tools({});
  const list = CM.combinedTools({ wallet: SU.wallets(L).buyer }, buyerList, L);
  const names = list.map((t) => t.name);
  for (const n of ["run_job", "market_quote", "job_result", "wallet_balance", "withdraw", "seller_status", "seller_start", "seller_stop", "seller_pause", "seller_resume", "seller_set_price", "seller_earnings", "seller_withdraw"]) assert.ok(names.includes(n), n);
  for (const n of CM.HIDDEN_BUYER_TOOLS) assert.ok(!names.includes(n), `${n} hidden`);
  assert.equal(new Set(names).size, names.length, "no duplicate tool names");
  for (const t of list) assert.ok(!JSON.stringify(t.inputSchema).includes("passphrase"), `${t.name} takes no passphrase`);
  // set_spend_caps: lowering works, raising is refused and points at the setup app
  const caps = list.find((t) => t.name === "set_spend_caps");
  assert.equal((await caps.run({ maxJobUsd: 0.01 })).caps.maxJobUsd, 0.01);
  await assert.rejects(caps.run({ maxJobUsd: 5 }), /setup app/);
  assert.equal(SU.wallets(L).buyer.policy().caps.maxJobUsd, 0.01);
});

test("seller controls: pause / resume / stop / start / price within the owner's floor; status states", async () => {
  const { L } = await sellerReady("sc");
  const T = Object.fromEntries(CM.sellerTools(L, { spawnFn: () => ({ pid: 99999999 }) }).map((t) => [t.name, t]));
  assert.equal((await T.seller_status.run({})).state, "not_running");
  await T.seller_pause.run({ reason: "x".repeat(500) });
  const ctl = C.read("control.json", null, { COD_WORKER_HOME: L.sellerWorker });
  assert.equal(ctl.paused, true);
  assert.equal(ctl.reason.length, 200);
  await T.seller_resume.run({});
  assert.equal(C.read("control.json", null, { COD_WORKER_HOME: L.sellerWorker }).paused, false);
  // a running seller (this process stands in for it)
  P.writeJson(L.sellerPid, { pid: process.pid });
  SC.writeStatus(L, { state: "earning", models: ["qwen3-4b-instruct"] });
  let st = await T.seller_status.run({});
  assert.equal(st.state, "earning");
  assert.equal(st.selling, true);
  assert.deepEqual(st.modelsOffered, ["qwen3-4b-instruct"]);
  await T.seller_pause.run({});
  assert.equal((await T.seller_status.run({})).state, "paused");
  const started = await T.seller_start.run({});
  assert.equal(started.alreadyRunning, true, "start on a running seller only clears pause / stop");
  assert.equal((await T.seller_status.run({})).state, "earning");
  await T.seller_stop.run({});
  assert.equal((await T.seller_status.run({})).state, "stopping");
  fs.rmSync(L.sellerPid);
  assert.equal((await T.seller_status.run({})).state, "stopped");
  const s2 = await T.seller_start.run({});
  assert.equal(s2.started, true);
  assert.equal(C.read("control.json", null, { COD_WORKER_HOME: L.sellerWorker }).stopped, false);
  // prices
  const floor = C.effectivePolicy({ COD_WORKER_HOME: L.sellerWorker }).minAskRatio;
  await assert.rejects(T.seller_set_price.run({ tool: "llm_chat", ratio: floor / 2 }), /below the owner's floor/);
  await assert.rejects(T.seller_set_price.run({ tool: "llm_chat", ratio: 50 }), /at most 10/);
  await assert.rejects(T.seller_set_price.run({ tool: "generate_image", ratio: 1 }), /owner allowed/);
  assert.equal((await T.seller_set_price.run({ tool: "llm_chat@qwen3-4b-instruct", ratio: 1.2 })).asks.perTool["llm_chat@qwen3-4b-instruct"], 1.2);
  assert.equal((await T.seller_set_price.run({ tool: "*", ratio: 0.9 })).asks.default, 0.9);
  assert.equal(JSON.parse(fs.readFileSync(L.askFile, "utf8")).defaultAskRatio, 0.9);
});

test("seller controls refuse before setup (consent cannot be given from chat)", async () => {
  const { L } = homeFor("nosetup");
  const T = Object.fromEntries(CM.sellerTools(L, { spawnFn: () => assert.fail("must not spawn") }).map((t) => [t.name, t]));
  assert.equal((await T.seller_status.run({})).state, "not_set_up");
  await assert.rejects(T.seller_start.run({}), /setup app/);
  await assert.rejects(T.seller_pause.run({}), /not set up/);
  await assert.rejects(T.seller_set_price.run({ tool: "*", ratio: 1 }), /not set up/);
});

test("combined MCP over stdio (cli.js mcp): initialize + tools/list", { timeout: 30000 }, async () => {
  const { env } = await sellerReady("stdio");
  const p = spawn(process.execPath, [EASY_CLI, "mcp"], { env: { ...env, COD_AUTO_REFUND: "0" }, stdio: ["pipe", "pipe", "pipe"] });
  const rl = readline.createInterface({ input: p.stdout });
  const waiting = new Map();
  rl.on("line", (l) => { try { const m = JSON.parse(l); waiting.get(m.id)?.(m); } catch {} });
  const rpc = (id, method, params = {}) => new Promise((r) => { waiting.set(id, r); p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  try {
    const init = await rpc(1, "initialize", {});
    assert.equal(init.result.serverInfo.name, "compute-on-demand");
    assert.match(init.result.instructions, /seller_status/);
    const list = await rpc(2, "tools/list");
    const names = list.result.tools.map((t) => t.name);
    assert.ok(names.includes("run_job") && names.includes("seller_start") && !names.includes("export_key"));
    const st = await rpc(3, "tools/call", { name: "seller_status", arguments: {} });
    assert.equal(st.result.structuredContent.state, "not_running");
  } finally {
    p.kill();
  }
});

// ---------------------------------------------------------------- re-probe / waiting / port
test("re-probe: a model loaded / swapped / unloaded is re-announced at once; LM Studio going away is reported", async () => {
  let probe = { ok: false, reason: "fetch failed" };
  const announced = [], statuses = [];
  const rp = new SEL.Reprober({ probe: async () => probe, announce: async () => announced.push(1), onStatus: (s) => statuses.push(s), everyMs: 1e9 });
  assert.equal((await rp.tick()).first, true);
  assert.equal(announced.length, 0, "first look only records");
  probe = { ok: true, models: ["b-model", "a-model"] };
  assert.equal((await rp.tick()).changed, true, "LM Studio started after the seller");
  assert.equal(announced.length, 1);
  assert.deepEqual(statuses.at(-1).models, ["a-model", "b-model"]);
  assert.equal((await rp.tick()).changed, false, "same set, other order: no re-announce");
  probe = { ok: true, models: ["a-model"] };
  await rp.tick();
  probe = { ok: false, reason: "fetch failed" };
  await rp.tick();
  assert.equal(announced.length, 3);
  assert.equal(statuses.at(-1).lmStudio.ok, false);
  probe = null; // a probe that throws
  const rp2 = new SEL.Reprober({ probe: async () => { throw new Error("boom"); }, announce: async () => {}, everyMs: 1e9 });
  assert.deepEqual((await rp2.tick()).models, []);
});

test("waitForLmStudio: returns once a model is loaded, stops on the owner's stop, times out to start without it", async () => {
  let n = 0;
  const r = await SEL.waitForLmStudio({ probe: async () => (++n >= 3 ? { ok: true, models: ["m"] } : { ok: false }), everyMs: 1, maxMs: 10000 });
  assert.deepEqual(r, { ok: true, models: ["m"] });
  assert.equal(n, 3);
  assert.equal((await SEL.waitForLmStudio({ probe: async () => ({ ok: false }), shouldStop: () => true })).stopped, true);
  const t = await SEL.waitForLmStudio({ probe: async () => ({ ok: false, reason: "down" }), everyMs: 1, maxMs: 20 });
  assert.equal(t.timedOut, true);
  assert.equal(t.reason, "down");
});

test("seller port: the next free port is used when the configured one is taken", async () => {
  assert.equal(await SEL.pickPort(4001, 5, async (p) => p === 4003), 4003);
  await assert.rejects(SEL.pickPort(4001, 2, async () => false), /No free TCP port/);
});

test("seller daemon exits at once when stopped by the owner or when selling is off", async () => {
  const { env, L } = await sellerReady("sd");
  SC.stop(L);
  assert.equal(await SEL.runSeller(env, { log: () => {} }), 0);
  const h2 = homeFor("sd2");
  P.saveSettings(h2.L, { mode: { buy: true, sell: false } });
  assert.equal(await SEL.runSeller(h2.env, { log: () => {} }), 0);
});

test("provider widens its on-chain capability mask when a backend appears after start (gasless: registerWithSig; with ETH: updatePeer)", async () => {
  const { ProviderNode } = await import("../src/provider.js");
  const { capsMaskFrom } = await import("../src/chain.js");
  const cpu = capsMaskFrom({ runnable: ["run_cpu_task"] });
  const both = capsMaskFrom({ runnable: ["run_cpu_task", "llm_chat"] });
  const calls = [];
  const fake = (gasless) => ({
    capsMaskOnChain: cpu, capsNow: { runnable: ["run_cpu_task", "llm_chat"], gpus: [], models: {} }, workerEnv: { COD_WORKER_HOME: tmp("wcaps") }, name: "t", log: () => {},
    p2p: { node: { peerId: { toMultihash: () => ({ bytes: new Uint8Array([1, 2, 3]) }) } } },
    c: { registry: { updatePeer: async (...a) => (calls.push(["updatePeer", a[2]]), { wait: async () => {} }) } },
    gas: { gasless: async () => gasless, register: async (pid, meta, stake, mask) => (calls.push(["registerWithSig", stake, mask]), { hash: "0x" }) },
  });
  const g = fake(true);
  assert.equal(await ProviderNode.prototype.widenCapsOnChain.call(g), true);
  assert.deepEqual(calls.at(-1), ["registerWithSig", 0n, both], "gasless re-registration, no stake");
  assert.equal(g.capsMaskOnChain, both);
  assert.equal(await ProviderNode.prototype.widenCapsOnChain.call(g), false, "nothing new: no transaction");
  const d = fake(false);
  assert.equal(await ProviderNode.prototype.widenCapsOnChain.call(d), true);
  assert.deepEqual(calls.at(-1), ["updatePeer", both]);
  // a capability that went away is not removed (no tx per LM Studio restart); a failed attempt waits a minute
  const n = fake(true);
  n.capsNow = { runnable: [], gpus: [], models: {} };
  assert.equal(await ProviderNode.prototype.widenCapsOnChain.call(n), false);
  const f = fake(true);
  f.gas.register = async () => { throw new Error("relayer down"); };
  await assert.rejects(ProviderNode.prototype.widenCapsOnChain.call(f), /relayer down/);
  assert.equal(f.capsMaskOnChain, cpu);
  assert.equal(await ProviderNode.prototype.widenCapsOnChain.call(f), false, "throttled after a failure");
});

test("one seller per data folder: the pid lock refuses a second live seller and replaces a stale one", () => {
  const { L } = homeFor("lock");
  assert.equal(SEL.acquirePidLock(L, process.pid), 0);
  assert.equal(SEL.acquirePidLock(L, 12345678), process.pid, "a live seller holds it");
  fs.writeFileSync(L.sellerPid, JSON.stringify({ pid: 2147483000 }));
  assert.equal(SEL.acquirePidLock(L, process.pid), 0, "dead pid: lock taken over");
});

test("combined MCP before setup: buyer tools say how to set up instead of a file error", async () => {
  const { L } = homeFor("pre");
  const { AgentWallet } = await import("../src/wallet.js");
  const list = CM.combinedTools({ wallet: new AgentWallet({ home: path.join(L.buyer, "wallet") }) }, tools({}), L);
  await assert.rejects(list.find((t) => t.name === "wallet_balance").run({}), /setup app/);
  assert.equal((await list.find((t) => t.name === "seller_status").run({})).state, "not_set_up");
});

// ---------------------------------------------------------------- installer files + release zip
test("installer scripts: npm only with --ignore-scripts, per-user paths, no mainnet, uninstall keeps wallets by default", () => {
  const rd = (p) => fs.readFileSync(path.join(ROOTDIR, p), "utf8");
  for (const f of ["installer/windows/install.ps1", "scripts/build-release.mjs"]) {
    const calls = rd(f).match(/npm["',\s[]+"?(ci|install)\b[^\n]*/g) || [];
    assert.ok(calls.length, f);
    for (const c of calls) assert.match(c, /--ignore-scripts/, `${f}: ${c}`);
  }
  const inst = rd("installer/windows/install.ps1");
  assert.match(inst, /LOCALAPPDATA\\ComputeOnDemand\\app/);
  assert.match(inst, /OpenJS\.NodeJS\.LTS/);
  assert.ok(!/RunAs|Set-ExecutionPolicy|HKLM:|New-NetFirewallRule/i.test(inst), "no admin-only actions");
  for (const f of ["installer/windows/install.ps1", "installer/windows/uninstall.ps1", "installer/windows/autostart.ps1", "installer/windows/tray.ps1", "node/src/easy/paths.js", "node/src/easy/setup.js"]) assert.ok(!/COD_ALLOW_MAINNET\s*[=:]\s*["']?1/.test(rd(f)), `${f} never enables mainnet`);
  const un = rd("installer/windows/uninstall.ps1");
  assert.match(un, /-ceq "DELETE"/, "wallets are deleted only when DELETE is typed");
  assert.match(un, /disconnect/, "mcp.json entry removed");
  const cmd = rd("installer/windows/Uninstall-ComputeOnDemand.cmd").split(/\r?\n/).filter((l) => l && !/^(@echo|rem )/i.test(l));
  assert.equal(cmd.length, 1, "the uninstall .cmd is one line: it is deleted while it runs");
  assert.match(rd("Install-ComputeOnDemand.cmd"), /\r\n/, ".cmd files use CRLF");
  const n = JSON.parse(rd("network.json"));
  assert.equal(n.chainId, 8453);
  assert.equal(n.releaseChannel, "mainnet");
  assert.equal(n.lan, false, "public wss relay listed since 2026-12-25");
});

test("release zip: allow-listed tracked files only; tests, wallets, consent, keys and settings are refused", async () => {
  const BR = await import("../../scripts/build-release.mjs");
  const picked = BR.selectFiles(["node/src/cli.js", "node/test/x.test.js", "contracts/src/A.sol", ".env", "node/src/easy/ui/wizard.html", "installer/windows/install.ps1", "worker/lib/a.test.cjs", "docs/x.md", "network.json", "hub/server.cjs"]);
  assert.deepEqual(picked, ["node/src/cli.js", "node/src/easy/ui/wizard.html", "installer/windows/install.ps1", "network.json"]);
  const d = tmp("rel");
  fs.mkdirSync(path.join(d, "node", "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(d, "node", "node_modules", "x", "wallet.json"), "{}"); // dependencies are not scanned by name
  fs.writeFileSync(path.join(d, "ok.js"), "const privateKeyNote = 'never';");
  assert.deepEqual(BR.scanForSecrets(d), []);
  fs.mkdirSync(path.join(d, "a"));
  fs.writeFileSync(path.join(d, "a", "wallet.json"), "{}");
  fs.writeFileSync(path.join(d, "consent.json"), "{}");
  fs.writeFileSync(path.join(d, "k.txt"), "-----BEGIN EC PRIVATE KEY-----\nabc");
  fs.writeFileSync(path.join(d, "c.js"), `const PRIVATE_KEY = "0x${"ab".repeat(32)}"`);
  const bad = BR.scanForSecrets(d).join("\n");
  for (const f of ["a/wallet.json", "consent.json", "k.txt", "c.js"]) assert.match(bad, new RegExp(f.replace(".", "\\.")));
});

test("installer PowerShell scripts parse (needs pwsh; skipped without it)", { skip: !(process.env.COD_PWSH || ["/usr/bin/pwsh", "/usr/local/bin/pwsh"].find((p) => fs.existsSync(p))) && "pwsh not found (set COD_PWSH)" }, async () => {
  const { execFileSync } = await import("node:child_process");
  const pwsh = process.env.COD_PWSH || ["/usr/bin/pwsh", "/usr/local/bin/pwsh"].find((p) => fs.existsSync(p));
  const out = execFileSync(pwsh, ["-NoProfile", "-Command", `$n=0; foreach ($f in Get-ChildItem '${path.join(ROOTDIR, "installer", "windows")}' -Filter *.ps1) { $t=$null; $e=$null; [System.Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$t, [ref]$e) | Out-Null; foreach ($x in $e) { $n++; Write-Output ($f.Name + ':' + $x.Extent.StartLineNumber + ' ' + $x.Message) } }; Write-Output "errors=$n"`], { encoding: "utf8" });
  assert.match(out, /errors=0/, out);
});
