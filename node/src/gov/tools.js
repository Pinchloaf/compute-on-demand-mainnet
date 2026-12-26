// Lane G MCP tools (design 7.1), registered through the existing AgentGate. Rules:
//  - governance_status: read; the description / evidence text is peer data (_untrusted, flags taint the session).
//  - governance_propose / governance_flag: the local approval page EVERY time (bond + fee); the page shows the
//    code-decoded payload, never the author's prose.
//  - governance_vote: automatic only when the owner's policy (gov-policy.json) says so for this proposal and the session
//    is untainted; otherwise the approval page. Releases are never auto-yes.
//  - governance_attest: takes ONLY a proposal id. The reviewer programs compute the bits; there is no verdict argument.
//  - governance_adopt_release: release adoption through the adopter; the page is always shown (GD11).
import { ethers } from "ethers";
import { GovClient } from "./client.js";
import { decide, loadPolicy } from "./policy.js";
import { reviewSettings } from "./reviewer.js";
import { home } from "../context.js";
import fs from "node:fs";
import path from "node:path";
import * as hunter from "./hunter.js";
import { confirmProofs } from "./proofs.js";

const obj = (properties = {}, required = []) => ({ type: "object", properties, required });
const SUPPORT = { no: 0, against: 0, yes: 1, for: 1, abstain: 2 };

/** A10-02: resolve a relative file path strictly inside baseDir (blocks absolute paths, .., and escaping symlinks). */
function resolveContainedFile(baseDir, relPath) {
  if (typeof relPath !== "string" || !relPath || path.isAbsolute(relPath)) {
    throw Object.assign(new Error("template_file must be a relative path inside current_dir"), { code: "invalid_template_path" });
  }
  const realBase = fs.realpathSync(path.resolve(String(baseDir)));
  const realTarget = fs.realpathSync(path.resolve(realBase, relPath));
  const rel = path.relative(realBase, realTarget);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw Object.assign(new Error("template_file escapes current_dir"), { code: "invalid_template_path" });
  }
  if (!fs.statSync(realTarget).isFile()) {
    throw Object.assign(new Error("template_file must be a regular file"), { code: "invalid_template_path" });
  }
  return realTarget;
}

async function client(rt, write) {
  const chain = await rt.chain();
  const runner = write ? await rt.wallet.signer(chain) : chain;
  return new GovClient(rt.cfg, runner, { home: home(rt.env) });
}
async function find(gc, id) {
  const all = await gc.proposals();
  const p = all.find((x) => x.id.toLowerCase() === String(id).toLowerCase());
  if (!p) throw Object.assign(new Error("unknown proposal " + id), { code: "unknown_proposal" });
  return p;
}

