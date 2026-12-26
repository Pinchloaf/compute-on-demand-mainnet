// redteam-fixes-5: I5-1 (change scan before the policy trusts a read), I5-2 (proof file shape), A5-02 (reviewer build-time
// limit, proof timeout floor) and the reviewProofs wiring (confirmProofs: chain inputs, revokePass on a confirmed proof).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { IFACE } from "../../src/gov/decode.js";
import { GovClient, CHANGE_TOPICS } from "../../src/gov/client.js";
import { proofShape, PROOF_MAX_TESTS, proofTimeoutFor, PROOF_TIMEOUT_MS, proofHashOf, runForgeTest } from "../../src/gov/hunter.js";
import { reviewSet, ALL_PASS, BIT } from "../../src/gov/reviewer.js";
import { confirmProofs } from "../../src/gov/proofs.js";
import { PROOF_ENV } from "../../src/gov/sandbox.js";

// ---------------------------------------------------------------- I5-1
const addrs = { params: "0x" + "11".repeat(20), releases: "0x" + "22".repeat(20), governor: "0x" + "33".repeat(20) };
const D = 86400n;
const valueAt = (b) => (b <= 95 ? 2n * D : 7n * D); // raised at block 96, i.e. after a lagging read block
const datas = [IFACE.ParamRegistry.encodeFunctionData("set", [0, 2, (7n * D) / 2n])];
const NOW = Math.floor(Date.now() / 1000);
const prov = (head, logs = []) => ({
  getBlockNumber: async () => head,
  getBlock: async (n) => ({ number: n, hash: "0x" + "ab".repeat(32), timestamp: NOW - 12 - (100 - n) * 2 }),
  call: async (tx) => {
    const t = tx.blockTag == null || tx.blockTag === "latest" ? 100 : Number(tx.blockTag);
    const fn = IFACE.ParamRegistry.getFunction(tx.data.slice(0, 10)) || IFACE.Governor.getFunction(tx.data.slice(0, 10));
    if (fn.name === "get") return IFACE.ParamRegistry.encodeFunctionResult("get", [valueAt(t)]);
    if (fn.name === "rule") return IFACE.ParamRegistry.encodeFunctionResult("rule", [[3, 3600n, 7n * D, 0, 1, 1]]);
    if (fn.name === "times") return IFACE.Governor.encodeFunctionResult("times", [0n]);
    throw new Error("unexpected " + fn.name);
  },
  resolveName: async (n) => n,
  getLogs: async (f) => { prov.lastFilter = f; return logs.filter((l) => l.blockNumber >= f.fromBlock && l.blockNumber <= f.toBlock); },
});
const cfg = { usdc: "0x" + "44".repeat(20), governance: { governor: addrs.governor, params: addrs.params, releases: addrs.releases, book: "0x" + "55".repeat(20) } };
const client = (p1, p2) => new GovClient(cfg, { provider: p1, call: p1.call, getBlockNumber: p1.getBlockNumber }, { crossRunner: { provider: p2, call: p2.call, getBlockNumber: p2.getBlockNumber } });

test("I5-1 FIXED: a lying low primary (8 blocks behind) and a ParamSet after the read block: the node re-reads at the head", async () => {
  const set = [{ blockNumber: 96, topics: [CHANGE_TOPICS[0]] }];
  const p2 = prov(100, set);
  const r = await client(prov(92), p2).decode([addrs.params], datas);
  assert.equal(r.stateCheck.block, 100, "re-read at the further head");
  assert.equal(r.actions[0].ratio, 0.5, "the halving is seen as a halving (7 d -> 3.5 d)");
  assert.equal(r.stateCheck.crossChecked, true, r.stateCheck.why);
  assert.deepEqual(prov.lastFilter.topics, [CHANGE_TOPICS]);
});

test("I5-1: no change events -> the read stays at min(heads) - margin; a scan error is fail safe", async () => {
  const r = await client(prov(92), prov(100)).decode([addrs.params], datas);
  assert.equal(r.stateCheck.block, 90);
  assert.equal(r.stateCheck.crossChecked, true);
  const broken = { ...prov(100), getLogs: async () => { throw new Error("range too large"); } };
  const r2 = await client(prov(92), broken).decode([addrs.params], datas);
  assert.equal(r2.stateCheck.crossChecked, false);
});

