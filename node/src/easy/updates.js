// Easy app release updates (governance ReleaseRegistry -> ReleaseAdopter -> the owner's local setup page).
//
// When this network's chain.json names a governance ReleaseRegistry (chain.governance.releases), the background seller
// looks for a newer endorsed node release every so often, on two independent RPCs. ReleaseAdopter applies its rules
// (two RPCs agree, endorsed, activation + this node's ring delay, anti-rollback, artifact + manifest hash, allowed
// hosts / install scripts) and only STAGES a verified download. It never applies anything by itself here: the policy is
// always "ask", and the adopter gets no approval channel of its own.
//
// The owner decides on the local setup page (Start menu > Compute on Demand Setup), which only the owner opens. The
// decision is written to <data>/updates/decision.json; the background seller applies an approved, still-staged release
// (ReleaseAdopter.adopt: records it, health check, rollback on failure). Chat / MCP tools only get the read-only status
// below: version, hash, state. No link, token or path is ever returned to the agent.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ReleaseAdopter, registryReader } from "../gov/adopter.js";
import { readJson, writeJson } from "./paths.js";

export const UPDATE_CHECK_MS = Number(process.env.COD_EASY_UPDATE_CHECK_MS) > 0 ? Number(process.env.COD_EASY_UPDATE_CHECK_MS) : 6 * 3600e3;
const OWNER_PAGE = "Start menu > Compute on Demand Setup";
const PENDING_STATES = ["awaiting_owner", "declined_by_owner", "available_not_downloaded"];

export const updatesDir = (L) => path.join(L.data, "updates");
const statusFile = (L) => path.join(updatesDir(L), "status.json");
const decisionFile = (L) => path.join(updatesDir(L), "decision.json");
const lc = (s) => String(s || "").toLowerCase();

/** Release version of the installed app: an adopted release, else network.json releaseVersion, else
 *  major*10000 + minor*100 + patch of node/package.json (0.2.0 -> 200). */
export function installedReleaseVersion(L, net) {
  const cur = readJson(path.join(updatesDir(L), "current.json"), null);
  if (cur && Number(cur.version) > 0) return Number(cur.version);
  if (net && Number(net.releaseVersion) > 0) return Number(net.releaseVersion);
  try {
    const [a, b, c] = String(JSON.parse(fs.readFileSync(path.join(L.appRoot, "node", "package.json"), "utf8")).version || "0.0.0").split(".").map((x) => parseInt(x, 10) || 0);
    return a * 10000 + b * 100 + c;
  } catch {
    return 0;
  }
}

export const updatesConfigured = (net) => !!(net && net.chain && net.chain.governance && net.chain.governance.releases);

/** Owner-facing release label: 203 -> "0.2.3", already-semver values stay unchanged. */
export function formatReleaseVersion(v) {
  if (v == null || v === "") return v;
  const s = String(v);
  if (/^\d+\.\d+\.\d+$/.test(s)) return s;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) return s;
  return `${Math.floor(n / 10000)}.${Math.floor((n % 10000) / 100)}.${n % 100}`;
}

/** Two independent RPC readers of the ReleaseRegistry (the adopter refuses fewer). */
async function chainReaders(net, env) {
  const { ethers } = await import("ethers");
  const { ABI } = await import("../gov/decode.js");
  const { rpcUrlsOf, mainnetAllowed } = await import("../chain.js");
  const urls = [...new Set([...rpcUrlsOf(net.chain, env), ...(net.chain.crossCheckRpc ? [net.chain.crossCheckRpc] : [])])];
  if (urls.length < 2) throw Object.assign(new Error("release checks need two independent RPCs (chain.json rpcUrl + crossCheckRpc)"), { code: "one_rpc" });
  const id = Number(net.chainId);
  // a reviewed mainnet build (network.json releaseChannel "mainnet") opts in itself; the environment alone never does
  if (id === 8453 && !net.mainnet && !mainnetAllowed(id, env)) throw new Error("Base mainnet is off for this install");
  return urls.slice(0, 2).map((u) => registryReader(new ethers.Contract(net.chain.governance.releases, ABI.ReleaseRegistry, new ethers.JsonRpcProvider(u, id, { staticNetwork: true }))));
}

