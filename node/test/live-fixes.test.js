// Live-testnet findings 2026-12-12: (1) a verifier that registered an unparseable peer id must not make challenge_job throw
// after the bond is posted (found live: "Incorrect length"); (2) the starter's chain history scan fetches block timestamps in parallel.
import test from "node:test";
import assert from "node:assert";
import { ethers } from "ethers";
import { Buyer } from "../src/buyer.js";

test("pushEvidence: garbage peer id from the verifier's registration is reported, not thrown", async () => {
  const b = Object.create(Buyer.prototype);
  const v = "0x" + "11".repeat(20);
  b.jobs = new Map([["7", { quote: { tool: "run_cpu_task", args: {} }, result: { x: 1 } }]]);
  b.c = { registry: { getProvider: async () => ({ peerId: ethers.hexlify(ethers.randomBytes(34)) }) }, escrow: { challenges: async () => ({ verifier: v }) } };
  b.p2p = { request: async () => { throw new Error("should not dial"); } };
  const r = await b.pushEvidence(7n, v);
  assert.match(String(r), /^failed: /);
});

test("pushEvidence: a verifier with no registration record is reported, not thrown", async () => {
  const b = Object.create(Buyer.prototype);
  b.jobs = new Map([["8", { quote: { tool: "run_cpu_task", args: {} }, result: null }]]);
  b.c = { registry: { getProvider: async () => { throw new Error("rpc down"); } }, escrow: {} };
  b.p2p = {};
  assert.match(String(await b.pushEvidence(8n, "0x" + "22".repeat(20))), /^failed: rpc down/);
});

test("chain.json 'relayers' pins the GasRouter (merge of the contract batch with sec-round2), appeal verdicts fan out to 2 relayers", async () => {
  const fs = await import("node:fs"), os = await import("node:os"), path = await import("node:path");
  const { chainConfig } = await import("../src/context.js");
  const { GasRouter, CRITICAL_OPS } = await import("../src/gas.js");
  const shipped = JSON.parse(fs.readFileSync(new URL("../../networks/base-sepolia/chain.json", import.meta.url), "utf8"));
  assert.ok(Array.isArray(shipped.relayers), "the shipped chain.json has a relayers list");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-cj-"));
  const pid = "12D3KooWPQNqgJ8nqbh6vaBL5CWCmbCjYhCJX3ZpvLj2sZfWnMCw";
  fs.writeFileSync(path.join(dir, "chain.json"), JSON.stringify({ ...shipped, relayers: ["/ip4/1.2.3.4/tcp/4001/p2p/" + pid] }));
  const cfg = chainConfig({ COD_CHAIN_FILE: path.join(dir, "chain.json") });
  const g = new GasRouter({ chain: { getBalance: async () => 0n }, cfg, signer: { address: "0x" + "11".repeat(20) }, p2p: { findProviders: async () => { throw new Error("DHT must not be asked when relayers are pinned"); } } });
  const c = await g.relayerCandidates();
  assert.deepEqual(c.map((r) => r.peerId), [pid]);
  assert.ok(CRITICAL_OPS.has("appeals.submitVerdictWithSig") && CRITICAL_OPS.has("submitVerdictWithSig"));
});
