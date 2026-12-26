// Governor.execute must always get an explicit gas limit (floor 4M): the try/catch around the timelock call hides an
// out-of-gas inner failure as ExecutionFailed (found live: lc3 first execute went to Failed).
import test from "node:test";
import assert from "node:assert/strict";
import { GovClient, executeGasLimit, EXECUTE_GAS_FLOOR } from "../src/gov/client.js";

const cfg = { usdc: "0x" + "55".repeat(20), governance: { governor: "0x" + "11".repeat(20), timelock: "0x" + "22".repeat(20), params: "0x" + "33".repeat(20), releases: "0x" + "44".repeat(20), book: "0x" + "66".repeat(20), snapshot: "0x" + "77".repeat(20) } };
function client({ est, estFails = false, state = 6n }) {
  const c = new GovClient(cfg, null);
  const seen = {};
  const exec = async (...a) => { seen.args = a; return { hash: "0xabc", wait: async () => ({}) }; };
  exec.estimateGas = async () => { if (estFails) throw new Error("estimate reverted"); return est; };
  c.governor = { execute: exec, state: async () => state };
  return { c, seen };
}

test("executeGasLimit: floor 4M, otherwise 2 x estimate + 500k", () => {
  assert.equal(EXECUTE_GAS_FLOOR, 4_000_000n);
  assert.equal(executeGasLimit(null), 4_000_000n);
  assert.equal(executeGasLimit(300_000n), 4_000_000n);
  assert.equal(executeGasLimit(3_000_000n), 6_500_000n);
});

test("GovClient.execute passes an explicit gasLimit (never the bare estimate)", async () => {
  const { c, seen } = client({ est: 250_000n });
  const r = await c.execute("0x" + "aa".repeat(32), ["0x" + "11".repeat(20)], ["0x1234"]);
  assert.equal(seen.args.length, 4);
  assert.equal(seen.args[3].gasLimit, 4_000_000n);
  assert.equal(r.executed, true);
  assert.equal(r.gasLimit, "4000000");
});

test("GovClient.execute still passes the floor when the estimate fails, and a big estimate gets the margin", async () => {
  const a = client({ estFails: true });
  await a.c.execute("0x" + "aa".repeat(32), [], []);
  assert.equal(a.seen.args[3].gasLimit, 4_000_000n);
  const b = client({ est: 5_000_000n });
  await b.c.execute("0x" + "aa".repeat(32), [], []);
  assert.equal(b.seen.args[3].gasLimit, 10_500_000n);
});

test("GovClient.execute reports a Failed proposal instead of claiming success", async () => {
  const { c } = client({ est: 1n, state: 7n });
  const r = await c.execute("0x" + "aa".repeat(32), [], []);
  assert.equal(r.executed, false);
  assert.equal(r.state, "Failed");
  assert.match(r.note, /once more/);
});
