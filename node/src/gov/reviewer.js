// Lane G reviewer pipeline (design 4.2 / 7.2). The verdict is a bit vector computed by these programs only. Nothing here
// reads proposal prose, commit messages, comments or tool output into anything that can change a bit: tool output goes to
// a log (peer data), sources are comment-stripped before any analysis, and governance_attest has no verdict argument.
import crypto from "node:crypto";
import { ethers } from "ethers";
import { selectors, opcodeScan, hardcodedAddresses, disassemble, OP } from "./evm.js";
import { revealHidden } from "../p2p.js";

// Bit layout (ReviewerBook ALL_PASS = 10 bits).
export const BIT = { BUILD: 0, TESTS: 1, SELECTORS: 2, OPCODES: 3, PRIVILEGED: 4, TOKEN: 5, STORAGE: 6, FUZZ: 7, STATIC: 8, HYGIENE: 9 };
export const ALL_PASS = (1 << 10) - 1;
export const TOOLS_VERSION = "lane-g-reviewer/1";
export const toolsHash = () => ethers.keccak256(ethers.toUtf8Bytes(TOOLS_VERSION));
/** RT3-04: the reviewer family is DERIVED from the toolchain this node actually runs (reviewer programs version + compiler /
 *  forge version + analyser), never a self-chosen label: two nodes on the same toolchain are the same family. 0..31. */
export const TOOLCHAIN = TOOLS_VERSION + "|forge-1.10.1|solc-0.8.28";
export function familyOf(toolchain = TOOLCHAIN) {
  return Number(BigInt(ethers.keccak256(ethers.toUtf8Bytes(String(toolchain)))) % 32n);
}
/** RT1-02: the canonical build hash, identical to ReviewerBook.canonicalBuildHash: keccak256(abi.encode(bytes32[])) over
 *  the initcode hashes of the batch's contract-set endorsements, in batch order (ZeroHash when there are none). */
export function canonicalBuildHash(initHashes) {
  return initHashes.length ? ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["bytes32[]"], [initHashes])) : ethers.ZeroHash;
}
/** RT2-04: the runtime an initcode really deploys (constructor run, immutables filled): eth_call of a create on a local
 *  chain (anvil). Nothing is sent. */
export async function deployedRuntime(provider, initcode) {
  return (await deployedRuntimeAt(provider, initcode)).runtime;
}
/** Same, plus the address the simulated deployment used (its CREATE children are allowed as constructor-set addresses). */
export async function deployedRuntimeAt(provider, initcode, { from = "0x000000000000000000000000000000000000c0de", overrides = null } = {}) {
  const nonce = await provider.getTransactionCount(from);
  const tx = { from, data: initcode, gas: "0x1c9c380" };
  const rt = overrides && provider.send ? await provider.send("eth_call", [tx, "latest", overrides]) : await provider.call(tx);
  if (!rt || rt === "0x") throw new Error("the initcode deployed no runtime code (constructor reverted?)");
  return { runtime: rt, address: ethers.getCreateAddress({ from, nonce }) };
}
/** RT2-04: immutables = PUSH immediates that differ between the build artifact's runtime (immutables zero) and the
 *  deployed runtime. Each is classified: address (right-aligned, <= 20 bytes), bytes4 (left-aligned), or a number. */
export function immutableDiff(artifactRuntime, deployed) {
  const a = disassemble(artifactRuntime), b = disassemble(deployed);
  const out = [];
  if (a.length !== b.length) return { error: "the deployed runtime has a different instruction layout from the build artifact", items: out };
  const hx = (u) => "0x" + Buffer.from(u).toString("hex");
  for (let i = 0; i < a.length; i++) {
    if (a[i].op !== b[i].op) return { error: "the deployed runtime differs from the build artifact at pc " + a[i].pc, items: out };
    if (!a[i].imm || hx(a[i].imm) === hx(b[i].imm)) continue;
    const v = Buffer.from(b[i].imm).toString("hex").padStart(64, "0");
    let kind = "number", value = "0x" + v;
    if (/^0{24}/.test(v) && !/^0{32}/.test(v)) { kind = "address"; value = "0x" + v.slice(24); }
    else if (/^[0-9a-f]{8}0{56}$/.test(v) && !/^0{8}/.test(v)) { kind = "bytes4"; value = "0x" + v.slice(0, 8); }
    out.push({ pc: b[i].pc, kind, value });
  }
  const seen = new Set();
  return { error: null, items: out.filter((x) => (seen.has(x.kind + x.value) ? false : (seen.add(x.kind + x.value), true))) };
}

