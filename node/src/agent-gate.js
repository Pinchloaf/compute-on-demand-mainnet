// Lane A, wave 1 (plan L-02, L-01, A-01, A-03, L-04): what the MCP agent may do on its own, and what waits for the owner.
//
// - L-02: no tool takes the owner passphrase any more. Owner actions return "approval pending, open <url>" and the owner
//   approves on a page served on 127.0.0.1 (worker/lib/approval-server.cjs, D3), typing the passphrase there. The
//   existing verifier (owner-secret.cjs lockout) still decides.
// - L-01: a tool result that carries _untrusted_flags (peer text that looks like an injection) TAINTS the session. While
//   tainted, spending and settings tools (run_job, run_batch, host_session_start, challenge_job, rate_job, quality_prefs,
//   set_ask, seller_set_price, seller_start, enable_hosting) need an owner approval. Any approval clears the taint.
//   Remote images in peer text are neutralized (an image the agent copies into a rendered reply is fetched = exfiltration).
// - A-01: a single spend above COD_AGENT_AUTO_APPROVE_USD (default $1) or above COD_AGENT_HOURLY_USD (default $5) per
//   hour needs an approval. A run_job without max_price_usd is pinned to the market quote first, so the approved amount is
//   the real cap. The approval page can grant "spends up to $X each for 30 min".
// - A-03: an owner autonomy grant for hosting does not apply while the session is tainted.
// - L-04: arguments that leave this PC (job args, batch pieces, host exec) are scanned for private keys, seed phrases and
//   API tokens. A hit is refused; allow_sensitive: true turns the refusal into an owner approval.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import { markUntrusted, PEER_DATA_TOOLS } from "./mcp.js";
import { neutralizeImageString } from "./remote-image.js";
import { C, H } from "./shared.js";
import { govClassify } from "./gov/tools.js"; // lane G: governance tools through this gate (design 7.1)

const require = createRequire(import.meta.url);
const { approvalServer, pendingResult } = require("../../worker/lib/approval-server.cjs");

const num = (v, d) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? d : Number(v));
const money = (x) => "$" + (Math.round(Number(x) * 10000) / 10000).toString();

