// Lane G-10 bounty hunter (design 4.7): a LOCAL, ADVISORY helper. A model (LM Studio, models already installed there) drafts
// candidate forge tests against a proposed code change; forge runs them here; a candidate counts as a PROOF only when it
// FAILS on the proposed tree and PASSES on the current tree (so the failure is about the change, not a broken test).
// The model's opinion never counts and nothing here touches the chain: submitting a proof is a separate, owner-approved
// step (governance_hunt_submit), and the contracts confirm it only when reviewers re-run it (reviewWithProof).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { sandboxedForge, PROOF_ENV } from "./sandbox.js";
import { ethers } from "ethers";
import { ALL_PASS, BIT } from "./reviewer.js";

export const HUNTER_VERSION = "lane-g-hunter/1";
export const DEFAULT_LLM_URL = "http://127.0.0.1:1235";
const FORBIDDEN = /\b(ffi|readFile|readLine|writeFile|writeLine|removeFile|createFork|createSelectFork|rpcUrl|rpcUrls|envString|envBytes|envUint|setEnv|projectRoot|getCode|deployCode|parseJson|closeFile|copyFile|createDir)\b/;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
/** A10-02: LM Studio endpoints must be local loopback HTTP only (no SSRF / remote exfiltration). */
export function assertLoopbackLlmUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch {
    throw Object.assign(new Error("invalid llm_url"), { code: "invalid_llm_url" });
  }
  if (u.protocol !== "http:") {
    throw Object.assign(new Error("llm_url must use http: on loopback"), { code: "invalid_llm_url" });
  }
  if (u.username || u.password) {
    throw Object.assign(new Error("llm_url must not contain credentials"), { code: "invalid_llm_url" });
  }
  const host = u.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw Object.assign(new Error("llm_url must target loopback (127.0.0.1, localhost, or [::1]), got: " + host), { code: "invalid_llm_url" });
  }
  return u.origin + u.pathname.replace(/\/$/, "");
}

/** Models installed in LM Studio (GET /v1/models only: nothing is loaded, downloaded or reconfigured here). */
export async function listModels(base = DEFAULT_LLM_URL, { fetchFn = fetch, timeoutMs = 8000 } = {}) {
  const url = assertLoopbackLlmUrl(base);
  const res = await fetchFn(url + "/v1/models", { signal: AbortSignal.timeout(timeoutMs), redirect: "error" });
  if (!res.ok) throw new Error("LM Studio answered " + res.status);
  const j = await res.json();
  return (j.data || []).map((m) => m.id).filter((id) => !/embed|rerank|whisper|clip/i.test(id));
}
/** An explicit choice must be installed; otherwise the first installed model that looks like an instruct/coder model. */
export function pickModel(ids, prefer) {
  if (!ids.length) throw Object.assign(new Error("LM Studio has no chat model installed (nothing is downloaded for you)"), { code: "no_model" });
  if (prefer) {
    const m = ids.find((x) => x === prefer) || ids.find((x) => x.toLowerCase().includes(String(prefer).toLowerCase()));
    if (!m) throw Object.assign(new Error("model " + prefer + " is not installed in LM Studio; installed: " + ids.join(", ")), { code: "model_not_installed" });
    return m;
  }
  return ids.find((x) => /coder|instruct/i.test(x)) || ids[0];
}
export async function chat({ base = DEFAULT_LLM_URL, model, messages, fetchFn = fetch, timeoutMs = 10 * 60e3, maxTokens = 6000 }) {
  const url = assertLoopbackLlmUrl(base);
  const res = await fetchFn(url + "/v1/chat/completions", {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(timeoutMs), redirect: "error",
    body: JSON.stringify({ model, messages, temperature: 0.2, max_tokens: maxTokens, stream: false }),
  });
  if (!res.ok) throw new Error("LM Studio chat failed: " + res.status);
  const j = await res.json();
  return String(j.choices?.[0]?.message?.content || "");
}
export function extractSolidity(text) {
  const m = [...String(text).matchAll(/```(?:solidity|sol)?\s*\n([\s\S]*?)```/g)].map((x) => x[1]).filter((s) => /contract\s+\w+/.test(s));
  const src = m.length ? m[m.length - 1] : /contract\s+\w+/.test(text) ? String(text) : "";
  return src.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
}
export function unsafeTest(src) {
  const f = FORBIDDEN.exec(src);
  return f ? "forbidden cheatcode/keyword: " + f[1] : null;
}
/** I5-2: a proof file holds at most PROOF_MAX_TESTS deterministic tests (no fuzz parameters, no invariant_ functions), and
 * forge runs exactly those (--match-test), so tests inherited from tree contracts never run. Bounded cost: at most
 * 2 x PROOF_MAX_TESTS calls (test + setUp) at PROOF_ENV's gas limit each. Returns { names } or { problem }. */
