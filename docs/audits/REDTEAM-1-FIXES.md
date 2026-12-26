# Red team round 1: fixes (branch redteam-fixes-1)

Findings: docs/audits/REDTEAM-1.md. Each PoC in contracts/test/redteam and node/test/redteam keeps its attack steps and now asserts that the attack is **BLOCKED**.

Commits (base 48d3e8a):
- d57111b: escrow (RT3-01, RT3-02, RT5-01 sequencer hold)
- 17e1cbe: governance contracts (RT1-01..14, RT2-01/02/03, RT4-02, RT5-01, CHAIN A)
- 2500c1e: forge regression tests and updated gov tests
- 96c261b: node fixes (RT1-02 node side, RT1-05 client, RT1-15, RT1-16, RT1-17, RT2-04, RT3-03, RT3-04) and node PoCs flipped
- 1a59af7: reviewer build sandbox
- a86c048, c9fc96e: RT4-01 peer-key proof (contracts, node, e2e test)
- f167c9e: docs (governance-design section 15, this file)
- f079f31, 0d3cb2b and the final commit: lifecycle driver, sandbox config handling

| Finding | Fix | Commit | Regression test |
|---|---|---|---|
| RT1-01 proveMismatch on another action | proveMismatch only accepts a kind-1 endorse; compares against the canonical batch hash | 17e1cbe | RedTeam1 test_RT1_01_proveMismatch_other_action_BLOCKED |
| RT1-02 node vs contract build hash | One canonical hash: keccak256(abi.encode(bytes32[])) of all kind-1 initcode hashes, in batch order (ReviewerBook.canonicalBuildHash, reviewer.js canonicalBuildHash) | 17e1cbe, 96c261b | test_RT1_02_node_buildHash_matches_contract_BLOCKED |
| RT1-03/04 review slot squat | Reviewers must be aged verifiers and not the proposer; deposit locked at commit; no reviewer cap (slashPassers loops 16, then pull slashPasser); penalizeNoReveal | 17e1cbe | test_RT1_03_04_review_slot_squat_BLOCKED |
| RT1-05 hunt front-run / squat | Hunt commit-reveal bound to the hunter; no duplicate proofs; MAX_HUNTS = 2 per hunter, no global cap; bond = minDeposit; client.hunt commit-reveal | 17e1cbe, 96c261b | test_RT1_05_hunt_frontrun_and_squat_BLOCKED |
| RT1-06 release slot squat | Bond x(1 + open) for S/R; revoke-only R bypasses the cap; full forfeit when the proposer votes against its own unreviewed proposal | 17e1cbe | test_RT1_06_release_slots_squat_BLOCKED |
| RT1-07 maxJob to 1 | Steps checked at propose time; K_CAP lowering at most /2 per vote | 17e1cbe | test_RT1_07_maxJob_to_1_BLOCKED; GovRedTeam RT07c |
| RT1-08 + RT3-02 tip-recipient capture | TIP_RECIPIENT and SENTINEL are class G tier 3; slashed covers go to slashSink, fixed at construction | 17e1cbe, d57111b | test_RT1_08_tip_recipient_needs_class_G_BLOCKED; RedTeam3 test_RT3_02_captured_tip_recipient_gets_no_cover_BLOCKED |
| RT1-09 sentinel forever pause | PAUSE_COOLDOWN 7 days after a pause; release halt has the same cooldown | 17e1cbe | test_RT1_09_sentinel_repause_BLOCKED |
| RT1-10 raising remedy-path times | setTime raise at most x2; raising PROPOSER_AGE/STAKE_AGE/REVIEW_G/VOTE_G/TL_T3/GRACE is class G | 17e1cbe | test_RT1_10_raise_remedy_path_times_BLOCKED |
| RT1-11 quorum inflation | Quorum denominator min(totalAt(snap - stakeAge), totalAt(snap)) | 17e1cbe | test_RT1_11_fresh_stake_inflates_quorum_BLOCKED |
| RT1-12 last-second evidence | Fail reveal in the last SWING extends voting (shares the 3 late-swing limit); bare evidence no longer bumps the class; only aged verifiers with a locked deposit | 17e1cbe | test_RT1_12_last_second_fake_evidence_BLOCKED |
| RT1-13 flag slot squat | Flags (F) have no global cap; bond scaling | 17e1cbe | RedTeam1FlagTest test_RT1_13_flag_slots_squat_BLOCKED |
| RT1-14 low-gas execute | Governor catch reverts on an inner out-of-gas (63/64 check); Timelock requires a full ACTION_GAS per action ("timelock: low gas"), and Governor re-throws that | 17e1cbe | RedTeamGas test_RT1_14a..d_BLOCKED, test_RT1_14e_real_failure_still_fails |
| RT1-15 agent self-approval | Approval page refuses a POST without Origin; "if_set" approvals always need the owner passphrase (none set means set one first) | 96c261b | node/test/redteam/redteam1 "RT1-15 BLOCKED" |
| RT1-16 adopter manifest | Endorsed hash = releaseHash(artifact, manifest), which binds hosts and install scripts | 96c261b | redteam1 "RT1-16 BLOCKED"; gov-node adopter test |
| RT1-17 auto-yes halving windows | dispute/verify/appeal windows are auto-yes only when they increase | 96c261b | redteam1 "RT1-17 BLOCKED" |
| RT2-01 fake hunt confirmations | 3 confirms from reviewers other than the hunter or proposer, who must be aged verifiers; the hunter is paid from the fee bounty only (no proposer-bond share) | 17e1cbe | RedTeam2 test_RT2_01_fake_hunt_confirm_BLOCKED, test_RT2_01b_quorum_collusion_payout_capped (residual, see below) |
| RT2-02 canary key | Canary only while the guardian is active; canary commit must be before the proposal snapshot | 17e1cbe | test_RT2_02_canary_key_after_guardian_BLOCKED |
| RT2-03 bad sequencer feed | SEQUENCER_FEED sanity check at set(); escrow ignores startedAt > now; hold capped at MAX_SEQ_HOLD (2 days) past each deadline | 17e1cbe, d57111b | test_RT2_03_bad_sequencer_feed_BLOCKED (StuckFeed, RollingFeed) |
| RT2-04 immutable-hidden drain | Reviewer scans the runtime the initcode really deploys (eth_call create); every constructor-set address or bytes4 must be in the spec; the immutables are listed in the checks | 96c261b | node/test/redteam/redteam2 "RT2-04 BLOCKED" |
| CHAIN A | Combined: RT1-03/06/07/08 fixes plus flag capacity; the full chain is blocked and a flag slashes the passers and revokes | 17e1cbe | RedTeamChainA test_CHAIN_A_BLOCKED |
| RT3-01 draw grinding | An expired seed counts as an attempt; split after maxVerifierAttempts or once the verify window has closed | d57111b | RedTeam3 test_RT3_01_draw_grinding_BLOCKED |
| RT3-03 single-RPC voting | GovClient.checkBatch: decoded payload hash == on-chain batch; automatic votes also need the second RPC (crossCheckRpc) | 96c261b | redteam3 "RT3-03 BLOCKED" |
| RT3-04 families | Family derived from the toolchain id (familyOf); settings batches no longer need 2 families | 96c261b, 17e1cbe | redteam3 "RT3-04 BLOCKED" |
| RT4-01 peerId squatting | PeerKeyVerifier (Ed25519, ported chengwenxi/Ed25519, Apache-2.0) + ProviderRegistry.bindPeer: a peer-key signature over peerBindMessage(wallet) binds the peer id and evicts an unproven claim; a proven binding can't be squatted; providers prove on registration | a86c048, c9fc96e | RedTeam4 test_RT4_01_peerId_squatting_BLOCKED; node/test/peer-bind.test.js (real libp2p key on anvil); PeerKey.t.sol |
| RT4-02 registry record flood | StakeSnapshot merges wallet checkpoints per 6 h bucket (lowest kept), MAX_SCAN 160 | 17e1cbe | test_RT4_02_registry_record_flood_BLOCKED |
| RT5-01 handOver to an arbitrary contract | handOver needs releases.isUsable(next) and ceilings no higher than ours; two-step with HANDOVER_DELAY (14 days) and a re-check | 17e1cbe | RedTeam5 test_RT5_01_handOver_to_arbitrary_contract_BLOCKED |
| Reviewer build sandbox | node/src/gov/sandbox.js: bwrap with no network, empty env, no home, read-only tree; sanitized foundry.toml (ffi off, fs_permissions [], offline, pinned solc, no rpc); pinned forge; timeout + prlimit. The hunter runs proofs in it | 1a59af7 | node/test/gov-sandbox.test.js (malicious foundry.toml + tests: ffi, network fork, key file read, env secret, write to source - all blocked; output byte-identical to a normal build) |

