// Job privacy (docs/privacy.md): end-to-end payload encryption, no plaintext at rest, the private flag,
// ack / TTL purge, protocol compatibility and the confidential_only stub.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { ethers } from "ethers";
import * as SEAL from "../src/seal.js";
import { createCodNode, PROTO } from "../src/p2p.js";
import { deployAll, contracts, units } from "../src/chain.js";
import { AgentWallet } from "../src/wallet.js";
import { ProviderNode } from "../src/provider.js";
import { Buyer } from "../src/buyer.js";
import { C, OPS, ROOT } from "../src/shared.js";
import { ANVIL, NEEDS_CHAIN } from "./foundry.js";

const require = createRequire(import.meta.url);
const { startMocks } = require(path.join(ROOT, "mock/backends.cjs"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));

// ------------------------------------------------------------------ crypto (no chain)
test("seal: X25519 + HKDF + AES-256-GCM round trip; wrong key, wrong context and every tampered field are rejected", () => {
  const k = SEAL.newKeyPair();
  const msg = { args: { messages: [{ role: "user", content: "CANARY-seal-1" }] }, n: 1 };
  const env = SEAL.seal(msg, k.pub, "ctx");
  assert.equal(env.alg, "x25519-hkdf-sha256-aes256gcm");
  assert.ok(!JSON.stringify(env).includes("CANARY-seal-1"), "ciphertext must not contain the plaintext");
  assert.deepEqual(SEAL.open(env, k.priv, "ctx"), msg);
  assert.notEqual(JSON.stringify(SEAL.seal(msg, k.pub, "ctx")), JSON.stringify(env), "fresh ephemeral key + nonce every time");
  const reject = (e, priv = k.priv, aad = "ctx") => assert.throws(() => SEAL.open(e, priv, aad), (x) => x.code === "bad_seal");
  reject(env, SEAL.newKeyPair().priv); // wrong recipient key
  reject(env, k.priv, "other-context"); // replayed into another job
  const flip = (hex) => (hex[0] === "0" ? "1" : "0") + hex.slice(1);
  reject({ ...env, ct: Buffer.from(Buffer.from(env.ct, "base64").map((b, i) => (i === 0 ? b ^ 1 : b))).toString("base64") });
  reject({ ...env, tag: flip(env.tag) });
  reject({ ...env, iv: flip(env.iv) });
  reject({ ...env, epk: SEAL.newKeyPair().pub });
  reject({ ...env, kid: SEAL.newKeyPair().pub });
  reject({ ...env, alg: "none" });
  reject(null);
});

test("seal: the buyer's result key is derived from its wallet (same job -> same key, other job / other wallet -> other key)", async () => {
  const w = ethers.Wallet.createRandom();
  const ctx = { chainId: 31337, escrow: "0x00000000000000000000000000000000000000Ee", jobId: "7" };
  const a = await SEAL.deriveResultKey(w, ctx);
  assert.equal((await SEAL.deriveResultKey(w, ctx)).pub, a.pub, "re-derivable after a restart");
  assert.notEqual((await SEAL.deriveResultKey(w, { ...ctx, jobId: "8" })).pub, a.pub);
  assert.notEqual((await SEAL.deriveResultKey(ethers.Wallet.createRandom(), ctx)).pub, a.pub);
  assert.deepEqual(SEAL.open(SEAL.seal({ ok: 1 }, a.pub, "r"), a.priv, "r"), { ok: 1 });
});

test("JobKeys: single use, expiry and cap; the private half is never serializable output of issue()", () => {
  const jk = new SEAL.JobKeys({ ttlMs: 50, max: 3 });
  const pub = jk.issue({ peerId: "p1" });
  assert.match(pub, /^[0-9a-f]{64}$/);
  assert.equal(jk.get(pub).peerId, "p1");
  assert.ok(jk.consume(pub));
  assert.equal(jk.get(pub), null, "a consumed key is gone");
  const old = jk.issue({ ttlMs: 1 });
  return sleep(10).then(() => {
    assert.equal(jk.get(old), null, "expired");
    // R1-2: a full table refuses new keys (code busy) instead of evicting another peer's key
    let busy = 0;
    for (let i = 0; i < 6; i++) try { jk.issue({ peerId: "p" + i }); } catch (e) { assert.equal(e.code, "busy"); busy++; }
    assert.ok(jk.size <= 3);
    assert.equal(busy, 3);
  });
});

