// Launch L-5: a run_job whose provider never delivered left the USDC in escrow until the agent called job_refund, and after
// an MCP restart nothing remembered the job. The runtime now refunds saved jobs that are still Funded past their deadline.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Runtime } from "../src/context.js";
import { ResultStore } from "../src/job-results.js";

test("refund sweep: overdue Funded jobs of this wallet are refunded once; others are left alone or marked final", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cod-refund-"));
  try {
    const me = "0x00000000000000000000000000000000000000B1";
    const store = new ResultStore(dir);
    store.put({ runId: "r1", jobId: "1", status: "running", phase: "Funded", deadline: 1000 }); // crashed mid-job, overdue
    store.put({ runId: "r2", jobId: "2", status: "Funded", deadline: 1000 }); // provider did not deliver, overdue
    store.put({ runId: "r3", jobId: "3", status: "running", phase: "Funded", deadline: 5000 }); // not due yet
    store.put({ runId: "r4", jobId: "4", status: "running", deadline: 1000 }); // actually paid on-chain
    store.put({ runId: "r5", jobId: "5", status: "Funded", deadline: 1000 }); // someone else's job id (reorg / stale record)
    store.put({ runId: "r6", jobId: "6", status: "Paid", deadline: 1000 }); // final
    const chainJobs = { 1: [me, 1, 1000], 2: [me, 1, 1000], 3: [me, 1, 5000], 4: [me, 4, 1000], 5: ["0x00000000000000000000000000000000000000C2", 1, 1000], 6: [me, 4, 1000] };
    const refunded = [];
    const rt = Object.create(Runtime.prototype);
    Object.assign(rt, {
      env: { COD_NODE_HOME: dir },
      log: () => {},
      wallet: { address: async () => me },
      _results: new ResultStore(path.join(dir)),
      _buyer: {
        chain: { send: async () => ({ timestamp: "0x" + (2000).toString(16) }) },
        c: { escrow: { jobs: async (id) => { const [buyer, status, deadline] = chainJobs[id]; return { buyer, status: BigInt(status), deadline: BigInt(deadline) }; } } },
        refund: async (id) => { refunded.push(String(id)); chainJobs[id][1] = 5; return { jobId: String(id), refundedUsd: 0.5, tx: "0xabc" }; },
      },
    });
    rt._results.dir = path.join(dir, "results");
    const done = await rt.refundSweep();
    assert.deepStrictEqual(done.sort(), ["1", "2"]);
    assert.deepStrictEqual(refunded.sort(), ["1", "2"]);
    const fresh = new ResultStore(dir);
    assert.equal(fresh.get("r1").status, "Refunded");
    assert.equal(fresh.get("r4").status, "Paid", "a job paid on-chain is marked final");
    assert.equal(fresh.get("r3").status, "running");
    assert.equal(fresh.get("r5").status, "Funded", "never touches another wallet's job");
    assert.deepStrictEqual(await rt.refundSweep(), [], "nothing twice");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
