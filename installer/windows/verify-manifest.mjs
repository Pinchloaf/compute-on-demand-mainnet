#!/usr/bin/env node
// Ed25519 release-manifest check for the Windows installer (verify-release.ps1 calls it with the Node.js it already
// requires). Windows PowerShell 5.1 / .NET Framework cannot verify Ed25519 by itself. Self-contained (node:crypto only):
// the release zip does not ship scripts/.
//   node verify-manifest.mjs <MANIFEST.sha256> <MANIFEST.sha256.sig> <ed25519:public key>
// Exit 0 only when the signature file holds a valid Ed25519 signature by that key over the manifest bytes.
import fs from "node:fs";
import crypto from "node:crypto";

export function ed25519Verify(manifest, sigText, pub) {
  try {
    const pm = String(pub || "").match(/^ed25519:([A-Za-z0-9_-]{43})$/);
    const sm = String(sigText || "").trim().match(/^ed25519:([A-Za-z0-9+/=]+)$/);
    if (!pm || !sm) return false;
    const raw = Buffer.from(pm[1], "base64url");
    const sig = Buffer.from(sm[1], "base64");
    if (raw.length !== 32 || sig.length !== 64) return false;
    const key = crypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]), format: "der", type: "spki" });
    return crypto.verify(null, manifest, key, sig);
  } catch {
    return false;
  }
}

if (process.argv[1] && /verify-manifest\.mjs$/.test(process.argv[1])) {
  const [manifestPath, sigPath, pub] = process.argv.slice(2);
  let ok = false;
  try {
    if (manifestPath && sigPath && pub && fs.existsSync(sigPath)) ok = ed25519Verify(fs.readFileSync(manifestPath), fs.readFileSync(sigPath, "utf8"), pub);
  } catch {
    ok = false;
  }
  process.exit(ok ? 0 : 1);
}
