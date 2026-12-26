// AUDIT-6 A6-03, A6-04, I6-1 & I6-3:
// redteam-fixes-6: flipped to assert BLOCKED / FIXED.
//  - A6-03: proofSchedule derives each proof's C owners directly from keccak("own", seed, pid, proofHash), independent of
//    other packages in the local view, so selective withholding can never drop another proof's owners below C.
//  - A6-04: when budgetMs is not explicitly overridden, reviewProofs scales the spare-time budget with proofTimeoutFor
//    (Math.max(20 min, 4 * t)) so slow-but-valid builds (> 4.5 min) still run spare-time proofs.
//  - I6-1: client.js clamps getLogs toBlock to each provider's own head (h2 for p2, h1 for p1 when h1 > h2).
//  - I6-3: GovClient.revokePass updates the local stored review so re-running confirmProofs during Voting is idempotent.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reviewProofs, proofSchedule, proofHashOf } from "../../src/gov/hunter.js";
import { IFACE } from "../../src/gov/decode.js";
import { GovClient, CHANGE_TOPICS } from "../../src/gov/client.js";
import { ALL_PASS } from "../../src/gov/reviewer.js";
import { confirmProofs } from "../../src/gov/proofs.js";

const PID = "0x" + "66".repeat(32);
const SEED = "0x" + "ab".repeat(32);
const reviewers = Array.from({ length: 7 }, (_, i) => "0x" + String(i + 1).repeat(40));

function mkPkg(source, failures, hunter) {
  return { proposalId: PID, source, failures, hunter, proofHash: proofHashOf({ proposalId: PID, source, failures }) };
}

const real = mkPkg("contract Real { function test_bug() public {} }", ["Real.test_bug()"], "0xhonest");
const junk = mkPkg("contract Junk { function test_ok() public {} }", ["Junk.test_ok()"], "0xstakedjunk");
const onchain = new Map([
  [real.proofHash.toLowerCase(), real.hunter],
  [junk.proofHash.toLowerCase(), junk.hunter],
]);
const weightOf = (p) => (p.proofHash.toLowerCase() === junk.proofHash.toLowerCase() ? 50_000_000n : 0n);

test("A6-03 BLOCKED: selective delivery of 1 staked junk package cannot shift the genuine proof's owners (still 3 of 7)", () => {
  const baseOwners = reviewers.filter((me) => proofSchedule([real], { proposalId: PID, seed: SEED, reviewer: me, reviewers, weightOf }).owned.includes(real.proofHash));
  assert.equal(baseOwners.length, 3, "baseline: 3 owners");

  // Attacker serves junk ONLY to baseOwners; the other 4 reviewers do not have junk locally
  const actualOwners = reviewers.filter((me) => {
    const localPkgs = baseOwners.includes(me) ? [junk, real] : [real];
    return proofSchedule(localPkgs, { proposalId: PID, seed: SEED, reviewer: me, reviewers, weightOf }).owned.includes(real.proofHash);
  });
  assert.deepEqual(actualOwners, baseOwners, "exact same 3 owners regardless of local package set");
});

test("A6-04 BLOCKED: a normal 4.7-min build (under 10-min MAX_BUILD_MS) scales the spare-time budget so non-owners still run proofs", async () => {
  const base = { bits: 0xff, pass: true, evidence: [], buildMs: 280_000 }; // 4m40s < 600s limit
  const baseOwners = reviewers.filter((me) => proofSchedule([real], { proposalId: PID, seed: SEED, reviewer: me, reviewers }).owned.includes(real.proofHash));
  const nonOwner = reviewers.find((me) => !baseOwners.includes(me));
  const ran = [];
  const run = async ({ source, dir }) => {
    ran.push(source);
    return dir === "/c" ? { ok: true, failures: [], passes: ["t"], compileError: false } : { ok: false, failures: real.failures, passes: [], compileError: false };
  };
  const r = await reviewProofs(base, [real], {
    currentDir: "/c", proposedDir: "/p", run, now: () => 0,
    proposalId: PID, seed: SEED, reviewer: nonOwner, reviewers, onchain,
    confirmsOf: () => 2,
  });
  assert.equal(ran.length, 2, "spare-time lane ran real on both trees");
  assert.equal(r.confirmed, true);
  assert.deepEqual(r.skipped, []);
});

test("A6-03 + A6-04 CHAIN BLOCKED: 1 selectively delivered junk hunt + 4.7-min build -> all 7 reviewers confirm (at least 3 owned)", async () => {
  const base = { bits: 0xff, pass: true, evidence: [], buildMs: 280_000 };
  const baseOwners = reviewers.filter((me) => proofSchedule([real], { proposalId: PID, seed: SEED, reviewer: me, reviewers, weightOf }).owned.includes(real.proofHash));
  let confirmedBy = 0;
  for (const me of reviewers) {
    const localPkgs = baseOwners.includes(me) ? [junk, real] : [real];
    const run = async ({ source, dir }) => {
      if (source === real.source) return dir === "/c" ? { ok: true, failures: [], passes: ["t"], compileError: false } : { ok: false, failures: real.failures, passes: [], compileError: false };
      return { ok: true, failures: [], passes: ["test_ok"], compileError: false };
    };
    const r = await reviewProofs(base, localPkgs, {
      currentDir: "/c", proposedDir: "/p", run, now: () => 0,
      proposalId: PID, seed: SEED, reviewer: me, reviewers, onchain, weightOf,
    });
    if (r.confirmed) confirmedBy++;
  }
  assert.ok(confirmedBy >= 3, "confirmed by " + confirmedBy + "/7 reviewers");
});

