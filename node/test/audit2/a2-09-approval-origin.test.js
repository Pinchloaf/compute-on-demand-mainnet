// AUDIT-2 A2-09: the approval page's Origin check is a browser-only signal; any local HTTP client forges it. Flipped by
// redteam-fixes-2: a scripted Deny is not final (the owner can still approve with the passphrase until expiry) and never
// reaches the passphrase verifier, and wrong passphrases through approval pages are throttled below owner-secret's lockout.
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

test("A2-09 BLOCKED: a scripted deny is not final and the page throttles wrong passphrases below the owner lockout", async () => {
  const s = new ApprovalServer({ port: 0 });
  let tries = 0;
  try {
    const exec = async (pass) => { tries++; if (pass !== "right") throw Object.assign(new Error("wrong"), { code: "owner_approval_required" }); return "done"; };
    const a = await s.request({ action: "withdraw", title: "Withdraw", passphrase: "required", exec });
    const b = await s.request({ action: "set_payout_address", title: "Payout", passphrase: "required", exec });
    // (a) a forged deny: reported, but the owner can still approve with the passphrase; the verifier was never called
    let res = await post(a.url, s.port, { form: await form(a.url, s.port), decision: "deny" });
    assert.equal(res.status, 200);
    assert.equal(s.view(a.id).status, "denied");
    assert.equal(tries, 0, "a deny never reaches the passphrase verifier");
    res = await post(a.url, s.port, { form: await form(a.url, s.port), decision: "approve", passphrase: "right" });
    assert.equal(s.view(a.id).status, "approved", "the owner overrides the scripted deny");
    // (b) wrong guesses: only 3 reach the verifier (owner-secret locks at 5), then the page refuses on its own
    tries = 0;
    for (let i = 0; i < 6; i++) await post(b.url, s.port, { form: await form(b.url, s.port), decision: "approve", passphrase: "guess" + i });
    assert.equal(tries, 3, "the page throttle stops below the owner-wide lockout");
    assert.equal(s.view(b.id).status, "pending");
  } finally { await s.stop(); }
});
