// External-audit reproductions (audit-repro scratch branch, 2026-12-06). Every test asserts the SAFE behaviour and therefore
// FAILS on 5e6d1ed when the audit finding is real. No fixes are included. Finding numbers = the pasted external audit (t233u).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { ProviderNode } from "../src/provider.js";
import { Buyer } from "../src/buyer.js";
import { AgentWallet } from "../src/wallet.js";
import { restrictToOwner } from "../src/acl.js";

const require = createRequire(import.meta.url);
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const mkWallet = async (home = tmp("cod-ar-")) => { const w = new AgentWallet({ home, env: { COD_KEYSTORE_SCRYPT_N: "1024" } }); await w.create({ ownerPassphrase: "owner-pass" }); return w; };

// ---------------------------------------------------------------- audit #5: failed hosting claim loses the voucher
test("audit#5: a failed claimSession must not discard the voucher; a retried endSession must claim again", async () => {
  const p = Object.create(ProviderNode.prototype);
  let claims = 0;
  Object.assign(p, {
    sessions: new Map(), name: "t", log() {}, cfg: {}, c: { escrow: { interface: { parseLog: () => null } } },
    hosting: { stop: async () => {} }, sid: (id) => "s" + id,
    gas: { claimSession: async () => { claims += 1; if (claims === 1) throw new Error("rpc down"); return { hash: "0x1", logs: [] }; } },
  });
  p.sessions.set("7", { buyer: "0x0000000000000000000000000000000000000001", spec: { minutes: 10 }, rateMicro: 1000, openedAt: Date.now(), voucher: { cumulative: "5000", sig: "0x00" }, hold: 10000n });
  await assert.rejects(p.endSession("7", "stopped by renter"), /rpc down/); // the claim fails (RPC outage, relayer budget, ...)
  const again = await p.endSession("7", "retry").catch((e) => ({ err: e.message }));
  void again;
  assert.equal(claims, 2, "EXPLOIT/LOSS: the retry never re-submitted the claim (voucher gone; endSession returned ok for an unknown session)");
});