/** A6-02: single-pass Solidity lexer that blanks comments and string literals together, so /* or // inside a string
 * cannot hide declarations and quotes inside comments cannot start a string. */
function stripSolidity(src) {
  const s = String(src);
  let out = "", i = 0, n = s.length;
  while (i < n) {
    const c = s[i], d = s[i + 1];
    if (c === "/" && d === "/") { out += " "; i += 2; while (i < n && s[i] !== "\n" && s[i] !== "\r" && s[i] !== "\u2028" && s[i] !== "\u2029") i++; }
    else if (c === "/" && d === "*") { out += " "; i += 2; while (i < n && !(s[i] === "*" && s[i + 1] === "/")) i++; i += 2; }
    else if (c === '"' || c === "'") {
      const q = c; out += " "; i++;
      while (i < n && s[i] !== q) { if (s[i] === "\\") i += 2; else i++; }
      i++;
    } else { out += c; i++; }
  }
  return out;
}
export const PROOF_MAX_TESTS = 8;
export function proofShape(src) {
  const s = stripSolidity(src);
  // A6-02: exactly one concrete contract per proof file (plus --match-contract to forge), so child/sibling contracts
  // cannot multiply the 8-test cap.
  const contracts = [];
  for (const m of s.matchAll(/\b(abstract\s+)?contract\s+([A-Za-z_$][\w$]*)\b/g)) {
    if (!m[1]) contracts.push(m[2]);
  }
  if (!contracts.length) return { problem: "the proof declares no concrete contract" };
  if (contracts.length > 1) return { problem: "a proof file may declare only one contract (" + contracts.length + ")" };
  if (/\bfunction\s+invariant\w*\s*\(/.test(s)) return { problem: "invariant tests are not allowed in a proof" };
  const names = [];
  for (const m of s.matchAll(/\bfunction\s+(test\w*)\s*\(([^)]*)\)/g)) {
    if (m[2].trim()) return { problem: "fuzz test " + m[1] + " (parameters) is not allowed in a proof: hard-code the inputs" };
    if (!names.includes(m[1])) names.push(m[1]);
  }
  if (!names.length) return { problem: "the proof declares no test function" };
  if (names.length > PROOF_MAX_TESTS) return { problem: "a proof may declare at most " + PROOF_MAX_TESTS + " tests (" + names.length + ")" };
  return { names, contract: contracts[0] };
}
const matchTest = (names) => "^(" + names.join("|") + ")(\\(\\))?$"; // forge matches the signature, e.g. test_x()
const matchContract = (name) => "^" + String(name).replace(/\$/g, "\\$") + "$";

/** Unified diff of the Solidity sources of two trees (current vs proposed), capped for the prompt. */
export function sourceDiff(currentDir, proposedDir, { sub = "src", cap = 24000 } = {}) {
  let out = "";
  try { execFileSync("diff", ["-ruN", path.join(currentDir, sub), path.join(proposedDir, sub)], { encoding: "utf8", maxBuffer: 64e6 }); } catch (e) { out = String(e.stdout || ""); }
  return out.length > cap ? out.slice(0, cap) + "\n... (diff truncated)" : out;
}

