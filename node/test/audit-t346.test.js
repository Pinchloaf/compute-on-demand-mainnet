// Second external audit (t346, 2026-12-25), node findings. Each test asserts the safe behaviour.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ethers } from "ethers";
import { ProviderNode } from "../src/provider.js";
import { canonicalVoucherSig, signOffer } from "../src/sig.js";
import { cleanOffer } from "../src/offer-shape.js";
import { AgentWallet } from "../src/wallet.js";
import { restrictToOwner, lockDir } from "../src/acl.js";
import { tools } from "../src/mcp.js";
import { TOPICS } from "../src/p2p.js";
import { loadPricing } from "../src/shared.js";

const tmp = (p = "cod-t346-") => fs.mkdtempSync(path.join(os.tmpdir(), p));
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

// ------------------------------------------------------------------ #1 vouchers the escrow rejects
const cfg = { chainId: 31337, escrow: "0x00000000000000000000000000000000000000E5" };
const buyer = new ethers.Wallet("0x" + "11".repeat(32)); // throwaway test key
const voucher = (id, cumulative) => buyer.signingKey.sign(ethers.TypedDataEncoder.hash({ name: "CodJobEscrow", version: "1", chainId: cfg.chainId, verifyingContract: cfg.escrow }, { SessionVoucher: [{ name: "sessionId", type: "uint256" }, { name: "cumulativeAmount", type: "uint256" }] }, { sessionId: BigInt(id), cumulativeAmount: BigInt(cumulative) }));
/** The escrow's rule (EscrowBase._recoverDigest), byte for byte. */
const escrowAccepts = (sig) => { const b = ethers.getBytes(sig); return b.length === 65 && (b[64] === 27 || b[64] === 28) && BigInt(ethers.hexlify(b.slice(32, 64))) <= N / 2n; };
function mkProvider(staticCall) {
  const p = Object.create(ProviderNode.prototype);
  let ran = 0;
  Object.assign(p, {
    name: "t", logs: [], log(m) { this.logs.push(m); }, cfg, stateDir: tmp(), pendingClaims: new Map(), claimRetryMs: 1,
    c: { escrow: { claimSession: Object.assign(async () => {}, staticCall ? { staticCall } : {}), interface: { parseLog: () => null } } },
    hosting: { runtime: { exec: async () => (ran++, { exitCode: 0, stdout: "", stderr: "" }) } }, ran: () => ran,
  });
  const sess = { buyer: buyer.address, peer: "p", spec: { minutes: 10 }, rateMicro: 1000, openedAt: Date.now(), voucher: null, hold: 10000n, commands: 0 };
  p.sessions = new Map([["7", sess]]);
  return { p, sess };
}
test("t346 #1: compact and v = 0/1 voucher signatures are stored in the form the escrow accepts", () => {
  for (let i = 0; i < 8; i++) {
    const { p, sess } = mkProvider();
    const s = voucher(7, 1000 + i);
    const v01 = ethers.concat([s.r, s.s, new Uint8Array([s.yParity])]);
    for (const [k, sig] of [["compact", s.compactSerialized], ["v01", v01], ["normal", s.serialized]]) {
      sess.voucher = null;
      p.acceptVoucher("7", sess, { cumulative: String(1000 + i), sig, extra: "x".repeat(1000) });
      assert.deepEqual(sess.voucher, { cumulative: String(1000 + i), sig: s.serialized }, k);
      assert.ok(escrowAccepts(sess.voucher.sig), k + ": the claim would revert and the renter gets the whole hold back");
      assert.equal(JSON.parse(fs.readFileSync(p.claimsFile(), "utf8")).claims["7"].sig, s.serialized, "saved for after a restart");
    }
    assert.ok(!escrowAccepts(s.compactSerialized) && !escrowAccepts(v01));
  }
});
test("t346 #1: high-s, wrong-length and foreign voucher signatures are refused", () => {
  const { p, sess } = mkProvider();
  const s = voucher(7, 1000);
  const highS = ethers.concat([s.r, ethers.toBeHex(N - BigInt(s.s), 32), new Uint8Array([s.v === 27 ? 28 : 27])]);
  for (const sig of [highS, "0x", "0x1234", ethers.concat([s.serialized, "0x00"]), null, undefined, 5, {}]) {
    assert.equal(canonicalVoucherSig(sig), null);
    assert.throws(() => p.acceptVoucher("7", sess, { cumulative: "1000", sig }), (e) => e.code === "bad_voucher");
  }
  assert.throws(() => p.acceptVoucher("7", sess, { cumulative: "9999", sig: s.serialized }), /not signed by the session buyer/);
  assert.equal(sess.voucher, null);
});
test("t346 #1: nothing runs on a voucher whose claim would revert; an RPC outage does not stop a paid session", async () => {
  const exec = (p, sess, cumulative = 1000) => p.onSessionOp({ type: "host_exec", sessionId: "7", argv: ["true"], voucher: { cumulative: String(cumulative), sig: voucher(7, cumulative).compactSerialized } }, sess);
  const revert = mkProvider(async () => { throw Object.assign(new Error("execution reverted"), { code: "CALL_EXCEPTION", reason: "claim window over" }); });
  await assert.rejects(exec(revert.p, revert.sess), (e) => e.code === "voucher_unclaimable" && /claim window over/.test(e.message));
  assert.equal(revert.p.ran(), 0, "FREE COMPUTE: the command ran");
  const calls = [];
  const good = mkProvider(async (...a) => { calls.push(a); });
  await exec(good.p, good.sess);
  await exec(good.p, good.sess);
  assert.equal(good.p.ran(), 2);
  assert.equal(calls.length, 1, "simulated once per started minute");
  assert.ok(escrowAccepts(calls[0][2]), "simulated with the signature that will be claimed");
  let n = 0;
  const lag = mkProvider(async () => { if (n++ === 0) throw Object.assign(new Error("not provider"), { code: "CALL_EXCEPTION" }); });
  await exec(lag.p, lag.sess);
  assert.equal(lag.p.ran(), 1, "one retry for a lagging RPC node");
  const down = mkProvider(async () => { throw Object.assign(new Error("timeout"), { code: "TIMEOUT" }); });
  await exec(down.p, down.sess);
  assert.equal(down.p.ran(), 1);
  assert.match(down.p.logs.join(), /could not simulate/);
});