// ---------------------------------------------------------------- audit #6: spend caps across wallet instances
test("audit#6a: two AgentWallet instances on one policy must not both reserve past the daily cap", async () => {
  const home = tmp("cod-ar6-");
  const w1 = await mkWallet(home);
  const w2 = new AgentWallet({ home, env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
  w1.setCaps({ dailySpendCapUsd: 5, maxJobUsd: 3.5 }, "owner-pass");
  const a = w1.reserveSpend(3);
  let second = null;
  try { second = w2.reserveSpend(3); } catch {}
  assert.equal(second, null, "EXPLOIT: $6 authorized against a $5 daily cap by two instances (pending reservations are per instance)");
  a.cancel();
});
test("audit#6b: concurrent processes recording spend must not lose updates (policy file is read-modify-write, non-atomic)", async () => {
  const home = tmp("cod-ar6b-");
  await mkWallet(home);
  const script = `import { AgentWallet } from ${JSON.stringify(path.resolve("src/wallet.js"))}; const w = new AgentWallet({ home: process.argv[1], env: { COD_KEYSTORE_SCRYPT_N: "1024" } }); let n = 0; for (let i = 0; i < 150; i++) { try { w.recordSpend(0.01); n++; } catch {} } console.log(n);`;
  const procs = Array.from({ length: 6 }, () => new Promise((res) => {
    import("node:child_process").then(({ spawn }) => { const c = spawn(process.execPath, ["--input-type=module", "-e", script, home], { stdio: ["ignore", "pipe", "inherit"] }); let o = ""; c.stdout.on("data", (d) => (o += d)); c.on("close", () => res(Number(o.trim()) || 0)); });
  }));
  const ok = (await Promise.all(procs)).reduce((a, b) => a + b, 0);
  const w = new AgentWallet({ home, env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
  const spent = w.policy().spent.usd;
  assert.ok(Math.abs(spent - ok * 0.01) < 1e-6, `LOST UPDATES: ${ok} successful recordSpend(0.01) calls but the ledger shows $${spent} (expected $${(ok * 0.01).toFixed(2)})`);
});

// ---------------------------------------------------------------- audit #7: Windows ACL helper keeps explicit grants
test("audit#7: restrictToOwner must not report success while an explicit Everyone grant is still on the directory", { todo: "audit #7 (rated Low in review) is not in the pilot-fix scope" }, () => {
  const dir = tmp("cod-ar7-");
  const calls = [];
  // Fake icacls with a stateful ACL: the helper's /inheritance:r + /grant:r never touch the pre-existing explicit Everyone entry.
  let acl = ["Everyone:(OI)(CI)(R)", "BUILTIN\\Users:(I)(OI)(CI)(M)"];
  const exec = (cmd, args) => {
    calls.push(args);
    if (args.includes("/inheritance:r")) acl = acl.filter((a) => !a.includes("(I)"));
    for (let i = 0; i < args.length; i++) if (args[i] === "/grant:r") acl = [...acl.filter((a) => !a.toLowerCase().startsWith(String(args[i + 1]).split(":")[0].toLowerCase())), args[i + 1]];
    for (let i = 0; i < args.length; i++) if (args[i] === "/remove" || args[i] === "/remove:g") acl = acl.filter((a) => !a.toLowerCase().startsWith(String(args[i + 1]).toLowerCase()));
    if (args.length === 1) return Buffer.from(dir + " " + acl.join("\n  ") + "\n");
    return Buffer.from("");
  };
  const ok = restrictToOwner(dir, { platform: "win32", exec, user: "me", env: {} });
  const left = acl.filter((a) => !/^me:|S-1-5-18/.test(a));
  assert.ok(!(ok === true && left.length > 0), `FALSE SUCCESS: helper returned true but ${JSON.stringify(left)} still has access`);
});

// ---------------------------------------------------------------- audit #3: buyer continues after disputable=false
test("audit#3: a buyer that required dispute protection must not deliver the job when the receipt says disputable=false", async () => {
  const b = Object.create(Buyer.prototype);
  const escrowIface = { parseLog: (l) => l.parsed };
  let delivered = 0;
  const qProv = "0x00000000000000000000000000000000000000AA";
  const specHash = "0x" + "11".repeat(32);
  const rc = { hash: "0xtx", logs: [
    { parsed: { name: "JobDisputable", args: { disputable: false } } },
    { parsed: { name: "JobCreated", args: { id: 5n, amount: 10000n, provider: qProv, specHash } } },
  ] };
  Object.assign(b, {
    log() {}, jobs: new Map(), chain: { send: async () => ({ timestamp: "0x" + Math.floor(Date.now() / 1000).toString(16) }) },
    cfg: { escrow: "0x0000000000000000000000000000000000000001" }, c: { escrow: { interface: escrowIface } },
    wallet: { reserveSpend: () => ({ commit() {}, cancel() {} }), ensureAllowance: async () => {} },
    reserveCapacity: async () => {}, assertFunds: async () => {}, gas: { gasless: async () => true, createJob: async () => rc },
    p2p: { request: async () => ({}) },
    deliver: async () => { delivered += 1; return { status: "Released" }; },
  });
  const p = { peerId: "12D3KooWx", addrs: [], wallet: qProv };
  const q = { tool: "run_cpu_task", args: {}, priceUsd: 0.01, wallet: qProv, specHash, requireEncryption: false };
  // Desired API: payAndRun(..., { disputable: true }) = "I need dispute protection"; today the option does not exist and the job is delivered.
  await b.payAndRun(p, q, { release: true, disputable: true }).catch(() => {});
  assert.equal(delivered, 0, "EXPLOIT: job delivered although the receipt said JobDisputable(false) and the buyer asked for a disputable job");
});

// ---------------------------------------------------------------- audit #4: no gasless challenge path
// WON'T FIX (Darren, contract batch 2026-12-12): buyers pay dispute gas in ETH. A relayed challenge would let anyone with free
// relayer gas spam challenges (each one locks a verifier's cover and runs a draw); paying gas in ETH is a deliberate cost.
// The node keeps the needs_eth disclosure tested below. This repro stays as a skipped record of the decision.
test("audit#4 (WON'T FIX: buyers pay dispute gas in ETH): a gasless buyer can challenge through the relay (challengeWithSig)", { skip: "won't fix (Darren 2026-12-12): disputes are not gasless by design; the node discloses needs_eth" }, () => {
  const abi = JSON.parse(fs.readFileSync(path.resolve("abi/JobEscrow.json"), "utf8"));
  const names = (abi.abi || abi).filter((x) => x.type === "function").map((x) => x.name);
  const src = fs.readFileSync(path.resolve("src/gas.js"), "utf8");
  const relayed = /OPS\s*=\s*\{[^}]*challenge/.test(src);
  assert.ok(names.includes("challengeWithSig") && relayed, `NO GASLESS CHALLENGE: escrow has challengeWithSig=${names.includes("challengeWithSig")}, relayer OPS lists challenge=${relayed}`);
});

const ethBuyer = (balanceWei, extra = {}) => {
  const b = Object.create(Buyer.prototype);
  const sent = [];
  Object.assign(b, {
    log() {}, cfg: { chainName: "Base Sepolia" }, signer: { address: "0x00000000000000000000000000000000000000B0" },
    chain: { getBalance: async () => balanceWei, getFeeData: async () => ({ maxFeePerGas: 1_000_000_000n }) },
    wallet: { reserveSpend: () => { sent.push("reserve"); return { commit() {}, cancel() {} }; }, ensureAllowance: async () => sent.push("approve") },
    c: { escrow: { jobs: async () => ({ status: 3n, amount: 10000n }), disputable: async () => true, bondFor: async () => 10000n, challenge: Object.assign(async () => sent.push("challenge"), { estimateGas: async () => 100000n }) } },
    ...extra,
  });
  return { b, sent };
};
test("audit#4 (disclosure): challenge_job with no ETH fails fast with needs_eth before any approval or tx", async () => {
  const { JOB_STATUS } = await import("../src/chain.js");
  const committed = BigInt(JOB_STATUS.indexOf("Committed"));
  const { b, sent } = ethBuyer(0n);
  b.c.escrow.jobs = async () => ({ status: committed, amount: 10000n });
  await assert.rejects(b.challenge("9"), (e) => e.code === "needs_eth" && /not gasless/i.test(e.message) && e.needWei === String(450000n * 2n * 1_000_000_000n));
  assert.deepEqual(sent, [], "nothing reserved, approved or sent");
  const ok = await b.challengeEthCheck();
  assert.equal(ok.ok, false);
  const rich = ethBuyer(10n ** 18n).b;
  assert.equal((await rich.challengeEthCheck()).ok, true);
});
test("audit#4 (disclosure): README + challenge_job tool description say disputes need ETH", () => {
  const readme = fs.readFileSync(path.resolve("../README.md"), "utf8");
  assert.match(readme, /Disputes are not gasless/);
  const mcp = fs.readFileSync(path.resolve("src/mcp.js"), "utf8");
  assert.match(mcp, /NOT GASLESS: the challenge/);
});

// ---------------------------------------------------------------- regression extras for the pilot fixes
test("audit#3: the aborted job is recorded, the provider is asked to cancel (signed cancel_auth) and the error says how to get the money back", async () => {
  const b = Object.create(Buyer.prototype);
  const qProv = "0x00000000000000000000000000000000000000AA";
  const specHash = "0x" + "11".repeat(32);
  const reqs = [];
  const { ethers } = await import("ethers");
  const signer = ethers.Wallet.createRandom();
  Object.assign(b, {
    log() {}, jobs: new Map(), signer, chain: { send: async () => ({ timestamp: "0x" + Math.floor(Date.now() / 1000).toString(16) }) },
    cfg: { escrow: "0x0000000000000000000000000000000000000001", chainId: 31337 }, c: { escrow: { interface: { parseLog: (l) => l.parsed }, disputable: async () => false } },
    wallet: { reserveSpend: () => ({ commit() {}, cancel() {} }), ensureAllowance: async () => {} },
    reserveCapacity: async () => {}, assertFunds: async () => {}, gas: { gasless: async () => true, createJob: async () => ({ hash: "0xtx", logs: [{ parsed: { name: "JobCreated", args: { id: 6n, amount: 10000n, provider: qProv, specHash } } }] }) },
    p2p: { peerId: "12D3KooWbuyer", request: async (peer, proto, req) => { reqs.push(req); return { ok: true, refunding: true }; } },
    deliver: async () => assert.fail("must not deliver"),
  });
  const updates = [];
  await assert.rejects(b.payAndRun({ peerId: "12D3KooWx", addrs: [], wallet: qProv }, { tool: "run_cpu_task", args: {}, priceUsd: 0.01, wallet: qProv, specHash, requireEncryption: false }, { disputable: true, onUpdate: (u) => updates.push(u) }),
    (e) => e.code === "not_disputable" && e.jobId === "6" && /NOT sent/.test(e.message) && /refund/.test(e.message));
  assert.equal(b.jobs.get("6").aborted, "not_disputable");
  const cancel = reqs.find((r) => r.type === "cancel");
  assert.ok(cancel && cancel.auth.kind === "cancel_auth" && cancel.auth.jobId === "6" && cancel.auth.wallet === signer.address);
  assert.equal(updates.at(-1).status, "Aborted");
});
test("audit#3: without dispute protection requested the old behaviour is unchanged (job delivered, disputable:false reported)", async () => {
  const b = Object.create(Buyer.prototype);
  const qProv = "0x00000000000000000000000000000000000000AA";
  const specHash = "0x" + "11".repeat(32);
  let delivered = 0;
  Object.assign(b, {
    log() {}, jobs: new Map(), chain: { send: async () => ({ timestamp: "0x" + Math.floor(Date.now() / 1000).toString(16) }) },
    cfg: { escrow: "0x0000000000000000000000000000000000000001" }, c: { escrow: { interface: { parseLog: (l) => l.parsed } } },
    wallet: { reserveSpend: () => ({ commit() {}, cancel() {} }), ensureAllowance: async () => {} },
    reserveCapacity: async () => {}, assertFunds: async () => {}, gas: { gasless: async () => true, createJob: async () => ({ hash: "0xtx", logs: [{ parsed: { name: "JobDisputable", args: { disputable: false } } }, { parsed: { name: "JobCreated", args: { id: 5n, amount: 10000n, provider: qProv, specHash } } }] }) },
    p2p: { request: async () => ({}) }, deliver: async () => { delivered += 1; return { status: "Released" }; },
  });
  const r = await b.payAndRun({ peerId: "12D3KooWx", addrs: [], wallet: qProv }, { tool: "run_cpu_task", args: {}, priceUsd: 0.01, wallet: qProv, specHash, requireEncryption: false }, { disputable: false });
  assert.equal(delivered, 1);
  assert.equal(r.disputable, false);
});
test("audit#3: provider cancel handler refuses a later run of a cancelled job and refunds through the capped L-6 path", async () => {
  const { ethers } = await import("ethers");
  const { signOffer } = await import("../src/sig.js");
  const { JOB_STATUS } = await import("../src/chain.js");
  const buyer = ethers.Wallet.createRandom();
  const prov = "0x00000000000000000000000000000000000000AA";
  const cfg = { escrow: "0x0000000000000000000000000000000000000001", chainId: 31337 };
  const p = Object.create(ProviderNode.prototype);
  let refunded = 0;
  Object.assign(p, { name: "t", log() {}, cfg, address: prov, results: new Map(), inflight: new Set(), stateDir: null, gas: { gasless: async () => false },
    remoteLookup: async (k, id, from, fn) => fn(), c: { escrow: { jobs: async () => ({ buyer: buyer.address, provider: prov, status: BigInt(JOB_STATUS.indexOf("Funded")) }), refund: async () => (refunded++, { wait: async () => {} }) } } });
  const auth = await signOffer(buyer, { v: 1, kind: "cancel_auth", jobId: "6", peerId: "12D3KooWbuyer", wallet: buyer.address, escrow: cfg.escrow, chainId: cfg.chainId, ts: Date.now() });
  await assert.rejects(p.onJob({ type: "cancel", jobId: "6", auth: { ...auth, kind: "run_auth" } }, "12D3KooWbuyer"), /not authorized/);
  await assert.rejects(p.onJob({ type: "cancel", jobId: "6", auth }, "12D3KooWsomeoneElse"), /not authorized/);
  const r = await p.onJob({ type: "cancel", jobId: "6", auth }, "12D3KooWbuyer");
  assert.equal(r.refunding, true);
  assert.ok(p.cancelledJobs.has("6"));
  await new Promise((res) => setTimeout(res, 20));
  assert.equal(refunded, 1);
});
test("audit#5: pending claims survive a restart (persisted 0600) and are claimed on start-up; settled on-chain -> dropped", async () => {
  const dir = tmp("cod-ar5-");
  const mk = (claim) => {
    const p = Object.create(ProviderNode.prototype);
    Object.assign(p, { sessions: new Map(), pendingClaims: new Map(), name: "t", log() {}, stateDir: dir, cfg: {}, hosting: { stop: async () => {} }, sid: (id) => "s" + id, c: { escrow: { interface: { parseLog: () => null }, sessions: async () => ({ status: 1n }) } }, gas: { claimSession: claim } });
    return p;
  };
  const p1 = mk(async () => { throw new Error("relayer budget"); });
  p1.sessions.set("8", { buyer: "0x01", spec: { minutes: 10 }, rateMicro: 1000, openedAt: Date.now(), voucher: { cumulative: "7000", sig: "0xab" }, hold: 10000n });
  p1.persistClaims();
  const f = path.join(dir, "session-claims.json");
  assert.equal(JSON.parse(fs.readFileSync(f, "utf8")).claims["8"].cumulative, "7000", "latest voucher on disk while the session runs");
  if (process.platform !== "win32") assert.equal(fs.statSync(f).mode & 0o777, 0o600);
  await assert.rejects(p1.endSession("8", "stop"), /relayer budget/);
  assert.equal(JSON.parse(fs.readFileSync(f, "utf8")).claims["8"].attempts, 1);
  // "restart"
  const got = [];
  const p2 = mk(async (id, cum, sig) => (got.push([String(id), cum, sig]), { hash: "0x2", logs: [] }));
  assert.equal(p2.loadPendingClaims(), 1);
  assert.ok(p2.endedSessions.has("8"), "a sandbox is never reopened for a hold being claimed");
  await p2.retryPendingClaims();
  assert.deepEqual(got, [["8", "7000", "0xab"]]);
  assert.equal(p2.pendingClaims.size, 0);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")).claims, {});
  // a claim that fails because the session is already settled on-chain is dropped, not retried forever
  const p3 = mk(async () => { throw new Error("not open"); });
  p3.c.escrow.sessions = async () => ({ status: 2n });
  p3.pendingClaims.set("9", { cumulative: "1", sig: "0x01", attempts: 0, nextAt: 0 });
  await assert.rejects(p3.claimPending("9"), /not open/);
  assert.equal(p3.pendingClaims.size, 0);
});
test("audit#6: a reservation left by a crashed process stops counting; cancel releases it for every instance", async () => {
  const home = tmp("cod-ar6c-");
  const w1 = await mkWallet(home);
  const w2 = new AgentWallet({ home, env: { COD_KEYSTORE_SCRYPT_N: "1024" } });
  w1.setCaps({ dailySpendCapUsd: 5, maxJobUsd: 5 }, "owner-pass");
  // a reservation by a pid that no longer exists
  const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
  w1.mutatePolicy((p) => ({ ...p, spent: { ...w1.spentRecord(p), reservations: [{ id: "x", usd: 4, at: Date.now(), pid: dead }] } }));
  const a = w2.reserveSpend(4); // the dead process's $4 does not block
  assert.throws(() => w1.reserveSpend(2), /daily spend cap/);
  a.cancel();
  const b2 = w1.reserveSpend(2);
  b2.commit();
  assert.equal(w2.policy().spent.usd, 2);
  assert.equal(w2.policy().spent.reservations.length, 0);
  assert.ok(!fs.existsSync(path.join(home, "wallet-policy.lock")), "lock released");
});