export function draftPrompt({ diff, template, hint = "", lastError = "" }) {
  return [
    { role: "system", content: "You are a smart-contract security reviewer. You write ONE self-contained Foundry test (no forge-std; use the helpers shown in the template) that demonstrates a concrete logic bug introduced by a code change. The test must PASS on the old code and FAIL on the new code. Reply with a single ```solidity code block and nothing else. No cheatcodes except prank/warp/expectRevert/deal-free helpers already in the template." },
    { role: "user", content: "Template (inherit from it, keep its imports):\n```solidity\n" + template + "\n```\n\nChange under review (unified diff, old -> new):\n```diff\n" + diff + "\n```\n" + (hint ? "Hint from the operator: " + hint + "\n" : "") + (lastError ? "Your previous attempt did not work: " + lastError + "\nFix it.\n" : "") + "Write the failing-on-new-code test now." },
  ];
}

/** Parse `forge test --json` output into { ok, failures, passes, compileError }. */
export function parseForge(stdout, stderr = "", code = 0) {
  let j = null;
  try { j = JSON.parse(stdout); } catch {}
  if (!j || typeof j !== "object") return { ok: false, failures: [], passes: [], compileError: true, note: String(stderr || stdout).slice(0, 600) };
  const failures = [], passes = [];
  for (const [suite, s] of Object.entries(j)) for (const [name, r] of Object.entries(s.test_results || {})) (r.status === "Success" ? passes : failures).push(suite.split(":").pop() + "." + name);
  return { ok: failures.length === 0 && passes.length > 0 && code === 0, failures, passes, compileError: false };
}

const FORGE = process.env.FORGE_BIN || path.join(os.homedir(), ".foundry/bin/forge");
/** Run the candidate as <tree>/test/hunt/HunterProof.t.sol: in the sandbox on a staged copy (default), or with a test exec in the tree itself. */
export async function runForgeTest({ dir, source, forgeBin = FORGE, timeoutMs = 15 * 60e3, exec = null }) {
  const bad = unsafeTest(source);
  if (bad) return { ok: false, failures: [], passes: [], compileError: true, note: bad };
  const shape = proofShape(source);
  if (shape.problem) return { ok: false, failures: [], passes: [], compileError: true, note: shape.problem };
  if (!exec) {
    // reviewer build sandbox (A2-07): the candidate is added to a fresh staged copy of the tree, never written into the
    // tree itself (a symlinked test/ would redirect the write); each run gets a fresh output dir, no cache across runs
    const r = await sandboxedForge({ srcDir: dir, proofRun: true, extraFiles: { "test/hunt/HunterProof.t.sol": source }, args: ["test", "--json", "--match-path", "test/hunt/HunterProof.t.sol", "--match-contract", matchContract(shape.contract), "--match-test", matchTest(shape.names)], forgeBin, timeoutSec: Math.ceil(timeoutMs / 1000) });
    if (r.workDir) fs.rmSync(r.workDir, { recursive: true, force: true });
    if (r.refused) return { ok: false, failures: [], passes: [], compileError: true, note: r.refused };
    return parseForge(r.stdout, r.stderr, r.code);
  }
  const hd = path.join(dir, "test", "hunt");
  fs.mkdirSync(hd, { recursive: true });
  const f = path.join(hd, "HunterProof.t.sol");
  fs.writeFileSync(f, source);
  try {
    return await new Promise((resolve) => {
      exec(forgeBin, ["test", "--json", "--no-match-path", "__none__", "--match-path", "test/hunt/HunterProof.t.sol", "--match-contract", matchContract(shape.contract), "--match-test", matchTest(shape.names)], { cwd: dir, timeout: timeoutMs, maxBuffer: 64e6, env: { ...process.env, ...PROOF_ENV } }, (err, so, se) => resolve(parseForge(so, se, err ? err.code || 1 : 0)));
    });
  } finally { fs.rmSync(f, { force: true }); }
}

