"use strict";
// External-audit reproduction #12 (audit-repro scratch branch): legacy hub owner-passphrase checks have no lockout.
// The test asserts the SAFE behaviour, so it FAILS on 5e6d1ed.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const B = require("../hub/lib/billing.cjs");
const { Hub, CONSENT_VERSION } = require("../hub/lib/market.cjs");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-hub-ar-"));
const env = { COD_X402_FACILITATOR_URL: "mock", COD_EARNINGS_HOLD_HOURS: "0", COD_SPOT_CHECK_RATE: "0" };

function mkHub() {
  const hub = new Hub({ dir: tmp(), env });
  const acct = hub.createAccount({ ip: "1" });
  const key = hub.ledger.findKey(acct.apiKey);
  hub.claimOwner(key, { setup_code: acct.ownerSetupCode, owner_secret_hash: B.hashOwnerSecret("owner-pass-123") }); // sec-2 #2
  hub.registerProvider(key, { name: "pc", wallet: "0x1111111111111111111111111111111111111111", capabilities: { gpus: [], backends: { cpu: { ok: true } } }, policy: { allowedJobTypes: ["run_cpu_task"], maxConcurrentJobs: 1 },
    consent: { version: CONSENT_VERSION, ownerConsent: true, consentedBy: "O", consentedAt: new Date().toISOString(), ownerSecretHash: B.hashOwnerSecret("owner-pass-123"), limits: { allowedJobTypes: ["run_cpu_task"], maxConcurrentJobs: 1 }, spendCaps: { allowAgentSpend: true, dailySpendCapUsd: 1, maxJobUsd: 0.05 } } });
  return { hub, key };
}

test("audit#12: wrong owner passphrases on account/caps must be throttled / locked out (and a correct one refused during lockout)", () => {
  const { hub, key } = mkHub();
  let t0 = process.hrtime.bigint();
  let wrong = 0;
  for (let i = 0; i < 12; i++) { try { hub.setCaps(key, { daily_spend_cap_usd: 50, owner_passphrase: "guess-" + i }); } catch (e) { if (e.status === 403) wrong++; } }
  const msPerGuess = Number(process.hrtime.bigint() - t0) / 1e6 / 12;
  console.log(`# ${wrong}/12 wrong guesses answered 403 with no 429/lockout; ${msPerGuess.toFixed(1)} ms of synchronous scrypt per guess (event loop blocked)`);
  let r;
  try { r = hub.setCaps(key, { daily_spend_cap_usd: 50, owner_passphrase: "owner-pass-123" }); } catch (e) { r = { err: e.status || e.message }; }
  assert.ok(r && r.err, "LOCKOUT MISSING: after 12 wrong guesses the correct passphrase is still accepted (caps raised)");
  hub.close();
});

test("audit#12b: the same unthrottled verification is reachable via enable_hosting / autonomy / consent (hosting.ownerOk, updateConsent)", () => {
  const { hub, key } = mkHub();
  const prov = hub.db.prepare("SELECT id FROM providers WHERE account_key_id=?").get(key.id);
  const id = prov && prov.id;
  let n = 0;
  if (id) for (let i = 0; i < 12; i++) { try { hub.hosting.setHosting(key, id, { owner_passphrase: "g" + i, hosting: { enabled: true } }); } catch (e) { if (e.status === 403) n++; } }
  let ok = false;
  try { hub.hosting.setHosting(key, id, { owner_passphrase: "owner-pass-123", hosting: { enabled: true } }); ok = true; } catch {}
  assert.ok(!ok, `LOCKOUT MISSING (hosting path): ${n} wrong guesses, then the correct passphrase worked`);
  hub.close();
});
