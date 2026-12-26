// Automated hunt-proof confirmation (G-10, A3-08/A4-02/A5-01 wiring). After the review phase (hunts final), a reviewer
// node re-runs the published proof packages it has (fetched by the operator from each hunt's ref into
// <home>/hunt-packages/), in reviewProofs order, with every input read from chain (GovClient.proofContext). A confirmed
// proof turns this reviewer's revealed PASS into a confirming fail (ReviewerBook.revokePass). Nothing here asks a model.
import fs from "node:fs";
import path from "node:path";
import { reviewProofs, loadPackage } from "./hunter.js";
import { ALL_PASS } from "./reviewer.js";

/** Proof packages for one proposal from a directory (bad / foreign files are skipped). */
export function loadPackagesFor(dir, proposalId) {
  const out = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return out; }
  for (const f of files) {
    try {
      const p = loadPackage(path.join(dir, f));
      if (String(p.proposalId).toLowerCase() === String(proposalId).toLowerCase()) out.push(p);
    } catch {}
  }
  return out;
}

/**
 * Re-run the proofs for proposal id and, when one is confirmed and this reviewer revealed a pass, revoke the pass with it.
 * gc: GovClient (signer); dirs: { currentDir, proposedDir } of the reviewer pipeline; pkgDir: where packages are.
 * Returns { ran, confirmed, proofHash?, revoked?, skipped, rejected, why? }.
 */
export async function confirmProofs({ gc, id, dirs, pkgDir, run, now, budgetMs } = {}) {
  const stored = gc.storedReview(id);
  if (!stored) return { confirmed: false, why: "this node has no review of " + id };
  if (stored.revoked) return { confirmed: false, alreadyRevoked: true, proofHash: stored.evidenceHash, why: "this node already revoked its pass with " + stored.evidenceHash };
  if (stored.bits !== ALL_PASS) return { confirmed: false, why: "this node already failed the proposal; nothing to revoke" };
  const pkgs = loadPackagesFor(pkgDir, id);
  if (!pkgs.length) return { confirmed: false, ran: [], why: "no proof packages for this proposal in " + pkgDir };
  const ctx = await gc.proofContext(id);
  const base = { bits: stored.bits, pass: true, evidence: [], ...(stored.buildMs ? { buildMs: stored.buildMs } : {}) };
  const r = await reviewProofs(base, pkgs, { currentDir: dirs.currentDir, proposedDir: dirs.proposedDir, ...(run ? { run } : {}), ...(now ? { now } : {}), ...(budgetMs ? { budgetMs } : {}), ...ctx });
  const out = { ran: r.ran, skipped: r.skipped, rejected: r.rejected, owned: r.owned, confirmed: !!r.confirmed };
  if (!r.confirmed) return out;
  const tx = await gc.revokePass(id, r.evidenceHash);
  return { ...out, proofHash: r.evidenceHash, revoked: tx, why: r.why };
}