/** A proof is valid only if it FAILS on the proposed tree and PASSES on the current tree (a real failure, not a compile error). */
export function judge(cur, prop) {
  if (cur.compileError || prop.compileError) return { valid: false, why: "does not compile on " + (cur.compileError ? "the current" : "the proposed") + " tree: " + (cur.note || prop.note || "") };
  if (!cur.ok) return { valid: false, why: "fails on the CURRENT code too (" + cur.failures.join(", ") + "): not about the change" };
  if (prop.ok || !prop.failures.length) return { valid: false, why: "passes on the proposed code: no bug shown" };
  return { valid: true, why: "fails on proposed (" + prop.failures.join(", ") + "), passes on current" };
}
export function proofHashOf({ proposalId, source, failures }) {
  return ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify({ v: HUNTER_VERSION, proposalId: String(proposalId).toLowerCase(), test: ethers.keccak256(ethers.toUtf8Bytes(source)), failures: [...failures].sort() })));
}
export async function evaluate({ proposalId, source, currentDir, proposedDir, run = runForgeTest, timeoutMs }) {
  const o = timeoutMs ? { timeoutMs } : {};
  const cur = await run({ dir: currentDir, source, ...o });
  const prop = cur.compileError || !cur.ok ? { ok: false, failures: [], passes: [], compileError: false } : await run({ dir: proposedDir, source, ...o });
  const j = judge(cur, prop);
  return { ...j, current: cur, proposed: prop, source, proposalId, proofHash: j.valid ? proofHashOf({ proposalId, source, failures: prop.failures }) : null };
}

/** The advisory loop: draft with the model, run with forge, feed failures back. Returns the first valid proof (or the attempts). */
export async function search({ proposalId, currentDir, proposedDir, template, base = DEFAULT_LLM_URL, model, attempts = 4, hint = "", llm = chat, run = runForgeTest, log = () => {} }) {
  const diff = sourceDiff(currentDir, proposedDir);
  if (!diff.trim()) return { found: false, tried: [], why: "no source difference between the trees" };
  let lastError = "";
  const tried = [];
  for (let i = 0; i < attempts; i++) {
    const text = await llm({ base, model, messages: draftPrompt({ diff, template, hint, lastError }) });
    const source = extractSolidity(text);
    if (!source) { lastError = "no solidity code block in the reply"; tried.push({ i, why: lastError }); continue; }
    const ev = await evaluate({ proposalId, source, currentDir, proposedDir, run });
    log("attempt " + (i + 1) + ": " + ev.why);
    tried.push({ i, valid: ev.valid, why: ev.why });
    if (ev.valid) return { found: true, proof: ev, tried };
    lastError = ev.why;
  }
  return { found: false, tried };
}

const SAFE_PROPOSAL_ID = /^(?:0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/;
const SAFE_PROOF_HASH = /^0x[0-9a-fA-F]{8,64}$/;
export function savePackage(dir, ev, extra = {}) {
  // A10-02b: validate proposalId and proofHash and enforce containment inside target dir.
  const pid = String(ev && ev.proposalId || "");
  const ph = String(ev && ev.proofHash || "");
  if (!SAFE_PROPOSAL_ID.test(pid)) {
    throw Object.assign(new Error("invalid proposalId for savePackage: " + pid.slice(0, 32)), { code: "invalid_proposal_id" });
  }
  if (!SAFE_PROOF_HASH.test(ph)) {
    throw Object.assign(new Error("invalid proofHash for savePackage"), { code: "invalid_proof_hash" });
  }
  const baseDir = path.resolve(dir);
  fs.mkdirSync(baseDir, { recursive: true });
  const realBase = fs.realpathSync(baseDir);
  const f = path.resolve(realBase, pid.slice(0, 12) + "-" + ph.slice(2, 10) + ".json");
  const rel = path.relative(realBase, f);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel) || rel.includes(path.sep)) {
    throw Object.assign(new Error("proof package path escapes target directory"), { code: "invalid_package_path" });
  }
  fs.writeFileSync(f, JSON.stringify({ version: HUNTER_VERSION, proposalId: ev.proposalId, proofHash: ev.proofHash, source: ev.source, failures: ev.proposed.failures, why: ev.why, ...extra }, null, 2));
  return f;
}
export function loadPackage(f) {
  const p = JSON.parse(fs.readFileSync(f, "utf8"));
  if (p.version !== HUNTER_VERSION) throw new Error("unknown proof package version");
  return p;
}

