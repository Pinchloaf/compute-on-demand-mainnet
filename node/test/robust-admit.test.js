// Concurrency limiter fixes (rt8, 2026-12-05): a capacity hold is not a running job, and a refused run gives its hold back.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentWallet } from "../src/wallet.js";
import { ProviderNode, signOffer } from "../src/provider.js";
import { specHash } from "../src/chain.js";
import { loadPricing } from "../src/shared.js";

const ESCROW = "0x00000000000000000000000000000000000e5c00";
const CFG = { chainId: 31337, escrow: ESCROW, registry: "0x0000000000000000000000000000000000000e60", usdc: "0x0000000000000000000000000000000000000d5c", reputation: "0x0000000000000000000000000000000000000e70" };
const NOW = 1_700_000_000;
const SH = specHash({ tool: "run_cpu_task", args: { task: "sha256", input: "x" } });
const SH2 = "0x" + "22".repeat(32);
const mkWallet = async () => { const w = new AgentWallet({ home: fs.mkdtempSync(path.join(os.tmpdir(), "cod-adm-")), env: { COD_KEYSTORE_SCRYPT_N: "1024" } }); await w.create({ ownerPassphrase: "owner-pass" }); return w; };

test("a run refused before admission (escrow not funded) gives its capacity hold back at once; the limiter counts only held + running", async () => {
  const bw = await mkWallet(), bs = await bw.signer(), pw = await mkWallet(), ps = await pw.signer();
  const p = Object.create(ProviderNode.prototype);
  let running = 0;
  const max = 2;
  p.gate = { check: (tool, held = 0) => (running + held >= max ? "busy (max concurrent jobs)" : null), admit: async () => { running++; return { release() { running--; } }; } };
  Object.assign(p, { address: ps.address, signer: ps, cfg: CFG, chain: { send: async () => ({ timestamp: "0x" + NOW.toString(16) }) }, log() {}, name: "t", accepted: new Map(), results: new Map(), jobs: new Map(), sessions: new Map(), perf: {}, running: 0, stats: {}, pricing: loadPricing(), p2p: { peerId: "12D3KooWProv" }, capsNow: { runnable: ["run_cpu_task"] } });
  p.quoteFor = () => ({ tool: "run_cpu_task", args: {}, specHash: SH, priceUsd: 0.001 });
  let status = 0n; // Created, not Funded
  p.c = { escrow: { jobs: async () => ({ provider: ps.address, buyer: bs.address, status, specHash: SH, capBit: 3n, amount: 10000n, deadline: BigInt(NOW + 600) }) } };
  for (const [b, peer] of [["bid1", "12D3KooWBuyerA"], ["bid2", "12D3KooWBuyerB"], ["bid3", "12D3KooWBuyerC"]]) p.accepted.set(b, { peerId: peer, priceUsd: 0.001, tool: "run_cpu_task", buyer: "0x" + b.slice(-1).repeat(40), until: Date.now() + 60e3 }); // bids carry the buyer wallet (holds are wallet-backed since R1-1)
  // two slots: A and B hold one each, C is told busy (2 holds = 2 slots, 0 running)
  await p.onJob({ type: "reserve", tool: "run_cpu_task", specHash: SH, bidId: "bid1" }, "12D3KooWBuyerA");
  await p.onJob({ type: "reserve", tool: "run_cpu_task", specHash: SH2, bidId: "bid2" }, "12D3KooWBuyerB");
  assert.equal(p.heldCount(), 2);
  await assert.rejects(p.onJob({ type: "reserve", tool: "run_cpu_task", specHash: SH, bidId: "bid3" }, "12D3KooWBuyerC"), (e) => e.code === "busy");
  // A's run is refused (escrow not funded: the buyer's lock failed / lagged): its hold must be gone immediately
  const auth = await signOffer(bs, { v: 1, kind: "run_auth", jobId: "1", peerId: "12D3KooWBuyerA", wallet: bs.address, escrow: ESCROW, chainId: 31337, ts: Date.now() });
  await assert.rejects(p.onJob({ type: "run", jobId: "1", tool: "run_cpu_task", args: {}, bidId: "bid1", auth }, "12D3KooWBuyerA"), /not funded/);
  assert.equal(p.heldCount(), 1, "A's hold was released by the refused run (before: held until HOLD_MS expired)");
  assert.equal((await p.onJob({ type: "reserve", tool: "run_cpu_task", specHash: SH, bidId: "bid3" }, "12D3KooWBuyerC")).ok, true, "the freed slot goes to the next buyer instead of 'busy (max concurrent jobs)'");
  // another peer cannot release A's hold with a forged run
  const forged = await signOffer(bs, { v: 1, kind: "run_auth", jobId: "2", peerId: "12D3KooWEvil", wallet: bs.address, escrow: ESCROW, chainId: 31337, ts: Date.now() });
  await assert.rejects(p.onJob({ type: "run", jobId: "2", tool: "run_cpu_task", args: {}, bidId: "bid2", auth: forged }, "12D3KooWEvil"));
  assert.equal(p.heldCount(), 2, "B's hold is untouched");
  assert.equal(running, 0, "holds are not running jobs");
});
