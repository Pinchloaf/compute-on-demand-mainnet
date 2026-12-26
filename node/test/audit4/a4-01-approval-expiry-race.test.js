// AUDIT-4 A4-01: the A3-05 in-flight lock does not cover expiry. get()/view()/wait() close a pending request as
// "expired" (exec nulled) while an approval that started before expiry is still running; the action then completes and
// the status flips to "approved". The agent was told "expired" -> may re-request -> the action runs twice.
// redteam-fixes-4: flipped to assert BLOCKED. A request never expires while an approval is in flight; waiters (wait(),
// approval_status) are released only by the final state, so the agent sees "approved" (or "expired" if the in-flight
// POST ends without approving after expiry) and never a status that later flips.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { ApprovalServer } = require("../../../worker/lib/approval-server.cjs");

async function form(url, port) {
  const html = await (await fetch(url, { headers: { host: "127.0.0.1:" + port } })).text();
  return /name="form" value="([a-f0-9]+)"/.exec(html)[1];
}
const post = (url, port, body) => fetch(url, { method: "POST", headers: { origin: "http://127.0.0.1:" + port, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("A4-01 BLOCKED: an approval in flight at expiry is not expired under it; the agent sees only the final 'approved'", async () => {
  const s = new ApprovalServer({ port: 0 });
  try {
    let runs = 0;
    const exec = async (pass) => { await sleep(600); if (pass !== "right") throw Object.assign(new Error("wrong"), { code: "owner_approval_required" }); runs++; return "sent"; };
    const a = await s.request({ action: "withdraw", title: "Withdraw", passphrase: "required", exec, ttlMs: 1500 });
    const f = await form(a.url, s.port);
    const agent = s.wait(a.id, 10_000);
    await sleep(1100); // the owner submits just before expiry; the passphrase check + send take ~0.6 s (past expiry)
    const p = post(a.url, s.port, { form: f, decision: "approve", passphrase: "right" });
    await sleep(600); // now past expiry, exec still running
    const mid = s.view(a.id);
    assert.equal(mid.status, "pending", "not expired while in flight");
    assert.equal(mid.inProgress, true);
    const seen = await agent;
    assert.equal(seen.status, "approved", "the agent is told the final state");
    await p;
    assert.equal(runs, 1);
    assert.equal(s.view(a.id).status, "approved", "no flip");
  } finally { await s.stop(); }
});

test("A4-01 BLOCKED: an in-flight approval with a wrong passphrase that ends after expiry closes as expired (waiters see 'expired' once)", async () => {
  const s = new ApprovalServer({ port: 0 });
  try {
    let runs = 0;
    const exec = async (pass) => { await sleep(600); if (pass !== "right") throw Object.assign(new Error("wrong"), { code: "owner_approval_required" }); runs++; return "sent"; };
    const a = await s.request({ action: "withdraw", title: "Withdraw", passphrase: "required", exec, ttlMs: 1500 });
    const f = await form(a.url, s.port);
    const states = [];
    const agent = s.wait(a.id, 10_000).then((v) => { states.push(v.status); return v; });
    await sleep(1100);
    const res = await post(a.url, s.port, { form: f, decision: "approve", passphrase: "wrong" });
    assert.equal(res.status, 200);
    const seen = await agent;
    assert.equal(seen.status, "expired");
    assert.deepEqual(states, ["expired"]);
    assert.equal(runs, 0);
    // a late approve after expiry never runs
    const late = await post(a.url, s.port, { form: f, decision: "approve", passphrase: "right" });
    assert.ok(late.status === 404 || late.status === 409);
    assert.equal(runs, 0);
  } finally { await s.stop(); }
});

test("A4-01 BLOCKED: a wrong passphrase before expiry keeps the waiter waiting; a POST after expiry never starts exec", async () => {
  const s = new ApprovalServer({ port: 0 });
  try {
    let runs = 0;
    const exec = async (pass) => { await sleep(100); if (pass !== "right") throw Object.assign(new Error("wrong"), { code: "owner_approval_required" }); runs++; return "sent"; };
    const a = await s.request({ action: "withdraw", title: "Withdraw", passphrase: "required", exec, ttlMs: 1200 });
    const f = await form(a.url, s.port);
    const agent = s.wait(a.id, 10_000);
    await post(a.url, s.port, { form: f, decision: "approve", passphrase: "wrong" });
    assert.equal(s.view(a.id).status, "pending");
    const seen = await agent; // released at expiry, not at the wrong try
    assert.equal(seen.status, "expired");
    assert.equal(runs, 0);
  } finally { await s.stop(); }
});
