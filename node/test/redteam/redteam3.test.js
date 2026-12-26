// RED TEAM round 3, node side. Regression tests: each keeps the attack steps and PASSES when the attack is BLOCKED.
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { GovClient } from "../../src/gov/client.js";
import { decide, DEFAULT_POLICY } from "../../src/gov/policy.js";
import { reviewSettings, familyOf, TOOLCHAIN } from "../../src/gov/reviewer.js";
import { IFACE } from "../../src/gov/decode.js";

const A = (n) => "0x" + String(n).repeat(40).slice(0, 40);
const cfg = { usdc: A(5), governance: { governor: A(1), timelock: A(2), params: A(3), releases: A(4), book: A(6), snapshot: A(7) } };

// RT3-03: the node decides its vote from the Proposed EVENT's targets/datas read over ONE RPC and never checks them
// against the on-chain batch hash (Governor.batchOf / proposal().batch). A lying RPC (or a log-rewriting proxy) shows a
// harmless auto-yes payload (tipBps 200 -> 250) for a proposal whose real batch is TIP_RECIPIENT = attacker; the node
// then votes YES by id. (The adopter has the two-RPC check W-03; voting does not.)
test("RT3-03 BLOCKED: a single lying RPC cannot get a YES on a disguised proposal (batch hash checked)", async () => {
  const gc = new GovClient(cfg, null);
  const fake = IFACE.ParamRegistry.encodeFunctionData("set", [0, 0, 250]);
  const real = IFACE.ParamRegistry.encodeFunctionData("set", [0, 1, BigInt(A(9))]);
  const realBatch = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address[]", "bytes[]"], [[cfg.governance.params], [real]]));
  const id = ethers.id("p");
  gc.governor = { state: async () => 2n, proposal: async () => ({ cls: 1n, tier: 1n, proposer: A(8), forV: 0n, againstV: 0n, abstainV: 0n, voters: 0n, voteEnd: 0n, eta: 0n, batch: realBatch }), reviewWindow: async () => [0n, 0n, 0n], times: async () => 0n, batchOf: async () => realBatch };
  gc.book = { tally: async () => [3n, 0n, 0n, 3n, 0n, 3n], reviewOk: async () => true, challenged: async () => false };
  gc.params = { get: async () => 200n, rule: async () => ({ min: 50n, max: 500n }) };
  const s = await gc.summary({ id, targets: [cfg.governance.params], datas: [fake], descHash: ethers.ZeroHash });
  const d = decide(s, DEFAULT_POLICY, { autoVotesToday: 0 });
  assert.equal(s.batchCheck.ok, false, "the decoded payload is not the on-chain batch");
  assert.notEqual(d.decision, "yes");
  assert.equal(d.decision, "no");
  // an honest payload over ONE RPC is only asked, never auto-voted (no second RPC configured)
  const s2 = await gc.summary({ id, targets: [cfg.governance.params], datas: [real], descHash: ethers.ZeroHash });
  assert.equal(s2.batchCheck.ok, true);
  assert.equal(s2.batchCheck.crossChecked, false);
  void fake;
  const shown = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address[]", "bytes[]"], [[cfg.governance.params], [fake]]));
  assert.notEqual(shown, realBatch, "the payload the node judged is not the payload it votes for");
});

// RT3-04: every honest node reviewer of a settings batch reports family 0 (reviewSettings hard-codes it), and
// ReviewerBook.reviewOk needs >= 2 families. So honest reviewers alone can never satisfy the review gate of a settings
// proposal: it passes only if somebody DECLARES another family (an unverifiable self-label) - the diversity check gives
// no assurance, and honest-only networks stall at queue() "review quorum not met".
test("RT3-04 BLOCKED: the reviewer family is derived from the toolchain, not a self-chosen label", () => {
  const fams = new Set();
  for (let i = 0; i < 20; i++) fams.add(reviewSettings({ actions: [{ kind: "param", param: "tipBps", value: "250", boundsOk: true }] }).family);
  assert.deepEqual([...fams], [familyOf(TOOLCHAIN)], "the same toolchain is one family");
  assert.notEqual(familyOf("lane-g-reviewer/1|forge-1.10.1|solc-0.8.28"), familyOf("lane-g-reviewer/1|halmos-0.3|solc-0.8.28"), "a different pipeline is a different family");
  // (contract side: ReviewerBook.reviewOk no longer needs 2 families for a settings batch - RedTeam3 / GovLifecycle)
});
