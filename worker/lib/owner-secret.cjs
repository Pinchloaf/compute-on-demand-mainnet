"use strict";
// H4 (t245u): the ONE owner-passphrase verifier. Every owner check on the PC (wallet: payout address, key export, raising
// caps, stake deposits; worker: enable_hosting, autonomy, consent changes; easy-install setup changes) and on the hub
// (enable_hosting, autonomy, consent, caps, payout wallet, owner change) goes through check() with a lockout record that is
// stored next to the hash it protects:
//   - 5 wrong passphrases inside 15 minutes lock owner actions; each further lock doubles (15 min, 30, 60 ... 24 h); a right
//     passphrase (while not locked) clears the record;
//   - the record carries an HMAC tag keyed by the stored hash, so an edited record (fails removed, lock shortened) is
//     detected and LOCKS (15 min x backoff) instead of resetting; for new-format hashes (scrypt2) a missing record also locks,
//     because new hashes are only ever written together with a record. A same-user process that reads the hash can still
//     recompute the tag: that is the accepted "same-user" risk, this only stops naive deletion / editing;
//   - new hashes use scrypt N=2^15 (r=8, p=1; ~2x the cost of the old N=2^14), "scrypt2$15$<salt>$<hash>"; old
//     "scrypt$<salt>$<hash>" (N=2^14) hashes keep verifying.
const crypto = require("node:crypto");

const WINDOW_MS = 15 * 60e3;
const MAX_FAILS = 5;
const BASE_LOCK_MS = 15 * 60e3;
const MAX_LOCK_MS = 24 * 3600e3;
const NEW_LOG2N = 15;

function scrypt(secret, salt, log2n) {
  const N = 2 ** log2n;
  return crypto.scryptSync(String(secret), salt, 32, { N, r: 8, p: 1, maxmem: 256 * N * 8 + 16 * 1048576 });
}
function hash(secret, salt = crypto.randomBytes(16).toString("hex")) {
  return `scrypt2$${NEW_LOG2N}$${salt}$${scrypt(secret, salt, NEW_LOG2N).toString("hex")}`;
}
function parse(stored) {
  const s = String(stored || "");
  let m = s.match(/^scrypt\$([a-f0-9]+)\$([a-f0-9]{64})$/);
  if (m) return { log2n: 14, salt: m[1], hex: m[2], legacy: true };
  m = s.match(/^scrypt2\$(1[4-9]|20)\$([a-f0-9]+)\$([a-f0-9]{64})$/);
  if (m) return { log2n: Number(m[1]), salt: m[2], hex: m[3], legacy: false };
  return null;
}
const isHash = (stored) => !!parse(stored);
/** Bare comparison. Never call this for an owner action: use check() (lockout). Exported for hash-format tests only. */
function verify(secret, stored) {
  const p = parse(stored);
  if (!p || !secret) return false;
  return crypto.timingSafeEqual(scrypt(secret, p.salt, p.log2n), Buffer.from(p.hex, "hex"));
}
function tagOf(stored, g) {
  const key = crypto.createHash("sha256").update("cod-owner-guard-v1\0" + String(stored)).digest();
  return crypto.createHmac("sha256", key).update(JSON.stringify([g.fails, g.locks, g.lockedUntil])).digest("hex");
}
function seal(stored, g) {
  const out = { fails: (g.fails || []).slice(-20), locks: g.locks || 0, lockedUntil: g.lockedUntil || 0 };
  return { ...out, tag: tagOf(stored, out) };
}
/** A fresh (unlocked) record for a hash; write it next to the hash whenever a hash is written. */
const freshGuard = (stored) => seal(stored, { fails: [], locks: 0, lockedUntil: 0 });
function lockFor(locks) {
  return Math.min(MAX_LOCK_MS, BASE_LOCK_MS * 2 ** Math.max(0, locks - 1));
}
/** The record as stored, validated: { g, tampered }. */
function load(stored, guard, now) {
  const p = parse(stored);
  const valid = guard && typeof guard === "object" && Array.isArray(guard.fails) && guard.fails.every(Number.isFinite) && Number.isFinite(guard.locks) && Number.isFinite(guard.lockedUntil) && typeof guard.tag === "string" && guard.tag.length === 64 && crypto.timingSafeEqual(Buffer.from(guard.tag), Buffer.from(tagOf(stored, guard)));
  if (valid) return { g: { fails: guard.fails, locks: guard.locks, lockedUntil: guard.lockedUntil }, tampered: false };
  if (!guard && p && p.legacy) return { g: { fails: [], locks: 0, lockedUntil: 0 }, tampered: false }; // legacy install: first record
  // edited, damaged, or missing next to a new-format hash: lock (with backoff) rather than reset
  const locks = Math.max(1, (guard && Number.isFinite(guard.locks) ? guard.locks : 0) + 1);
  return { g: { fails: [], locks, lockedUntil: now + lockFor(locks) }, tampered: true };
}
function minutesLeft(g, now) {
  return g.lockedUntil > now ? Math.ceil((g.lockedUntil - now) / 60e3) : 0;
}
/**
 * Check a passphrase against a stored hash with its lockout record.
 * Returns { ok, locked (minutes, 0 if not locked), guard (the record to store; null = unchanged), tampered }.
 * While locked the passphrase is not even compared (a right one is refused too).
 */
function check(secret, stored, guard, now = Date.now()) {
  const { g, tampered } = load(stored, guard, now);
  const left = minutesLeft(g, now);
  if (left) return { ok: false, locked: left, guard: tampered ? seal(stored, g) : null, tampered };
  if (!secret || !parse(stored)) return { ok: false, locked: 0, guard: null, tampered: false }; // nothing supplied: not a guess
  if (verify(secret, stored)) {
    const changed = g.fails.length || g.locks || !guard;
    return { ok: true, locked: 0, guard: changed ? freshGuard(stored) : null, tampered: false };
  }
  const fails = [...g.fails.filter((t) => now - t < WINDOW_MS), now];
  if (fails.length >= MAX_FAILS) {
    const locks = (g.locks || 0) + 1;
    const next = seal(stored, { fails: [], locks, lockedUntil: now + lockFor(locks) });
    return { ok: false, locked: Math.ceil(lockFor(locks) / 60e3), guard: next, tampered: false };
  }
  return { ok: false, locked: 0, guard: seal(stored, { ...g, fails }), tampered: false };
}
/** Minutes left on a lock (0 = not locked), without guessing. */
function lockedMinutes(stored, guard, now = Date.now()) {
  return minutesLeft(load(stored, guard, now).g, now);
}

module.exports = { hash, verify, check, isHash, parse, freshGuard, lockedMinutes, WINDOW_MS, MAX_FAILS };
