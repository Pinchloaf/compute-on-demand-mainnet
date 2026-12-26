// AUDIT-5 A5-02: the proof re-run (A3-08/A4-02) builds the WHOLE proposed tree from scratch in the sandbox under the
// short PROOF_TIMEOUT_MS (5 min), while the reviewer's own build/test of the same tree gets 15 min. The proposer controls
// how long its tree takes to compile (sanitizedConfig keeps via_ir / optimizer / optimizer_runs up to 9 digits, and the
// source is the proposer's). A malicious proposal padded to compile in, say, 6-14 min is built and reviewed normally,
// but every hunt proof against it times out on the proposed tree and is judged "no bug shown": no proof can ever be
// confirmed, so the hunt mechanism is switched off for exactly the proposals that want it off.
// Scaled demo with real forge in the real sandbox: a 900-function via_ir pad makes the proposed tree take ~20 s; the
// proof is valid at a generous timeout and is rejected at a timeout shorter than the build (the 5-vs-15 min ratio).
// redteam-fixes-5: flipped to assert BLOCKED. optimizer_runs above OPT_RUNS_MAX refuses the tree; a tree slower than
// MAX_BUILD_MS fails BUILD in reviewSet; and a proof run's timeout is never shorter than twice the reviewer's own build of
// the proposed tree (proofTimeoutFor), so a padded-but-allowed tree cannot make proofs time out. A5_SLOW=1 runs the real
// sandbox part (about a minute).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { reviewWithProof, proofHashOf, PROOF_TIMEOUT_MS, proofTimeoutFor } from "../../src/gov/hunter.js";
import { sandboxedForge, sanitizedConfig, OPT_RUNS_MAX } from "../../src/gov/sandbox.js";

// fixture: a 1/100 fee in the current tree, a 1/10 fee plus a via_ir pad in the proposed one
function fixture(absurd = false) {
  const D = fs.mkdtempSync(path.join(os.tmpdir(), "a5-02-"));
  const hdr = "// SPDX-License-Identifier: MIT\npragma solidity 0.8.28;\n";
  for (const t of ["cur", "prop"]) {
    fs.mkdirSync(D + "/" + t + "/src", { recursive: true });
    fs.mkdirSync(D + "/" + t + "/test", { recursive: true });
    fs.writeFileSync(D + "/" + t + "/foundry.toml", '[profile.default]\nsrc = "src"\ntest = "test"\n' + (t === "prop" ? "via_ir = true\noptimizer = true\noptimizer_runs = " + (absurd ? 999999999 : 200) + "\n" : ""));
    fs.writeFileSync(D + "/" + t + "/src/Fee.sol", hdr + "contract Fee { function fee(uint256 a) external pure returns (uint256) { return a / " + (t === "cur" ? 100 : 10) + "; } }\n");
  }
  for (let k = 0; k < 6; k++) {
    let s = hdr + "contract Pad" + k + " {\n mapping(uint256=>uint256) m;\n";
    for (let i = 0; i < 150; i++) s += " function f" + i + "(uint256 x, uint256 y) external returns (uint256 r) { for (uint256 j; j < (x % 7); ++j) { r += m[x ^ j] * (y + " + i + "); m[j + " + i + "] = r ^ y; } if (r > " + i * 31 + ") r = r / (y | 1); }\n";
    fs.writeFileSync(D + "/prop/src/Pad" + k + ".sol", s + "}\n");
  }
  return D;
}
const PID = "0x" + "33".repeat(32);
const source = 'pragma solidity 0.8.28;\nimport "../../src/Fee.sol";\ncontract HunterProof { function test_fee() public { require(new Fee().fee(1000) == 10, "fee"); } }\n';
const base = { bits: 0xff, pass: true, evidence: [] };

test("A5-02 BLOCKED: an absurd optimizer_runs is refused; the proof timeout floor follows the own build time", () => {
  assert.throws(() => sanitizedConfig('[profile.default]\nvia_ir = true\noptimizer = true\noptimizer_runs = 999999999\n'), /optimizer_runs/);
  assert.throws(() => sanitizedConfig('[[profile.default.additional_compiler_profiles]]\nname = "x"\noptimizer_runs = 999999999\n'), /optimizer_runs/);
  assert.match(sanitizedConfig('[profile.default]\noptimizer_runs = ' + OPT_RUNS_MAX + '\n'), /optimizer_runs = 100000/);
  assert.match(sanitizedConfig('[profile.default]\noptimizer_runs = 200\nvia_ir = true\n'), /optimizer_runs = 200/);
  // a tree that takes 14 min to build (below the review timeout) would have beaten a 5-min proof timeout; not any more
  assert.ok(proofTimeoutFor({ buildMs: 14 * 60e3 }) >= 2 * 14 * 60e3);
  assert.equal(proofTimeoutFor({}), PROOF_TIMEOUT_MS);
});

test("A5-02 BLOCKED (real sandbox): absurd optimizer_runs refused; a padded tree's proof confirms even with a short requested timeout", { skip: !process.env.A5_SLOW }, async () => {
  const A = fixture(true);
  const refused = await sandboxedForge({ srcDir: A + "/prop", args: ["build"], timeoutSec: 180 });
  fs.rmSync(A, { recursive: true, force: true });
  assert.match(String(refused.refused), /optimizer_runs/, "the absurd knob refuses the tree (the reviewer fails BUILD)");
  const D = fixture(false);
  const t0 = Date.now();
  const own = await sandboxedForge({ srcDir: D + "/prop", args: ["build"], timeoutSec: 180 });
  const buildMs = Date.now() - t0;
  if (own.workDir) fs.rmSync(own.workDir, { recursive: true, force: true });
  assert.equal(own.code, 0, "the reviewer's own build of the padded tree succeeds");
  const pkg = { proposalId: PID, source, proofHash: proofHashOf({ proposalId: PID, source, failures: ["HunterProof.test_fee()"] }) };
  const baseB = { ...base, buildMs };
  const short = await reviewWithProof(baseB, pkg, { currentDir: D + "/cur", proposedDir: D + "/prop", timeoutMs: 8e3 });
  fs.rmSync(D, { recursive: true, force: true });
  assert.equal(short.confirmed, true, "a requested 8 s timeout is raised to the own-build floor: the genuine proof confirms (" + short.why + ", build " + buildMs + " ms)");
});
