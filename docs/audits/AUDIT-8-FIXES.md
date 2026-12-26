# Audit round 8 fixes (branch redteam-fixes-8, 2026-12-19)

Base: `audit-8` (`31feba2`, built on `governance-g1` `eba0bfb`). Local only; no push, no proxies, every contract under the 24,576-byte limit. Rule summary: `docs/governance-design.md` section 21.

Both PoCs in `contracts/test/audit8/Audit8.t.sol` are flipped to assert **BLOCKED**, with variant tests.

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| A8-01 | Medium | Fixed | `ReviewerBook.huntCount`: `uint8` → `uint256`. The committed ABI `node/abi/ReviewerBook.json` was regenerated (`huntCount` returns `uint256`; the selector is unchanged). | Audit8.t.sol: PoC BLOCKED (the honest hunt is accepted after 255 junk hunts, count 256); variant with 300 junk hunts + the honest one |
| A8-02 | Medium | Fixed | `VerdictAppeals.assignVerifier`: when `seed == bytes32(0)`, `r.attempts += 1`, then `_lapse` if `r.attempts >= escrow.maxVerifierAttempts()` or the verify window is closed; otherwise re-seed. Parity with `EscrowDisputes.assignVerifier` (RT3-01). | Audit8.t.sol: PoC BLOCKED (expired seeds stop at 3 and the appeal lapses); colluder-grind variant bounded by maxVerifierAttempts; honest first-try draw unchanged |
| I8-1 | Info | Fixed | `GovClient.commitReview` saves the salt (with `pending: true`) before broadcasting; after confirmation it saves the final record; a send error restores the previous record. | node/test/audit8-fixes.test.js |
| I8-2 | Info | Fixed | `ApprovalServer`: the post-body expiry check covers `reopenable` (soft-denied) requests too; exec is dropped so it cannot be approved after expiry. Still needed the passphrase before, so it was not exploitable. | node/test/audit8-fixes.test.js |
| I8-3 | Info | Fixed | `ParamRegistry.extendPause` sets `lastPause = block.timestamp`. The RT1-09 rule is "a cooldown after a pause ends"; without this, governance extensions past 10 days let the sentinel re-pause right after unpause. The change only lengthens the cooldown. | contracts/test/audit8/Audit8Pause.t.sol (fails on the audit-8 code) |

## Narrow-counter sweep (`uint8`/`uint16`/`uint32` state that is incremented)

| Counter | Type | Who increments | Verdict |
|---|---|---|---|
| ReviewerBook.huntCount | was uint8, now uint256 | anyone, `hunt()` (no stake/age) | **A8-01, fixed** |
| ReviewerBook.huntsOf | uint8 | per hunter | bounded by `MAX_HUNTS` (2) before the increment: safe |
| ReviewerBook.huntConfirms | uint8 | one per aged reviewer reveal/revoke per proof | one per reviewer address; >255 distinct aged reviewers with deposits is not practical, and an overflow would only revert that confirmation |
| ReviewerBook.passN / failN / evidenceFails / revokeN | uint8 | one per reviewer reveal/revoke | same bound: one per committed reviewer; safe in practice |
| Governor.voters | uint32 | one per distinct voter | unreachable |
| Governor.ext | uint8 | late-swing extensions | capped at 3 |
| EscrowBase / VerdictAppeals attempts | uint8 | draw attempts | capped by maxVerifierAttempts (a small governed value) |
| VerdictAppeals state / stage | uint8 | assigned constants | not counters |
| QualityRatings ratings / raters / ignored | uint32 | one per rated paid job | unreachable in practice |
| ProviderRegistry verifierCount | uint256 | — | wide |

No other permissionless counter can overflow.

## Trade-offs

- **A8-02:** an expired seed now uses up an attempt even when nobody peeked (for example a keeper that was simply offline for more than 256 blocks). After 3 such misses the appeal lapses, exactly as in `EscrowDisputes`. Keepers should call `assignVerifier` within 256 blocks.
- **A8-01:** `hunt()` stays permissionless and uncapped globally, as RT1-05 intended; junk hunts still cost a bond each.
- **I8-1:** a pending record whose commit never landed makes a later `revealReview` revert harmlessly ("no commit"); the record is replaced by the next successful commit.
- **I8-3:** each extension restarts the cooldown clock from the extension time, which is slightly earlier than the actual end only if the extended pause ends early by `unpause`; the difference is at most the extension length and only delays the sentinel.

## Verification

All suites were run on `redteam-fixes-8` after the fixes (commits `44ddd64`, `62e1181`).

| Suite | Result |
|---|---|
| forge (all except RedTeamGas) | 745 passed, 0 failed |
| RedTeamGas `--isolate` | 5/5 passed |
| node `npm test` | 348 tests: 342 pass, 0 fail, 5 skipped, 1 todo |
| node redteam | 6/6 |
| node audit2 | 8/8 |
| node audit3 | 8/8 |
| node audit4 | 11/11 |
| node audit5 | 11 pass, 1 skipped |
| node audit5 `A5_SLOW=1` | 2/2 |
| node audit6 | 8/8 |
| node audit8-fixes (I8-1, I8-2) | 2/2 |
| node demo | PASSED, 82 checks |
| root `npm test` | 129 tests: 128 pass, 1 skipped |
| root demo | PASSED, 40 checks |
| anvil lifecycle lc1 (default phases) | 12/12 ok, `failed: []`, EXIT 0 |
| anvil lifecycle lc2 (`PHASES=deploy,people,hunter`) | see below |

`contracts/test/audit8/Audit8.t.sol`: both PoCs flipped to `..._BLOCKED`; variants `test_A8_01_variant_300_hunts_succeed_BLOCKED`, `test_A8_02_variant_colluder_grind_bounded_BLOCKED`, `test_A8_02_honest_appeal_draw_unchanged`. All 5 pass. `Audit8Pause.t.sol` (I8-3) passes on the fixed code and fails on `31feba2`.

**lc2 (hunter phase):** The first lc2 run was cut off by an interruption after the hunter proof attempt (no final results line). It was re-run from scratch on a fresh `GOV_DIR` and port 8613. Final result: `{"results":{"G10 control (no hunter)":true,"G10 hunter proof":true},"failed":[]}`, `done;`, EXIT 0. The control reached `Succeeded` with `challenged:false`; the hunter's proof failed on the proposed tree (`HunterProof.test_refundNeverPaysMoreThanTheJob()`) and passed on the current tree, and the reviewers voted FAIL on it.

### Contract sizes (runtime bytes, limit 24,576)

| Contract | Bytes |
|---|---|
| Governor | 23,116 |
| ParamRegistry | 21,010 |
| JobEscrowV2 | 20,228 |
| JobEscrow | 20,189 |
| ProviderRegistry | 17,125 |
| ReviewerBook | 14,987 |
| VerdictAppeals | 14,408 |
| PeerKeyVerifier | 13,552 |
| EscrowDisputes | 13,462 |
| StakeSnapshot | 5,895 |
| ReleaseRegistry | 5,680 |
| Timelock | 2,390 |

All contracts are under 24,576 bytes. No proxies.
