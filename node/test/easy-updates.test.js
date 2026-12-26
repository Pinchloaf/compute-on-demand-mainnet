// ReleaseAdopter update prompts in the easy app: a pending endorsed release waits for the owner on the local setup
// page, is never applied by itself, and chat / status output never carries a link or token.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as P from "../src/easy/paths.js";
import * as U from "../src/easy/updates.js";
import * as SU from "../src/easy/setup.js";
import * as SC from "../src/easy/seller-control.js";
import { releaseHash } from "../src/gov/adopter.js";
import { createWizard } from "../src/easy/wizard.js";

const ROOTDIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
function homeFor(tag) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "cod-upd-" + tag + "-"));
  return { L: P.layout({ COD_EASY_HOME: data, COD_EASY_APP_ROOT: ROOTDIR }), data };
}
const artifact = Buffer.from("node release v0.3.0");
const manifest = {};
const H = releaseHash(artifact, manifest);
const reader = (v = 300, hash = H, activatesAt = 0) => ({
  adoptable: async () => ({ idx: 1, version: v, minVersion: 0, artifactHash: hash }),
  entry: async () => ({ status: 1, activatesAt, version: v, minVersion: 0, artifactHash: hash }),
});
const net = (extra = {}) => ({ chainId: 84532, releaseVersion: 200, chain: { governance: { releases: "0x" + "11".repeat(20) } }, ...extra });
const fetchOk = async () => ({ artifact, manifest });
const NOW = () => 10 ** 10;

test("updates: not configured without a ReleaseRegistry; nothing is written", async () => {
  const { L, data } = homeFor("none");
  const st = await U.checkUpdates(L, { chainId: 84532, chain: {} });
  assert.equal(st.state, "not_configured");
  assert.equal(fs.existsSync(path.join(data, "updates")), false);
  assert.equal(U.updateStatus(L, { chain: {} }).state, "not_configured");
});

test("updates: a newer endorsed release is staged and waits for the owner; repeated checks never apply it", async () => {
  const { L, data } = homeFor("pending");
  const deps = { readers: [reader(), reader()], fetch: fetchOk, now: NOW };
  const st = await U.checkUpdates(L, net(), deps);
  assert.equal(st.state, "awaiting_owner");
  assert.equal(st.staged, true);
  for (let i = 0; i < 3; i++) assert.equal((await U.checkUpdates(L, net(), deps)).state, "awaiting_owner");
  assert.equal(fs.existsSync(path.join(data, "updates", "current.json")), false, "nothing adopted without approval");
  const pub = U.updateStatus(L);
  assert.equal(pub.pending, true);
  assert.equal(pub.pendingVersion, 300);
  assert.equal(pub.releaseHash, H);
  assert.equal(pub.currentVersion, 200);
  const text = JSON.stringify(pub) + JSON.stringify(SC.status(L).updates);
  assert.ok(!/https?:\/\/|127\.0\.0\.1|token|\/a\//i.test(text), "no link or token in the read-only status: " + text);
  assert.match(pub.note, /Compute on Demand Setup/);
});

test("updates: owner approval on the local page applies it on the next check; decline never applies", async () => {
  const { L, data } = homeFor("approve");
  const deps = { readers: [reader(), reader()], fetch: fetchOk, now: NOW };
  await U.checkUpdates(L, net(), deps);
  assert.throws(() => U.recordDecision(L, { version: 301, decision: "approve" }), /no longer the pending/);
  assert.throws(() => U.recordDecision(L, { version: 300, decision: "yes" }), /approve or decline/);
  const d = SU.decideUpdate(L, { version: 300, decision: "decline" });
  assert.equal(d.decision, "decline");
  assert.equal((await U.checkUpdates(L, net(), deps)).state, "declined_by_owner");
  assert.equal(fs.existsSync(path.join(data, "updates", "current.json")), false);
  SU.decideUpdate(L, { version: 300, decision: "approve" });
  assert.equal(U.updateStatus(L).ownerDecision, "approve");
  const st = await U.checkUpdates(L, net(), deps);
  assert.equal(st.state, "adopted");
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, "updates", "current.json"), "utf8")).version, 300);
  assert.equal(fs.existsSync(path.join(data, "updates", "decision.json")), false, "approval is used once");
  assert.equal(U.updateStatus(L).pending, undefined);
});

test("updates: an approval is bound to the staged hash; a different endorsed release is not applied by an old approval", async () => {
  const { L, data } = homeFor("bound");
  const deps = { readers: [reader(), reader()], fetch: fetchOk, now: NOW };
  await U.checkUpdates(L, net(), deps);
  SU.decideUpdate(L, { version: 300, decision: "approve" });
  const f = path.join(data, "updates", "decision.json");
  const d = JSON.parse(fs.readFileSync(f, "utf8"));
  fs.writeFileSync(f, JSON.stringify({ ...d, artifactHash: "0x" + "22".repeat(32) }));
  assert.equal((await U.checkUpdates(L, net(), deps)).state, "awaiting_owner");
  assert.equal(fs.existsSync(path.join(data, "updates", "current.json")), false);
});

test("updates: RPC disagreement, tampered download and missing mirrors never become approvable", async () => {
  const a = homeFor("mismatch");
  assert.equal((await U.checkUpdates(a.L, net(), { readers: [reader(300), reader(301)], fetch: fetchOk, now: NOW })).state, "rpc_mismatch");
  const b = homeFor("tamper");
  assert.equal((await U.checkUpdates(b.L, net(), { readers: [reader(), reader()], fetch: async () => ({ artifact: Buffer.from("evil"), manifest }), now: NOW })).state, "hash_mismatch");
  const c = homeFor("nomirror");
  const st = await U.checkUpdates(c.L, net(), { readers: [reader(), reader()], now: NOW });
  assert.equal(st.state, "available_not_downloaded");
  assert.equal(st.version, 300);
  assert.throws(() => U.recordDecision(c.L, { version: 300, decision: "approve" }), /not downloaded and verified/);
  for (const h of [a, b, c]) assert.equal(fs.existsSync(path.join(h.data, "updates", "current.json")), false);
});

test("updates: the setup page route needs the page token; chat tools have no way to approve", async () => {
  const { L } = homeFor("route");
  await U.checkUpdates(L, net(), { readers: [reader(), reader()], fetch: fetchOk, now: NOW });
  const w = createWizard({ deps: { layout: L } });
  const url = await w.listen();
  try {
    const base = "http://127.0.0.1:" + w.port;
    const origin = base;
    let r = await fetch(base + "/api/updates/decide", { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ version: 300, decision: "approve" }) });
    assert.equal(r.status, 403, "no page token");
    r = await fetch(base + "/api/updates/decide", { method: "POST", headers: { "content-type": "application/json", origin, "x-cod-token": w.token }, body: JSON.stringify({ version: 300, decision: "approve" }) });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).decision, "approve");
    assert.ok(url.includes("t="));
  } finally {
    await w.close();
  }
  const mcp = fs.readFileSync(path.join(ROOTDIR, "node", "src", "easy", "mcp-combined.js"), "utf8");
  assert.ok(!/updates\/decide|recordDecision|decideUpdate/.test(mcp), "no MCP tool decides updates");
});
