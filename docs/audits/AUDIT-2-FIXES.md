# Audit round 2: fixes (branch redteam-fixes-2)

Findings: docs/audits/AUDIT-2.md. Every PoC in contracts/test/audit2 and node/test/audit2 keeps its attack steps and now asserts that the attack is **BLOCKED**. Rule changes are summarised in governance-design.md section 16.

Commits (base e9e4679):
- 7a6cd1e: imported the audit-2 PoCs and report (audit-2 @ 99315af)
- b3fd416: review/hunt sandbox (A2-07, A2-18)
- 87f1e0a: governance contracts (A2-01/02/03/04/05/06/08/11/12/17) plus updated older tests
- 1d530a1, bf1450d: node (A2-09, A2-10, A2-13 verifier) and ABIs
- the final commit: lifecycle hunter phase (the proposal id is predicted so the slow sandbox runs happen before the review window) and docs

| Finding | Fix | Commit | Regression test |
|---|---|---|---|
| A2-07 (High) sandbox bypass | The tree is copied to a fresh stage: symlinks and special files refuse the run, every dotfile (.env, .git) is dropped, and size is capped. The FOUNDRY_* safety env is forced and wins over dotenv. --config-path points at the sanitized toml. solc is forced. Each run gets a fresh output dir, and the hunter cache is gone. The hunter proof is written into the stage, not the tree. A tree inside COD_HOME, ~/.cod-node, ~/.ssh or ~/.foundry/keystores is refused, and no host home is mounted. | b3fd416 | node/test/audit2/a2-07-sandbox-bypass.test.js (4 tests); gov-sandbox.test.js |
| A2-18 sandbox resources | Sized tmpfs for /tmp (512 MB), HOME (16 MB) and /work (2 GB). prlimit caps CPU seconds (4× the timeout) and file size (1 GB), plus nice 10. | b3fd416 | a2-07 tests (runs inside the limits) |
| A2-04 (High) revoked registry keeps its power | ParamRegistry.unwire(reg) is permissionless once !isUsable(reg) and refused for the bootstrap registry. StakeSnapshot.removeRegistry: a removed registry's record() only removes power, purge(reg, wallet) is permissionless, and a removed registry can never be re-added. | 87f1e0a | Audit2Residual test_A2_04_flagged_registry_unwired_and_purged_BLOCKED |
| A2-12 8-slot limit | removeRegistry frees the slot | 87f1e0a | same test (registryCount drops) |
| A2-02 raw quorum denominator | totalAt sums min(per-wallet stake across registries, POWER_CAP), the same cap as votes | 87f1e0a | Audit2Gov test_A2_02_capped_denominator_G_quorum_reachable_BLOCKED; Audit2Residual test_A2_02_total_is_capped_per_wallet_BLOCKED |
| A2-03 S-class raises of remedy-path times | Only REVIEW_S, VOTE_S, TL_T0, TL_T1 and FLAG_WINDOW raises stay class S; everything else is class G. The order rule 3×SWING ≤ VOTE_S bounds the total swing extension in absolute time. | 87f1e0a | Audit2Gov test_A2_03_remedy_path_raises_are_class_G_BLOCKED; Audit2Residual test_A2_03b_swing_raise_class_G_and_bounded_BLOCKED |
| A2-01 slot squatting | No-op setTime and ParamRegistry.set are refused. A revoke must name an endorsed entry. Revoke-only batches are not counted. A defeat below the class quorum loses half the bond and puts that proposer on a per-class COOLDOWN, so no same-block re-open. Slots free lazily. | 87f1e0a | Audit2Gov test_A2_01a_G_slot_squat_BLOCKED, test_A2_01a_slot_frees_without_settle, test_A2_01b_revoke_only_cannot_squat_R_slots_BLOCKED |
| A2-08 unsettled proposals inflate bonds | _prune settles ended proposals of the class at propose time (bounded list ≤ 5) | 87f1e0a | Audit2Gov test_A2_08_unsettled_proposals_do_not_inflate_bond_BLOCKED |
| A2-06 RT2-01b tie | challenged() requires confirmers > passers. On a tie the passers are canonical. The bounty is paid only if the challenge stands at the end of the vote, and claimHunt is open only after the vote. | 87f1e0a | Audit2Hunt test_A2_06_three_colluders_tie_is_not_a_challenge_BLOCKED, test_A2_06_majority_confirmers_still_challenge |
| A2-10 single-RPC state | GovClient.reader/decode reads get/rule/times on both RPCs at the same block and compares the proposal class on both. A mismatch makes the vote abstain. decide() never auto-yeses without a completed stateCheck. | 1d530a1 | node/test/audit2/a2-10-policy-single-rpc-state.test.js (2 tests) |
| A2-11 legacy pauser | ParamRegistry.adopt clears the escrow's and registry's pauser; setPauser stays non-governable | 87f1e0a | Audit2Deploy test_A2_11_legacy_pauser_cleared_on_adopt_BLOCKED |
| A2-17 deploy ordering | deployGovernance asserts admin()==0 on all 5 governance contracts, ParamRegistry ownership, and pauser()==0 | 87f1e0a | Audit2Deploy (admin asserts); lifecycle deploy phase |
| A2-09 approval page from local scripts | A Deny is not final: the owner can still approve with the passphrase until expiry, and a deny never reaches the verifier. Wrong passphrases on the page are throttled at 3 per 15 min, below owner-secret's 5-try lockout. | 1d530a1 | node/test/audit2/a2-09-approval-origin.test.js |
| A2-05 self-flag squat | proposeFlag refuses the target's own proposer | 87f1e0a | Audit2Gov test_A2_05_self_flag_refused_BLOCKED |
| A2-13 Ed25519 small-order keys | PeerKeyVerifier rejects A or R with y ≥ p or y in the 8-torsion set | 1d530a1 | node/test/audit2/a2-ed25519-diff.test.js (all 8 torsion points, plus identity and non-canonical identity) |
| A2-14 accounting edge cases | Documented, not changed: dust-stake minimums (votes are weight-capped; minimums count wallets), uint8 tallies (256 reviewers), one deposit backing many attestations, stuck fees with no reviewers, and the handOver rule comparison. | — | analysis |
| A2-15 keeper reroll | Documented: run independent keepers. assignVerifier is permissionless; the reroll bound is maxVerifierAttempts. | — | analysis |
| A2-16 peer-id squatting | Documented: no relayable bindPeerWithSig yet, and buyers do not rank peerProven first yet. A squatter can deny a listing but cannot redirect payment. | — | analysis |