## Not fully fixed (residual risk)
- **RT2-01b.** Three colluding aged verifiers, none of them the proposer, can still confirm a fake hunt. That forces the class bump once and earns at most the fee bounty (12.5 USDC in the test). The proposer's bond is returned. A hunt can't be proven false on chain without a model's opinion (G-10 only accepts replayable proofs), so this is capped rather than closed.
- **RT4-02.** Flooding is fixed. A malicious later registry, if added by a vote, can still mint voting power for its wallets once that stake has aged (capped at 100 USDC per wallet). Per-registry total caps are not implemented.
- **RT4-01.** Proof is optional in the contract (unproven registrations still work for compatibility). Gasless (relayed) providers can't prove yet: bindPeer has no meta-transaction path. Buyers see `peerProven` but don't require it.
- **RT1-15.** Without OS-level presence (Windows Hello/UAC), the protection is the owner passphrase. A wallet with no passphrase can't approve until one is set.
- The node keepers drawing other parties' pending draws (RT3-01 note) were not implemented. The on-chain attempt counting covers the grinding.

## Status summary
Fixed and blocked: RT1-01..14, RT1-15, RT1-16, RT1-17, RT2-02, RT2-03, RT2-04, CHAIN A, RT3-01, RT3-02, RT3-03, RT3-04, RT4-01, RT5-01 and the reviewer build sandbox. RT4-02 and RT2-01 are fixed with the residuals listed above.
Not closed: RT2-01b (3 colluding aged verifiers, capped payout), RT4-02 (a later malicious registry after aging), RT4-01 for relayed/gasless wallets, and keeper draws. None of these has a PoC that still succeeds beyond the stated caps.

