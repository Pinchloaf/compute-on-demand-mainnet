// End-to-end payload encryption between a buyer and the process that runs its job.
//
//   X25519 ECDH  ->  HKDF-SHA256  ->  AES-256-GCM        (Node's built-in crypto only)
//
// Envelope (JSON): { v:1, alg, kid, epk, iv, ct, tag }
//   kid  hex X25519 public key the envelope is encrypted TO (the recipient's key id)
//   epk  hex X25519 public key of the sender's ephemeral key
//   iv   hex 96-bit random nonce, ct base64 ciphertext, tag hex 128-bit GCM tag
// The AEAD additional data binds the ciphertext to its context (tool + specHash for job arguments, job id +
// result hash for results), so an envelope cannot be replayed into another job. Tampering with any field
// (kid, epk, iv, ct, tag, or the context) makes open() throw.
//
//   job arguments  buyer -> provider   encrypted to the provider's single-use JOB KEY (published in its signed
//                                      accept / quote; the private half lives in memory only, is deleted when
//                                      the job starts or the key expires, and is never written to disk)
//   job results    provider -> buyer   encrypted to the buyer's per-job RESULT KEY, so relays, gossip, logs and
//                                      the provider's result store only ever hold ciphertext
//
// The buyer's result key is derived from its wallet (a deterministic EIP-191 signature over a domain-separated
// message, run through HKDF): a buyer that restarts mid-job re-derives it and can still fetch the result,
// and nobody without the wallet can.
import crypto from "node:crypto";

export const SEAL_ALG = "x25519-hkdf-sha256-aes256gcm";
export const SEAL_VERSION = 1;
const PKCS8_X25519_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const HEX32 = /^[0-9a-f]{64}$/;
const b64u = (buf) => Buffer.from(buf).toString("base64url");

export const isPubHex = (s) => typeof s === "string" && HEX32.test(s);

function pubFromPrivateKey(priv) {
  const jwk = crypto.createPublicKey(priv).export({ format: "jwk" });
  return Buffer.from(jwk.x, "base64url").toString("hex");
}
function privateKeyFromSeed(seed) {
  if (!Buffer.isBuffer(seed) || seed.length !== 32) throw new Error("bad seed");
  return crypto.createPrivateKey({ key: Buffer.concat([PKCS8_X25519_PREFIX, seed]), format: "der", type: "pkcs8" });
}
function publicKeyFromHex(hex) {
  if (!isPubHex(hex)) throw Object.assign(new Error("bad X25519 public key"), { code: "bad_key" });
  return crypto.createPublicKey({ key: { kty: "OKP", crv: "X25519", x: b64u(Buffer.from(hex, "hex")) }, format: "jwk" });
}

/** Fresh X25519 key pair: { pub: hex, priv: KeyObject } (the private half never leaves the process). */
export function newKeyPair() {
  const priv = crypto.generateKeyPairSync("x25519").privateKey;
  return { pub: pubFromPrivateKey(priv), priv };
}
/** X25519 key pair from a 32-byte seed (deterministic). */
export function keyPairFromSeed(seed) {
  const priv = privateKeyFromSeed(seed);
  return { pub: pubFromPrivateKey(priv), priv };
}

function deriveAesKey(shared, epk, kid, aad) {
  // HKDF salt = both public keys (binds the key to this exchange); info names the protocol and the context
  const salt = Buffer.concat([Buffer.from(epk, "hex"), Buffer.from(kid, "hex")]);
  return Buffer.from(crypto.hkdfSync("sha256", shared, salt, Buffer.from("cod/seal/v1\n" + aad), 32));
}

/** Encrypt `value` (JSON-serializable) to the X25519 public key `toPubHex`. `aad` is the bound context string. */
export function seal(value, toPubHex, aad = "") {
  const eph = newKeyPair();
  const shared = crypto.diffieHellman({ privateKey: eph.priv, publicKey: publicKeyFromHex(toPubHex) });
  const key = deriveAesKey(shared, eph.pub, toPubHex, aad);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(Buffer.from(JSON.stringify(value), "utf8")), c.final()]);
  return { v: SEAL_VERSION, alg: SEAL_ALG, kid: toPubHex, epk: eph.pub, iv: iv.toString("hex"), ct: ct.toString("base64"), tag: c.getAuthTag().toString("hex") };
}

