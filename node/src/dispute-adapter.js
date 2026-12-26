// Lane N1 (wave 1): every contract-facing read/write the dispute keepers use, in ONE place.
//
// Lane C (contracts, in parallel) may change these ABIs. When it lands, rewire HERE (see PROGRESS.md "lane C rewiring"):
//   - C-05 re-seed: today assignVerifier() on a draw older than 256 blocks (blockhash = 0) WITHDRAWS the challenge
//     (escrow: _withdraw pays the provider) or LAPSES the appeal. So keepers must draw within SEED_HORIZON and must NOT
//     call a stale draw (that would trigger the bad outcome). After lane C re-seeds stale draws instead, set
//     STALE_DRAW_IS_HARMFUL = false and keepers call any pending draw (MAX_DRAW_AGE no longer matters).
//   - event / field names: VerifierDrawPending(id, seedBlock, attempt) on JobEscrow and VerdictAppeals;
//     challenges(id).{verifier, seedBlock, verifyDeadline, challengedAt}; appeals.rounds(id).{state, verifier, seedBlock, stage};
//     escrow.verdicts(id).{verifier, providerCorrect}; appeals.appealable(id) -> [ok, ...]; escrow.challenges(id).bond (appeal bond).
//   - launch guard / arbiter flow (D-decision "launch guard: yes") will add a state; disputeState() is where it shows up.
import { ethers } from "ethers";
import { JOB_STATUS, logs } from "./chain.js";

export const SEED_HORIZON = 256; // EVM blockhash window
export const STALE_DRAW_IS_HARMFUL = true; // default for sets WITHOUT the lane C re-seed (older chain.json)
/** Lane G rewiring: sets deployed with lane C's C-05 re-seed carry chain.json "staleDrawReseeds": true; for them a stale
 *  draw re-seeds (no withdraw / lapse), so keepers call any pending draw. c = contracts(cfg, ...) (carries the flag). */
export function staleDrawHarmful(c) {
  return !(c && c.staleDrawReseeds === true);
}
/** C-16: while the L2 sequencer feed reports a recent restart, deadline-sensitive calls revert "sequencer grace". That is
 *  not a failure: retry later (the grace ends on its own). */
export function isSequencerGrace(e) {
  return /sequencer grace/.test(String((e && (e.shortMessage || e.reason || e.message)) || e || ""));
}
export function retryLaterError(e) {
  return Object.assign(new Error("L2 sequencer grace period (it restarted recently): deadlines are paused; retry later"), { code: "retry_later", cause: e });
}
export const MAX_DRAW_AGE = Number(process.env.COD_KEEPER_MAX_AGE ?? 250); // blocks; keep a margin under SEED_HORIZON