// ---------------------------------------------------------------- I5-2
test("I5-2 FIXED: proof files hold at most 8 deterministic tests; fuzz / invariant tests and empty files are refused", () => {
  const t = (n) => Array.from({ length: n }, (_, i) => "function test_" + i + "() public {}").join("\n");
  assert.deepEqual(proofShape("contract P {" + t(3) + "}").names, ["test_0", "test_1", "test_2"]);
  assert.match(proofShape("contract P {" + t(PROOF_MAX_TESTS + 1) + "}").problem, /at most 8/);
  assert.match(proofShape("contract P { function testFuzz_x(uint256 a) public {} }").problem, /fuzz/);
  assert.match(proofShape("contract P { function invariant_x() public {} function test_a() public {} }").problem, /invariant/);
  assert.match(proofShape("contract P { /* function test_hidden() public {} */ }").problem, /no test/);
  assert.ok(Number(PROOF_ENV.FOUNDRY_GAS_LIMIT) <= 5e8, "per-call gas cap");
});

test("I5-2: a refused proof shape never reaches forge", async () => {
  let called = false;
  const r = await runForgeTest({ dir: "/nonexistent", source: "contract P {" + Array.from({ length: 20 }, (_, i) => "function test_" + i + "() public {}").join("") + "}", exec: () => { called = true; } });
  assert.equal(r.compileError, true);
  assert.equal(called, false);
});

// ---------------------------------------------------------------- A5-02 (reviewer side)
test("A5-02 FIXED: a tree whose clean build exceeds the limit fails BUILD; the build time is reported for the proof floor", async () => {
  let clock = 0;
  const pkg = { contracts: [], sources: {} };
  const runners = { build: async () => { clock += 700e3; return { initcodes: {} }; } };
  const r = await reviewSet(pkg, { runners, now: () => clock, maxBuildMs: 600e3 });
  assert.equal((r.bits >> BIT.BUILD) & 1, 0, "BUILD bit off");
  assert.ok(r.evidence.some((e) => /clean build took 700 s/.test(e.what)));
  assert.equal(r.buildMs, 700e3);
  clock = 0;
  const ok = await reviewSet(pkg, { runners: { build: async () => { clock += 200e3; return { initcodes: {} }; } }, now: () => clock, maxBuildMs: 600e3 });
  assert.equal((ok.bits >> BIT.BUILD) & 1, 1);
  assert.equal(ok.buildMs, 200e3);
  assert.equal(proofTimeoutFor(ok), 2 * 200e3 + 60e3, "proof runs get at least twice the own build");
  assert.equal(proofTimeoutFor({ buildMs: 1000 }, 8e3), PROOF_TIMEOUT_MS, "never below the default");
});

// ---------------------------------------------------------------- wiring
test("reviewProofs wiring: confirmProofs reads chain inputs, runs the packages and revokes the pass with the confirmed proof", async () => {
  const PID = "0x" + "77".repeat(32);
  const source = "contract RealProof { function test_bug() public {} }", failures = ["RealProof.test_bug()"];
  const ph = proofHashOf({ proposalId: PID, source, failures });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "a5-wire-"));
  const save = (name, p) => fs.writeFileSync(path.join(dir, name), JSON.stringify({ version: "lane-g-hunter/1", ...p }));
  save("real.json", { proposalId: PID, proofHash: ph, source, failures });
  save("other.json", { proposalId: "0x" + "88".repeat(32), proofHash: ph, source, failures }); // another proposal: ignored
  save("unregistered.json", { proposalId: PID, proofHash: proofHashOf({ proposalId: PID, source: source + " ", failures }), source: source + " ", failures });
  const revoked = [];
  const me = "0x" + "01".repeat(20);
  const gc = {
    storedReview: () => ({ bits: ALL_PASS, buildMs: 1000 }),
    proofContext: async () => ({ proposalId: PID, reviewer: me, reviewers: [me, "0x" + "02".repeat(20), "0x" + "03".repeat(20)], onchain: new Map([[ph.toLowerCase(), "0x" + "aa".repeat(20)]]), seed: "0x" + "ab".repeat(32), weightOf: () => 0n, confirmsOf: () => 0 }),
    revokePass: async (id, h) => { revoked.push([id, h]); return { tx: "0xtx" }; },
  };
  const ran = [];
  const run = async ({ source: s, dir: d }) => { ran.push(s); return d === "/cur" ? { ok: true, failures: [], passes: ["t"], compileError: false } : { ok: false, failures, passes: [], compileError: false }; };
  const r = await confirmProofs({ gc, id: PID, dirs: { currentDir: "/cur", proposedDir: "/prop" }, pkgDir: dir, run });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.confirmed, true);
  assert.deepEqual(revoked, [[PID, ph]]);
  assert.equal(r.rejected.length, 1, "the unregistered package was rejected before running");
  assert.ok(ran.every((s) => s === source));
  // a node that already failed the proposal does nothing
  const r2 = await confirmProofs({ gc: { ...gc, storedReview: () => ({ bits: ALL_PASS & ~2 }) }, id: PID, dirs: {}, pkgDir: "/nope" });
  assert.equal(r2.confirmed, false);
});