// ------------------------------------------------------------------ L-04 secret scanner
let BIP39 = null;
function bip39() {
  if (!BIP39) {
    BIP39 = new Set();
    const wl = ethers.wordlists.en;
    for (let i = 0; i < 2048; i++) BIP39.add(wl.getWord(i));
  }
  return BIP39;
}
const TOKEN_RES = [
  ["pem_private_key", /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/],
  ["openai_style_key", /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}/],
  ["github_token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{40,}/],
  ["aws_access_key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["slack_token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ["google_api_key", /\bAIza[0-9A-Za-z_-]{35}\b/],
];
const KEY_CONTEXT = /(?:priv(?:ate)?[\s_-]*key|secret|mnemonic|seed|wallet[\s_-]*key|\bpk\b|signing[\s_-]*key|api[\s_-]*key)/i;
// A12-02: overlapping-chunk full-string scan and iterative fail-closed traversal (no 400KB truncation or depth > 12 skip).
const SCAN_CHUNK = 200000; // 200 KB
const SCAN_OVERLAP = 4096; // 4 KB overlap covers PEM, tokens, 64-hex + context, 24-word BIP-39
const MAX_TRAVERSE_DEPTH = 64;
const MAX_TRAVERSE_NODES = 100000;
function scanChunk(text, kinds) {
  for (const [k, re] of TOKEN_RES) if (!kinds.has(k) && re.test(text)) kinds.add(k);
  if (!kinds.has("private_key_hex")) {
    const hexRe = /(?:0x)?[0-9a-fA-F]{64}(?![0-9a-fA-F])/g;
    let m;
    while ((m = hexRe.exec(text))) {
      const around = text.slice(Math.max(0, m.index - 48), m.index + m[0].length + 48);
      if (KEY_CONTEXT.test(around)) { kinds.add("private_key_hex"); break; }
    }
  }
  // BIP-39: 12+ consecutive words of the English list
  if (!kinds.has("seed_phrase")) {
    const wl = bip39();
    const wordRe = /[a-zA-Z]+/g;
    let run = 0;
    let wm;
    while ((wm = wordRe.exec(text))) {
      run = wl.has(wm[0].toLowerCase()) ? run + 1 : 0;
      if (run >= 12) { kinds.add("seed_phrase"); break; }
    }
  }
}
/** Kinds of secrets found in a string (never the values). */
export function scanText(s) {
  const kinds = new Set();
  if (typeof s !== "string" || !s) return kinds;
  if (s.length <= SCAN_CHUNK) {
    scanChunk(s, kinds);
    return kinds;
  }
  const step = SCAN_CHUNK - SCAN_OVERLAP;
  const maxKinds = TOKEN_RES.length + 2;
  for (let i = 0; i < s.length; i += step) {
    scanChunk(s.slice(i, i + SCAN_CHUNK), kinds);
    if (kinds.size >= maxKinds || i + SCAN_CHUNK >= s.length) break;
  }
  return kinds;
}
/** Walk any JSON value; returns [{kind, path}] (paths only, never values). Fails closed on excessive depth/size. */
export function scanSecrets(v, p = "", out = []) {
  const stack = [{ v, p, depth: 0 }];
  const seen = new WeakSet();
  let nodes = 0;
  while (stack.length && out.length <= 20) {
    const cur = stack.pop();
    if (++nodes > MAX_TRAVERSE_NODES) {
      out.push({ kind: "unscannable_size", path: cur.p || "(value)" });
      break;
    }
    if (cur.depth > MAX_TRAVERSE_DEPTH) {
      out.push({ kind: "unscannable_depth", path: cur.p || "(value)" });
      continue;
    }
    const val = cur.v;
    if (typeof val === "string") {
      for (const k of scanText(val)) {
        out.push({ kind: k, path: cur.p || "(value)" });
        if (out.length > 20) break;
      }
    } else if (val && typeof val === "object") {
      if (seen.has(val)) continue;
      seen.add(val);
      if (Array.isArray(val)) {
        for (let i = val.length - 1; i >= 0; i--) {
          stack.push({ v: val[i], p: cur.p + "[" + i + "]", depth: cur.depth + 1 });
        }
      } else {
        const entries = Object.entries(val);
        for (let i = entries.length - 1; i >= 0; i--) {
          const [k, x] = entries[i];
          for (const kind of scanText(k)) {
            out.push({ kind, path: (cur.p || "(root)") + ".<key>" });
            if (out.length > 20) break;
          }
          if (out.length > 20) break;
          stack.push({ v: x, p: cur.p ? cur.p + "." + k : k, depth: cur.depth + 1 });
        }
      }
    }
  }
  return out;
}

// ------------------------------------------------------------------ L-01 image neutralizing
// A13-01: linear scanner without length caps (alt text, labels, URLs, <img> attributes, reference lookahead).
function neutralizeString(s, count) {
  return neutralizeImageString(s, count);
}
export function neutralizeImages(v, count = { n: 0 }) {
  if (typeof v === "string") return neutralizeString(v, count);
  if (!v || typeof v !== "object") return v;
  const root = Array.isArray(v) ? new Array(v.length) : {};
  const stack = [{ src: v, dst: root, depth: 0, ancestors: new Set([v]) }];
  let nodes = 1;
  while (stack.length) {
    const { src, dst, depth, ancestors } = stack.pop();
    if (Array.isArray(src)) {
      for (let i = 0; i < src.length; i++) {
        const x = src[i];
        if (typeof x === "string") dst[i] = neutralizeString(x, count);
        else if (!x || typeof x !== "object") dst[i] = x;
        else if (ancestors.has(x)) { count.n++; dst[i] = "[omitted: cyclic peer data]"; }
        else if (depth + 1 > MAX_TRAVERSE_DEPTH) { count.n++; dst[i] = "[omitted: peer data exceeded safe nesting depth]"; }
        else if (++nodes > MAX_TRAVERSE_NODES) { count.n++; dst[i] = "[omitted: peer data exceeded safe node limit]"; }
        else {
          const child = Array.isArray(x) ? new Array(x.length) : {};
          dst[i] = child;
          const nextAnc = new Set(ancestors);
          nextAnc.add(x);
          stack.push({ src: x, dst: child, depth: depth + 1, ancestors: nextAnc });
        }
      }
    } else {
      for (const [k, x] of Object.entries(src)) {
        const cleanKey = neutralizeString(k, count);
        if (typeof x === "string") dst[cleanKey] = neutralizeString(x, count);
        else if (!x || typeof x !== "object") dst[cleanKey] = x;
        else if (ancestors.has(x)) { count.n++; dst[cleanKey] = "[omitted: cyclic peer data]"; }
        else if (depth + 1 > MAX_TRAVERSE_DEPTH) { count.n++; dst[cleanKey] = "[omitted: peer data exceeded safe nesting depth]"; }
        else if (++nodes > MAX_TRAVERSE_NODES) { count.n++; dst[cleanKey] = "[omitted: peer data exceeded safe node limit]"; }
        else {
          const child = Array.isArray(x) ? new Array(x.length) : {};
          dst[cleanKey] = child;
          const nextAnc = new Set(ancestors);
          nextAnc.add(x);
          stack.push({ src: x, dst: child, depth: depth + 1, ancestors: nextAnc });
        }
      }
    }
  }
  return root;
}

// ------------------------------------------------------------------ the gate
// A12-03: include all state-changing, session, seller, wallet, and batch control tools under L-01 taint gating.
const TAINT_GATED = new Set(["run_job", "run_batch", "run_bundle", "host_session_start", "host_session_exec", "host_session_stop", "challenge_job", "rate_job", "quality_prefs", "set_ask", "seller_set_price", "seller_start", "seller_stop", "seller_pause", "seller_resume", "enable_hosting", "disable_hosting", "start_earning", "worker_start", "set_spend_caps", "withdraw", "seller_withdraw", "batch_cancel", "wallet_create", "verifier_timeout", "job_refund"]);
const SCANNED = { run_job: (a) => ({ args: a.args }), run_batch: (a) => ({ pieces: a.pieces }), run_bundle: (a) => ({ tasks: a.tasks, reserve_tasks: a.reserve_tasks }), host_session_exec: (a) => ({ argv: a.argv, command: a.command, stdin: a.stdin }), host_session_start: (a) => ({ env: a.env, command: a.command }), get_quote: (a) => ({ args: a.args }) };

export class AgentGate {
  /**
   * @param rt Runtime (wallet, env); o.approvals ApprovalServer (default: one per process); o.list tool list (for helper calls)
   */
  constructor(rt, { approvals = null, now = () => Date.now(), log = () => {} } = {}) {
    this.rt = rt;
    this.env = rt.env || process.env;
    this.approvals = approvals || approvalServer(this.env, { log });
    this.now = now;
    this.taint = null; // { at, tool, flags }
    this.spends = []; // { t, usd }
    this.grant = null; // { until, perUsd, hourlyUsd }
    this.running = new Map(); // approval id -> { tool, promise }
    this.autoUsd = num(this.env.COD_AGENT_AUTO_APPROVE_USD, 1);
    this.hourlyUsd = num(this.env.COD_AGENT_HOURLY_USD, 5);
  }
  // ---- owner passphrase sources (the verifier itself is unchanged: wallet.requireOwner / C.checkOwnerSecret)
  walletHasPass() {
    try { return !!(this.rt.wallet && this.rt.wallet.exists() && this.rt.wallet.policy().ownerSecretHash); } catch { return false; }
  }
  consentHash() {
    try { const c = C.read("consent.json", null, this.env); return (c && c.ownerSecretHash) || null; } catch { return null; }
  }
  hasPass() {
    return this.walletHasPass() || !!this.consentHash() || !!this.easyOwnerHash();
  }
  // Easy installer: the seller wallet / selling consent live outside the buyer home the MCP server runs in.
  easyLayout() {
    if (!this.env.COD_EASY_HOME) return null;
    return this.env.COD_EASY_HOME;
  }
  easyOwnerHash() {
    if (!this.easyLayout()) return null;
    try {
      const data = this.env.COD_EASY_HOME;
      for (const f of [path.join(data, "seller", "wallet", "wallet-policy.json"), path.join(data, "seller", "worker", "consent.json")]) {
        try {
          const j = JSON.parse(fs.readFileSync(f, "utf8"));
          if (j && j.ownerSecretHash) return j.ownerSecretHash;
        } catch {}
      }
    } catch {}
    return null;
  }
  /** Something was set up (a wallet or a selling consent) but no owner passphrase was chosen: it is created on the local page. */
  deferredOwner() {
    if (this.hasPass()) return false;
    try {
      if (this.rt.wallet && this.rt.wallet.exists()) return true;
    } catch {}
    if (this.easyLayout()) {
      try {
        const data = this.env.COD_EASY_HOME;
        return fs.existsSync(path.join(data, "seller", "wallet", "wallet.json")) || fs.existsSync(path.join(data, "seller", "worker", "consent.json"));
      } catch {}
    }
    return !!this.consentHash() || (() => { try { return !!C.read("consent.json", null, this.env); } catch { return false; } })();
  }
  async installOwnerPassphrase(pass) {
    if (this.hasPass()) throw Object.assign(new Error("An owner passphrase is already set"), { code: "passphrase_exists" });
    if (!pass || String(pass).length < 8) throw Object.assign(new Error("Choose an owner passphrase of at least 8 characters"), { code: "weak_passphrase" });
    if (this.easyLayout()) {
      const SU = await import("./easy/setup.js");
      const P = await import("./easy/paths.js");
      SU.installOwnerPassphrase(P.layout(this.env), String(pass), String(pass));
    }
    if (this.rt.wallet && this.rt.wallet.exists() && !this.rt.wallet.policy().ownerSecretHash) this.rt.wallet.setInitialOwnerPassphrase(String(pass));
    const c = (() => { try { return C.read("consent.json", null, this.env); } catch { return null; } })();
    if (c && !c.ownerSecretHash) {
      const h = C.hashOwnerSecret(String(pass));
      C.write("consent.json", { ...c, ownerSecretHash: h, ownerGuard: C.OS.freshGuard(h) }, this.env, { secret: true });
    }
    return true;
  }
  /**
   * Easy install: check the passphrase against the hash kept under COD_EASY_HOME, with the lockout record stored next to
   * that hash (seller consent.json via the shared verifier, or the seller wallet-policy.json guard).
   */
  verifyEasyPass(pass) {
    const data = this.env.COD_EASY_HOME;
    const sellerConsent = path.join(data, "seller", "worker", "consent.json");
    const policyFile = path.join(data, "seller", "wallet", "wallet-policy.json");
    const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch { return null; } };
    const c = readJson(sellerConsent);
    const pw = readJson(policyFile);
    if (c && c.ownerSecretHash && !(pw && pw.ownerSecretHash)) {
      const senv = { ...this.env, COD_WORKER_HOME: path.join(data, "seller", "worker") };
      return C.checkOwnerSecret(senv, pass, c.ownerSecretHash);
    }
    const p = readJson(policyFile);
    if (!p || !p.ownerSecretHash) return false;
    const res = C.OS.check(pass, p.ownerSecretHash, p.ownerGuard ?? null);
    if (res.guard) {
      try {
        fs.writeFileSync(policyFile, JSON.stringify({ ...p, ownerGuard: res.guard }, null, 2), { mode: 0o600 });
      } catch {
        throw Object.assign(new Error("Owner actions are refused: the passphrase lockout record could not be saved"), { code: "owner_guard_unwritable" });
      }
    }
    if (res.locked) throw Object.assign(new Error(`Owner actions are locked for ${res.locked} min after 5 wrong passphrases`), { code: "owner_locked" });
    return res.ok;
  }
  /** Throws owner_approval_required for a wrong passphrase (lockout counted by the existing verifier). */
  verifyPass(pass, what) {
    if (this.walletHasPass()) return this.rt.wallet.requireOwner(pass, what);
    const h = this.consentHash();
    if (h) {
      if (!C.checkOwnerSecret(this.env, pass, h)) throw Object.assign(new Error(what + " needs the owner passphrase"), { code: "owner_approval_required" });
      return;
    }
    if (this.easyOwnerHash() && this.verifyEasyPass(pass)) return;
    if (this.easyOwnerHash()) throw Object.assign(new Error(what + " needs the owner passphrase"), { code: "owner_approval_required" });
    // No passphrase hash could be checked (or none is set): never approve.
    throw Object.assign(new Error(what + " needs the owner passphrase"), { code: "owner_approval_required" });
  }
  // ---- spend accounting (A-01)
  hourSpent() {
    const t0 = this.now() - 3600e3;
    this.spends = this.spends.filter((s) => s.t >= t0);
    return this.spends.reduce((a, s) => a + s.usd, 0);
  }
  spendNeedsApproval(usd) {
    const g = this.grant && this.grant.until > this.now() ? this.grant : null;
    const per = g ? Math.max(this.autoUsd, g.perUsd) : this.autoUsd;
    const hourly = g ? Math.max(this.hourlyUsd, g.hourlyUsd) : this.hourlyUsd;
    if (!(usd >= 0) || !Number.isFinite(usd)) return "the amount is not known in advance";
    if (usd > per) return "a single spend of " + money(usd) + " is over the " + money(per) + " auto-approve limit";
    if (this.hourSpent() + usd > hourly) return "this spend would take the last hour's agent spending over " + money(hourly);
    return null;
  }
  async spendOf(name, a, list) {
    if (name === "run_job") {
      if (a.max_price_usd != null) return num(a.max_price_usd, NaN);
      // A-01: pin the default bid (market quote) so the approved amount is the cap the buyer uses
      const mq = list.find((t) => t.name === "market_quote");
      try {
        const q = mq ? await mq.run({ tool: a.tool, args: a.args, model: a.model, trusted_only: a.trusted_only }) : null;
        const v = q && (q.bidUsd ?? q.suggestedUsd ?? q.priceUsd);
        if (Number.isFinite(Number(v)) && Number(v) > 0) { a.max_price_usd = Number(v); return Number(v); }
      } catch {}
      return NaN;
    }
    if (name === "run_batch") return a.budget_usd != null ? num(a.budget_usd, NaN) : 0; // no budget: run_batch refuses it
    if (name === "run_bundle") return a.max_price_usd != null ? num(a.max_price_usd, NaN) : 0;
    if (name === "host_session_start") {
      const mins = num(a.minutes, 60);
      if (a.max_usd_per_minute == null) {
        const mq = list.find((t) => t.name === "market_quote");
        try {
          const { max_usd_per_minute, trusted_only, allow_sensitive, ...spec } = a;
          const q = mq ? await mq.run({ tool: "host", args: spec }) : null;
          const v = q && (q.bidUsd ?? q.priceUsd);
          if (Number.isFinite(Number(v)) && Number(v) > 0) { a.max_usd_per_minute = Number(v); return Number(v) * mins; }
        } catch {}
        return NaN;
      }
      return num(a.max_usd_per_minute, NaN) * mins;
    }
    return null; // not a priced spend
  }
  // ---- what each call needs
  async classify(name, a, list) {
    const env = this.env;
    const gv = await govClassify(this, name, a); // lane G
    if (gv !== undefined) return gv;
    // owner-only actions: always a page
    if (name === "set_payout_address") return { owner: "required", why: "changing the withdrawal address is owner-only", title: "Change the withdrawal (payout) address", details: [["New address", String(a.address || "")]], what: "Changing the withdrawal address", passArg: true };
    if (name === "export_key") return { owner: "required", why: "exporting the key is owner-only", title: "Export the wallet's private key to an owner-only file", details: [["Where", "a file in the node home on this PC (the key is never shown to the agent)"]], what: "Exporting the private key", passArg: true };
    if (name === "withdraw" || name === "seller_withdraw") return { owner: "if_set", why: "moving money out of the wallet is an owner action", title: (name === "seller_withdraw" ? "Withdraw from the SELLER wallet" : "Withdraw from the agent wallet") + " to the payout address", details: [["Amount", a.amount_usd != null ? money(a.amount_usd) : "everything"]], what: "Withdrawing" };
    if ((name === "start_earning" || name === "worker_start") && num(a.stake_usd, 0) > 0) return { owner: "required", why: "a stake deposit locks wallet money that can be slashed", title: "Deposit a provider stake of " + money(a.stake_usd), details: [["Stake", money(a.stake_usd)], ["Action", name]], what: "A stake deposit", passArg: true };
    if (name === "set_spend_caps" && this.raisesCaps(a)) return { owner: "required", why: "raising spend caps is owner-only", title: "Raise the agent's spend caps", details: Object.entries(capsOf(a)).filter(([, v]) => v != null).map(([k, v]) => [k, money(v)]), what: "Raising spend caps", exec: (pass) => this.rt.wallet.setCaps(capsOf(a), pass) };
    if (name === "enable_hosting") {
      const tainted = !!this.taint;
      const grant = (() => { try { const g = H.autonomy(env); return g.enabled && (g.scopes || []).includes("hosting"); } catch { return false; } })();
      if (tainted || !grant)
        return { owner: "required", hostingPass: true, why: tainted ? "A-03: the session read injected-looking peer text, so the agent autonomy grant does not apply; the owner must approve" : "enabling hosting needs the owner (no autonomy grant)", title: "Offer this PC for agent hosting", details: [["Limits", JSON.stringify(a.hosting || {})]], what: "Enabling hosting", passArg: true };
      return null;
    }
    // L-04 secrets leaving the PC
    if (SCANNED[name]) {
      const hits = scanSecrets(SCANNED[name](a));
      if (hits.length) {
        if (a.allow_sensitive !== true) throw Object.assign(new Error("Refused: the arguments look like they contain secrets (" + [...new Set(hits.map((h) => h.kind))].join(", ") + " at " + hits.slice(0, 5).map((h) => h.path).join(", ") + "). They would be sent to another peer. Remove them; if the owner really wants to send this, call again with allow_sensitive: true and the owner approves it on a local page."), { code: "sensitive_data", hits: hits.slice(0, 10) });
        return { owner: "if_set", why: "L-04: the arguments look like they contain secrets (" + [...new Set(hits.map((h) => h.kind))].join(", ") + ") and would be sent to another peer", title: "Send data that looks like a secret to another peer", details: [["Tool", name], ["Found", hits.slice(0, 10).map((h) => h.kind + " at " + h.path).join("; ")]], what: "Sending sensitive data", spend: await this.spendOf(name, a, list) };
      }
    }
    // A-01 spends and L-01 taint
    const spend = await this.spendOf(name, a, list);
    if (spend !== null) {
      const why = this.taint ? "L-01: the session read injected-looking peer text (" + this.taint.flags.join(", ") + " from " + this.taint.tool + "); spending needs the owner" : this.spendNeedsApproval(spend);
      if (why) return { owner: "if_set", why, title: "Let the agent spend " + (Number.isFinite(spend) ? "up to " + money(spend) : "an amount it could not price in advance") + " (" + name + ")", details: [["Tool", name], ["Up to", Number.isFinite(spend) ? money(spend) : "unknown"], ["Spent by the agent in the last hour", money(this.hourSpent())], ...(a.tool ? [["Job", String(a.tool) + (a.model ? " / " + a.model : "")]] : [])], what: "This spend", spend, grantOffer: Number.isFinite(spend) && !this.taint ? { label: "Also auto-approve agent spends up to " + money(Math.max(spend, this.autoUsd)) + " each (and " + money(Math.max(this.hourlyUsd, 4 * spend)) + " per hour) for the next 30 minutes", perUsd: Math.max(spend, this.autoUsd), hourlyUsd: Math.max(this.hourlyUsd, 4 * spend) } : null };
      return { record: spend };
    }
    if (this.taint && TAINT_GATED.has(name)) return { owner: "if_set", why: "L-01: the session read injected-looking peer text (" + this.taint.flags.join(", ") + " from " + this.taint.tool + "); changing settings or ratings needs the owner", title: "Let the agent run " + name, details: [["Tool", name], ["Arguments", JSON.stringify(a).slice(0, 600)]], what: "This action" };
    return null;
  }
  raisesCaps(a) {
    try {
      const cur = this.rt.wallet.policy().caps || {};
      return Object.entries(capsOf(a)).some(([k, v]) => v != null && !(Number(v) <= Number(cur[k])));
    } catch { return true; }
  }
  /** The output a tool returns, made inert, plus taint bookkeeping. */
  finish(name, out) {
    let o = markUntrusted(name, out);
    if (PEER_DATA_TOOLS.has(name) && o && typeof o === "object") {
      const c = { n: 0 };
      o = neutralizeImages(o, c);
      if (c.n) o = { ...o, _images_neutralized: c.n };
      if (Array.isArray(o._untrusted_flags) && o._untrusted_flags.length) {
        this.taint = { at: new Date(this.now()).toISOString(), tool: name, flags: o._untrusted_flags };
        o = { ...o, _session_tainted: "Spending and settings tools now need the owner's approval on a local page until the owner approves something." };
      }
    }
    return o;
  }
  /** Run one tools/call through the gate. */
  async call(t, args, list) {
    const name = t.name;
    const a = { ...(args || {}) };
    const hadPass = Object.prototype.hasOwnProperty.call(a, "owner_passphrase");
    delete a.owner_passphrase; // L-02: never accepted through the agent
    if (name === "approval_status") return this.status(a);
    const need = await this.classify(name, a, list);
    if (need && need.owner) {
      const hostingPass = !!need.hostingPass;
      const hasPass = hostingPass ? !!this.consentHash() : this.hasPass();
      const deferred = !hasPass && this.deferredOwner();
      if (need.owner === "required" && !hasPass && !deferred) {
        throw Object.assign(new Error(need.what + " needs the owner passphrase, and none is set on this PC. The owner sets it in the setup app (cod-worker consent); it is never typed into the chat."), { code: "owner_approval_required" });
      }
      const exec = async (pass, { grant }) => {
        // the tool itself verifies when it receives the passphrase (passArg / custom exec); otherwise check it here
        if (pass != null && !hostingPass && !need.passArg && !need.exec) this.verifyPass(pass, need.what);
        if (pass != null && hostingPass) {
          if (!H.ownerOk(this.env, pass)) throw Object.assign(new Error("wrong passphrase"), { code: "owner_approval_required" });
        }
        this.taint = null; // the owner looked at the session
        if (grant && need.grantOffer) this.grant = { until: this.now() + 30 * 60e3, perUsd: need.grantOffer.perUsd, hourlyUsd: need.grantOffer.hourlyUsd };
        if (Number.isFinite(need.spend)) this.spends.push({ t: this.now(), usd: need.spend });
        const runArgs = need.passArg && pass != null ? { ...a, owner_passphrase: pass } : a;
        const p = Promise.resolve().then(() => (need.exec ? need.exec(pass) : t.run(runArgs)));
        // quick owner actions finish on the page; long ones (jobs, sessions, start_earning) continue in the background
        const quick = ["set_payout_address", "export_key", "set_spend_caps", "enable_hosting", "withdraw", "seller_withdraw"].includes(name);
        if (quick) return this.finish(name, await p);
        p.catch(() => {});
        this.running.set(info.id, { name, promise: p.then((o) => this.finish(name, o), (e) => ({ status: "error", error: e.message, code: e.code })) });
        return { started: true, tool: name, note: "Running. The agent gets the result from approval_status." };
      };
      const info = await this.approvals.request({ action: name, title: need.title, details: [...need.details, ["Why approval is needed", need.why]], passphrase: need.owner, hasPassphrase: () => (hostingPass ? !!this.consentHash() : this.hasPass()), exec, grantOffer: need.grantOffer || null, createPassphrase: deferred, installPassphrase: deferred ? (p) => this.installOwnerPassphrase(p) : null });
      const res = pendingResult(info, { action: name, summary: need.title, why: need.why });
      if (deferred) {
        // The page lets whoever opens it choose the first passphrase, so its link is not handed to the agent: open it locally.
        delete res.url;
        let opened = false;
        try {
          const { openBrowser } = await import("./easy/wizard.js");
          opened = openBrowser(info.url) !== false;
        } catch {}
        res.message = "Approval pending: a local approval page " + (opened ? "was opened in the browser on this PC" : "is waiting on this PC") + ". No owner passphrase was set during setup, so the owner creates one there (typed twice) and approves: " + need.title + ". If no page opened, the owner opens Start menu > Compute on Demand Setup.";
        res.next = "Ask the owner to create the owner passphrase and approve on the local page on this PC. Do NOT ask for a passphrase in chat. Then call approval_status with approval_id.";
      }
      if (hadPass) res.note = "owner_passphrase is not accepted from the agent any more (it was ignored). The owner types it on the approval page only.";
      return res;
    }
    if (need && need.record != null && Number.isFinite(need.record)) this.spends.push({ t: this.now(), usd: need.record });
    const out = this.finish(name, await t.run(a));
    return hadPass && out && typeof out === "object" && !Array.isArray(out) ? { ...out, note_owner_passphrase: "owner_passphrase is not accepted from the agent (ignored)." } : out;
  }
  async status(a) {
    const id = String(a.approval_id || a.id || "");
    const v = await this.approvals.wait(id, Math.min(600, Math.max(0, num(a.wait_sec, 30))) * 1000);
    const run = this.running.get(id);
    const out = { ...v, session_tainted: this.taint ? { since: this.taint.at, flags: this.taint.flags, by: this.taint.tool } : false };
    if (v.status === "approved" && run) {
      const r = await Promise.race([run.promise, new Promise((res) => { const tt = setTimeout(() => res(null), Math.min(600, num(a.wait_sec, 30)) * 1000); tt.unref?.(); })]);
      if (r) { out.result = r; this.running.delete(id); } else out.result = { status: "running", note: "Still running; call approval_status again." };
    }
    return out;
  }
  /** The tool list as the agent sees it: no owner_passphrase anywhere, approval_status added. */
  tools(list) {
    const strip = (s) => {
      if (!s || typeof s !== "object") return s;
      const props = { ...(s.properties || {}) };
      delete props.owner_passphrase;
      const req = (s.required || []).filter((k) => k !== "owner_passphrase");
      return { ...s, properties: props, required: req };
    };
    const scanned = new Set(Object.keys(SCANNED));
    const out = list.map((t) => {
      const s = JSON.parse(JSON.stringify(strip(t.inputSchema) || { type: "object", properties: {} }).replace(/owner_passphrase/g, "the owner's approval (local page)"));
      if (scanned.has(t.name)) s.properties = { ...s.properties, allow_sensitive: { type: "boolean", description: "Only if the OWNER asked to send data that looks like a key/seed/token: the owner then approves it on a local page." } };
      const desc = String(t.description || "").replace(/\s*\(?(?:needs|requires?)[^.]*owner[_ ]passphrase[^.]*\.?\)?/gi, " Owner approval happens on a local page (link returned).").replace(/owner_passphrase/g, "owner approval");
      return { ...t, description: desc, inputSchema: s };
    });
    out.push({ name: "approval_status", description: "Status of an owner approval (approval_pending from another tool): pending / approved (with the tool's result) / denied / expired. Waits up to wait_sec (default 30). Also says whether this session is tainted by injected-looking peer text.", inputSchema: { type: "object", properties: { approval_id: { type: "string" }, wait_sec: { type: "integer" } }, required: ["approval_id"] }, run: async () => ({}) });
    return out;
  }
}
function capsOf(a) {
  return { dailySpendCapUsd: a.dailySpendCapUsd, maxJobUsd: a.maxJobUsd, allowanceCapUsd: a.allowanceCapUsd };
}
