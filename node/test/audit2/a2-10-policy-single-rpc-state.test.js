// AUDIT-2 A2-10: RT3-03's second-RPC check covered the batch HASH only; the policy's ratio (new / current value) used the
// current value from the PRIMARY RPC only. Flipped by redteam-fixes-2: current values are read on both RPCs at the same block
// (GovClient.reader / decode -> decoded.stateCheck) and decide() never auto-votes without that check; a mismatch abstains.
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { decodeBatch, IFACE } from "../../src/gov/decode.js";
import { decide } from "../../src/gov/policy.js";
import { GovClient } from "../../src/gov/client.js";

const addrs = { params: "0x" + "11".repeat(20), releases: "0x" + "22".repeat(20), governor: "0x" + "33".repeat(20) };
const realCurrent = 7n * 86400n;
const proposed = realCurrent / 2n; // 3.5 d: a real halving, inside the /2 step
const datas = [IFACE.ParamRegistry.encodeFunctionData("set", [0, 2, proposed])];
const targets = [addrs.params];
const batchCheck = { ok: true, crossChecked: true, why: "" };
const P = { cls: 1, challenged: false, reviewOk: true, reviewers: { pass: 3, fail: 0 }, batchCheck };

test("A2-10 BLOCKED: values read on one RPC only never produce an automatic yes", async () => {
  const lyingReader = { get: async () => 2n * 86400n, rule: async () => ({ min: 3600n, max: 7n * 86400n }), time: async () => 0n };
  const decoded = await decodeBatch(targets, datas, addrs, lyingReader); // no stateCheck: single-RPC reading
  assert.ok(decoded.actions[0].ratio > 1, "the lie still looks like an increase");
  const d = decide({ ...P, decoded }, undefined, {});
  assert.notEqual(d.decision, "yes");
  assert.equal(d.auto, false);
});

test("A2-10 BLOCKED: GovClient reads current values on both RPCs; a lying primary makes the policy abstain", async () => {
  // fake contracts behind two runners: the primary lies about disputeWindow, the cross-check RPC tells the truth
  const fakeProv = (val) => ({ getBlockNumber: async () => 100, getLogs: async () => [], getBlock: async (n) => ({ number: n, hash: "0x" + "ab".repeat(32), timestamp: Math.floor(Date.now() / 1000) }), call: async (tx) => {
    const sel = tx.data.slice(0, 10);
    const f = IFACE.ParamRegistry.getFunction(sel) ? "ParamRegistry" : "Governor";
    const fn = IFACE[f].getFunction(sel);
    if (fn.name === "get") return IFACE.ParamRegistry.encodeFunctionResult("get", [val]);
    if (fn.name === "rule") return IFACE.ParamRegistry.encodeFunctionResult("rule", [[3, 3600n, 7n * 86400n, 0, 1, 1]]);
    if (fn.name === "times") return IFACE.Governor.encodeFunctionResult("times", [0n]);
    throw new Error("unexpected " + fn.name);
  }, resolveName: async (n) => n });
  const primary = fakeProv(2n * 86400n), cross = fakeProv(realCurrent);
  const cfg = { usdc: "0x" + "44".repeat(20), governance: { governor: addrs.governor, params: addrs.params, releases: addrs.releases, book: "0x" + "55".repeat(20) } };
  const gc = new GovClient(cfg, { provider: primary, call: primary.call, getBlockNumber: primary.getBlockNumber }, { crossRunner: { provider: cross, call: cross.call, getBlockNumber: cross.getBlockNumber } });
  const decoded = await gc.decode(targets, datas);
  assert.ok(decoded.stateCheck.mismatches.length > 0, "the disagreement is detected: " + JSON.stringify(decoded.stateCheck));
  const d = decide({ ...P, decoded }, undefined, {});
  assert.equal(d.decision, "abstain");
  assert.equal(d.auto, false);
  // honest pair: both RPCs agree -> the check passes and the halving is NOT auto-yes'd (ratio 0.5 < 1 for a safety window)
  const gc2 = new GovClient(cfg, { provider: cross, call: cross.call, getBlockNumber: cross.getBlockNumber }, { crossRunner: { provider: cross, call: cross.call, getBlockNumber: cross.getBlockNumber } });
  const dec2 = await gc2.decode(targets, datas);
  assert.deepEqual(dec2.stateCheck.mismatches, []);
  assert.equal(dec2.stateCheck.crossChecked, true);
  assert.notEqual(decide({ ...P, decoded: dec2 }, undefined, {}).decision, "yes", "a real halving of a safety window is never auto-yes");
});
