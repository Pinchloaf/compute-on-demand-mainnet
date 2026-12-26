// AUDIT-5 A5-01: proofSchedule (A4-02 fix) sorted the OWNED set by weight, then canon = keccak("canon", proposalId,
// proofHash). A flooder ground junk proof hashes whose canon key sorted before the genuine proof's; slow-but-compiling junk
// then filled each owner's budget first and 0 of 7 reviewers confirmed the genuine proof.
// redteam-fixes-5: flipped to assert BLOCKED. (1) A package whose hash is not the hash of its own content (or, with the
// on-chain hunts, not registered) is dropped before anything runs. (2) The owned set is ordered by the per-reviewer random
// key and every owned proof is run (outside the budget). (3) The canon key is salted with a seed fixed after the hunt
// deadline (block hash at reviewEnd), so positions (and owners) cannot be ground.
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { reviewProofs, proofHashOf, proofSchedule, packageOk } from "../../src/gov/hunter.js";

const PID = "0x" + "22".repeat(32);
const base = { bits: 0xff, pass: true, evidence: [] };
const real = { proposalId: PID, proofHash: proofHashOf({ proposalId: PID, source: "contract RealProof {}", failures: ["RealProof.test_bug"] }), source: "contract RealProof {}", failures: ["RealProof.test_bug"], hunter: "0xhonest" };
const canon = (h, seed = "") => BigInt(ethers.keccak256(ethers.toUtf8Bytes(["canon", seed, PID, h].map((x) => String(x).toLowerCase()).join("|"))));
const reviewers = Array.from({ length: 7 }, (_, i) => "0x" + String(i + 1).repeat(40));
// the PoC's grinding: arbitrary registered hashes on one side of the genuine proof's (unseeded) canon key
function grindRaw(n, before) {
  const out = [];
  for (let i = 0; out.length < n; i++) {
    const h = ethers.keccak256(ethers.toUtf8Bytes("junk-" + before + "-" + i));
    if ((canon(h) < canon(real.proofHash)) === before) out.push({ proposalId: PID, proofHash: h, source: "contract Junk" + i + " {}", hunter: "0xjunk" + out.length });
  }
  return out;
}
// a stronger flooder: well-formed packages (hash = content hash), ground by varying the source
function grindValid(n, before, seed = "") {
  const out = [];
  for (let i = 0; out.length < n; i++) {
    const source = "contract Junk { /* " + i + " */ function test_burn() public {} }", failures = ["Junk.test_burn()"];
    const h = proofHashOf({ proposalId: PID, source, failures });
    if ((canon(h, seed) < canon(real.proofHash, seed)) === before) out.push({ proposalId: PID, proofHash: h, source, failures, hunter: "0xjunk" + out.length });
  }
  return out;
}
async function confirmations(pkgs, extra = {}) {
  let n = 0;
  const ranJunkRaw = [];
  for (const me of reviewers) {
    let clock = 0;
    const run = async ({ source, dir, timeoutMs }) => {
      clock += timeoutMs;
      if (source === real.source) return dir === "/c" ? { ok: true, failures: [], passes: ["t"], compileError: false } : { ok: false, failures: ["RealProof.test_bug"], passes: [], compileError: false };
      ranJunkRaw.push(source);
      return { ok: true, failures: [], passes: ["test_burn"], compileError: false }; // slow junk: compiles, passes, burns the timeout
    };
    const r = await reviewProofs(base, pkgs, { currentDir: "/c", proposedDir: "/p", run, now: () => clock, proposalId: PID, reviewer: me, reviewers, ...extra });
    if (r.confirmed) n++;
  }
  return { n, ranJunkRaw };
}

test("A5-01 BLOCKED: the PoC flood (ground hashes not matching any content) is rejected before running; the genuine proof confirms", async () => {
  const { n, ranJunkRaw } = await confirmations([real, ...grindRaw(6, true)]);
  assert.ok(n >= 3, "confirmations " + n);
  assert.equal(ranJunkRaw.length, 0, "no mismatched package ever ran");
});

test("A5-01 BLOCKED: well-formed ground junk (6 slow proofs sorting first) cannot starve the genuine proof: >= 3 of 7 confirm", async () => {
  for (const seed of ["", "0x" + "ab".repeat(32), "0x" + "cd".repeat(32)]) {
    const { n } = await confirmations([real, ...grindValid(6, true, seed)], { seed });
    assert.ok(n >= 3, "seed " + seed.slice(0, 6) + ": confirmations " + n);
  }
});

test("A5-01: the seed (fixed after the hunt deadline) moves canonical positions, so a hash ground for one seed is not ground for another", () => {
  const junk = grindValid(6, true, "");
  const s1 = "0x" + "ab".repeat(32);
  const before = junk.filter((j) => canon(j.proofHash, s1) < canon(real.proofHash, s1)).length;
  assert.ok(before < 6, "under the real seed only " + before + "/6 still sort first");
  // owners of the genuine proof differ between seeds
  const owners = (seed) => reviewers.filter((me) => proofSchedule([real, ...junk], { proposalId: PID, reviewer: me, reviewers, seed }).owned.includes(real.proofHash)).join(",");
  const sets = new Set(["0x01", "0x02", "0x03", "0x04", "0x05", "0x06"].map(owners));
  assert.ok(sets.size > 1, "the owner set depends on the seed");
});

test("A5-01: packageOk checks content hash, the on-chain registration and takes the hunter from chain", () => {
  assert.equal(packageOk({ ...real, proofHash: "0x" + "00".repeat(32) }), null, "hash mismatch");
  assert.equal(packageOk({ ...real, failures: [] }), null, "no claimed failures");
  assert.equal(packageOk(real, new Map()), null, "not registered on chain");
  const ok = packageOk({ ...real, hunter: "0xliar" }, new Map([[real.proofHash.toLowerCase(), "0xchainhunter"]]));
  assert.equal(ok.hunter, "0xchainhunter");
});
