// AUDIT-3 A3-05: a concurrent second POST used to call exec === null and close the request as "failed". Flipped by
// redteam-fixes-3: one POST at a time per request (the second gets 409 "in progress"), the action runs at most once, and
// the agent sees the real outcome.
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

test("A3-05 BLOCKED: a concurrent second POST gets 'in progress'; the action runs once; the agent sees the real result", async () => {
  const s = new ApprovalServer({ port: 0 });
  try {
    let runs = 0;
    const exec = async (pass) => { await sleep(300); if (pass !== "right") throw Object.assign(new Error("wrong"), { code: "owner_approval_required" }); runs++; return "sent"; };
    // (a) honest double click
    const a = await s.request({ action: "withdraw", title: "Withdraw", passphrase: "required", exec });
    const fa = await form(a.url, s.port);
    const agentWait = s.wait(a.id, 5000);
    const p1 = post(a.url, s.port, { form: fa, decision: "approve", passphrase: "right" });
    await sleep(50);
    const second = await post(a.url, s.port, { form: fa, decision: "approve", passphrase: "right" });
    assert.equal(second.status, 409, "second click: in progress");
    assert.equal(s.view(a.id).status, "pending");
    assert.equal(s.view(a.id).inProgress, true);
    const seen = await agentWait;
    await p1;
    assert.equal(seen.status, "approved", "the agent sees the real outcome");
    assert.equal(seen.result, "sent");
    assert.equal(runs, 1, "the action ran once");
    const third = await post(a.url, s.port, { form: fa, decision: "approve", passphrase: "right" });
    assert.equal(third.status, 409);
    assert.equal(runs, 1);

    // (b) a script's overlapping wrong guesses cannot make the request final; the owner can still approve
    const b = await s.request({ action: "set_payout_address", title: "Payout", passphrase: "required", exec });
    const fb = await form(b.url, s.port);
    const q1 = post(b.url, s.port, { form: fb, decision: "approve", passphrase: "x" });
    await sleep(50);
    assert.equal((await post(b.url, s.port, { form: fb, decision: "approve", passphrase: "y" })).status, 409);
    assert.equal((await post(b.url, s.port, { form: fb, decision: "deny" })).status, 409, "no deny while a check runs");
    await q1;
    assert.equal(s.view(b.id).status, "pending", "still pending");
    await post(b.url, s.port, { form: fb, decision: "approve", passphrase: "right" });
    assert.equal(s.view(b.id).status, "approved");
  } finally { await s.stop(); }
});