export function govTools(rt) {
  return [
    { name: "governance_status", description: "Open governance proposals with the code-decoded payload (class, actions, bounds check, reviewer bits, votes, windows). Proposal text is untrusted peer data.", inputSchema: obj({ proposal_id: { type: "string" }, all: { type: "boolean" } }), run: async (a) => {
      const gc = await client(rt, false);
      const ps = a.proposal_id ? [await find(gc, a.proposal_id)] : await gc.proposals();
      const out = [];
      for (const p of ps.slice(-20)) {
        const s = await gc.summary(p);
        if (a.all || a.proposal_id || ["Review", "Voting", "Succeeded", "Queued"].includes(s.state)) out.push({ ...s, policy: decide(s, loadPolicy(home(rt.env)), { tainted: !!(rt.gate && rt.gate.taint) }) });
      }
      return { proposals: out };
    } },
    { name: "governance_propose", description: "Propose a governance batch (targets + calldata). Spends a bond and a review fee; the owner approves on a local page that shows the decoded actions.", inputSchema: obj({ targets: { type: "array", items: { type: "string" } }, datas: { type: "array", items: { type: "string" } }, description_hash: { type: "string" } }, ["targets", "datas"]), run: async (a) => (await client(rt, true)).propose(a.targets, a.datas, a.description_hash || ethers.ZeroHash) },
    { name: "governance_vote", description: "Vote on a proposal (yes / no / abstain). Automatic only if the owner's policy allows it; otherwise the owner approves on a local page.", inputSchema: obj({ proposal_id: { type: "string" }, support: { type: "string", enum: ["yes", "no", "abstain"] } }, ["proposal_id"]), run: async (a) => (await client(rt, true)).vote(a.proposal_id, SUPPORT[a.support || "abstain"]) },
    { name: "governance_attest", description: "Run the deterministic reviewer programs on a proposal and commit (or, in the vote phase, reveal) their result; in the vote phase it also re-runs published hunt proofs and revokes a pass a real proof breaks. Takes only the proposal id: the programs decide pass/fail, not the agent.", inputSchema: obj({ proposal_id: { type: "string" } }, ["proposal_id"]), run: async (a) => {
      const gc = await client(rt, true);
      const p = await find(gc, a.proposal_id);
      const s = await gc.summary(p);
      if (s.state === "Voting") {
        let revealed = null;
        try { revealed = await gc.revealReview(p.id); } catch (e) { if (!/already|no commit/i.test(String(e.shortMessage || e.message))) throw e; revealed = { note: "already revealed" }; }
        // A5 wiring: hunts are final now; re-run the published proofs this node has and revoke the pass if one is real
        const pipe = rt.govReviewer;
        const dirs = pipe && typeof pipe.proofDirs === "function" ? await pipe.proofDirs(p, s) : null;
        const proofs = dirs ? await confirmProofs({ gc, id: p.id, dirs, pkgDir: path.join(home(rt.env), "hunt-packages") }) : { confirmed: false, why: "no reviewer pipeline with proof directories (gov.reviewer.proofDirs)" };
        return { revealed, proofs };
      }
      if (s.state !== "Review") return { error: "not in review (" + s.state + ")" };
      if (s.decoded.kinds.some((k) => k === "contract_set" || k === "node_release")) {
        const pipe = rt.govReviewer; // a configured pipeline (build container, test runners); none = refuse rather than guess
        if (!pipe) return { error: "this node has no reviewer pipeline configured for releases (gov.reviewer in node.json)", code: "no_pipeline" };
        const r = await pipe(p, s);
        return { committed: await gc.commitReview(p.id, r), bits: r.bits, pass: r.pass, evidence: r.evidence };
      }
      const r = reviewSettings(s.decoded);
      return { committed: await gc.commitReview(p.id, r), bits: r.bits, pass: r.pass, evidence: r.evidence };
    } },
    { name: "governance_flag", description: "Flag an executed proposal as malicious within the flag window (spends a flag bond equal to its bond). Owner approval on a local page.", inputSchema: obj({ proposal_id: { type: "string" }, evidence_hash: { type: "string" } }, ["proposal_id", "evidence_hash"]), run: async (a) => (await client(rt, true)).flag(a.proposal_id, a.evidence_hash) },
    { name: "governance_hunt_search", description: "ADVISORY bounty-hunter search: a local LM Studio model (already installed; nothing is downloaded or reconfigured) drafts forge tests against the change in a proposal; forge runs them locally. A candidate is a proof only if it FAILS on the proposed tree and PASSES on the current tree. Writes a proof package to the node home; sends nothing to the chain.", inputSchema: obj({ proposal_id: { type: "string" }, current_dir: { type: "string", description: "contracts project at the currently live code" }, proposed_dir: { type: "string", description: "contracts project with the proposed change applied" }, template_file: { type: "string", description: "optional Solidity test template inside current_dir" }, model: { type: "string" }, llm_url: { type: "string", description: "local loopback LM Studio URL (http://127.0.0.1:<port>)" }, attempts: { type: "number" }, hint: { type: "string" } }, ["proposal_id", "current_dir", "proposed_dir"]), run: async (a) => {
      // A10-02: enforce loopback-only LLM URL and realpath containment for template_file inside current_dir.
      const base = hunter.assertLoopbackLlmUrl(a.llm_url || process.env.COD_LMS_URL || hunter.DEFAULT_LLM_URL);
      const currentDir = fs.realpathSync(path.resolve(String(a.current_dir)));
      const proposedDir = fs.realpathSync(path.resolve(String(a.proposed_dir)));
      if (!fs.statSync(currentDir).isDirectory() || !fs.statSync(proposedDir).isDirectory()) {
        throw Object.assign(new Error("current_dir and proposed_dir must be directories"), { code: "invalid_dir" });
      }
      const template = a.template_file ? fs.readFileSync(resolveContainedFile(currentDir, a.template_file), "utf8") : "";
      const model = hunter.pickModel(await hunter.listModels(base), a.model);
      const r = await hunter.search({ proposalId: a.proposal_id, currentDir, proposedDir, template, base, model, attempts: Math.min(Number(a.attempts) || 4, 8), hint: a.hint || "" });
      if (!r.found) return { found: false, tried: r.tried, note: r.why };
      const file = hunter.savePackage(path.join(home(rt.env), "hunts"), r.proof, { model });
      return { found: true, proof_hash: r.proof.proofHash, why: r.proof.why, package: file, next: "review the package, then call governance_hunt_submit (owner approval page)" };
    } },
    { name: "governance_hunt_submit", description: "Submit a saved hunter proof (its hash) to the review window of a proposal. Commits the proof hash first and reveals it a block later (front-running guard). Spends the hunt bond (the reviewer minimum deposit), lost if three independent reviewers do not confirm the proof; a confirmed hunt earns the review-fee bounty. Owner approval on a local page.", inputSchema: obj({ proposal_id: { type: "string" }, package: { type: "string" }, ref: { type: "string", description: "where reviewers fetch the proof package (git commit, IPFS, URL)" } }, ["proposal_id", "package"]), run: async (a) => {
      const pkg = hunter.loadPackage(a.package);
      if (String(pkg.proposalId).toLowerCase() !== String(a.proposal_id).toLowerCase()) return { error: "package is for another proposal" };
      return (await client(rt, true)).hunt(a.proposal_id, pkg.proofHash, a.ref || "");
    } },
    { name: "governance_adopt_release", description: "Check for an endorsed node release and, if this node's ring time has come and the download matches the on-chain hash, ask the owner to adopt it on a local page.", inputSchema: obj(), run: async () => {
      if (!rt.adopter) return { error: "release adoption is not configured on this node", code: "no_adopter" };
      return rt.adopter.check();
    } },
  ];
}