// ------------------------------------------------------------------ fixture: anvil + libp2p + mock echo LLM
const CANARY = "CANARY-" + crypto.randomBytes(6).toString("hex");
async function echoLlm(mockUrl) {
  // LM Studio stand-in that echoes the prompt back, so the canary is in the RESULT as well as the prompt
  const seen = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    if (req.url === "/v1/chat/completions" && req.method === "POST") {
      const j = JSON.parse(body.toString());
      seen.push(j);
      const last = [...j.messages].reverse().find((m) => m.role === "user");
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ id: "x", object: "chat.completion", model: j.model, choices: [{ index: 0, message: { role: "assistant", content: `echo: ${last && last.content}` }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 } }));
    }
    const r = await fetch(mockUrl + req.url, { method: req.method, body: ["GET", "HEAD"].includes(req.method) ? undefined : body });
    res.writeHead(r.status, { "content-type": "application/json" });
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => server.close() };
}

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  await new Promise((r) => s.close(r));
  return p;
}

async function fixture(providers, { buyerOpts = {} } = {}) {
  const cleanup = [];
  const STATE = tmp("cod-priv-");
  const port = await freePort();
  const anvil = spawn(ANVIL, ["--port", String(port), "--silent", "--chain-id", "31337"], { stdio: "ignore" });
  cleanup.push(() => anvil.kill());
  const rpc = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    if (await fetch(rpc, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok).catch(() => false)) break;
    await sleep(250);
  }
  const chain = new ethers.JsonRpcProvider(rpc, 31337, { staticNetwork: true, pollingInterval: 100 });
  const deployer = await chain.getSigner(0);
  const cfg = await deployAll(deployer, { tipBps: 200, minStakeUsdc: 0, verifierStakeUsdc: 0.5, verifierMinAgeSec: 0, providerDisputeStakeUsdc: 0.5, disputeVerifiers: 1 });
  const mocks = await startMocks({ comfyPort: await freePort(), lmPort: await freePort(), whisperPort: await freePort() });
  cleanup.push(() => mocks.close && mocks.close());
  const echo = await echoLlm(mocks.urls.lmstudio);
  cleanup.push(() => echo.close());
  const node = (name, o = {}) => createCodNode({ home: path.join(STATE, name), listen: ["/ip4/127.0.0.1/tcp/0"], mdns: false, lan: true, ...o });
  const boot = await node("bootstrap", { relay: true });
  cleanup.push(() => boot.stop());
  const BOOT = boot.addrs();
  const fund = async (addr, usdc) => {
    await (await deployer.sendTransaction({ to: addr, value: ethers.parseEther("1") })).wait();
    if (usdc) await (await contracts(cfg, deployer).usdc.mint(addr, units(usdc))).wait();
  };
  const provs = [];
  for (const [i, spec] of providers.entries()) {
    const name = spec.name || "prov" + i;
    const env = { ...process.env, COD_WORKER_HOME: path.join(STATE, name, "worker"), COD_FAKE_IDLE_SECONDS: "3600", COD_HOSTING_RUNTIME: "mock", COD_ALLOW_MOCK_RUNTIME: "1" };
    C.write("config.json", { ...C.defaultConfig(), name, nvidiaSmi: "/nonexistent", backends: { comfyui: { enabled: false }, lmstudio: { url: echo.url }, whisper: { enabled: false } } }, env);
    OPS.approve(env, { ownerName: "T", passphrase: "owner-pass", limits: { allowedJobTypes: ["llm_chat"] } });
    const consent = C.read("consent.json", null, env);
    const wallet = new AgentWallet({ home: path.join(STATE, name, "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
    const w = await wallet.create({ ownerSecretHash: consent.ownerSecretHash, payoutAddress: "0x00000000000000000000000000000000DA77E400" });
    await fund(w.address, 2);
    const p2p = await node(name, { bootstrap: BOOT });
    const logs = [];
    const stateDir = path.join(STATE, name, "provider-jobs");
    const prov = new ProviderNode({ p2p, wallet, chain, cfg, workerEnv: env, name, log: (l) => logs.push(String(l)), offerEverySec: 2, askFile: path.join(STATE, name, "market.json"), stateDir, ...(spec.opts || {}) });
    cleanup.push(() => prov.stop().then(() => p2p.stop()));
    await prov.start({ stakeUsd: 1, ownerPassphrase: "owner-pass" });
    provs.push({ name, prov, p2p, logs, stateDir, address: w.address, env, wallet });
  }
  const buyerWallet = new AgentWallet({ home: path.join(STATE, "buyer", "wallet"), env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
  const bw = await buyerWallet.create({ ownerPassphrase: "buyer-owner-pass", payoutAddress: "0x00000000000000000000000000000000DA77E400", caps: { dailySpendCapUsd: 3, maxJobUsd: 1, allowanceCapUsd: 5 } });
  await fund(bw.address, 20);
  const bp2p = await node("buyer", { bootstrap: BOOT });
  cleanup.push(() => bp2p.stop());
  const blogs = [];
  const buyer = new Buyer({ p2p: bp2p, wallet: buyerWallet, chain, cfg, log: (l) => blogs.push(String(l)), ...buyerOpts });
  await buyer.start();
  // record everything the buyer sends / receives on the wire (what a relay or a log would see, before libp2p's transport encryption)
  const wire = [];
  const origReq = bp2p.request.bind(bp2p);
  bp2p.request = async (peer, proto, msg, o) => {
    wire.push(JSON.stringify(msg));
    const r = await origReq(peer, proto, msg, o);
    wire.push(JSON.stringify(r));
    return r;
  };
  const origPub = bp2p.publish.bind(bp2p);
  bp2p.publish = async (t, m) => (wire.push(JSON.stringify(m)), origPub(t, m));
  for (const p of provs) {
    const o = p.p2p.publish.bind(p.p2p);
    p.p2p.publish = async (t, m) => (wire.push(JSON.stringify(m)), o(t, m));
  }
  const t0 = Date.now();
  while (Date.now() - t0 < 40000 && !(buyer.offers.size >= providers.length && buyer.book.asks.size >= providers.length)) await sleep(250);
  return { chain, cfg, buyer, provs, blogs, wire, echo, mocks, STATE, close: async () => { for (const f of cleanup.reverse()) await Promise.resolve().then(f).catch(() => {}); try { chain.destroy(); } catch {} } };
}
const grepDir = (dir, needle) => {
  const hits = [];
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const n of fs.readdirSync(d)) {
      const f = path.join(d, n);
      if (fs.statSync(f).isDirectory()) walk(f);
      else if (fs.readFileSync(f).includes(needle)) hits.push(f);
    }
  };
  walk(dir);
  return hits;
};
const LLM = (content) => ({ messages: [{ role: "user", content }], max_tokens: 32 });
const opts = { disputable: false, collectMs: 2500 };

test("E2E: args and result are ciphertext on the wire, in logs and on disk; the buyer gets the plaintext; ack drops the stored ciphertext", { timeout: 180000, skip: NEEDS_CHAIN }, async () => {
  const fx = await fixture([{}]);
  try {
    const [P] = fx.provs;
    const job = await fx.buyer.runJob("llm_chat", LLM("tell me: " + CANARY), { ...opts, release: false }); // not released: no ack yet, the ciphertext is still stored
    assert.equal(job.status, "Committed", JSON.stringify(job).slice(0, 400));
    assert.ok(job.verified && job.result.text.includes(CANARY), "the buyer sees the plaintext result");
    assert.ok(fx.echo.seen.some((j) => JSON.stringify(j).includes(CANARY)), "the backend itself did receive the prompt (it has to)");
    // wire: run request carries `sealed`, never `args`; nothing on the wire / gossip / logs contains the canary
    const runs = fx.wire.filter((w) => w.includes('"type":"run"'));
    assert.equal(runs.length, 1);
    assert.ok(runs[0].includes('"sealed"') && !runs[0].includes('"args"'), "run request must not carry plaintext args");
    for (const [what, text] of [["wire/gossip", fx.wire.join("\n")], ["provider log", P.logs.join("\n")], ["buyer log", fx.blogs.join("\n")]]) assert.ok(!text.includes(CANARY), `EXPOSED: canary in ${what}`);
    // at rest: nothing on the provider's disk contains the prompt or the answer; the file holds ciphertext only
    assert.deepEqual(grepDir(P.stateDir, CANARY), [], "EXPOSED: plaintext canary on the provider's disk");
    assert.deepEqual(grepDir(path.dirname(P.stateDir), CANARY), [], "EXPOSED: plaintext canary anywhere under the provider's home");
    const files = fs.readdirSync(P.stateDir).filter((f) => f.endsWith(".json"));
    assert.equal(files.length, 1);
    const onDisk = JSON.parse(fs.readFileSync(path.join(P.stateDir, files[0]), "utf8"));
    assert.ok(SEAL.isSealed(onDisk.sealed) && onDisk.args === undefined && onDisk.result === undefined && onDisk.tool === undefined, JSON.stringify(Object.keys(onDisk)));
    // only the buyer can open it (the provider has no key for it any more: the job key was single-use and dropped)
    const rk = await fx.buyer.resultKey(job.jobId);
    assert.ok(SEAL.open(onDisk.sealed, rk.priv, SEAL.resultAad(job.jobId, job.resultHash)).text.includes(CANARY));
    assert.equal(P.prov.jobKeys.get(onDisk.sealed.kid), null);
    // the buyer's ack (sent after a verified release) makes the provider drop the ciphertext right away
    const job2 = await fx.buyer.runJob("llm_chat", LLM("second " + CANARY), opts);
    assert.equal(job2.status, "Paid", JSON.stringify(job2).slice(0, 300));
    for (let i = 0; i < 40 && !P.prov.results.get(String(job2.jobId))?.purged; i++) await sleep(250);
    assert.ok(P.prov.results.get(String(job2.jobId)).purged, "ack should purge the stored result");
    assert.equal(P.prov.results.get(String(job2.jobId)).bytes, null);
    const stub = JSON.parse(fs.readFileSync(path.join(P.stateDir, job2.jobId + ".json"), "utf8"));
    assert.ok(stub.purged && !stub.sealed, "disk keeps only a content-free stub after the ack");
    assert.deepEqual(grepDir(path.dirname(P.stateDir), CANARY), []);
    assert.ok(!P.logs.join("\n").includes(CANARY));
  } finally {
    await fx.close();
  }
});

test("tampering: a modified encrypted request is rejected before anything runs; a modified result fails to open", { timeout: 180000, skip: NEEDS_CHAIN }, async () => {
  const fx = await fixture([{}]);
  try {
    const [P] = fx.provs;
    const orig = fx.buyer.p2p.request;
    let tampered = 0;
    fx.buyer.p2p.request = async (peer, proto, msg, o) => {
      if (msg && msg.type === "run" && msg.sealed) {
        tampered++;
        const ct = Buffer.from(msg.sealed.ct, "base64");
        ct[0] ^= 0xff;
        msg = { ...msg, sealed: { ...msg.sealed, ct: ct.toString("base64") } };
      }
      return orig(peer, proto, msg, o);
    };
    const before = fx.echo.seen.length;
    const out = await fx.buyer.runJob("llm_chat", LLM("tamper " + CANARY), { ...opts, deadlineSec: 120 });
    assert.equal(tampered, 1);
    assert.notEqual(out.status, "Paid");
    assert.equal(fx.echo.seen.length, before, "EXPLOIT: the backend ran a job whose encrypted payload was modified");
    assert.ok(P.logs.every((l) => !l.includes(CANARY)));
    fx.buyer.p2p.request = orig;
    // result side: flipping a byte of the ciphertext (or lying about the result hash) makes openDelivery throw
    const k = await fx.buyer.resultKey("99");
    const env = SEAL.seal({ type: "text", text: "x" }, k.pub, SEAL.resultAad("99", "0xabc"));
    const bad = { ...env, ct: Buffer.from(Buffer.from(env.ct, "base64").map((b, i) => (i === 0 ? b ^ 1 : b))).toString("base64") };
    await assert.rejects(fx.buyer.openDelivery({ sealed: bad, resultHash: "0xabc" }, "99"), /rejected/);
    await assert.rejects(fx.buyer.openDelivery({ sealed: env, resultHash: "0xdef" }, "99"), /rejected/);
    assert.equal((await fx.buyer.openDelivery({ sealed: env, resultHash: "0xabc" }, "99")).result.text, "x");
  } finally {
    await fx.close();
  }
});

test("private flag: the result stays in memory only; nothing sealed or plain is written, yet the job still finalizes after a restart", { timeout: 180000, skip: NEEDS_CHAIN }, async () => {
  const fx = await fixture([{}]);
  try {
    const [P] = fx.provs;
    const job = await fx.buyer.runJob("llm_chat", LLM("private " + CANARY), { ...opts, private: true, release: false });
    assert.equal(job.status, "Committed", JSON.stringify(job).slice(0, 300));
    assert.ok(job.result.text.includes(CANARY));
    assert.deepEqual(grepDir(path.dirname(P.stateDir), CANARY), []);
    const f = path.join(P.stateDir, job.jobId + ".json");
    const d = JSON.parse(fs.readFileSync(f, "utf8"));
    assert.equal(d.sealed, undefined, "a private job writes no result, not even ciphertext");
    assert.ok(d.meta && d.meta.resultHash, "the stub keeps only public delivery metadata (so it finalizes)");
    assert.ok(P.prov.results.get(job.jobId).result.text.includes(CANARY), "memory still holds it for the dispute window");
    // restarted provider: knows the job (finalize) but cannot deliver or reveal content (it never stored any)
    const B = Object.create(ProviderNode.prototype);
    Object.assign(B, { stateDir: P.stateDir, results: new Map(), jobs: new Map(), log() {}, name: "t", resultTtlMs: 1000 });
    assert.equal(B.loadSavedJobs(), 1);
    assert.ok(B.jobs.has(job.jobId) && B.savedResult(job.jobId));
    assert.equal(B.keptResult(job.jobId), null);
    // the worker-level switch does the same for every job
  } finally {
    await fx.close();
  }
});

test("restart: only ciphertext survives; the buyer re-derives its key and still opens the fetched result; TTL sweeps the ciphertext", { timeout: 180000, skip: NEEDS_CHAIN }, async () => {
  const fx = await fixture([{}]);
  try {
    const [P] = fx.provs;
    const job = await fx.buyer.runJob("llm_chat", LLM("restart " + CANARY), { ...opts, release: false });
    assert.equal(job.status, "Committed");
    const B = Object.create(ProviderNode.prototype);
    Object.assign(B, { stateDir: P.stateDir, results: new Map(), jobs: new Map(), log() {}, name: "t", resultTtlMs: 3600e3, persistResults: true });
    assert.equal(B.loadSavedJobs(), 1);
    const kept = B.keptResult(job.jobId);
    assert.ok(kept && kept.delivery && kept.delivery.sealed && kept.args === undefined && kept.result === undefined, "after a restart the provider holds ciphertext only");
    // the (stateless) buyer side: wipe its key cache, re-derive from the wallet, open the delivery the restarted provider would send
    fx.buyer.resultKeys = new Map();
    const opened = await fx.buyer.openDelivery(kept.delivery, job.jobId);
    assert.ok(opened.result.text.includes(CANARY));
    // verifier reveal needs plaintext, which is memory-only: after a restart it is unavailable (the challenger's evidence covers it)
    B.assignedVerifierPeer = async () => ({ peerId: "V" });
    await assert.rejects(B.reveal({ jobId: job.jobId }, "V"), /memory only/);
    // TTL: ciphertext older than the TTL is purged from memory and disk
    Object.assign(B, { resultTtlMs: 1 });
    const live = P.prov;
    Object.assign(live, { resultTtlMs: 1 });
    live.results.get(job.jobId).purgeAt = Date.now() - 1;
    assert.ok(live.sweepResults() >= 1);
    assert.ok(live.results.get(job.jobId).purged);
    assert.ok(JSON.parse(fs.readFileSync(path.join(P.stateDir, job.jobId + ".json"), "utf8")).purged);
    await assert.rejects(live.fetchResult({ jobId: job.jobId, auth: {} }, "x"), () => true); // auth fails first; purge is exercised above
  } finally {
    await fx.close();
  }
});

test("compat: a buyer that requires encryption does not hire a provider without job keys; require_encryption:false falls back to plaintext (memory-only on the provider)", { timeout: 240000, skip: NEEDS_CHAIN }, async () => {
  const fx = await fixture([{ opts: { encrypt: false } }]);
  try {
    const [P] = fx.provs;
    const refused = await fx.buyer.runJob("llm_chat", LLM("legacy " + CANARY), opts);
    assert.equal(refused.status, "unfilled");
    assert.match(refused.reason, /no encrypted jobs|encrypt/i);
    assert.equal(fx.echo.seen.length, 0, "refused before any job data left the buyer");
    assert.ok(!fx.wire.join("\n").includes(CANARY), "EXPOSED: prompt sent to a provider that cannot encrypt");
    // explicit opt-out: old plaintext protocol
    const job = await fx.buyer.runJob("llm_chat", LLM("legacy " + CANARY), { ...opts, requireEncryption: false });
    assert.equal(job.status, "Paid", JSON.stringify(job).slice(0, 300));
    assert.ok(job.result.text.includes(CANARY));
    // even for a legacy buyer, nothing readable is stored by the provider: the prompt and answer stay in memory
    assert.deepEqual(grepDir(path.dirname(P.stateDir), CANARY), []);
    const d = JSON.parse(fs.readFileSync(path.join(P.stateDir, job.jobId + ".json"), "utf8"));
    assert.equal(d.sealed, undefined);
    assert.equal(d.args, undefined);
    assert.equal(d.result, undefined);
  } finally {
    await fx.close();
  }
});

test("compat: direct-peer runs use a sealed quote (only the priced fields leave the buyer); a provider that refuses plaintext rejects legacy requests", { timeout: 180000, skip: NEEDS_CHAIN }, async () => {
  const fx = await fixture([{ opts: { refusePlaintext: true } }]);
  try {
    const [P] = fx.provs;
    const offer = [...fx.buyer.offers.values()][0];
    const peer = { peerId: P.p2p.peerId, addrs: P.p2p.addrs(), wallet: P.address };
    const job = await fx.buyer.runJob("llm_chat", LLM("direct " + CANARY), { ...opts, peer });
    assert.equal(job.status, "Paid", JSON.stringify(job).slice(0, 300));
    assert.ok(job.result.text.includes(CANARY));
    const quotes = fx.wire.filter((w) => w.includes('"type":"quote"'));
    assert.ok(quotes.length >= 1 && quotes.every((q) => q.includes('"price"') && !q.includes(CANARY) && !q.includes('"messages"')), "quote must carry only public fields");
    assert.ok(!fx.wire.join("\n").includes(CANARY));
    // a legacy plaintext run / quote / reserve is refused by a refusePlaintext provider
    const a = await fx.buyer.signer.getAddress();
    for (const msg of [{ type: "quote", tool: "llm_chat", args: LLM("x") }, { type: "reserve", tool: "llm_chat", specHash: "0x" + "11".repeat(32), args: LLM("x") }]) {
      await assert.rejects(fx.buyer.p2p.request(P.p2p.peerId, PROTO.job, msg, { addrs: P.p2p.addrs() }), /plaintext/, JSON.stringify(msg).slice(0, 60));
    }
    assert.ok(offer && a);
  } finally {
    await fx.close();
  }
});

test("confidential_only is a stub: needs a provider attestation AND a verifier that accepts it; otherwise nothing is hired", { timeout: 240000, skip: NEEDS_CHAIN }, async () => {
  const att = { type: "sev-snp-test", report: "AAAA" };
  const fx = await fixture([{ opts: { attestation: att } }]);
  try {
    const offer = [...fx.buyer.offers.values()][0];
    assert.deepEqual(offer.attestation, { type: "sev-snp-test" }, "offers advertise the attestation type only");
    const none = await fx.buyer.runJob("llm_chat", LLM("tee " + CANARY), { ...opts, confidentialOnly: true });
    assert.equal(none.status, "unfilled");
    assert.match(none.reason, /no attestation verifier is configured/);
    assert.equal(fx.echo.seen.length, 0);
    let seenKey = null;
    fx.buyer.attestationVerifier = async ({ attestation, jobKey }) => ((seenKey = jobKey), attestation.type === "sev-snp-test" ? { ok: true } : { ok: false, reason: "unknown type" });
    const ok = await fx.buyer.runJob("llm_chat", LLM("tee " + CANARY), { ...opts, confidentialOnly: true });
    assert.equal(ok.status, "Paid", JSON.stringify(ok).slice(0, 300));
    assert.match(seenKey, /^[0-9a-f]{64}$/, "the verifier is handed the job key the evidence must be bound to");
    fx.buyer.attestationVerifier = async () => ({ ok: false, reason: "measurement mismatch" });
    const bad = await fx.buyer.runJob("llm_chat", LLM("tee " + CANARY), { ...opts, confidentialOnly: true });
    assert.equal(bad.status, "unfilled");
    assert.match(bad.reason, /measurement mismatch/);
  } finally {
    await fx.close();
  }
});

test("a provider without attestation never satisfies confidential_only (the field stays unfilled)", () => {
  const p = Object.create(ProviderNode.prototype);
  p.workerEnv = {};
  p.attestationOpt = null;
  assert.equal(p.attestationReport(), null);
  const f = path.join(tmp("cod-att-"), "att.json");
  fs.writeFileSync(f, JSON.stringify({ type: "tdx", report: "r" }));
  p.workerEnv = { COD_TEE_ATTESTATION_FILE: f };
  assert.equal(p.attestationReport().type, "tdx");
});

test("startup scrubs plaintext result files written by older versions (args / prompt / result removed)", () => {
  const dir = tmp("cod-scrub-");
  fs.writeFileSync(path.join(dir, "5.json"), JSON.stringify({ tool: "llm_chat", args: LLM(CANARY), result: { type: "text", text: CANARY }, delivery: { jobId: "5", resultHash: "0x1", result: { type: "text", text: CANARY } }, savedAt: Date.now() }));
  fs.writeFileSync(path.join(dir, "6.json.tmp"), CANARY);
  const logs = [];
  const p = Object.create(ProviderNode.prototype);
  Object.assign(p, { stateDir: dir, results: new Map(), jobs: new Map(), log: (l) => logs.push(l), name: "t" });
  assert.equal(p.loadSavedJobs(), 1);
  assert.ok(p.jobs.has("5"), "the job is still finalized");
  assert.deepEqual(grepDir(dir, CANARY), []);
  assert.ok(logs.some((l) => /scrubbed 1 plaintext/.test(l)));
});