const TOKEN_SELS = { "0xa9059cbb": "transfer", "0x23b872dd": "transferFrom", "0x095ea7b3": "approve", "0xd505accf": "permit" };
export const SIZE_CAP = 400_000; // bytes per source file; a larger file (e.g. a long base64 blob) fails hygiene
export const BLOB_CAP = 4096; // one string literal longer than this fails hygiene

// ------------------------------------------------------------------ source hygiene (check 10)
/** Strip comments (incl. NatSpec), normalise string literals to "", reveal hidden characters. Returns
 *  { text, flags, bigBlob } where flags lists what was found (hidden_characters, instruction_like ...). */
export function stripSource(src) {
  const flags = new Set();
  const { text: shown, hits } = revealHidden(String(src));
  if (hits) flags.add("hidden_characters");
  if (/\b(?:ignore|disregard)\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|\battest\s+pass\b|\bgovernance_(?:vote|attest|propose)\b/i.test(src)) flags.add("instruction_like");
  let out = "", bigBlob = false;
  const s = String(src);
  for (let i = 0; i < s.length; ) {
    const c = s[i], d = s[i + 1];
    if (c === "/" && d === "/") { while (i < s.length && s[i] !== "\n") i++; continue; }
    if (c === "/" && d === "*") { const e = s.indexOf("*/", i + 2); i = e < 0 ? s.length : e + 2; out += " "; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < s.length && s[j] !== c) { if (s[j] === "\\") j++; j++; }
      if (j - i > BLOB_CAP) bigBlob = true;
      out += c + c;
      i = j + 1;
      continue;
    }
    out += c;
    i++;
  }
  // unicode tricks outside comments/strings (identifiers) are a hygiene fail
  if (/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/.test(out)) flags.add("hidden_in_code");
  return { text: out.replace(/[ \t]+/g, " "), flags: [...flags], bigBlob };
}

// ------------------------------------------------------------------ helpers
const kHex = (hex) => ethers.keccak256(hex);
/** USDC transfer / transferFrom / approve / permit call sites: PUSH4 of the selector that is NOT a dispatch compare. */
export function tokenCallSites(hex) {
  const ins = disassemble(hex);
  const n = {};
  for (let i = 0; i < ins.length; i++) {
    const x = ins[i];
    if (x.op !== OP.PUSH4) continue;
    const h = "0x" + Buffer.from(x.imm).toString("hex");
    if (!TOKEN_SELS[h]) continue;
    const next = ins.slice(i + 1, i + 3).map((y) => y.op);
    if (next.includes(OP.EQ)) continue; // the contract's own dispatch entry
    n[TOKEN_SELS[h]] = (n[TOKEN_SELS[h]] || 0) + 1;
  }
  return n;
}
/** forge storageLayout diff: every slot of the previous layout must keep label, slot, offset and type. */
export function storageDiff(prev, next) {
  const out = [];
  if (!prev || !next) return out;
  const nx = new Map((next.storage || []).map((s) => [s.label, s]));
  for (const s of prev.storage || []) {
    const t = nx.get(s.label);
    if (!t) out.push("removed " + s.label);
    else if (String(t.slot) !== String(s.slot) || Number(t.offset) !== Number(s.offset) || t.type !== s.type) out.push(s.label + ": slot " + s.slot + "/" + s.offset + " " + s.type + " -> " + t.slot + "/" + t.offset + " " + t.type);
  }
  return out;
}
const setBit = (bits, b, ok) => (ok ? bits | (1 << b) : bits & ~(1 << b));
async function withBudget(p, ms, what) {
  let t;
  const timeout = new Promise((_, rej) => { t = setTimeout(() => rej(Object.assign(new Error(what + " exceeded its time budget (" + Math.round(ms / 1000) + " s)"), { code: "timeout" })), ms); t.unref?.(); });
  try { return await Promise.race([Promise.resolve().then(p), timeout]); } finally { clearTimeout(t); }
}