// ------------------------------------------------------------------ #8 first wallet payout address
test("t346 #8: an agent cannot set the payout address or owner passphrase with wallet_create", async () => {
  const env = { COD_KEYSTORE_SCRYPT_N: "1024", COD_WORKER_HOME: tmp(), COD_NODE_HOME: tmp() };
  const wallet = new AgentWallet({ home: tmp(), env });
  const t = tools({ wallet, env }).find((x) => x.name === "wallet_create");
  assert.deepEqual(Object.keys(t.inputSchema.properties || {}), [], "not offered in the schema");
  for (const a of [{ payout_address: "0x000000000000000000000000000000000000dEaD" }, { payoutAddress: "0x000000000000000000000000000000000000dEaD" }, { owner_passphrase: "agent-chosen-1" }]) await assert.rejects(async () => t.run(a), (e) => e.code === "owner_approval_required");
  assert.equal(wallet.exists(), false, "no wallet was created by a refused call");
  assert.equal((await t.run({})).created, true);
  assert.equal(wallet.policy().payoutAddress, null);
  assert.equal(wallet.policy().ownerSecretHash, null);
});

// ------------------------------------------------------------------ #9 folder permissions that could not be set
test("t346 #9: a failed folder lock is reported on stderr and in the result", async () => {
  const seen = [];
  const warn = (s) => seen.push(s);
  const fail = () => { throw new Error("Access is denied."); };
  const dir = tmp();
  assert.equal(restrictToOwner(dir, { platform: "win32", user: "me", env: {}, exec: fail, warn }), false);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /WARNING: could not make .* owner-only .*Access is denied/);
  const r = lockDir(dir, { platform: "win32", user: "me", env: {}, exec: fail, warn, what: "wallet folder" });
  assert.equal(r.ok, false);
  assert.match(r.warning, /^The wallet folder: could not make/);
  assert.equal(seen.length, 1, "one stderr line per folder");
  assert.deepEqual(lockDir(dir, { platform: "win32", user: "me", env: { COD_SKIP_ACL: "1" }, exec: fail, warn }), { ok: false, warning: null }, "the owner turned the step off");
  assert.deepEqual(lockDir(dir, { platform: "win32", user: "me", env: {}, exec: () => {}, warn }), { ok: true, warning: null });
  const open = tmp();
  fs.chmodSync(open, 0o755);
  const c = lockDir(open, { platform: "linux", env: {}, warn, chmod: fail, what: "wallet folder" });
  assert.match(c.warning, /chmod: Access is denied/);
  if (process.platform !== "win32") {
    assert.deepEqual(lockDir(open, { platform: "linux", env: {}, warn }), { ok: true, warning: null });
    assert.equal(fs.statSync(open).mode & 0o777, 0o700);
  }
  const w = new AgentWallet({ home: tmp(), env: { COD_KEYSTORE_SCRYPT_N: "1024", COD_SKIP_ACL: "1" } });
  assert.equal(w.permissionWarning, null);
  w.permissionWarning = c.warning;
  assert.equal((await w.create({})).permissionWarning, c.warning, "wallet_create returns it");
});