const MAX_ARTIFACT = 512 * 1024 * 1024;
/** Download from the release mirrors in network.json (https only). Each mirror serves
 *  <base>/<artifactHash without 0x>.json = { artifactBase64, manifest: { hosts, installScripts } }.
 *  The adopter checks the hash, so a bad mirror only makes the download fail. */
export function mirrorFetch(net, { fetchFn = globalThis.fetch } = {}) {
  const mirrors = (Array.isArray(net.releaseMirrors) ? net.releaseMirrors : []).map(String).filter((u) => /^https:\/\/[^\s]+$/.test(u)).slice(0, 8);
  return async (rel) => {
    if (!mirrors.length) throw new Error("no release mirrors are configured (network.json releaseMirrors)");
    let last = "";
    for (const m of mirrors) {
      try {
        const r = await fetchFn(m.replace(/\/$/, "") + "/" + lc(rel.artifactHash).replace(/^0x/, "") + ".json", { signal: AbortSignal.timeout(120000) });
        if (!r.ok) { last = "HTTP " + r.status; continue; }
        const j = await r.json();
        const artifact = Buffer.from(String(j.artifactBase64 || ""), "base64");
        if (!artifact.length || artifact.length > MAX_ARTIFACT) { last = "empty or too large artifact"; continue; }
        return { artifact, manifest: j.manifest && typeof j.manifest === "object" ? j.manifest : {} };
      } catch (e) {
        last = e.message;
      }
    }
    throw new Error("no release mirror answered (" + last + ")");
  };
}

function nodeId(L) {
  const f = path.join(updatesDir(L), "node-id");
  try {
    const v = fs.readFileSync(f, "utf8").trim();
    if (v) return v;
  } catch {}
  const id = crypto.randomBytes(16).toString("hex");
  fs.mkdirSync(updatesDir(L), { recursive: true, mode: 0o700 });
  fs.writeFileSync(f, id, { mode: 0o600 });
  return id;
}

function stagedMatches(staged, d) {
  return !!(staged && d && Number(d.version) === Number(staged.version) && lc(d.artifactHash) === lc(staged.artifactHash));
}

/**
 * One background check. deps (tests): readers, fetch, now, health. Returns the status record that was written.
 * Applies an owner approval recorded by the setup page, and only then.
 */
export async function checkUpdates(L, net, { readers, fetch, now, health, env = process.env, log = () => {} } = {}) {
  const checkedAt = new Date().toISOString();
  if (!updatesConfigured(net)) return { configured: false, state: "not_configured", checkedAt };
  const currentVersion = installedReleaseVersion(L, net);
  let st;
  try {
    const rd = readers || (await chainReaders(net, env));
    const adopter = new ReleaseAdopter({
      readers: rd,
      fetch: fetch || mirrorFetch(net),
      approvals: null, // no approval page of its own: the owner decides on the setup page
      policy: { patch: "ask" }, // never auto-apply, not even patch releases
      dir: updatesDir(L),
      nodeId: nodeId(L),
      currentVersion,
      allowedHosts: Array.isArray(net.releaseHosts) ? net.releaseHosts.map(String) : [],
      allowedInstallScripts: [],
      ...(now ? { now } : {}),
      health: health || (async (s) => fs.existsSync(path.join(s.dir, "artifact"))),
      log,
    });
    let r = await adopter.check();
    let decision = readJson(decisionFile(L), null);
    // an approval counts only for the exact staged release (same version and hash) that is still pending
    if (r.status === "approval_needed" && stagedMatches(adopter.staged, decision) && decision.decision === "approve") {
      r = await adopter.adopt();
      fs.rmSync(decisionFile(L), { force: true });
      log("[updates] owner approved release v" + adopter.staged.version + ": " + r.status + (r.why ? " (" + r.why + ")" : ""));
      decision = null;
    }
    let state = r.status;
    if (r.status === "approval_needed") state = decision && Number(decision.version) === Number(r.version) && decision.decision === "decline" ? "declined_by_owner" : "awaiting_owner";
    if (r.status === "fetch_failed") state = "available_not_downloaded";
    st = { configured: true, state, currentVersion: adopter.currentVersion, checkedAt };
    if (r.version) st.version = Number(r.version);
    if (adopter.staged && r.status === "approval_needed") Object.assign(st, { artifactHash: lc(adopter.staged.artifactHash), staged: true });
    if (r.why && !["none", "up_to_date"].includes(r.status)) st.detail = String(r.why).slice(0, 300);
    if (state === "available_not_downloaded") {
      // tell the owner which release is endorsed (same two RPCs; they must agree)
      try {
        const [a, b] = await Promise.all(rd.map((x) => x.adoptable()));
        if (a && b && Number(a.version) === Number(b.version) && lc(a.artifactHash) === lc(b.artifactHash) && Number(a.version) > adopter.currentVersion) Object.assign(st, { version: Number(a.version), artifactHash: lc(a.artifactHash), staged: false });
      } catch {}
    }
  } catch (e) {
    st = { configured: true, state: "check_failed", currentVersion, detail: String(e.message).slice(0, 300), checkedAt };
  }
  fs.mkdirSync(updatesDir(L), { recursive: true, mode: 0o700 });
  writeJson(statusFile(L), st, { mode: 0o600 });
  return st;
}

