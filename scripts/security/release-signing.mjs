#!/usr/bin/env node
// Release manifest signing (S-02 prep, fix-ops-w1; Ed25519 added for the mainnet launch: Darren chose a free Ed25519
// manifest key that he holds, 2026-12-26). Signs MANIFEST.sha256 so a re-built zip with a regenerated manifest is refused.
//
// Ed25519 (preferred): keygen --ed25519. MANIFEST.sha256.sig holds "ed25519:<base64 signature>"; the public key is
// "ed25519:<base64url raw 32 bytes>". Node verifies it natively; the Windows installer verifies it through
// installer/windows/verify-manifest.mjs, because Windows PowerShell 5.1 / .NET Framework has no Ed25519.
// ECDSA P-256 (earlier prep) still works: bare base64 signature, public key "P256:<x b64>:<y b64>".
// The algorithm comes from the key file when signing and from the pinned public key when verifying.
// ECDSA P-256 / SHA-256, signature in IEEE P1363 form (r||s, base64), because Windows PowerShell 5.1 (.NET Framework 4.8)
// can verify that natively (System.Security.Cryptography.ECDsa); no extra tool on the buyer's/seller's PC. The public key
// is pinned in installer/windows/install.ps1 ($CodReleasePubKey = "P256:<x b64>:<y b64>"). Who holds the private key is
// Darren's decision (fix plan S-02): until a key is pinned the installer behaves as before and says signing is not on yet.
//   node scripts/security/release-signing.mjs keygen --private-out <path OUTSIDE the repo>   (prints the public key line)
//   node scripts/security/release-signing.mjs sign <release dir>   (key path in COD_RELEASE_SIGNING_KEY; writes MANIFEST.sha256.sig)
//   node scripts/security/release-signing.mjs verify <release dir> <ed25519:... | P256:x:y>
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SIG = "MANIFEST.sha256.sig";
export function keygenEd25519() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  return { privatePem: privateKey.export({ format: "pem", type: "pkcs8" }), pub: "ed25519:" + der.subarray(der.length - 32).toString("base64url") };
}
export function ed25519PubObject(pub) {
  const m = String(pub || "").match(/^ed25519:([A-Za-z0-9_-]{43})$/);
  if (!m) throw new Error("public key must look like ed25519:<base64url 32 bytes>");
  const raw = Buffer.from(m[1], "base64url");
  if (raw.length !== 32) throw new Error("bad ed25519 public key");
  return crypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]), format: "der", type: "spki" });
}
export function keygen() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const b64 = (u) => Buffer.from(u, "base64url").toString("base64");
  return { privatePem: privateKey.export({ format: "pem", type: "pkcs8" }), pub: "P256:" + b64(jwk.x) + ":" + b64(jwk.y) };
}
/** Signature text for MANIFEST.sha256.sig: "ed25519:<b64>" for an Ed25519 key, bare base64 (P1363) for P-256. */
export function sign(manifestText, privatePem) {
  if (crypto.createPrivateKey(privatePem).asymmetricKeyType === "ed25519") return "ed25519:" + crypto.sign(null, Buffer.from(manifestText), privatePem).toString("base64");
  return crypto.sign("sha256", Buffer.from(manifestText), { key: privatePem, dsaEncoding: "ieee-p1363" }).toString("base64");
}
export function pubKeyObject(pub) {
  const m = String(pub || "").match(/^P256:([A-Za-z0-9+/=]+):([A-Za-z0-9+/=]+)$/);
  if (!m) throw new Error("public key must look like P256:<x base64>:<y base64>");
  const u = (b) => Buffer.from(b, "base64").toString("base64url");
  return crypto.createPublicKey({ key: { kty: "EC", crv: "P-256", x: u(m[1]), y: u(m[2]) }, format: "jwk" });
}
export function verify(manifestText, sigB64, pub) {
  if (String(pub || "").startsWith("ed25519:")) {
    try {
      const m = String(sigB64 || "").trim().match(/^ed25519:([A-Za-z0-9+/=]+)$/);
      if (!m) return false;
      const sig = Buffer.from(m[1], "base64");
      if (sig.length !== 64) return false;
      return crypto.verify(null, Buffer.from(manifestText), ed25519PubObject(pub), sig);
    } catch { return false; }
  }
  try {
    const sig = Buffer.from(String(sigB64 || "").trim(), "base64");
    if (sig.length !== 64) return false;
    return crypto.verify("sha256", Buffer.from(manifestText), { key: pubKeyObject(pub), dsaEncoding: "ieee-p1363" }, sig);
  } catch { return false; }
}
/** Sign <dir>/MANIFEST.sha256 into <dir>/MANIFEST.sha256.sig. Returns the signature. */
export function signRelease(dir, keyPath) {
  const pem = fs.readFileSync(keyPath, "utf8");
  const sig = sign(fs.readFileSync(path.join(dir, "MANIFEST.sha256"), "utf8"), pem);
  fs.writeFileSync(path.join(dir, SIG), sig + "\n");
  return sig;
}
if (process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
  const [cmd, a1, a2] = process.argv.slice(2);
  if (cmd === "keygen") {
    const i = process.argv.indexOf("--private-out");
    if (i < 0) throw new Error("--private-out <path outside the repo> is required");
    const out = path.resolve(process.argv[i + 1]);
    const repoReal = fs.realpathSync(path.resolve(path.dirname(new URL(import.meta.url).pathname), "../.."));
    const parentReal = fs.realpathSync(path.dirname(out));
    const targetReal = path.join(parentReal, path.basename(out));
    try { if (fs.lstatSync(out).isSymbolicLink()) throw new Error("refusing to write the private key through a symlink"); } catch (e) { if (e && e.code !== "ENOENT") throw e; }
    const rel = path.relative(repoReal, targetReal);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) throw new Error("refusing to write the private key inside the repository");
    const k = process.argv.includes("--ed25519") ? keygenEd25519() : keygen();
    fs.writeFileSync(out, k.privatePem, { mode: 0o600, flag: "wx" });
    console.log("private key written to " + out + " (keep it offline; never commit it)");
    console.log("$CodReleasePubKey = \"" + k.pub + "\"   # paste into installer/windows/install.ps1 and publish it with the release notes");
  } else if (cmd === "sign") {
    if (!process.env.COD_RELEASE_SIGNING_KEY) throw new Error("set COD_RELEASE_SIGNING_KEY to the private key path");
    signRelease(a1, process.env.COD_RELEASE_SIGNING_KEY);
    console.log("signed " + path.join(a1, SIG));
  } else if (cmd === "verify") {
    const ok = verify(fs.readFileSync(path.join(a1, "MANIFEST.sha256"), "utf8"), fs.readFileSync(path.join(a1, SIG), "utf8"), a2);
    console.log(ok ? "signature OK" : "signature INVALID");
    process.exit(ok ? 0 : 1);
  } else console.log("usage: keygen [--ed25519] --private-out <path> | sign <dir> | verify <dir> <P256:x:y>");
}
