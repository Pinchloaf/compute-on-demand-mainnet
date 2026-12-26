// AUDIT-4 A4-05 (Info): with tag = max(h1,h2) - 2 any lag above 2 blocks meant "not cross-checked" (the 8-block maxLag
// never bound). redteam-fixes-4: tag = min(h1,h2) - margin; the lag limit, block hash and age checks stay (fail safe).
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

test("A4-05 FIXED: heads 5 blocks apart (within maxLag 8) cross-check at min - margin", async () => {
  for (const [a, b] of [[95, 100], [100, 95], [92, 100]]) {
    const r = await client(prov(a), prov(b)).decode(targets, datas);
    assert.equal(r.stateCheck.block, Math.min(a, b) - 2);
    assert.equal(r.stateCheck.crossChecked, true, r.stateCheck.why);
    assert.deepEqual(r.stateCheck.mismatches, []);
  }
});

test("A4-05: still fail safe: lag above maxLag, a hash disagreement or an old block are never cross-checked", async () => {
  const far = await client(prov(91), prov(100)).decode(targets, datas);
  assert.equal(far.stateCheck.crossChecked, false);
  assert.match(far.stateCheck.why, /blocks apart/);
  const fork = await client(prov(96, { hashSalt: "cd" }), prov(100)).decode(targets, datas);
  assert.ok(fork.stateCheck.mismatches.some((m) => /block hash/.test(m)));
  const old = await client(prov(96, { age: 3600 }), prov(100, { age: 3600 })).decode(targets, datas);
  assert.equal(old.stateCheck.crossChecked, false);
  // custom maxLag from config binds
  const c2 = new GovClient({ ...cfg, governance: { ...cfg.governance, stateCheck: { maxLag: 3 } } }, { provider: prov(95), call: prov(95).call, getBlockNumber: prov(95).getBlockNumber }, { crossRunner: { provider: prov(100), call: prov(100).call, getBlockNumber: prov(100).getBlockNumber } });
  const r = await c2.decode(targets, datas);
  assert.equal(r.stateCheck.crossChecked, false);
});
