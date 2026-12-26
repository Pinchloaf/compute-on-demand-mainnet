// AUDIT-3 A3-04: the A2-10 fix reads current values on both RPCs "at the same block", but the block is
// min(primary.getBlockNumber(), cross.getBlockNumber()). A lying primary reports an OLD block number; the honest cross-check
// RPC (archive) then confirms the OLD value, the two agree, and decide() auto-votes YES on what is really a halving.
// Flipped by redteam-fixes-3: the block is max(both heads) - margin, heads far apart / hash disagreement / an old block
// timestamp mean not cross-checked, so there is no auto vote (BLOCKED).
import test from "node:test";
import assert from "node:assert/strict";
import { IFACE } from "../../src/gov/decode.js";
import { decide } from "../../src/gov/policy.js";
import { GovClient } from "../../src/gov/client.js";

const addrs = { params: "0x" + "11".repeat(20), releases: "0x" + "22".repeat(20), governor: "0x" + "33".repeat(20) };
const D = 86400n;
// chain history: disputeWindow was 2 d up to block 50, a vote raised it to 7 d at block 51 (head = 100)
const valueAt = (b) => (b <= 50 ? 2n * D : 7n * D);
const proposed = (7n * D) / 2n; // 3.5 d: a real halving of a safety window
const datas = [IFACE.ParamRegistry.encodeFunctionData("set", [0, 2, proposed])];
const targets = [addrs.params];
const P = { cls: 1, challenged: false, reviewOk: true, reviewers: { pass: 3, fail: 0 }, batchCheck: { ok: true, crossChecked: true, why: "" } };

const tagOf = (tx) => (tx.blockTag == null || tx.blockTag === "latest" ? 100 : Number(tx.blockTag));
const NOW = Math.floor(Date.now() / 1000);
const prov = (head, { hashSalt = "", age = 12 } = {}) => ({
  getBlockNumber: async () => head,
  getBlock: async (n) => ({ number: n, hash: "0x" + (hashSalt + "ab").repeat(32).slice(0, 64), timestamp: NOW - age - (100 - n) * 12 }),
  call: async (tx) => {
    const fn = (IFACE.ParamRegistry.getFunction(tx.data.slice(0, 10)) || IFACE.Governor.getFunction(tx.data.slice(0, 10)));
    if (fn.name === "get") return IFACE.ParamRegistry.encodeFunctionResult("get", [valueAt(tagOf(tx))]);
    if (fn.name === "rule") return IFACE.ParamRegistry.encodeFunctionResult("rule", [[3, 3600n, 7n * D, 0, 1, 1]]);
    if (fn.name === "times") return IFACE.Governor.encodeFunctionResult("times", [0n]);
    throw new Error("unexpected " + fn.name);
  },
  resolveName: async (n) => n,
  getLogs: async () => [], // I5-1 change scan: nothing changed
});

const cfg = { usdc: "0x" + "44".repeat(20), governance: { governor: addrs.governor, params: addrs.params, releases: addrs.releases, book: "0x" + "55".repeat(20) } };
const client = (primary, cross) => new GovClient(cfg, { provider: primary, call: primary.call, getBlockNumber: primary.getBlockNumber }, { crossRunner: { provider: cross, call: cross.call, getBlockNumber: cross.getBlockNumber } });

test("A3-04 BLOCKED: a primary lying about the block number no longer picks the block; heads far apart -> not cross-checked, no auto vote", async () => {
  const decoded = await client(prov(40), prov(100)).decode(targets, datas);
  assert.equal(decoded.stateCheck.block, 98, "heads too far apart: values read at max(heads) - margin, never the primary's stale head");
  assert.equal(decoded.stateCheck.crossChecked, false);
  assert.match(decoded.stateCheck.why, /blocks apart/);
  assert.equal(decoded.actions[0].ratio, 0.5, "the halving is seen as a halving");
  const d = decide({ ...P, decoded }, undefined, {});
  assert.notEqual(d.auto && d.decision === "yes", true, "no auto YES");
});

test("A3-04 BLOCKED: heads close together but the block hash differs -> mismatch (abstain); an old block -> not cross-checked", async () => {
  const fork = await client(prov(100, { hashSalt: "cd" }), prov(100)).decode(targets, datas);
  assert.ok(fork.stateCheck.mismatches.some((m) => /block hash/.test(m)));
  assert.equal(decide({ ...P, decoded: fork }, undefined, {}).auto && decide({ ...P, decoded: fork }, undefined, {}).decision === "yes", false);
  const old = await client(prov(100, { age: 3600 }), prov(100, { age: 3600 })).decode(targets, datas);
  assert.equal(old.stateCheck.crossChecked, false);
  assert.match(old.stateCheck.why, /older than/);
});

test("A3-04: honest RPCs a block apart still cross-check at min-margin (A4-05)", async () => {
  const ok = await client(prov(99), prov(100)).decode(targets, datas);
  assert.equal(ok.stateCheck.block, 97);
  assert.equal(ok.stateCheck.crossChecked, true, ok.stateCheck.why);
  assert.deepEqual(ok.stateCheck.mismatches, []);
});