## Verification (final run, branch redteam-fixes-1)
- forge: 700 passed, 0 failed (35 suites), plus RedTeamGasTest with `--isolate`: 5 passed.
- node (`npm test`): 346 tests, 340 pass, 0 fail, 5 skipped, 1 todo (audit#7, a Windows ACL case that was already a todo). node/test/redteam: 6 of 6 BLOCKED. Sandbox tests: 5 pass.
- root (`npm test`): 129 tests, 128 pass, 0 fail, 1 skipped.
- node demo: PASSED (83 checks). Root demo: PASSED (40 checks).
- anvil lifecycle driver (default phases LC-1..LC-3, disputes, rt, pilot): all results ok. Hunter phase (G-10 control + hunter proof, commit-reveal hunt, 3 reviewers confirm): ok. Anvil only; nothing was deployed to a testnet or mainnet.
- Contract runtime sizes (limit 24,576): Governor 21,200; JobEscrowV2 20,228; JobEscrow 20,189; ParamRegistry 19,366; ProviderRegistry 17,125; VerdictAppeals 14,220; ReviewerBook 14,055; EscrowDisputes 13,462; PeerKeyVerifier 13,219; ReleaseRegistry 5,356; QualityRatings 4,716; StakeSnapshot 3,557; Timelock 2,390; Reputation 2,388. None is over the limit.

Note: a hunter-phase driver run once sat idle for 12 minutes at the second proposal with no forge process running. A rerun with extra logging finished cleanly in about 8 minutes, and the cause was not found, so treat it as a one-off.