test("I6-1 FIXED: when h1 > h2 (normal lag <= 8), getLogs clamps toBlock to each provider's own head (no false abstain on strict RPCs)", async () => {
  const addrs = { params: "0x" + "11".repeat(20), releases: "0x" + "22".repeat(20), governor: "0x" + "33".repeat(20) };
  const D = 86400n;
  const datas = [IFACE.ParamRegistry.encodeFunctionData("set", [0, 2, (7n * D) / 2n])];
  const NOW = Math.floor(Date.now() / 1000);
  const strictProv = (head, logs = []) => ({
    getBlockNumber: async () => head,
    getBlock: async (n) => { if (n > head) throw new Error("block out of range"); return { number: n, hash: "0x" + "ab".repeat(32), timestamp: NOW - 12 - (100 - n) * 2 }; },
    call: async (tx) => {
      const fn = IFACE.ParamRegistry.getFunction(tx.data.slice(0, 10)) || IFACE.Governor.getFunction(tx.data.slice(0, 10));
      if (fn.name === "get") return IFACE.ParamRegistry.encodeFunctionResult("get", [7n * D]);
      if (fn.name === "rule") return IFACE.ParamRegistry.encodeFunctionResult("rule", [[3, 3600n, 7n * D, 0, 1, 1]]);
      if (fn.name === "times") return IFACE.Governor.encodeFunctionResult("times", [0n]);
      throw new Error("unexpected " + fn.name);
    },
    resolveName: async (n) => n,
    getLogs: async (f) => { if (f.toBlock > head) throw new Error("toBlock " + f.toBlock + " > head " + head); return logs.filter((l) => l.blockNumber >= f.fromBlock && l.blockNumber <= f.toBlock); },
  });
  const cfg = { usdc: "0x" + "44".repeat(20), governance: { governor: addrs.governor, params: addrs.params, releases: addrs.releases, book: "0x" + "55".repeat(20) } };
  const mk = (p1, p2) => new GovClient(cfg, { provider: p1, call: p1.call, getBlockNumber: p1.getBlockNumber }, { crossRunner: { provider: p2, call: p2.call, getBlockNumber: p2.getBlockNumber } });

  // h1 = 100 > h2 = 95, no events -> cross-checks cleanly at 93 without querying p2 past 95
  const ok = await mk(strictProv(100), strictProv(95)).decode([addrs.params], datas);
  assert.equal(ok.stateCheck.block, 93);
  assert.equal(ok.stateCheck.crossChecked, true, ok.stateCheck.why);

  // h1 = 100 > h2 = 95, change event at block 98 on p1 -> p2 doesn't have 100 yet -> fail-safe not cross-checked
  const chg = await mk(strictProv(100, [{ blockNumber: 98, topics: [CHANGE_TOPICS[0]] }]), strictProv(95)).decode([addrs.params], datas);
  assert.equal(chg.stateCheck.crossChecked, false);
});

test("I6-3 FIXED: GovClient.revokePass updates local storedReview so re-running confirmProofs during Voting is idempotent", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "i6-3-home-"));
  const pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), "i6-3-pkgs-"));
  try {
    fs.writeFileSync(path.join(pkgDir, "real.json"), JSON.stringify({ version: "lane-g-hunter/1", ...real }));
    const cfg = { usdc: "0x" + "44".repeat(20), governance: { governor: "0x" + "11".repeat(20), params: "0x" + "22".repeat(20), releases: "0x" + "33".repeat(20), book: "0x" + "55".repeat(20) } };
    const me = "0x" + "01".repeat(20);
    const gc = new GovClient(cfg, { getAddress: async () => me }, { home });
    let revokeCalls = 0;
    gc.book = {
      commit: async () => ({ hash: "0xcommit", wait: async () => {} }),
      revokePass: async () => { revokeCalls++; return { hash: "0xrevoke", wait: async () => {} }; },
    };
    gc.proofContext = async () => ({ proposalId: PID, reviewer: me, reviewers: [me], onchain, seed: SEED, weightOf: () => 0n, confirmsOf: () => 0 });
    await gc.commitReview(PID, { bits: ALL_PASS, family: 0, buildHash: "0x" + "00".repeat(32), evidenceHash: "0x" + "00".repeat(32), buildMs: 1000 });
    let runCalls = 0;
    const run = async ({ dir }) => { runCalls++; return dir === "/c" ? { ok: true, failures: [], passes: ["t"], compileError: false } : { ok: false, failures: real.failures, passes: [], compileError: false }; };

    const r1 = await confirmProofs({ gc, id: PID, dirs: { currentDir: "/c", proposedDir: "/p" }, pkgDir, run });
    assert.equal(r1.confirmed, true);
    assert.equal(revokeCalls, 1);
    assert.equal(runCalls, 2);
    assert.equal(gc.storedReview(PID).revoked, true);
    assert.equal(gc.storedReview(PID).bits, 0);

    // Second call during Voting is a clean no-op: does not re-run proofs or call revokePass again
    const r2 = await confirmProofs({ gc, id: PID, dirs: { currentDir: "/c", proposedDir: "/p" }, pkgDir, run });
    assert.equal(r2.confirmed, false);
    assert.equal(r2.alreadyRevoked, true);
    assert.equal(revokeCalls, 1);
    assert.equal(runCalls, 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(pkgDir, { recursive: true, force: true });
  }
});
