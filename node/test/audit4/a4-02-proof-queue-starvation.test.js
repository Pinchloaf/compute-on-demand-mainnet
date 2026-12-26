// AUDIT-4 A4-02: reviewProofs (A3-08) ran proofs in arrival order, one per hunter wallet, at most 4, within a 20-min
// budget at a 5-min per-run timeout (2 runs per proof). A malicious proposer front-ran the hunt queue with junk proofs
// from fresh wallets: 4 instant junk proofs, or 2 slow ones ("/// forge-config: default.fuzz.runs = 999999"), and every
// automated reviewer skipped the genuine proof.
// redteam-fixes-4: flipped to assert BLOCKED. Instant junk no longer uses up a slot; proof files may carry no inline
// config (PROOF_ENV fixes the fuzz effort) and tree inline values are capped; the order is proofSchedule: owned proofs
// first (every proof gets min(3, R) distinct reviewers), then confirmed ones, then a weighted per-reviewer random order
// (aged stake / bond, read from chain) instead of arrival order.
import test from "node:test";
import assert from "node:assert/strict";
import { reviewProofs, proofSchedule, proofHashOf } from "../../src/gov/hunter.js";
import { inlineConfigProblem, PROOF_ENV, sandboxArgv } from "../../src/gov/sandbox.js";

const PID = "0x" + "11".repeat(32);
const base = { bits: 0xff, pass: true, evidence: [] };
const real = { proposalId: PID, proofHash: proofHashOf({ proposalId: PID, source: "contract RealProof {}", failures: ["RealProof.test_bug"] }), source: "contract RealProof {}", failures: ["RealProof.test_bug"], hunter: "0xHONEST" };
// A5-01: well-formed junk (its hash matches its content), so it really competes for the schedule
const junk = (i) => { const source = "contract Junk" + i + " {}", failures = ["Junk" + i + ".t()"]; return { proposalId: PID, proofHash: proofHashOf({ proposalId: PID, source, failures }), source, failures, hunter: "0xjunk" + i }; };
const reviewers = Array.from({ length: 7 }, (_, i) => "0x" + String(i + 1).repeat(40));
const verdict = (source) => (source === real.source ? { ok: false, failures: ["RealProof.test_bug"], passes: [], compileError: false } : { ok: true, failures: [], passes: ["testFuzz_slow"], compileError: false });

test("A4-02 BLOCKED: 4 instant junk proofs no longer exhaust maxProofs; the genuine proof runs and confirms", async () => {
  const ran = [];
  const run = async ({ source, dir }) => { ran.push(source); if (source === real.source) return dir === "/c" ? { ok: true, failures: [], passes: ["t"], compileError: false } : { ok: false, failures: ["RealProof.test_bug"], passes: [], compileError: false }; return { ok: false, failures: [], passes: [], compileError: true, note: "junk" }; };
  const r = await reviewProofs(base, [junk(1), junk(2), junk(3), junk(4), real], { currentDir: "/c", proposedDir: "/p", run, proposalId: PID });
  assert.ok(ran.includes(real.source), "the real proof ran");
  assert.equal(r.confirmed, true);
  assert.equal(r.skipped.includes(real.proofHash), false);
});

test("A4-02 BLOCKED: the slow-down knob is refused in proof files and capped in trees; proof runs get fixed fuzz effort", () => {
  const slow = "    /// forge-config: default.fuzz.runs = 999999\n    function testFuzz_slow(uint256 x) public {}";
  assert.ok(inlineConfigProblem(slow), "999999 runs refused even in a tree");
  assert.ok(inlineConfigProblem("/// forge-config: default.fuzz.runs = 256", { proof: true }), "no inline config at all in a proof");
  assert.equal(inlineConfigProblem("/// forge-config: default.invariant.runs = 256\n/// forge-config: default.invariant.depth = 60"), null, "the repo's own tuning still passes");
  assert.ok(inlineConfigProblem("/// forge-config: default.invariant.depth = 5000"), "depth capped");
  const argv = sandboxArgv({ stage: "/tmp/x", proofRun: true }).join(" ");
  for (const [k, v] of Object.entries(PROOF_ENV)) assert.ok(argv.includes("--setenv " + k + " " + v), k);
  assert.ok(!sandboxArgv({ stage: "/tmp/x" }).join(" ").includes("FOUNDRY_GAS_LIMIT"), "own review unchanged");
});