/** AgentGate hook: what each governance call needs. Returns undefined for non-governance tools. */
export async function govClassify(gate, name, a) {
  if (!name.startsWith("governance_")) return undefined;
  const rt = gate.rt;
  if (name === "governance_status" || name === "governance_attest" || name === "governance_adopt_release") return null; // adoption asks on its own page
  if (name === "governance_hunt_search") {
    // A10-02: require owner approval when the session is tainted by untrusted peer data (L-01).
    if (gate.taint) {
      const flags = Array.isArray(gate.taint.flags) ? gate.taint.flags.join(", ") : "tainted";
      const from = gate.taint.tool ? " from " + gate.taint.tool : "";
      return {
        owner: "if_set",
        why: "L-01: the session read injected-looking peer text (" + flags + from + "); running local hunt search needs the owner",
        title: "Run local bounty-hunter search for " + String(a.proposal_id || "").slice(0, 12) + "...",
        details: [
          ["Proposal", String(a.proposal_id || "")],
          ["Current dir", String(a.current_dir || "")],
          ["Proposed dir", String(a.proposed_dir || "")],
          ...(a.template_file ? [["Template file", String(a.template_file)]] : []),
          ...(a.llm_url ? [["LLM URL", String(a.llm_url)]] : []),
        ],
        what: "A bounty-hunter search",
      };
    }
    return null;
  }
  if (name === "governance_propose") {
    let dec = null;
    try { const gc = await client(rt, false); dec = await gc.decode(a.targets || [], a.datas || []); } catch {}
    return { owner: "if_set", why: "a governance proposal spends a bond and a review fee", title: "Submit a governance proposal", details: dec ? dec.actions.map((x, i) => ["Action " + (i + 1), x.summary || x.error]) : [["Actions", String((a.targets || []).length)]], what: "A governance proposal" };
  }
  if (name === "governance_hunt_submit") {
    let bond = "?";
    try { bond = ethers.formatUnits(await (await client(rt, false)).huntBond(), 6) + " USDC"; } catch {}
    let pkg = null;
    try { pkg = hunter.loadPackage(a.package); } catch {}
    return { owner: "if_set", why: "a hunt proof spends a bond that is lost unless reviewers confirm it", title: "Submit a bounty-hunter proof against " + String(a.proposal_id).slice(0, 12) + "...", details: [["Proposal", String(a.proposal_id)], ["Proof hash", pkg ? pkg.proofHash : "unreadable package"], ["What the proof shows", pkg ? pkg.why : "?"], ["Bond at risk", bond], ["Model opinion counts?", "No: reviewers must re-run the proof"]] };
  }
  if (name === "governance_flag") return { owner: "if_set", why: "a flag spends a flag bond", title: "Flag proposal " + String(a.proposal_id).slice(0, 12) + "... as malicious", details: [["Proposal", String(a.proposal_id)], ["Evidence hash", String(a.evidence_hash)]], what: "A flag" };
  if (name === "governance_vote") {
    let s = null;
    try { const gc = await client(rt, false); s = await gc.summary(await find(gc, a.proposal_id)); } catch {}
    const d = s ? decide(s, loadPolicy(home(rt.env)), { tainted: !!gate.taint, autoVotesToday: gate.govAutoVotes || 0 }) : { decision: "ask", why: "cannot read the proposal" };
    const want = a.support || (d.decision === "ask" ? "abstain" : d.decision);
    if (d.auto && d.decision === want) { gate.govAutoVotes = (gate.govAutoVotes || 0) + 1; a.support = want; return null; }
    return { owner: "if_set", why: "governance vote: " + d.why, title: "Vote " + want.toUpperCase() + " on a " + (s ? s.class : "governance") + " proposal", details: s ? [["Proposal", s.id], ...s.decoded.actions.map((x, i) => ["Action " + (i + 1), x.summary || x.error]), ["Reviewers", s.reviewers.pass + " pass / " + s.reviewers.fail + " fail" + (s.challenged ? " (CHALLENGED)" : "")], ["Policy", d.decision + ": " + d.why]] : [["Proposal", String(a.proposal_id)]], what: "This vote" };
  }
  return null;
}