/** Reviewer side (deterministic, no model): re-run a published proof on both trees. A confirmed proof turns the reviewer's
 * TESTS bit off with evidenceHash = proofHash, which is exactly what ReviewerBook counts as one confirmation. */
/** A3-08: a junk proof gets a short per-run timeout (the reviewer's own build/test uses the long one). */
export const PROOF_TIMEOUT_MS = (Number(process.env.COD_PROOF_TIMEOUT_SEC) || 300) * 1000; // vs 15 min for the own review; an uncached tree build is ~4 min on a slow box
/** A5-02: a proof run builds the whole tree again, so its timeout may never be shorter than the reviewer's OWN clean build
 * of the proposed tree (base.buildMs, measured by reviewSet): max(PROOF_TIMEOUT_MS, 2 x buildMs + 60 s). A proposer who
 * pads its tree to build slowly therefore cannot make proofs time out; a tree slower than MAX_BUILD_MS fails BUILD. */
export function proofTimeoutFor(base, timeoutMs = PROOF_TIMEOUT_MS) {
  const b = Number(base && base.buildMs) || 0;
  return Math.max(timeoutMs, PROOF_TIMEOUT_MS, b > 0 ? 2 * b + 60e3 : 0);
}
export async function reviewWithProof(base, pkg, { currentDir, proposedDir, run = runForgeTest, timeoutMs = PROOF_TIMEOUT_MS, _trace = null }) {
  // A3-08: the reviewer's own attestation comes first; a proof only ever amends a finished review
  if (!base || typeof base.bits !== "number") throw new Error("run the reviewer's own review before any hunt proof");
  const t = base.buildMs ? proofTimeoutFor(base, timeoutMs) : timeoutMs;
  const ev = await evaluate({ proposalId: pkg.proposalId, source: pkg.source, currentDir, proposedDir, run, timeoutMs: t });
  if (_trace) _trace(ev);
  if (!ev.valid || ev.proofHash.toLowerCase() !== String(pkg.proofHash).toLowerCase()) return { ...base, confirmed: false, why: ev.valid ? "proof hash mismatch" : ev.why };
  const bits = base.bits & ~(1 << BIT.TESTS);
  const evidence = [...(base.evidence || []), { check: "TESTS", proof: pkg.proofHash, failures: ev.proposed.failures }];
  return { ...base, bits, pass: bits === ALL_PASS, evidenceHash: pkg.proofHash, evidence, confirmed: true, why: ev.why };
}

/** A5-01: a package is only scheduled when its claimed hash is the hash of its own content (proofHashOf over the source and
 * the failures it claims) and, when the caller passes the on-chain hunts (onchain: Map proofHash -> hunter), that hash was
 * registered on chain; the hunter is then taken from the chain, never from the package. O(1), nothing runs. */
export function packageOk(pkg, onchain = null) {
  if (!pkg || typeof pkg.proofHash !== "string" || typeof pkg.source !== "string" || !Array.isArray(pkg.failures) || !pkg.failures.length) return null;
  let h;
  try { h = proofHashOf({ proposalId: pkg.proposalId, source: pkg.source, failures: pkg.failures }); } catch { return null; }
  if (h.toLowerCase() !== pkg.proofHash.toLowerCase()) return null;
  if (onchain) {
    const who = onchain.get(h.toLowerCase());
    if (!who) return null;
    return { ...pkg, hunter: who };
  }
  return pkg;
}