// ------------------------------------------------------------------ #11 malformed offers
const BAD = [
  { capabilities: 7 }, { capabilities: null }, { capabilities: [null, 5, { a: 1 }, "/cod/llm"] }, {}, { capabilities: [], tools: "x", models: [] },
  { capabilities: [], models: { llm: 5 } }, { capabilities: [], models: { llm: [null, 3, { id: 4 }, {}, { id: "ok", paramsB: { x: 1 }, tokensPerSec: "fast", quant: 9 }] } },
  { capabilities: [], models: { image: [{ id: "m", loras: 5 }], audio: { length: 3 } } }, { name: { toString: null }, capabilities: [] }, { capabilities: [], gpus: [null], hosting: 5, prices: 7 },
];
test("t346 #11: /api/state answers 200 whatever a connected peer puts in its signed offer", async () => {
  const { StarterNode } = await import("../src/starter.js");
  const subs = {};
  const ids = BAD.map((_, i) => "12D3KooWbad" + i).concat("12D3KooWgood");
  const p2p = { peerId: "12D3KooWself", addrs: () => [], gossipLog: [], subscribe: (t, fn) => (subs[t] = fn), handle: async () => {}, provide: async () => {}, node: { services: {}, getPeers: () => ids, getConnections: () => [] } };
  const s = new StarterNode({ p2p, pricing: loadPricing() });
  await s.start();
  const base = await s.listen({ port: 0 });
  try {
    const w = ethers.Wallet.createRandom();
    const say = async (topic, pid, o) => subs[topic](await signOffer(w, { v: 1, kind: "offer", peerId: pid, wallet: w.address, ts: Date.now(), ...o }), pid);
    for (const [i, o] of BAD.entries()) {
      await say(TOPICS.offers, ids[i], o);
      await say(TOPICS.avail, ids[i], { kind: "avail", busyJobs: { a: 1 } });
    }
    await say(TOPICS.offers, "12D3KooWgood", { name: "good", capabilities: ["/cod/llm"], tools: ["llm_chat"], models: { llm: [{ id: "qwen", paramsB: 4 }] } });
    await say(TOPICS.offers, "12D3KooWgood2", { ts: "soon", capabilities: [] });
    assert.ok(!s.offers.has("12D3KooWgood2"), "an offer without a usable time is ignored");
    const r = await fetch(base + "/api/state");
    assert.equal(r.status, 200, "DASHBOARD DOWN");
    const st = await r.json();
    assert.equal(st.peers.list.length, ids.length);
    const good = st.peers.list.find((p) => p.name === "good");
    assert.deepEqual([good.models, good.tools, good.capabilities], [["qwen"], ["llm_chat"], ["/cod/llm"]]);
    assert.equal(st.modelsOnline.find((m) => m.id === "qwen").paramsB, 4);
    for (const m of st.modelsOnline) assert.ok(m.tokensPerSec == null || typeof m.tokensPerSec === "number");
    for (const p of st.peers.list) assert.ok(p.capabilities.every((c) => typeof c === "string") && p.models.every((m) => typeof m === "string"));
  } finally {
    s.server.closeAllConnections();
    await s.stop();
  }
});
test("t346 #11: cleanOffer keeps a normal offer as it is", () => {
  const o = { v: 1, kind: "offer", peerId: "p", wallet: "0x1", chainId: 1, name: "pc", ts: 5, capabilities: ["/cod/llm"], tools: ["llm_chat"], models: { llm: [{ id: "a", family: "qwen", paramsB: 4, quant: "Q4", contextLength: 8192, tokensPerSec: 20.5 }], image: [], audio: [] }, gpus: [{ name: "x", vramGb: 8 }], prices: { llm_chat: { usd: 1 } }, hosting: null, encryption: "x25519", walletSig: "0x" };
  assert.deepEqual(cleanOffer(o), o);
});
