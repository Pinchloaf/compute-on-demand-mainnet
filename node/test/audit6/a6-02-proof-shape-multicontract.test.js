// AUDIT-6 A6-02: I5-2 capped a proof file at PROOF_MAX_TESTS = 8 deterministic tests, but proofShape deduplicated names
// across multiple concrete contracts, forge ran without --match-contract, and /* ... */ inside string literals hid
// declarations. Also maxOwned = 16 had no wall-time cap.
// redteam-fixes-6: flipped to assert BLOCKED. proofShape uses a single-pass string+comment lexer, requires exactly one
// concrete contract, runForgeTest passes --match-contract, and reviewProofs caps total owned-lane wall time (ownedBudgetMs).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { proofShape, PROOF_MAX_TESTS, runForgeTest, reviewProofs, proofHashOf } from "../../src/gov/hunter.js";

function makeMultiContractProof(extraContracts) {
  const fns = Array.from({ length: PROOF_MAX_TESTS }, (_, i) => "    function test_" + i + "() public pure {}").join("\n");
  const children = Array.from({ length: extraContracts }, (_, i) => "contract C" + i + " is Base {}").join("\n");
  return "// SPDX-License-Identifier: MIT\npragma solidity 0.8.28;\ncontract Base {\n" + fns + "\n}\n" + children + "\n";
}

test("A6-02 BLOCKED (unit): multi-contract proofs are refused and /* inside a string no longer hides fuzz tests", () => {
  const src = makeMultiContractProof(50);
  const shape = proofShape(src);
  assert.match(shape.problem || "", /only one contract/, "51 contracts refused");

  const hidden = [
    "// SPDX-License-Identifier: MIT",
    "pragma solidity 0.8.28;",
    'contract A { string constant L = "/*"; function testFuzz_hidden(uint256 x) public pure { require(x == x); } string constant R = "*/"; function test_ok() public pure {} }',
  ].join("\n");
  const hShape = proofShape(hidden);
  assert.match(hShape.problem || "", /fuzz/, "fuzz test between string-quoted /* and */ is caught");

  // abstract base + single concrete child is still allowed and bounded to 1 contract
  const singleChild = [
    "// SPDX-License-Identifier: MIT",
    "pragma solidity 0.8.28;",
    "abstract contract Base { function test_0() public pure {} }",
    "contract HunterProof is Base {}",
  ].join("\n");
  const ok = proofShape(singleChild);
  assert.equal(ok.problem, undefined);
  assert.equal(ok.contract, "HunterProof");
  assert.deepEqual(ok.names, ["test_0"]);
});

test("A6-02 BLOCKED (real sandbox): 10 child contracts x 8 tests is refused before forge runs; a valid 1-contract proof passes --match-contract", async () => {
  const D = fs.mkdtempSync(path.join(os.tmpdir(), "a6-02-"));
  try {
    fs.mkdirSync(path.join(D, "src"), { recursive: true });
    fs.mkdirSync(path.join(D, "test"), { recursive: true });
    fs.writeFileSync(path.join(D, "foundry.toml"), '[profile.default]\nsrc = "src"\ntest = "test"\n');
    const source = makeMultiContractProof(10);
    const res = await runForgeTest({ dir: D, source, timeoutMs: 120e3 });
    assert.equal(res.compileError, true, "refused before running");
    assert.match(res.note || "", /only one contract/);

    const valid = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.28;\ncontract HunterProof { function test_ok() public pure {} }\n";
    const ok = await runForgeTest({ dir: D, source: valid, timeoutMs: 120e3 });
    assert.equal(ok.compileError, false);
    assert.equal(ok.ok, true);
    assert.equal(ok.passes.length, 1);
  } finally {
    fs.rmSync(D, { recursive: true, force: true });
  }
});

test("A6-02 BLOCKED: owned-lane wall time is capped (ownedBudgetMs), so maxOwned slow junk proofs cannot stall governance_attest for hours", async () => {
  const PID = "0x" + "62".repeat(32);
  const SEED = "0x" + "cd".repeat(32);
  const me = "0x" + "01".repeat(20);
  // 1 reviewer => owns every proof (16 proofs)
  const pkgs = Array.from({ length: 16 }, (_, i) => {
    const source = "contract P" + i + " { function test_burn() public {} }";
    const failures = ["P" + i + ".test_burn()"];
    return { proposalId: PID, source, failures, hunter: "0xjunk" + i, proofHash: proofHashOf({ proposalId: PID, source, failures }) };
  });
  let clock = 0;
  const run = async ({ timeoutMs }) => { clock += timeoutMs; return { ok: true, failures: [], passes: ["test_burn"], compileError: false }; };
  const r = await reviewProofs({ bits: 0xff, pass: true, evidence: [] }, pkgs, {
    currentDir: "/c", proposedDir: "/p", run, now: () => clock,
    proposalId: PID, seed: SEED, reviewer: me, reviewers: [me],
  });
  // default ownedBudgetMs = 60 min; each proof takes 2 x 5 min = 10 min -> stops after 6 proofs instead of 16
  assert.equal(r.ran.length, 6, "owned lane stopped at 60-min cap instead of running all 16");
  assert.equal(r.skipped.length, 10);
});
