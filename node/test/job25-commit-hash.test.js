// Job #25 (Base mainnet): the provider committed the same sha256 resultHash as Job #20, but the buyer
// reported hash_mismatch because deliver() compared the delivered bytes to escrow.jobs() before that
// commitment was visible (Funded / ZeroHash). The job was not disputable (provider stake 0), so the
// false mismatch left the escrow stuck in Committed: not released, not challengeable, not refundable.
import test from "node:test";
import assert from "node:assert/strict";
import { ethers } from "ethers";
import { Buyer } from "../src/buyer.js";
import { specHash } from "../src/chain.js";

const INPUT = "compute on demand edge test esteban gas check";
const RESULT = { type: "json", value: { sha256: "07ba7526c2b4e62086eec15cc1d4ec16ef1338eb9f51d199d297731ca896881a" } };
const RESULT_HASH = ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(RESULT)));
const PROV = "0xdDA5fdf7BC32Cdcc425e802e0D71384a32f9b949";

function mkBuyer({ jobsSeq, disputable = false } = {}) {
  const signer = ethers.Wallet.createRandom();
  const reads = [];
  let i = 0;
  const b = new Buyer({
    p2p: {
      peerId: "12D3KooWBuyer",
      request: async () => ({ result: RESULT, resultHash: RESULT_HASH, commitTx: "0xcommit" }),
    },
    wallet: { recordRefund() {}, authorizeSpend() {} },
    chain: { getBlockNumber: async () => 1, getFeeData: async () => ({}) },
    cfg: { chainId: 8453, escrow: "0xd6b1327f751024B5E3978D4d76773316f0041426", confirmations: 0 },
    log: () => {},
    requireEncryption: false,
  });
  b.signer = signer;
  b.audit.rand = () => 1; // skip sampled deep checks; hash verification is what this file covers
  b.c = {
    escrow: {
      jobs: async () => {
        const view = jobsSeq[Math.min(i, jobsSeq.length - 1)];
        i += 1;
        reads.push(view);
        return view;
      },
      disputable: async () => disputable,
      disputeWindow: async () => 3600n,
      terms: async () => ({ disputeWindow: 3600n }),
      tipRecipient: async () => "0x6709f4F58B8fA178Ded5195B28068EAb806D1dcB",
    },
  };
  b.gas = { release: async () => ({ hash: "0xrel" }) };
  b.jobStateChecked = async () => ({ ok: true });
  return { b, reads, signer };
}

const quote = () => ({
  tool: "run_cpu_task",
  args: { task: "sha256", input: INPUT },
  priceUsd: 0.000419,
  wallet: PROV,
  specHash: specHash({ tool: "run_cpu_task", args: { task: "sha256", input: INPUT } }),
  requireEncryption: false,
});

const funded = () => ({
  status: 1n,
  resultHash: ethers.ZeroHash,
  amount: 419n,
  tipBps: 200n,
  buyer: ethers.ZeroAddress,
  provider: PROV,
  deadline: 0n,
  committedAt: 0n,
});
const committed = (hash = RESULT_HASH) => ({
  status: 2n,
  resultHash: hash,
  amount: 419n,
  tipBps: 200n,
  buyer: ethers.ZeroAddress,
  provider: PROV,
  deadline: 0n,
  committedAt: 1798484749n,
});

test("Job #25: a lagging Funded/ZeroHash read is not treated as hash_mismatch", { timeout: 15000 }, async () => {
  process.env.COD_COMMIT_WAIT_SEC = "2";
  // Live sequence: deliver() first saw Funded/ZeroHash, then challenge() saw Committed + not disputable.
  const { b, reads } = mkBuyer({
    jobsSeq: [funded(), committed(), committed(), committed(), committed(), committed()],
  });
  b.jobs.set("25", { quote: quote() });
  const out = await b.deliver({ peerId: "12D3KooWProv", addrs: [] }, quote(), "25", { release: false });
  assert.equal(RESULT_HASH, "0x6307b4c94325044e92ad37f051d095c653c85f040947926ef8691c742eab3c2c");
  assert.notEqual(out.reason, "result does not match the on-chain commitment", JSON.stringify(out));
  assert.notEqual(out.code, "not_disputable", JSON.stringify(out));
  assert.equal(out.verified, true, JSON.stringify(out));
  assert.equal(out.resultHash, RESULT_HASH);
  assert.deepEqual(out.result, RESULT);
  assert.ok(reads.length >= 2, "buyer re-read the escrow until the commit was visible");
  delete process.env.COD_COMMIT_WAIT_SEC;
});

test("Job #25: a committed hash that really differs still fails validation", { timeout: 15000 }, async () => {
  const wrong = ethers.keccak256(ethers.toUtf8Bytes("not the delivered result"));
  const { b } = mkBuyer({ jobsSeq: [committed(wrong), committed(wrong), committed(wrong)] });
  b.jobs.set("25", { quote: quote() });
  const out = await b.deliver({ peerId: "12D3KooWProv", addrs: [] }, quote(), "25", { release: false });
  assert.equal(out.status, "Committed");
  assert.equal(out.reason, "result does not match the on-chain commitment");
  assert.equal(out.code, "not_disputable");
  assert.equal(out.audit && out.audit.ok, false);
});