/** A pending verifier draw: { kind: "escrow" | "appeal", id, seedBlock } or null. */
export async function pendingDraw(c, kind, id) {
  if (kind === "appeal") {
    if (!c.appeals) return null;
    const r = await c.appeals.rounds(id);
    if (Number(r.state) !== 1 || r.verifier !== ethers.ZeroAddress || !(r.seedBlock > 0n)) return null;
    return { kind, id: BigInt(id), seedBlock: Number(r.seedBlock) };
  }
  const j = await c.escrow.jobs(id);
  if (JOB_STATUS[Number(j.status)] !== "Challenged") return null;
  const ch = await c.escrow.challenges(id);
  if (ch.verifier !== ethers.ZeroAddress || !(ch.seedBlock > 0n)) return null;
  return { kind, id: BigInt(id), seedBlock: Number(ch.seedBlock) };
}
/** VerifierDrawPending events in [from, to] on the escrow and (if deployed) the appeals contract. */
export async function drawEvents(c, from, to) {
  const out = [];
  const es = await logs(c.escrow, c.escrow.filters.VerifierDrawPending(), from, to);
  for (const e of es) out.push({ kind: "escrow", id: e.args.id ?? e.args[0], seedBlock: Number(e.args.seedBlock ?? e.args[1]) });
  if (c.appeals) {
    const as = await logs(c.appeals, c.appeals.filters.VerifierDrawPending(), from, to);
    for (const e of as) out.push({ kind: "appeal", id: e.args.id ?? e.args[0], seedBlock: Number(e.args.seedBlock ?? e.args[1]) });
  }
  return out;
}
/** Send the draw. gas = GasRouter (relays for gasless wallets) or null (c's signer pays). Simulates first. */
export async function callDraw(c, gas, kind, id) {
  const fn = kind === "appeal" ? c.appeals.assignVerifier : c.escrow.assignVerifier;
  await fn.staticCall(id); // "draw next block" / already drawn -> throws, nothing sent
  if (gas) return kind === "appeal" ? gas.appealAssignVerifier(id) : gas.assignVerifier(id);
  const est = await fn.estimateGas(id);
  const tx = await fn(id, { gasLimit: est + 32n * 12000n + 150000n });
  await tx.wait();
  return tx;
}
/** Everything the buyer's dispute keeper needs about one disputed job. */
export async function disputeState(c, id) {
  const j = await c.escrow.jobs(id);
  const status = JOB_STATUS[Number(j.status)];
  const out = { id: BigInt(id), status, provider: j.provider, buyer: j.buyer, amount: j.amount };
  if (status === "Challenged") {
    const ch = await c.escrow.challenges(id);
    Object.assign(out, { verifier: ch.verifier === ethers.ZeroAddress ? null : ch.verifier, seedBlock: Number(ch.seedBlock), verifyDeadline: Number(ch.verifyDeadline), challengedAt: Number(ch.challengedAt), bond: ch.bond });
  }
  if (status === "Resolved") {
    const v = await c.escrow.verdicts(id).catch(() => null);
    if (v && v.verifier !== ethers.ZeroAddress) out.verdict = { verifier: v.verifier, providerCorrect: !!v.providerCorrect };
    if (c.appeals) {
      const r = await c.appeals.rounds(id).catch(() => null);
      if (r) out.appeal = { state: Number(r.state), stage: Number(r.stage), verifier: r.verifier === ethers.ZeroAddress ? null : r.verifier, seedBlock: Number(r.seedBlock), appellant: r.appellant ?? null };
      const ap = await c.appeals.appealable(id).catch(() => null);
      out.appealable = !!(ap && ap[0]);
      const ar = await arbiterRuling(c, id).catch(() => null);
      if (ar) { out.arbiter = ar; out.decidedBy = "arbiter"; }
    }
  }
  return out;
}
/** D1 launch guard: the arbiter's ruling on a job (VerdictAppeals ArbiterRuled), or null. */
export async function arbiterRuling(c, id) {
  if (!c.appeals || !c.appeals.filters.ArbiterRuled) return null;
  const from = c.fromBlock || Math.max(0, (await (c.appeals.runner.provider || c.appeals.runner).getBlockNumber()) - 50000); // chain.json deployBlock, else the last ~50k blocks
  const ev = await logs(c.appeals, c.appeals.filters.ArbiterRuled(id), from, "latest");
  const e = ev[ev.length - 1];
  if (!e) return null;
  return { arbiter: e.args.arbiter, providerCorrect: !!e.args.providerCorrect, overturned: !!e.args.overturned, slashed: e.args.slashed, tx: e.transactionHash };
}
/** Has the launch guard (arbiter) been ended for this set? */
export async function launchGuardEnded(c) {
  if (!c.appeals || !c.appeals.filters.LaunchGuardEnded) return null;
  const ev = await logs(c.appeals, c.appeals.filters.LaunchGuardEnded(), c.fromBlock || 0, "latest");
  return ev.length > 0;
}
/** Appeal bond (today: the challenge bond) and the appeal call. */
export async function appealBond(c, id) {
  return (await c.escrow.challenges(id)).bond;
}
export async function sendAppeal(c, cfg, id) {
  const bond = await appealBond(c, id);
  await (await c.usdc.approve(cfg.appeals, bond)).wait();
  const est = await c.appeals.appeal.estimateGas(id);
  const tx = await c.appeals.appeal(id, { gasLimit: est + 150000n });
  await tx.wait();
  return { tx, bond };
}
/** Escrow job as seen at a block (C-17 / W-03 checks). */
export async function jobAt(escrow, id, blockTag) {
  const j = await escrow.jobs(id, { blockTag });
  return { status: JOB_STATUS[Number(j.status)], resultHash: j.resultHash, provider: j.provider, amount: j.amount };
}
