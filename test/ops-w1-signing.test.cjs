"use strict";
// fix-ops-w1 S-02 prep: a rebuilt zip with a regenerated MANIFEST.sha256 must be refused once a release key is pinned.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ROOT = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cod-sig-"));

test("S-02: a tampered release (file replaced + manifest regenerated) fails the signature; a wrong key fails; the real one passes", async () => {
  const S = await import("../scripts/security/release-signing.mjs");
  const BR = await import("../scripts/build-release.mjs");
  const d = tmp();
  fs.mkdirSync(path.join(d, "node/src"), { recursive: true });
  fs.writeFileSync(path.join(d, "node/src/a.js"), "console.log('honest')\n");
  fs.writeFileSync(path.join(d, "MANIFEST.sha256"), BR.buildManifest(d));
  const k = S.keygen();
  const keyFile = path.join(d, "..", path.basename(d) + ".pem");
  fs.writeFileSync(keyFile, k.privatePem, { mode: 0o600 });
  S.signRelease(d, keyFile);
  const sig = fs.readFileSync(path.join(d, S.SIG), "utf8");
  assert.equal(S.verify(fs.readFileSync(path.join(d, "MANIFEST.sha256"), "utf8"), sig, k.pub), true);
  // attacker: replace a file and regenerate the manifest (exactly what the unsigned manifest could not catch)
  fs.writeFileSync(path.join(d, "node/src/a.js"), "steal()\n");
  const forged = BR.buildManifest(d);
  assert.equal(BR.checkManifest(d, forged).length, 0, "without a signature the regenerated manifest looks fine");
  assert.equal(S.verify(forged, sig, k.pub), false, "the old signature does not cover the regenerated manifest");
  const other = S.keygen();
  assert.equal(S.verify(forged, S.sign(forged, other.privatePem), k.pub), false, "a signature by another key is refused");
  fs.rmSync(keyFile);
});
test("S-02: build-release signs the manifest when COD_RELEASE_SIGNING_KEY is set; the installer requires a valid signature once a key is pinned", () => {
  const br = fs.readFileSync(path.join(ROOT, "scripts/build-release.mjs"), "utf8");
  assert.match(br, /COD_RELEASE_SIGNING_KEY/);
  assert.match(br, /signRelease/);
  const ps = fs.readFileSync(path.join(ROOT, "installer/windows/install.ps1"), "utf8");
  assert.match(ps, /\$CodReleasePubKey\s*=/);
  assert.match(ps, /Test-CodManifestSignature/);
  assert.match(ps, /MANIFEST\.sha256\.sig/);
  const vr = fs.readFileSync(path.join(ROOT, "installer/windows/verify-release.ps1"), "utf8");
  assert.match(vr, /function Test-CodManifestSignature/);
  assert.match(vr, /nistP256/);
  assert.match(vr, /VerifyData\(/);
  assert.match(vr, /SHA256/);
});
