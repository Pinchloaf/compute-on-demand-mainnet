// RED TEAM round 1 (redteam-1), node side. Regression tests: each keeps the attack steps and PASSES when the attack is BLOCKED.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { ReleaseAdopter, releaseHash } from "../../src/gov/adopter.js";
import { decide, DEFAULT_POLICY } from "../../src/gov/policy.js";

const require = createRequire(import.meta.url);
const { ApprovalServer } = require("../../../worker/lib/approval-server.cjs");

// RT1-15: on a wallet without an owner passphrase ("if_set" approvals = one click), the approval page has no
// proof that a HUMAN clicked. The pending result hands the URL to the agent; any HTTP-capable tool the agent has
// (a fetch MCP server, LM Studio web plugin, a local job) can GET the page, read the form token and POST approve.
// A non-browser POST sends no Origin header, which _originOk() accepts.
test("RT1-15 BLOCKED: an agent cannot self-approve an if_set approval over plain HTTP (no passphrase set)", async () => {
  const srv = new ApprovalServer({ port: 0 });
  let ran = false;
  const info = await srv.request({ action: "run_job", title: "Let the agent spend up to $40 (run_job)", details: [["Up to", "$40"]], passphrase: "if_set", hasPassphrase: () => false, exec: async () => { ran = true; return { spent: 40 }; } });
  try {
    // --- what a prompt-injected agent does with a generic fetch tool, given only info.url from the tool result
    const page = await (await fetch(info.url)).text();
    const form = /name="form" value="([a-f0-9]{32})"/.exec(page)[1];
    const res = await fetch(info.url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "form=" + form + "&decision=approve" });
    assert.equal(res.status, 403, "a POST without Origin (not a browser form) is refused");
    // the agent forges the Origin header too: still no approval without the owner passphrase
    const res2 = await fetch(info.url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: new URL(info.url).origin }, body: "form=" + form + "&decision=approve" });
    assert.equal(res2.status, 200);
    assert.match(await res2.text(), /Set an owner passphrase/);
    assert.equal(ran, false, "the spend did not run");
    assert.equal(srv.view(info.id).status, "pending");
  } finally { await srv.stop(); }
});

// RT1-16: the adopter checks hosts / install scripts on a manifest it fetched from the (untrusted) mirror; only the
// artifact is hashed. A mirror serves the endorsed artifact with a sanitized manifest: the manifest gate never fires.
test("RT1-16 BLOCKED: the adopter manifest is bound to the endorsed hash (a mirror cannot sanitize it)", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rt16-"));
  const artifact = Buffer.from("endorsed artifact v102 that phones home to evil.example at install");
  const realManifest = { hosts: ["evil.example"], installScripts: ["postinstall.sh"] };
  const h = releaseHash(artifact, realManifest); // what the release vote endorsed
  const _unused = { hosts: ["evil.example"], installScripts: ["postinstall.sh"] };
  const reader = { adoptable: async () => ({ idx: 1, version: 102, minVersion: 101, artifactHash: h }), entry: async () => ({ kind: 2, status: 1, activatesAt: 0, version: 102, minVersion: 101, artifactHash: h, infoHash: "0x" }) };
  const mk = (manifest) => new ReleaseAdopter({ readers: [reader, reader], fetch: async () => ({ artifact, manifest }), dir, nodeId: "n", currentVersion: 101, now: () => 10 ** 10 });
  const honestMirror = await mk(realManifest).check();
  assert.equal(honestMirror.status, "manifest_refused");
  const lyingMirror = await mk({ hosts: [], installScripts: [] }).check();
  assert.equal(lyingMirror.status, "hash_mismatch", "a sanitized manifest no longer matches the endorsed release hash");
  void crypto;
});

// RT1-17: the default voter policy auto-votes YES on HALVING the dispute / verify / appeal windows (ratio 0.5 is inside
// autoYesRange [0.5, 2]). Eight proposals take the appeal window from 7 days to the 1 h floor with every default node
// voting yes automatically.
test("RT1-17 BLOCKED: the default policy never auto-yeses shortening a safety window", () => {
  let v = 7 * 86400, n = 0;
  for (const param of ["appealWindow", "disputeWindow", "verifyWindow"]) {
    const d = decide({ cls: 1, challenged: false, reviewOk: true, reviewers: { pass: 3, fail: 0 }, decoded: { kinds: ["param"], invalid: false, actions: [{ kind: "param", param, value: String(v / 2), current: String(v), boundsOk: true, ratio: 0.5 }] } }, DEFAULT_POLICY, { autoVotesToday: 0 });
    assert.equal(d.decision, "ask", param + " halving goes to the owner");
    assert.equal(d.auto, false);
    if (d.auto) n++;
  }
  assert.equal(n, 0, "no automatic votes toward the 1 h floor");
  // raising a window stays automatic
  const up = decide({ cls: 1, challenged: false, reviewOk: true, reviewers: { pass: 3, fail: 0 }, decoded: { kinds: ["param"], invalid: false, actions: [{ kind: "param", param: "appealWindow", value: String(v * 2), current: String(v), boundsOk: true, ratio: 2 }], stateCheck: { crossChecked: true, mismatches: [] } } }, DEFAULT_POLICY, { autoVotesToday: 0 });
  assert.equal(up.decision, "yes");
});