/** A4-02 + A5-01: the per-reviewer order in which published proofs are re-run.
 *  1. One package per hunter wallet (the heaviest one) and per proof hash.
 *  2. A canonical order every reviewer derives from the same chain data: weight first (weightOf: the hunter's aged stake,
 *     READ FROM CHAIN by the caller, capped at HUNT_WEIGHT_CAP; never taken from the package file), then
 *     keccak("canon", seed, proposalId, proofHash). A5-01: seed is a value fixed only AFTER the hunt deadline (the hash of
 *     the first block at or after reviewEnd, GovClient.proofContext), so a hunter cannot grind its proof hash into a chosen
 *     position (and so cannot choose which reviewers own the genuine proof).
 *  3. Coverage: with the committed reviewer set known (reviewers), proof p is "owned" by reviewers (p*C + c) mod R for
 *     c < C (C = min(copies, R), default 3). Owned proofs are ALWAYS run (up to maxOwned, outside the time budget), so every
 *     proof gets C distinct reviewers; each reviewer owns at most ceil(C*n/R).
 *  4. A5-01: inside the owned set, and for the spare-time lane, the order is the per-reviewer weighted random key
 *     (Efraimidis-Spirakis from keccak("rot", reviewer, seed, proposalId, proofHash)), never the canon key.
 *  5. After the owned set: proofs with on-chain confirmations (confirmsOf), most first; then the rest by the random key. */
export const HUNT_WEIGHT_CAP = 100_000_000n; // 100 USDC (6 decimals), the same cap as voting power
const big = (v) => { try { const b = BigInt(v || 0); return b < 0n ? 0n : b > HUNT_WEIGHT_CAP ? HUNT_WEIGHT_CAP : b; } catch { return 0n; } };
export function proofSchedule(pkgs, { proposalId, reviewer = "", reviewers = [], copies = 3, weightOf = () => 0n, confirmsOf = () => 0, seed = "" } = {}) {
  const w = new Map(), list = [];
  const byWho = new Map(), byHash = new Set();
  for (const p of pkgs || []) {
    if (!p || typeof p.proofHash !== "string") continue;
    const h = p.proofHash.toLowerCase();
    if (byHash.has(h)) continue;
    byHash.add(h);
    w.set(p, big(weightOf(p)));
    const who = String(p.hunter || "").toLowerCase() || "hash:" + h;
    const cur = byWho.get(who);
    if (!cur || w.get(p) > w.get(cur)) byWho.set(who, p);
  }
  for (const p of byWho.values()) list.push(p);
  const pid = String(proposalId ?? (list[0] && list[0].proposalId) ?? "");
  const hkey = (...xs) => BigInt(ethers.keccak256(ethers.toUtf8Bytes(xs.map((x) => String(x).toLowerCase()).join("|"))));
  const canon = new Map(list.map((p) => [p, hkey("canon", seed || "", pid, p.proofHash)]));
  list.sort((a, b) => (w.get(b) > w.get(a) ? 1 : w.get(b) < w.get(a) ? -1 : canon.get(a) < canon.get(b) ? -1 : canon.get(a) > canon.get(b) ? 1 : 0));
  const set = [...new Set((reviewers || []).map((x) => String(x).toLowerCase()).filter(Boolean))].sort();
  const me = String(reviewer || "").toLowerCase(), i = set.indexOf(me), R = set.length, C = Math.min(Math.max(1, copies | 0), R);
  const s = me ? me + "|" + (seed || "") : crypto.randomBytes(16).toString("hex");
  const rk = (p) => { // weighted random key: smaller runs first; u in (0,1)
    const u = (Number(hkey("rot", s, pid, p.proofHash) % 1_000_000_007n) + 1) / 1_000_000_009;
    return -Math.log(u) / (1 + Number(w.get(p)) / 10e6);
  };
  const byKey = (arr) => arr.map((p) => [rk(p), p]).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
  // A6-03: derive each proof's C owners directly from keccak("own", seed, pid, proofHash) so selective off-chain package
  // withholding cannot shift another proof's index or leave it with 0 owners across the reviewer set.
  const owned = [], rest = [];
  for (const p of list) {
    let mine = false;
    if (i >= 0) {
      const start = Number(hkey("own", seed || "", pid, p.proofHash) % BigInt(R));
      for (let c = 0; c < C; c++) if ((start + c) % R === i) mine = true;
    }
    (mine ? owned : rest).push(p);
  }
  const ownedOrder = byKey(owned);
  const confirmed = rest.filter((p) => Number(confirmsOf(p)) > 0).sort((a, b) => Number(confirmsOf(b)) - Number(confirmsOf(a)));
  const random = byKey(rest.filter((p) => !(Number(confirmsOf(p)) > 0)));
  return { order: [...ownedOrder, ...confirmed, ...random], owned: ownedOrder.map((p) => p.proofHash) };
}

