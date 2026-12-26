"use strict";
// fix-ops-w1 D-06: approved images run pinned by digest; weekly CI reports tag drift and scans with trivy.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const ROOT = path.join(__dirname, "..");
const H = require("../worker/lib/hosting.cjs");

test("D-06: every approved image has a sha256 digest and docker run uses tag@digest", () => {
  for (const [name, e] of Object.entries(H.APPROVED_IMAGES)) assert.match(String(e.digest), /^sha256:[0-9a-f]{64}$/, name + " pinned");
  const spec = { image: "node:22-bookworm-slim", cpus: 1, ram_gb: 1, gpus: 0, disk_gb: 1, network: "none", hours: 1 };
  const a = H.buildRunArgs("abc123", spec, {});
  assert.ok(a.includes("node:22-bookworm-slim@" + H.APPROVED_IMAGES["node:22-bookworm-slim"].digest), "run args use the digest");
  assert.ok(!a.includes("node:22-bookworm-slim"), "never the bare tag");
});
test("D-06: drift check flags a moved tag and a failed lookup; CI runs it weekly with a trivy scan on a safe, pinned trivy-action", async () => {
  const D = await import("../scripts/security/image-digests.mjs");
  assert.equal(D.hubUrl("node:22-bookworm-slim"), "https://hub.docker.com/v2/repositories/library/node/tags/22-bookworm-slim");
  const imgs = { "a:1": { digest: "sha256:" + "1".repeat(64) }, "b/c:2": { digest: "sha256:" + "2".repeat(64) }, "d:3": { digest: "sha256:" + "3".repeat(64) } };
  const res = await D.check(async (u) => { if (u.includes("/d/")) throw new Error("HTTP 404"); return { digest: u.includes("/a/") ? imgs["a:1"].digest : "sha256:" + "9".repeat(64) }; }, imgs);
  assert.deepEqual(res.map((r) => r.ok), [true, false, false]);
  const y = fs.readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");
  assert.match(y, /node scripts\/security\/image-digests\.mjs/);
  // GHSA-69fq-xp46-6x23: trivy-action tags < 0.35.0 were hijacked on 2026-03-19; only 0.35.0+ commits are safe
  assert.match(y, /aquasecurity\/trivy-action@ed142fd0673e97e23eac54620cfb913e5ce36c25/);
});
