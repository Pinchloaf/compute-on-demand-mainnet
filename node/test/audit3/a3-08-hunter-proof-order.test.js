// AUDIT-3 A3-08 (redteam-fixes-3): proofs are re-run only after the reviewer's own review, with a short per-run timeout,
// one proof per hunter wallet, at most maxProofs and within a time budget.
import test from "node:test";
import assert from "node:assert/strict";
import { reviewWithProof, reviewProofs, PROOF_TIMEOUT_MS, proofHashOf } from "../../src/gov/hunter.js";

// A5-01: packages must carry a hash that matches their content (checked before anything runs)
const pkg = (hunter, i) => { const proposalId = "0x" + "11".repeat(32), source = "contract P" + i + " { function test_x() public {} }", failures = ["P" + i + ".test_x()"]; return { proposalId, source, failures, proofHash: proofHashOf({ proposalId, source, failures }), hunter }; };

test("A3-08 BLOCKED: no proof runs before the reviewer's own review; junk proofs get the short timeout, one per hunter, capped", async () => {
  await assert.rejects(reviewWithProof(null, pkg("0xa", 1), { currentDir: "/x", proposedDir: "/y", run: async () => assert.fail("ran") }), /own review/);
  await assert.rejects(reviewProofs(undefined, [pkg("0xa", 1)], { run: async () => assert.fail("ran") }), /own review/);
  const calls = [];
  // A4-02: maxProofs counts proofs that compiled (instant compile-error junk no longer uses a slot), so this junk compiles and fails on the current tree
  const run = async ({ source, timeoutMs }) => { calls.push({ source, timeoutMs }); return { ok: false, failures: ["t"], passes: [], compileError: false }; };
  const base = { bits: 0xff, pass: true, evidence: [] };
  const pkgs = [pkg("0xA", 1), pkg("0xa", 2), pkg("0xb", 3), pkg("0xc", 4), pkg("0xd", 5), pkg("0xe", 6), pkg("0xf", 7)];
  const r = await reviewProofs(base, pkgs, { currentDir: "/x", proposedDir: "/y", run, maxProofs: 4 });
  assert.equal(r.confirmed, false);
  assert.equal(r.bits, 0xff, "the reviewer's own result stands");
  assert.equal(calls.length, 4, "one per hunter wallet (0xA == 0xa), at most 4");
  assert.ok(calls.every((c) => c.timeoutMs === PROOF_TIMEOUT_MS && PROOF_TIMEOUT_MS <= 300e3), "short per-proof timeout");
  assert.equal(r.skipped.length, 2);
  // a small total budget skips the rest
  calls.length = 0;
  let t = 0;
  const r2 = await reviewProofs(base, pkgs, { currentDir: "/x", proposedDir: "/y", run, budgetMs: 2 * PROOF_TIMEOUT_MS + 1, now: () => (t += 1) });
  assert.equal(calls.length, 1);
  assert.ok(r2.skipped.length >= 4);
});