/** A3-08 + A4-02 + A5-01/02: re-run published proofs AFTER the reviewer's own review.
 *  - Packages whose hash does not match their content (or, with onchain, an on-chain hunt) are dropped before anything runs.
 *  - Owned proofs (proofSchedule) always run, up to maxOwned; the time budget and maxProofs (which counts only proofs that
 *    compiled) apply to the spare-time lane after them.
 *  - Each run's timeout is proofTimeoutFor(base): never shorter than twice the reviewer's own build of the proposed tree.
 * Returns the first confirming result, or base with the skipped list. */
export async function reviewProofs(base, pkgs, { currentDir, proposedDir, run = runForgeTest, maxProofs = 4, maxOwned = 16, budgetMs = null, ownedBudgetMs = null, timeoutMs = PROOF_TIMEOUT_MS, now = Date.now, onchain = null, ...sched } = {}) {
  if (!base || typeof base.bits !== "number") throw new Error("run the reviewer's own review before any hunt proof");
  const t = proofTimeoutFor(base, timeoutMs);
  // A6-04: when budgetMs is not explicitly overridden, scale the spare-time budget with t (at least 4*t) so slow-but-valid
  // builds (> 4.5 min) do not disable the spare-time lane at t = 0.
  const spareCap = budgetMs == null ? Math.max(20 * 60e3, 4 * t) : budgetMs;
  // A6-02: bound total wall time spent in the owned lane so maxOwned slow junk proofs cannot stall governance_attest for hours.
  const ownedCap = ownedBudgetMs == null ? Math.max(60 * 60e3, 6 * t) : ownedBudgetMs;
  const rejected = [], good = [];
  for (const p of pkgs || []) { const ok = packageOk(p, onchain); if (ok) good.push(ok); else if (p && p.proofHash) rejected.push(p.proofHash); }
  const { order, owned } = proofSchedule(good, sched);
  const mine = new Set(owned.slice(0, maxOwned).map((x) => x.toLowerCase()));
  const t0 = now(), skipped = [], ran = [];
  let counted = 0;
  for (const pkg of order) {
    const must = mine.has(pkg.proofHash.toLowerCase());
    if (must) {
      if (now() - t0 >= ownedCap) { skipped.push(pkg.proofHash); continue; }
    } else if (counted >= maxProofs || now() - t0 + t * 2 > spareCap) { skipped.push(pkg.proofHash); continue; }
    const r = await reviewWithProof({ ...base, buildMs: undefined }, pkg, { currentDir, proposedDir, run, timeoutMs: t, _trace: (ev) => { if (!ev.current.compileError && !ev.proposed.compileError) counted++; } });
    ran.push(pkg.proofHash);
    if (r.confirmed) return { ...r, buildMs: base.buildMs, skipped, ran, owned, rejected };
  }
  return { ...base, confirmed: false, skipped, ran, owned, rejected };
}
