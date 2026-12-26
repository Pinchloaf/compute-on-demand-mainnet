# AUDIT-3 fixes (branch redteam-fixes-3, from governance-g1 at 8555ce8)

Every PoC from audit-3 (report commit 6479f20) was imported unchanged (42e29d8), then flipped to assert the attack is
BLOCKED. New variant tests sit next to the PoCs. Contract sizes stay under 24,576 bytes; no proxies.

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| A3-03 | High | Fixed | **Registry probation.** StakeSnapshot keeps `stakeIn` (raw) and `counted` (voting power) per registry and wallet. A registry wired after genesis is inactive: its records only set `stakeIn`. `ParamRegistry.activate(reg)` (permissionless) ends probation only when the release is still usable and `Governor.flagSettled(pid)` holds: now > doneAt + FLAG_WINDOW + TL_T1 and any flag against the endorsing proposal has ended without passing. Then `StakeSnapshot.sync(reg, wallet)` (permissionless) lets the wallet's stake count; its stake age starts at the sync. **Votes after a purge:** `Governor._vote` uses min(snapshot weight, current stake), so stake purged, unwired or withdrawn since the snapshot carries no weight. | contracts/test/audit3/Audit3Residual.t.sol: exact PoC race (BLOCKED), vote after purge, mint just before the window closes with the flag defeated, the same with the flag passing, several registries |
| A3-02 | Medium | Fixed | Any `forge-config` inline comment refuses the tree, except `/// forge-config: default.(fuzz\|invariant).(runs\|depth) = N` on its own line (the repo's own tuning). The same check covers the hunter proof file. No host directory is writable while forge runs: `/export` is gone. After forge exits (its fd 3 closed), the sandbox shell writes a ustar archive of /work/out to fd 3. The parent caps it (512 MB, 20k files) and accepts only regular files and directories under out/ with safe names, extracted with O_EXCL. | node/test/audit3/a3-02 (3 tests), test/gov-sandbox.test.js, test/audit2/a2-07 |
| A3-11 | Info | Fixed | stageTree opens each file with O_NOFOLLOW, re-checks dev/ino with fstat, refuses nlink > 1 (hardlinks) and copies from the fd. | a3-02, "A3-11 BLOCKED" |
| A3-01 | Medium | Fixed | ReleaseRegistry records a flag revocation as status 3 (FLAGGED). Permissionless `unwire` only works for a FLAGGED release. After a plain revoke, unwire needs the timelock: classOf(unwire) = class G, tier 3, and the Timelock pair is added in deploy.js and GovBase. FLAG_WINDOW changes, raises included, are class G. | Audit3Unwire.t.sol: R revoke can't unwire (BLOCKED), G unwire works, FLAG_WINDOW raise is class G |
| A3-06 | Medium | Fixed | claimBond: a defeated class S or G proposal with yes < 40 % of the votes cast (for+against+abstain) loses half the bond. This comes on top of the existing !reviewOk, below-quorum and all-failed rules. R is unchanged. Any defeat (S/R/G) sets the proposer's class cooldown, so no re-open in the same block. A narrow fail (yes ≥ 40 %, quorum met) gets the whole bond back; only the cooldown applies. | Audit3Gov.t.sol: squat (BLOCKED), narrow honest fail gets a full refund |
| A3-04 | Medium | Fixed | The state-check block is max(head1, head2) − 2. Heads more than 8 apart, a block not yet reached by both RPCs, or a block older than 15 min mean not cross-checked (the policy asks). A block hash that differs between the RPCs is a mismatch (abstain). All are tunable in `governance.stateCheck` {margin, maxLag, maxAgeSec}. | a3-04 (3 tests), a2-10 |
| A3-05 | Low–Med | Fixed | Per-request `inFlight` lock on approval POSTs. A second POST (approve or deny) while one runs gets 409 "in progress" and never touches exec. exec is never nulled mid-flight, `_close` runs once, and `view()` shows `inProgress` and a soft-deny note. | a3-05 |
| A3-07 | Low | Fixed | (a) The +3 d hunt extension happens only when the confirmed proof challenges (confirmers > passers), checked at every confirmation. (b) New `ReviewerBook.revokePass(id, proofHash)`: before voteEnd, a reviewer that revealed a pass can turn it into an evidence fail that confirms a registered proof (passN−1, failN+1, confirm). | Audit3Hunt.t.sol |
| A3-08 | Low | Fixed (node) | `reviewWithProof` throws unless the reviewer's own review is done. Proof runs use PROOF_TIMEOUT_MS (5 min; COD_PROOF_TIMEOUT_SEC) instead of 15 min. New `reviewProofs` handles one proof per hunter wallet, at most 4, within a 20-min budget. | a3-08 |
| A3-10 | Info | Fixed | StakeSnapshot._set returns early when the counted value is unchanged, so a no-op purge or record pushes no checkpoint. | (covered by A3-03 tests) |
| A3-09 | Info | Documented | A record or purge in the same 6 h bucket as a snapshot still rewrites that bucket's checkpoint. Since A3-03, votes use min(snapshot, current stake), so a later purge can only lower weight, never raise it. | — |
| A3-12 | Info | Documented | Deploy asserts detect but don't roll back: redeploy from scratch on a failed assert. After a soft deny the agent must re-poll; `view()` now says so. | — |

## Tie rule (A3-08 question), decision

Darren's example rule ("≥ 3 independent aged confirmers challenge; ties stay with passers only when confirmers < 3") would
re-open A2-06: 3 colluding aged reviewers could again force the class bump and the bounty against any number of honest
passers. We kept "confirmers must outnumber passers" and added `revokePass` instead. A real bug found late is fixed by the
passers themselves once they re-run the proof. Each passer that switches side is −1 pass and +1 confirmation, so 3
confirmers vs 3 passers becomes a challenge with one switch. The A2-06 tie tests stay BLOCKED.

## Residuals

- **Probation delays honest migration power.** Stake in a new set's registry does not vote until FLAG_WINDOW + TL_T1
  after endorsement, plus a sync, plus the stake age. Migrants should keep their V1 stake until then (dual staking is
  de-duplicated by the cap).
- **After activation the registry is trusted.** A minting bug found after the flag window is handled by a G vote
  (`unwire` via timelock). That vote runs on snapshots that may include minted weight, but votes now use min(snapshot,
  current stake), so purging during the vote zeroes later minted votes. Earlier minted votes still count.
- **revokePass leaves the passer's family bit set**, so families can over-count by one per revoker. reviewOk also needs
  passN ≥ 3, and the revoke lowers passN.
- **/proc is still mounted** in the sandbox (forge needs it). With inline config refused, fs_permissions are always [],
  so a test cannot read /proc/self/mountinfo through cheatcodes.
- **A3-04 parameters are policy.** A 15-min block age assumes an L2 with steady blocks; idle testnets may need
  `maxAgeSec` raised.
- **Penalty floor.** 40 % is a constant in bytecode. A squat that gets 40–60 % yes from colluders still gets its bond
  back, but the proposer cooldown applies.

## Verification (final)

| Suite | Result |
|---|---|
| forge (all but RedTeamGas; includes redteam, audit2, audit3) | 726 passed, 0 failed |
| RedTeamGas with `--isolate` | 5 / 5 passed |
| node `npm test` | 346 tests: 340 pass, 0 fail, 5 skipped (Windows/pwsh-only), 1 todo |
| node redteam (`test:redteam`) | 6 / 6 |
| node audit2 | 8 / 8 |
| node audit3 | 8 / 8 (a3-02 ×3, a3-04 ×3, a3-05, a3-08; included in the node total) |
| root `npm test` | 129 tests: 128 pass, 0 fail, 1 skipped |
| node demo (`scripts/demo.js`) | PASSED, 83 checks |
| root demo (`npm run demo`) | PASSED, 40 checks |
| lifecycle driver on anvil, default phases | 12 / 12 results ok (forge count 731 inside the run) |
| lifecycle driver, `PHASES=deploy,people,hunter` | control and hunter proof both ok |

Note: one root run hit the 110 s timeout in `test/e2e.test.cjs` while the box was loaded by a parallel lifecycle run. It passes
alone (about 15 s) and in the clean root rerun. The lifecycle driver now runs the forge suite before proposing lc1b, because
the class R review window is only 5 min on testnet times.

## Deployed bytecode sizes (limit 24,576; no proxies)

| Contract | Bytes |
|---|---|
| Governor | 22,823 |
| ParamRegistry | 20,794 |
| JobEscrow / JobEscrowV2 | 20,189 / 20,228 |
| ProviderRegistry | 17,125 |
| ReviewerBook | 14,851 |
| VerdictAppeals | 14,220 |
| PeerKeyVerifier | 13,552 |
| EscrowDisputes | 13,462 |
| StakeSnapshot | 5,895 |
| ReleaseRegistry | 5,680 |
| Timelock | 2,390 |