/** Is this a well-formed envelope (shape only; open() does the cryptographic check)? */
export function isSealed(e) {
  return !!e && typeof e === "object" && e.v === SEAL_VERSION && e.alg === SEAL_ALG && isPubHex(e.kid) && isPubHex(e.epk) && /^[0-9a-f]{24}$/.test(e.iv || "") && /^[0-9a-f]{32}$/.test(e.tag || "") && typeof e.ct === "string";
}

/** Decrypt an envelope with the recipient's private key; throws code "bad_seal" on any tampering or wrong key/context. */
export function open(env, priv, aad = "") {
  try {
    if (!isSealed(env)) throw new Error("malformed envelope");
    const shared = crypto.diffieHellman({ privateKey: priv, publicKey: publicKeyFromHex(env.epk) });
    const key = deriveAesKey(shared, env.epk, env.kid, aad);
    const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(env.iv, "hex"));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(Buffer.from(env.tag, "hex"));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(env.ct, "base64")), d.final()]).toString("utf8"));
  } catch (e) {
    throw Object.assign(new Error("encrypted payload rejected (tampered, wrong key or wrong job)"), { code: "bad_seal" });
  }
}

/** Context strings bound into the AEAD. */
export const argsAad = (tool, specHash) => `args|${tool}|${specHash}`;
export const resultAad = (jobId, resultHash) => `result|${jobId}|${resultHash}`;
export const reserveAad = (tool, specHash) => `reserve|${tool}|${specHash}`;

/**
 * Buyer's per-job result key, derived from the wallet: HKDF(sha256 of an EIP-191 signature over a
 * domain-separated message). ethers signs deterministically (RFC 6979), so the same job always yields
 * the same key, including after a restart. The signature itself is never sent or stored.
 */
export async function deriveResultKey(signer, { chainId, escrow, jobId }) {
  const msg = `cod/result-key/v1\nchain:${chainId}\nescrow:${String(escrow).toLowerCase()}\njob:${jobId}\nThis only derives a decryption key for the result of this job. It authorizes nothing.`;
  const sig = await signer.signMessage(msg);
  const seed = Buffer.from(crypto.hkdfSync("sha256", Buffer.from(sig.replace(/^0x/, ""), "hex"), Buffer.from("cod/result-key/v1"), Buffer.from("seed"), 32));
  return keyPairFromSeed(seed);
}

/**
 * Provider side: single-use job keys, in memory only. issue() returns the public half to publish;
 * get() finds the private half for an incoming envelope; consume() deletes it (the job starts, or the key expires).
 */
export class JobKeys {
  constructor({ ttlMs = 25 * 60e3, max = 4096, perPeer = 64, maxTtlMs = 75 * 60e3 } = {}) {
    this.ttlMs = ttlMs;
    this.maxTtlMs = maxTtlMs; // R7-2: a bid's expiresAt is the bidder's choice; never keep a key longer than this
    this.max = max;
    this.perPeer = perPeer;
    this.m = new Map(); // pub hex -> { priv, until, peerId }
  }
  prune(now = Date.now()) {
    for (const [k, v] of this.m) if (v.until <= now) this.m.delete(k);
  }
  /**
   * Keys are never evicted across peers (R1-2): a peer at its cap loses its OWN oldest key, and a full table refuses new keys
   * (code "busy") instead of deleting the key a funded buyer is about to encrypt to.
   */
  issue({ peerId = null, ttlMs = this.ttlMs, cls = null } = {}) {
    this.prune();
    const mine = [...this.m].filter(([, v]) => v.peerId === peerId);
    // R7-2: keys for unfunded bidders ("bid") and anonymous quotes ("quote") each get a share of the table, so free
    // identities cannot fill it for buyers who already paid us (cls null); a full share answers busy, as before.
    const share = cls === "bid" ? Math.floor(this.max / 2) : cls === "quote" ? Math.floor(this.max / 4) : Infinity;
    if (mine.length >= this.perPeer) this.m.delete(mine[0][0]);
    else if (this.m.size >= this.max) throw Object.assign(new Error("job key table full: try again shortly"), { code: "busy" });
    else if (share !== Infinity && [...this.m.values()].filter((v) => v.cls === cls).length >= share) throw Object.assign(new Error("job key table full: try again shortly"), { code: "busy" });
    const kp = newKeyPair();
    this.m.set(kp.pub, { priv: kp.priv, until: Date.now() + Math.min(ttlMs, this.maxTtlMs), peerId, cls });
    return kp.pub;
  }
  get(pub) {
    const v = this.m.get(pub);
    if (!v || v.until <= Date.now()) return null;
    return v;
  }
  consume(pub) {
    return this.m.delete(pub);
  }
  get size() {
    return this.m.size;
  }
}
