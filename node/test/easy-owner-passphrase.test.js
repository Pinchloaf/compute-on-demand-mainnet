// Easy install: the owner passphrase hash lives only under COD_EASY_HOME (seller wallet policy / seller consent).
// verifyPass must check that hash, and must refuse when no passphrase hash can be checked at all.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { AgentGate } from "../src/agent-gate.js";

const require = createRequire(import.meta.url);
const C = require("../../worker/lib/config.cjs");
const PASS = "correct-owner-pass-1";
const OS = require("../../worker/lib/owner-secret.cjs");

function easyOnly(where) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cod-easy-pass-"));
  const home = path.join(root, "buyer");
  const easy = path.join(root, "easy");
  fs.mkdirSync(home, { recursive: true });
  const f = where === "wallet" ? path.join(easy, "seller", "wallet", "wallet-policy.json") : path.join(easy, "seller", "worker", "consent.json");
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, (() => { const h = C.hashOwnerSecret(PASS); return JSON.stringify({ ownerSecretHash: h, ownerGuard: OS.freshGuard(h) }); })());
  const env = { ...process.env, COD_HOME: home, COD_WORKER_HOME: home, COD_EASY_HOME: easy, COD_APPROVAL_NO_OPEN: "1" };
  return { gate: new AgentGate({ env, wallet: null }), home, easy };
}

for (const where of ["wallet", "consent"]) {
  test(`easy-home-only passphrase (${where}): wrong passphrase is rejected, correct one is accepted`, () => {
    const { gate } = easyOnly(where);
    assert.equal(gate.hasPass(), true);
    assert.equal(gate.consentHash(), null);
    assert.throws(() => gate.verifyPass("wrong-passphrase", "Test"), (e) => e.code === "owner_approval_required");
    assert.throws(() => gate.verifyPass(undefined, "Test"), (e) => e.code === "owner_approval_required");
    assert.doesNotThrow(() => gate.verifyPass(PASS, "Test"));
  });
}

test("verifyPass refuses when no owner passphrase hash exists to check", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cod-nopass-"));
  const gate = new AgentGate({ env: { ...process.env, COD_HOME: home, COD_WORKER_HOME: home }, wallet: null });
  assert.equal(gate.hasPass(), false);
  assert.throws(() => gate.verifyPass("anything-at-all", "Test"), (e) => e.code === "owner_approval_required");
});