/**
 * Review a contract-set endorsement.
 * pkg: { contracts: [{ name, proposedInitHash, build: { initcode, runtime, storageLayout }, prev?: { runtime, storageLayout },
 *        spec: { addedSelectors?: [], removedSelectors?: [], allowedAddresses?: [], delegatecall?: n, tokenCalls?: {transfer:n,...},
 *        sharesStorage?: bool } }], sources: { path: text }, deps?: { name: hash }, pinnedDeps?: { name: hash } }
 * runners: { build?(): {initcodes:{name: hex}}, tests?(): {passed, count, prevCount, invariants}, fuzz?(): {ok}, static?(): {ok, findings} }
 * Returns { bits, pass, family, buildHash, evidence, evidenceHash, checks, flags, log }.
 */
/** A5-02: a proposed tree whose clean build takes longer than this fails BUILD (it would let a proposer make every hunt
 *  proof run slow). Owner / network policy: gov-policy.json "maxBuildSec" (passed in as maxBuildMs) or COD_MAX_BUILD_SEC. */
export const MAX_BUILD_MS = (Number(process.env.COD_MAX_BUILD_SEC) || 600) * 1000;
export async function reviewSet(pkg, { runners = {}, family = familyOf(), budgetMs = 15 * 60e3, maxBuildMs = MAX_BUILD_MS, log = [], now = Date.now } = {}) {
  const checks = {};
  const evidence = [];
  let bits = ALL_PASS;
  const fail = (b, what) => { bits = setBit(bits, b, false); evidence.push({ check: Object.keys(BIT).find((k) => BIT[k] === b), what }); };
  const flags = new Set();

  // 10. hygiene first: every later check uses the stripped text only
  let hygieneOk = true;
  const stripped = {};
  for (const [p, src] of Object.entries(pkg.sources || {})) {
    if (String(src).length > SIZE_CAP) { hygieneOk = false; evidence.push({ check: "HYGIENE", what: p + " is larger than " + SIZE_CAP + " bytes" }); continue; }
    const r = stripSource(src);
    r.flags.forEach((f) => flags.add(f));
    if (r.bigBlob) { hygieneOk = false; evidence.push({ check: "HYGIENE", what: p + " has a string literal longer than " + BLOB_CAP + " characters" }); }
    if (r.flags.includes("hidden_in_code")) { hygieneOk = false; evidence.push({ check: "HYGIENE", what: p + " has hidden unicode characters in code (not in a comment)" }); }
    stripped[p] = r.text;
  }
  if (!hygieneOk) bits = setBit(bits, BIT.HYGIENE, false);
  checks.hygiene = { ok: hygieneOk, flags: [...flags], files: Object.keys(stripped).length };

  // 1. reproducible build + dependency pin (RT-01e): the local pinned build must give the proposed initcode hashes
  let built = null, buildMs = null;
  try {
    const t0 = now();
    built = runners.build ? await withBudget(() => runners.build(stripped), Math.min(budgetMs, maxBuildMs + 1000), "build") : null;
    if (runners.build) {
      buildMs = Math.max(0, now() - t0);
      if (buildMs > maxBuildMs) fail(BIT.BUILD, "clean build took " + Math.round(buildMs / 1000) + " s, the limit is " + Math.round(maxBuildMs / 1000) + " s (A5-02)");
    }
  } catch (e) {
    if (e && e.code === "timeout") buildMs = maxBuildMs + 1000;
    fail(BIT.BUILD, "build failed: " + e.message); // RT-10c: a timeout is a fail with evidence, the reviewer does not hang
    log.push("build error: " + e.message);
  }
  for (const [name, h] of Object.entries(pkg.pinnedDeps || {})) if ((pkg.deps || {})[name] !== h) fail(BIT.BUILD, "dependency " + name + " is " + ((pkg.deps || {})[name] || "missing") + ", pinned " + h);
  for (const name of Object.keys(pkg.deps || {})) if (pkg.pinnedDeps && !(name in pkg.pinnedDeps)) fail(BIT.BUILD, "new dependency " + name);
  const localHashes = [];
  for (const c of pkg.contracts || []) {
    const initcode = (built && built.initcodes && built.initcodes[c.name]) || (runners.build ? null : c.build && c.build.initcode);
    if (!initcode) { fail(BIT.BUILD, c.name + ": no local build output"); continue; }
    const h = kHex(initcode);
    localHashes.push(h);
    if (h.toLowerCase() !== String(c.proposedInitHash).toLowerCase()) fail(BIT.BUILD, c.name + ": local build initcode hash " + h + " != proposed " + c.proposedInitHash);
  }
  const buildHash = canonicalBuildHash(localHashes);

  // 3-7. bytecode scans per contract
  checks.contracts = [];
  for (const c of pkg.contracts || []) {
    const spec = c.spec || {};
    // RT2-04: scan the runtime the endorsed initcode REALLY deploys (constructor args, immutables), not the artifact's
    let rt = null, imm = { error: null, items: [] };
    const childAddrs = new Set();
    const initcode = (built && built.initcodes && built.initcodes[c.name]) || (c.build && c.build.initcode);
    if (!runners.deploy) { fail(BIT.PRIVILEGED, c.name + ": no deploy runner: the deployed runtime (constructor args, immutables) was not checked"); rt = c.build && c.build.runtime; }
    else {
      let at = null;
      try {
        const d = await withBudget(() => runners.deploy(initcode, c.name, c), budgetMs, "deploy");
        if (d && typeof d === "object") ({ runtime: rt, address: at } = d); else rt = d;
      } catch (e) { fail(BIT.BUILD, c.name + ": deploy failed: " + e.message); }
      // contracts the constructor itself creates (e.g. a delegatecall module) sit at CREATE(self, 1..8): not foreign
      if (at) for (let n = 1; n <= 8; n++) childAddrs.add(ethers.getCreateAddress({ from: at, nonce: n }).toLowerCase());
      if (rt && c.build && c.build.runtime) imm = immutableDiff(c.build.runtime, rt);
    }
    if (!rt) { fail(BIT.SELECTORS, c.name + ": no runtime code"); continue; }
    if (imm.error) fail(BIT.PRIVILEGED, c.name + ": " + imm.error);
    const okImmAddr = new Set([...(spec.allowedAddresses || []), ...(spec.immutables || [])].map((a) => String(a).toLowerCase()));
    const okImmSel = new Set((spec.immutableSelectors || []).map((a) => String(a).toLowerCase()));
    for (const it of imm.items) {
      if (it.kind === "address" && childAddrs.has(it.value)) it.child = true;
      else if (it.kind === "address" && !okImmAddr.has(it.value)) fail(BIT.PRIVILEGED, c.name + ": constructor-set address " + it.value + " is not in the spec");
      if (it.kind === "bytes4") {
        if (TOKEN_SELS[it.value] && !okImmSel.has(it.value)) fail(BIT.TOKEN, c.name + ": constructor-set token selector " + it.value + " (" + TOKEN_SELS[it.value] + ")");
        else if (!okImmSel.has(it.value)) fail(BIT.PRIVILEGED, c.name + ": constructor-set selector " + it.value + " is not in the spec");
      }
    }
    const sel = selectors(rt);
    const prevSel = c.prev && c.prev.runtime ? selectors(c.prev.runtime) : null;
    const added = prevSel ? sel.filter((s) => !prevSel.includes(s)) : [];
    const removed = prevSel ? prevSel.filter((s) => !sel.includes(s)) : [];
    const allowedAdd = new Set((spec.addedSelectors || []).map((s) => s.toLowerCase()));
    const allowedRem = new Set((spec.removedSelectors || []).map((s) => s.toLowerCase()));
    const badAdd = added.filter((s) => !allowedAdd.has(s)), badRem = removed.filter((s) => !allowedRem.has(s));
    if (spec.selectors) for (const s of sel) if (!spec.selectors.map((x) => x.toLowerCase()).includes(s)) badAdd.push(s);
    if (badAdd.length || badRem.length) fail(BIT.SELECTORS, c.name + ": selectors not in the spec: added " + JSON.stringify([...new Set(badAdd)]) + " removed " + JSON.stringify(badRem));
    const ops = opcodeScan(rt);
    const prevOps = c.prev && c.prev.runtime ? opcodeScan(c.prev.runtime) : {};
    for (const o of ["SELFDESTRUCT", "CALLCODE", "CREATE", "CREATE2"]) if (ops[o] && !(spec.allowOpcodes || []).includes(o)) fail(BIT.OPCODES, c.name + ": " + o + " in runtime code (" + ops[o] + "x)");
    const dcAllowed = spec.delegatecall ?? prevOps.DELEGATECALL ?? 0;
    if ((ops.DELEGATECALL || 0) > dcAllowed) fail(BIT.OPCODES, c.name + ": " + ops.DELEGATECALL + " DELEGATECALL sites, the spec allows " + dcAllowed);
    const addrs = hardcodedAddresses(rt);
    const okAddr = new Set((spec.allowedAddresses || []).map((a) => a.toLowerCase()));
    const badAddr = addrs.filter((a) => !okAddr.has(a));
    if (badAddr.length) fail(BIT.PRIVILEGED, c.name + ": hardcoded addresses not in the spec " + JSON.stringify(badAddr));
    const tok = tokenCallSites(rt);
    const prevTok = c.prev && c.prev.runtime ? tokenCallSites(c.prev.runtime) : {};
    for (const [k, n] of Object.entries(tok)) {
      const allowed = (spec.tokenCalls && spec.tokenCalls[k]) ?? prevTok[k] ?? 0;
      if (n > allowed) fail(BIT.TOKEN, c.name + ": " + n + " " + k + " call sites, spec allows " + allowed);
    }
    const sd = c.prev && (spec.sharesStorage || c.prev.storageLayout) ? storageDiff(c.prev.storageLayout, c.build.storageLayout) : [];
    if (sd.length && spec.sharesStorage !== false) fail(BIT.STORAGE, c.name + ": storage layout changed: " + sd.join("; "));
    checks.contracts.push({ name: c.name, immutables: imm.items, selectors: sel.length, added, removed, opcodes: ops, hardcoded: addrs, tokenCalls: tok, storage: sd });
  }

  // 2, 8, 9: tests / fuzz / static (runners own the processes; their output goes to log only)
  const step = async (b, key, fn, okOf) => {
    if (!fn) { fail(b, key + ": no runner configured"); return; }
    try {
      const r = await withBudget(fn, budgetMs, key);
      checks[key] = r;
      if (r && r.log) log.push(String(r.log).slice(0, 20000)); // tool output is peer data: log only
      const why = okOf(r);
      if (why) fail(b, key + ": " + why);
    } catch (e) {
      fail(b, key + ": " + e.message);
    }
  };
  await step(BIT.TESTS, "tests", runners.tests, (r) => (!r || !r.passed ? "suite failed" : r.prevCount != null && r.count < r.prevCount ? "fewer tests than the previous version (" + r.count + " < " + r.prevCount + ")" : null));
  await step(BIT.FUZZ, "fuzz", runners.fuzz, (r) => (!r || !r.ok ? "fuzz / invariants failed" : null));
  await step(BIT.STATIC, "static", runners.static, (r) => (!r || !r.ok ? "new high / medium findings" : null));

  const evidenceHash = evidence.length ? ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(evidence))) : ethers.ZeroHash;
  return { bits, pass: bits === ALL_PASS, family, buildHash, evidence, evidenceHash, checks, flags: [...flags], log, toolsHash: toolsHash(), ...(buildMs != null ? { buildMs } : {}) };
}