## Residuals

- A2-04: weight minted by a malicious registry *before* it is revoked still counts on proposals snapshotted before someone purges it, though it needs the full stake age. There is no per-registry cap, because one would also cap honest migration stake.
- A2-06: a real bug proof now needs more independent confirmers than there are passers. 3 honest confirmers against 3 colluding passers do not bump the class; 4 do.
- A2-01: a squatter with 4+ colluding verifiers can rotate proposers, but each low-turnout cycle now costs half a bond (500 USDC for G), and the slot frees itself at the end of each cycle.
- A2-05: a sock-puppet wallet can still self-flag; a defeated flag's bond still goes to the target's proposer.
- A2-09: local malware can still deny (non-final) and use up the page's 3-try window, which is a 15-minute page-only DoS. The CLI and setup app are not locked.
- A2-07: hunter and reviewer runs recompile the whole tree every time (no cache), about 4 minutes per run on the core contracts.
- A2-14, A2-15, A2-16: as above.

## Verification (2026-12-12)

- **forge** (no-match RedTeamGasTest): 715 passed, 0 failed. This includes contracts/test/audit2 (Gov 8, Residual 3, Hunt 2, Deploy 1, Escrow 2) and the redteam suites.
- **RedTeamGas** with --isolate: 5 passed.
- **node npm test**: 346 tests. 340 pass, 0 fail, 5 skipped, and 1 todo (the pre-existing audit#7).
- **node test:redteam**: 6 of 6 pass.
- **node test/audit2**: 8 of 8 pass.
- **root npm test**: 129 tests. 128 pass, 1 skipped.
- **Demos**: node scripts/demo.js passed (83 checks); root npm run demo passed (40 checks).
- **Lifecycle on anvil**:
  - The default phases all pass: LC-1/2/3, forgeRun 720 inside the sandbox, the appeals, live RT, and the pilot vote.
  - PHASES=deploy,people,hunter passes: the G10 control and the G10 hunter proof.
- **Sizes** (deployed bytes, limit 24,576): Governor 22,399; JobEscrowV2 20,228; JobEscrow 20,189; ParamRegistry 20,032; ProviderRegistry 17,125; VerdictAppeals 14,220; ReviewerBook 14,154; EscrowDisputes 13,462; PeerKeyVerifier 13,552; ReleaseRegistry 5,438; StakeSnapshot 5,152; QualityRatings 4,716; Timelock 2,390; Reputation 2,388.