test("A4-02 BLOCKED: 2 slow junk proofs first in arrival order: across the reviewer set the genuine proof is run by >= 3 reviewers", async () => {
  let confirmedBy = 0;
  for (const me of reviewers) {
    let clock = 0;
    const run = async ({ source, timeoutMs, dir }) => { clock += timeoutMs; if (source === real.source) return dir === "/c" ? { ok: true, failures: [], passes: ["t"], compileError: false } : verdict(source); return verdict(source); };
    const r = await reviewProofs(base, [junk(1), junk(2), real], { currentDir: "/c", proposedDir: "/p", run, now: () => clock, proposalId: PID, reviewer: me, reviewers });
    if (r.confirmed) confirmedBy++;
  }
  assert.ok(confirmedBy >= 3, "confirmed by " + confirmedBy + " reviewers (a hunt needs 3)");
});

test("A4-02 BLOCKED: coverage holds for any arrival order and any position of the genuine proof (floods up to R*k/C)", () => {
  for (let n = 1; n <= 4; n++) for (let seed = 0; seed < 6; seed++) {
    const pkgs = Array.from({ length: n }, (_, i) => junk(seed * 10 + i + 1));
    pkgs.splice(seed % (n + 1), 0, real);
    // A6-03: ownership is now per-proof independent (hkey("own", seed, pid, proofHash) % R) so selective withholding
    // cannot shift another proof's owners. Each proof still has exactly 3 distinct owners, and owned proofs always run first.
    let owners = 0;
    for (const me of reviewers) {
      const s = proofSchedule(pkgs, { proposalId: PID, reviewer: me, reviewers });
      if (s.owned.includes(real.proofHash)) { owners++; assert.ok(s.order.indexOf(real) < s.owned.length, "owned proofs run first"); }
    }
    assert.equal(owners, 3, "exactly 3 distinct owners");
  }
});

test("A4-02 BLOCKED: without a reviewer set, the order is a per-reviewer weighted random rotation, not arrival order; aged stake is preferred", () => {
  const pkgs = [junk(1), junk(2), junk(3), junk(4), real];
  const firsts = new Set();
  for (let i = 0; i < 40; i++) firsts.add(proofSchedule(pkgs, { proposalId: PID, reviewer: "0x" + i.toString(16).padStart(40, "a") }).order[0].proofHash);
  assert.ok(firsts.size >= 4, "different reviewers start with different proofs");
  assert.ok(firsts.has(real.proofHash));
  // a hunter with 100 USDC aged stake (read from chain) is first more often than fresh wallets
  const weightOf = (p) => (p === real ? 100_000_000n : 0n);
  let realFirst = 0;
  for (let i = 0; i < 200; i++) if (proofSchedule(pkgs, { proposalId: PID, reviewer: "0x" + i.toString(16).padStart(40, "b"), weightOf }).order[0] === real) realFirst++;
  assert.ok(realFirst > 80, "aged-stake hunter first in " + realFirst + "/200 (fresh-wallet share would be ~40)");
  // the package file cannot claim weight: only weightOf (chain) counts
  const lie = { ...junk(9), weight: 10n ** 30n };
  const o = proofSchedule([lie, real], { proposalId: PID, reviewers, reviewer: reviewers[0], weightOf });
  assert.equal(o.order.length, 2);
});

test("A4-02: a proof with on-chain confirmations comes before unowned unconfirmed ones", () => {
  const pkgs = [junk(1), junk(2), junk(3), real];
  const confirmsOf = (p) => (p === real ? 1 : 0);
  for (let i = 0; i < 20; i++) {
    const s = proofSchedule(pkgs, { proposalId: PID, reviewer: "0x" + i.toString(16).padStart(40, "c"), confirmsOf });
    assert.equal(s.order[0], real);
  }
});
