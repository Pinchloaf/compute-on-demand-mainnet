// AUDIT-2: PeerKeyVerifier (ported chengwenxi Ed25519) differential test against node:crypto (OpenSSL) on anvil.
// Real-key behaviour must match OpenSSL exactly (no false accepts). Edge cases are recorded: malleable s (s + L),
// off-curve keys, non-canonical encodings and small-order keys (rejected since redteam-fixes-2, A2-13).
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { ethers } from "ethers";
import { ed25519 } from "@noble/curves/ed25519.js";
import { artifact } from "../../src/chain.js";
import { ANVIL, NEEDS_CHAIN } from "../foundry.js";

const L = 2n ** 252n + 27742317777372353535851937790883648493n;
const P = 2n ** 255n - 19n;
const le = (n) => { const b = Buffer.alloc(32); let x = n; for (let i = 0; i < 32; i++) { b[i] = Number(x & 0xffn); x >>= 8n; } return b; };
const fromLe = (b) => { let x = 0n; for (let i = 31; i >= 0; i--) x = (x << 8n) | BigInt(b[i]); return x; };
const hx = (b) => "0x" + Buffer.from(b).toString("hex");
function keypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
  const pub = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return { privateKey, publicKey, pub };
}
const nodeVerify = (pub, msg, sig) => {
  try { return crypto.verify(null, msg, crypto.createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(pub).toString("base64url") }, format: "jwk" }), sig); } catch { return false; }
};

test("A2 Ed25519 differential: PeerKeyVerifier vs OpenSSL", { skip: NEEDS_CHAIN, timeout: 300e3 }, async () => {
  const port = 19600 + Math.floor(Math.random() * 300);
  const anvil = spawn(ANVIL, ["--port", String(port), "--silent"], { stdio: "ignore" });
  const url = "http://127.0.0.1:" + port;
  const prov = new ethers.JsonRpcProvider(url, 31337, { staticNetwork: true });
  try {
    for (let i = 0; i < 50; i++) {
      if (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok).catch(() => false)) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const signer = await prov.getSigner(0);
    const a = artifact("PeerKeyVerifier");
    const c = await (await new ethers.ContractFactory(a.abi, a.bytecode.object ?? a.bytecode, signer).deploy()).waitForDeployment();
    const v = (k, r, s, m) => c.verify(hx(k), hx(r), hx(s), hx(m));
    let cases = 0, mismatches = [];
    for (let n = 0; n < 24; n++) {
      const kp = keypair();
      const m = crypto.randomBytes(32);
      const sig = crypto.sign(null, m, kp.privateKey);
      const r = sig.subarray(0, 32), s = sig.subarray(32);
      const variants = [["valid", kp.pub, r, s, m]];
      const flip = (b) => { const x = Buffer.from(b); const i = crypto.randomInt(32); x[i] ^= 1 << crypto.randomInt(8); return x; };
      variants.push(["flip-r", kp.pub, flip(r), s, m], ["flip-s", kp.pub, r, flip(s), m], ["flip-m", kp.pub, r, s, flip(m)], ["flip-k", flip(kp.pub), r, s, m]);
      const sl = fromLe(s) + L; // malleable s (only if it still fits 253 bits)
      if (sl < 2n ** 256n) variants.push(["s+L", kp.pub, r, le(sl), m]);
      const other = keypair();
      variants.push(["other-key", other.pub, r, s, m]);
      for (const [name, k, rr, ss, mm] of variants) {
        cases++;
        const want = nodeVerify(k, mm, Buffer.concat([rr, ss]));
        const got = await v(k, rr, ss, mm);
        if (want !== got) mismatches.push(name + " openssl=" + want + " contract=" + got);
        if (name === "valid") assert.equal(got, true, "valid signature accepted");
        if (name === "s+L") assert.equal(got, false, "malleable s rejected");
      }
    }
    assert.deepEqual(mismatches, [], "no disagreement with OpenSSL on " + cases + " real-key cases");

    // off-curve key (y with no x): rejected
    let off = null;
    for (let y = 2n; !off; y++) { try { ed25519.Point.fromBytes(le(y)); } catch { off = le(y); } }
    const m = crypto.randomBytes(32);
    assert.equal(await v(off, crypto.randomBytes(32), le(5n), m), false, "off-curve key rejected");

    // small-order key: the identity point (y = 1). Anyone can "sign" any message: R = [s]B for any s.
    const ident = le(1n);
    const sF = 123456789n;
    const R = ed25519.Point.BASE.multiply(sF).toBytes();
    const forged = await v(ident, R, le(sF), m);
    // non-canonical encoding of the identity (y = p + 1)
    const identNc = le(P + 1n);
    const forgedNc = await v(identNc, R, le(sF), m);
    assert.equal(forged, false, "A2-13 fixed: a small-order (identity) key is rejected");
    assert.equal(forgedNc, false, "A2-13 fixed: the non-canonical identity encoding is rejected");
    // every torsion point (all 8 small-order keys) is rejected
    const T8 = ed25519.Point.fromHex("c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a");
    let acc = ed25519.Point.ZERO;
    for (let i = 0; i < 8; i++, acc = acc.add(T8)) assert.equal(await v(acc.toBytes(), R, le(sF), m), false, "torsion point " + i + " rejected");
  } finally { prov.destroy(); anvil.kill(); }
});
