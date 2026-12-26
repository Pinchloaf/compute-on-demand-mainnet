"use strict";
// fix-ops-w1 S-01 + CI: the lockfile gate catches a hijacked or brand-new dependency, and CI runs every suite with pinned actions.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const ROOT = path.join(__dirname, "..");
const lock = (pkgs) => ({ lockfileVersion: 3, packages: { "": { name: "x" }, ...Object.fromEntries(pkgs.map(([n, v]) => ["node_modules/" + n, { version: v, resolved: "https://registry.npmjs.org/" + n + "/-/" + n + "-" + v + ".tgz" }])) } });

test("S-01: a lockfile with the hijacked chalk 5.6.1 fails the gate", async () => {
  const L = await import("../scripts/security/lockfile-check.mjs");
  const r = await L.check(lock([["chalk", "5.6.1"], ["ms", "2.1.3"]]), { age: false });
  assert.ok(r.problems.some((p) => /known-compromised chalk@5\.6\.1/.test(p)), JSON.stringify(r));
});
test("S-01: a dependency published 1 day ago fails the 7-day cooldown; one that is 30 days old (or unchanged vs base) passes", async () => {
  const L = await import("../scripts/security/lockfile-check.mjs");
  const now = Date.parse("2026-12-12T12:00:00Z");
  const publishTime = async (n) => (n === "fresh-pkg" ? now - 864e5 : now - 30 * 864e5);
  const r = await L.check(lock([["fresh-pkg", "1.0.1"], ["old-pkg", "3.0.0"]]), { now, publishTime });
  assert.deepEqual(r.problems.map((p) => p.split(" ")[0]), ["fresh-pkg@1.0.1"]);
  const r2 = await L.check(lock([["fresh-pkg", "1.0.1"]]), { now, publishTime, base: lock([["fresh-pkg", "1.0.1"]]) });
  assert.deepEqual(r2.problems, [], "unchanged versus the base lockfile: not age-checked");
});
test("S-01: a package resolved from somewhere other than the npm registry is flagged", async () => {
  const L = await import("../scripts/security/lockfile-check.mjs");
  const l = lock([["left-pad", "1.3.0"]]);
  l.packages["node_modules/left-pad"].resolved = "https://evil.example/left-pad-1.3.0.tgz";
  assert.ok((await L.check(l, { age: false })).problems.some((p) => /unexpected source/.test(p)));
});
test("S-01: the project's own lockfile has no known-compromised versions", async () => {
  const L = await import("../scripts/security/lockfile-check.mjs");
  const r = await L.check(JSON.parse(fs.readFileSync(path.join(ROOT, "node/package-lock.json"), "utf8")), { age: false });
  assert.deepEqual(r.problems, []);
});
test("CI: workflow runs root, node and contract suites, the lockfile gate, npm audit + signatures, osv-scanner and the C-13 storage check; actions pinned by SHA", () => {
  const p = path.join(ROOT, ".github/workflows/ci.yml");
  assert.ok(fs.existsSync(p), "ci.yml exists");
  const y = fs.readFileSync(p, "utf8");
  for (const must of ["npm test", "npm ci --ignore-scripts", "forge test", "lockfile-check.mjs", "npm audit --omit=dev --audit-level=high", "npm audit signatures", "osv-scanner", "check-storage-layout.mjs"]) assert.ok(y.includes(must), must);
  const uses = [...y.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
  assert.ok(uses.length >= 5);
  for (const u of uses) assert.match(u, /@[0-9a-f]{40}$/, "pinned to a commit: " + u);
  assert.match(fs.readFileSync(path.join(ROOT, ".github/dependabot.yml"), "utf8"), /default-days: 7/);
});
