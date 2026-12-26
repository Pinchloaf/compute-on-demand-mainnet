// redteam-fixes-8: I8-1 (commit salt saved before broadcast), I8-2 (soft-denied approval past expiry after a slow body).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { GovClient } from "../src/gov/client.js";
const require = createRequire(import.meta.url);
const { ApprovalServer } = require("../../worker/lib/approval-server.cjs");

const cfg = { usdc: "0x" + "44".repeat(20), governance: { governor: "0x" + "11".repeat(20), params: "0x" + "22".repeat(20), releases: "0x" + "33".repeat(20), book: "0x" + "55".repeat(20) } };
const review = { bits: 0xff, family: 0, buildHash: "0x" + "00".repeat(32), evidenceHash: "0x" + "00".repeat(32) };

test("I8-1 FIXED: the commit salt is on disk before the commit tx is broadcast; a failed send restores the previous record", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "i8-1-"));
  try {
    const id = "0x" + "77".repeat(32);
    const gc = new GovClient(cfg, { getAddress: async () => "0x" + "01".repeat(20) }, { home });
    let savedAtSend = null;
    gc.book = { commit: async () => { savedAtSend = JSON.parse(fs.readFileSync(path.join(home, "gov-commits.json"), "utf8"))[id]; return { hash: "0xc", wait: async () => {} }; } };
    await gc.commitReview(id, review);
    assert.ok(savedAtSend && savedAtSend.salt, "salt persisted before the send");
    const after = JSON.parse(fs.readFileSync(path.join(home, "gov-commits.json"), "utf8"))[id];
    assert.equal(after.salt, savedAtSend.salt);
    assert.equal(after.pending, undefined, "pending flag cleared after confirmation");
    // a crash right after broadcast: a fresh client on the same home can still reveal with the same salt
    const gc2 = new GovClient(cfg, { getAddress: async () => "0x" + "01".repeat(20) }, { home });
    assert.equal(gc2.storedReview(id).bits, 0xff);
    // a send that fails leaves no stale record
    const id2 = "0x" + "78".repeat(32);
    gc.book = { commit: async () => { throw new Error("rpc down"); } };
    await assert.rejects(gc.commitReview(id2, review), /rpc down/);
    assert.equal(gc.storedReview(id2), null);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("I8-2 FIXED: a soft-denied request whose body arrives after expiry cannot be reopened and approved", async () => {
  const s = new ApprovalServer({ port: 0 });
  try {
    let runs = 0;
    const exec = async () => { runs++; return "sent"; };
    const a = await s.request({ action: "withdraw", title: "Withdraw", passphrase: "required", exec, ttlMs: 800 });
    const html = await (await fetch(a.url, { headers: { host: "127.0.0.1:" + s.port } })).text();
    const form = /name="form" value="([a-f0-9]+)"/.exec(html)[1];
    const hdr = { origin: "http://127.0.0.1:" + s.port, "content-type": "application/x-www-form-urlencoded" };
    const d = await fetch(a.url, { method: "POST", headers: hdr, body: new URLSearchParams({ form, decision: "deny" }).toString() });
    assert.equal(d.status, 200);
    // slow POST: headers arrive before expiry, the body after it
    const body = new URLSearchParams({ form, decision: "approve", passphrase: "right" }).toString();
    const status = await new Promise((resolve, reject) => {
      const u = new URL(a.url);
      const req = http.request({ host: "127.0.0.1", port: s.port, path: u.pathname, method: "POST", headers: { ...hdr, host: "127.0.0.1:" + s.port, "content-length": Buffer.byteLength(body) } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
      req.on("error", reject);
      req.write(body.slice(0, 5));
      setTimeout(() => req.end(body.slice(5)), 1200);
    });
    assert.equal(status, 409, "refused after expiry");
    assert.equal(runs, 0, "nothing ran");
  } finally { await s.stop(); }
});