function decisionStamp(L) {
  try {
    const s = fs.statSync(decisionFile(L));
    return s.mtimeMs + ":" + s.size;
  } catch {
    return "";
  }
}

/** Background loop for the seller process. Returns stop(). */
export function startUpdateChecks(L, net, { log = () => {}, everyMs = UPDATE_CHECK_MS, deps = {} } = {}) {
  if (!updatesConfigured(net)) return () => {};
  let stopped = false;
  const tick = () => {
    if (!stopped) checkUpdates(L, net, { log, ...deps }).catch((e) => log("[updates] check failed: " + e.message));
  };
  const first = setTimeout(tick, Math.min(5000, everyMs));
  first.unref?.();
  const t = setInterval(tick, everyMs);
  t.unref?.();
  // an approval given on the setup page is picked up quickly (the decision file changes), not at the next 6 h check
  let seen = decisionStamp(L);
  const w = setInterval(() => {
    const now = decisionStamp(L);
    if (now !== seen) {
      seen = now;
      tick();
    }
  }, 5000);
  w.unref?.();
  return () => {
    stopped = true;
    clearTimeout(first);
    clearInterval(t);
    clearInterval(w);
  };
}

/** Read-only status for the setup page, the CLI and chat tools. Never a link, token or file path. */
export function updateStatus(L, net = null) {
  const st = readJson(statusFile(L), null);
  if (!st) return { configured: net ? updatesConfigured(net) : null, state: net && !updatesConfigured(net) ? "not_configured" : "not_checked_yet" };
  const out = { configured: !!st.configured, state: st.state, currentVersion: st.currentVersion ?? null, checkedAt: st.checkedAt || null };
  if (st.version) out.pendingVersion = st.version;
  if (st.artifactHash) out.releaseHash = st.artifactHash;
  if (st.detail) out.detail = st.detail;
  if (PENDING_STATES.includes(st.state)) {
    const d = readJson(decisionFile(L), null);
    out.pending = true;
    out.staged = !!st.staged;
    if (d && Number(d.version) === Number(st.version)) out.ownerDecision = d.decision;
    out.note = st.staged
      ? "A new release is ready. The owner approves or declines it on the local setup page (" + OWNER_PAGE + "). Nothing is installed without that approval."
      : "A new release is endorsed on chain but is not downloaded and verified yet. The owner decides on the local setup page (" + OWNER_PAGE + ").";
  }
  return out;
}

/** Owner decision, called only by the local setup page (which checks its page token and the owner passphrase if set). */
export function recordDecision(L, { version, decision } = {}) {
  const err = (m, code) => Object.assign(new Error(m), { code });
  if (!["approve", "decline"].includes(decision)) throw err("decision must be approve or decline", "bad_decision");
  const st = readJson(statusFile(L), null);
  if (!st || !PENDING_STATES.includes(st.state)) throw err("No update is waiting for a decision", "no_pending_update");
  if (Number(version) !== Number(st.version)) throw err("That update is no longer the pending one; reload the page", "stale_update");
  if (decision === "approve" && !st.staged) throw err("This release is not downloaded and verified yet, so it cannot be approved", "not_staged");
  writeJson(decisionFile(L), { version: Number(st.version), artifactHash: st.artifactHash || null, decision, at: new Date().toISOString() });
  return { version: Number(st.version), decision, note: decision === "approve" ? "Approved. The background seller applies it within a few seconds while it is running, otherwise the next time it checks." : "Declined. This release will not be installed." };
}