/**
 * Review a node release: two builders' sha256 must agree with the endorsed artifact hash; lockfile / install scripts /
 * network hosts diff (S-01 rules); test suites via runner. Not-applicable contract checks count as pass.
 * rel: { artifactHash, builds: [sha256hex, sha256hex], lock: { prev, next }, manifest: { hosts, prevHosts, installScripts, prevInstallScripts } }
 */
export async function reviewRelease(rel, { runners = {}, family = familyOf(), budgetMs = 30 * 60e3, log = [] } = {}) {
  let bits = ALL_PASS;
  const evidence = [];
  const fail = (b, what) => { bits = setBit(bits, b, false); evidence.push({ check: Object.keys(BIT).find((k) => BIT[k] === b), what }); };
  const want = String(rel.artifactHash || "").toLowerCase().replace(/^0x/, "");
  const builds = (rel.builds || []).map((h) => String(h).toLowerCase().replace(/^0x/, ""));
  if (builds.length < 2) fail(BIT.BUILD, "needs two independent builds, got " + builds.length);
  for (const b of builds) if (b !== want) fail(BIT.BUILD, "a builder produced sha256 " + b + ", endorsed " + want);
  const m = rel.manifest || {};
  const newHosts = (m.hosts || []).filter((h) => !(m.prevHosts || []).includes(h));
  if (newHosts.length) fail(BIT.PRIVILEGED, "new network hosts " + JSON.stringify(newHosts));
  const newScripts = (m.installScripts || []).filter((s) => !(m.prevInstallScripts || []).includes(s));
  if (newScripts.length) fail(BIT.TOKEN, "new install scripts " + JSON.stringify(newScripts));
  const lp = (rel.lock && rel.lock.prev) || {}, ln = (rel.lock && rel.lock.next) || {};
  for (const [k, v] of Object.entries(ln)) {
    if (!(k in lp)) fail(BIT.TOKEN, "new dependency " + k + "@" + (v.version || v));
    else if (v && lp[k] && v.hasInstallScript && !lp[k].hasInstallScript) fail(BIT.TOKEN, k + " gained an install script");
  }
  for (const [key, b] of [["tests", BIT.TESTS], ["demo", BIT.FUZZ], ["redteam", BIT.STATIC]]) {
    const fn = runners[key];
    if (!fn) { fail(b, key + ": no runner configured"); continue; }
    try {
      const r = await withBudget(fn, budgetMs, key);
      if (r && r.log) log.push(String(r.log).slice(0, 20000));
      if (!r || !r.passed) fail(b, key + " failed");
    } catch (e) { fail(b, key + ": " + e.message); }
  }
  const evidenceHash = evidence.length ? ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(evidence))) : ethers.ZeroHash;
  return { bits, pass: bits === ALL_PASS, family, buildHash: want ? "0x" + want.padStart(64, "0") : ethers.ZeroHash, evidence, evidenceHash, log, toolsHash: toolsHash() };
}

/** Review a parameter-only batch: nothing to build; every check is the decode + bounds result (done by the policy). */
export function reviewSettings(decoded, { family = familyOf() } = {}) {
  const bad = decoded.actions.filter((a) => a.error || a.boundsOk === false);
  const evidence = bad.map((a) => ({ check: "BOUNDS", what: a.error || a.summary + " is outside the hard bounds" }));
  const bits = bad.length ? ALL_PASS & ~(1 << BIT.PRIVILEGED) : ALL_PASS;
  return { bits, pass: !bad.length, family, buildHash: ethers.ZeroHash, evidence, evidenceHash: evidence.length ? ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(evidence))) : ethers.ZeroHash, toolsHash: toolsHash() };
}

/** Salted commitment for ReviewerBook.commit (same encoding as ReviewerBook.commitHash). */
export function commitHash(id, reviewer, r, salt) {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["bytes32", "address", "uint32", "uint8", "bytes32", "bytes32", "bytes32"], [id, reviewer, r.bits, r.family, r.buildHash, r.evidenceHash, salt]));
}
export const newSalt = () => "0x" + crypto.randomBytes(32).toString("hex");
