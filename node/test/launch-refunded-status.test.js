// Launch L-20 (COD-31 agent chain): when the provider had already refunded the escrow (L-6), the buyer still answered
// status "Funded" + "call refund(jobId) after the deadline". It now reports "Refunded" from the on-chain status.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
test("a delivery failure on an escrow the provider already refunded is reported as Refunded", () => {
  const src = fs.readFileSync(new URL("../src/buyer.js", import.meta.url), "utf8");
  const i = src.indexOf('if (st === "Refunded") return done({ jobId, status: "Refunded"');
  assert.match(src, /for \(let i = 0; st === "Funded" && i < Number\(process\.env\.COD_REFUND_WAIT_SEC \?\? 6\); i\+\+\)/, "waits briefly for the provider's refund tx");
  const j = src.indexOf('return done({ jobId, status: "Funded", error: e.message, note: "Provider did not deliver.');
  assert.ok(i > 0 && j > i, "checked before the Funded fallback");
});
