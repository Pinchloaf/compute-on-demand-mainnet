# AUDIT-7: governance-g1 @ 396b1c7 (redteam-fixes-6)

Authorized internal audit for Darren (Pinchloaf). Local only: forge/anvil, throwaway wallets, no push, no keys, no models.
Branch `audit-7` (worktree `/workspace/cod-work/audit7/wt`).

**Verdict: CLEAN (1st consecutive clean round).** No material issues (High, Medium, or Low) were found. Every round-6
fix held against variants and chains, and the cross-layer sweep of contracts, node/gov, sandbox, approval server, and
egress proxy turned up no new exploitable flaws.

## Findings

| ID | Severity | Title | Preconditions | Cost | Impact | Minimal fix | PoC |
|---|---|---|---|---|---|---|---|
| — | — | None — clean round | — | — | — | — | — |

## Coverage (round 7)

Round-6 fixes attacked:
- **A6-01 (`Governor.setTime` & full setter audit):**
  - Verified execution-time check in `Governor.setTime`: `sRaise = v > cur && (i == REVIEW_S || i == VOTE_S || i == TL_T0 || i == TL_T0 + 1)`; non-`sRaise` requires `executing == 0 || (_p[executing].cls == GovTypes.G && _p[executing].tier == 3)`.
  - Checked edge cases: no-op (`v == cur`) fails Class S; `TL_T2`, `TL_T3`, `FLAG_WINDOW`, `VOTE_G` all require Class G tier 3; `executing == 0` is unreachable via `Timelock` (`onlyGovernor`); multi-action proposals inherit max class and tier.
  - Re-audited all governed actions across `Governor`, `ParamRegistry`, `ReleaseRegistry`, `ReviewerBook`, and `StakeSnapshot`: every other action has a fixed `(cls, tier)` or calldata-only rule (`ParamRegistry.set` already re-checks `execTier()`).
- **A6-02 (`stripSolidity`, `proofShape`, `--match-contract`, `ownedBudgetMs`):**
  - Tested single-pass lexer `stripSolidity` against escaped backslashes (`\\"`), single-quoted strings, `unicode"..."` / `hex"..."`, multiline strings, comments inside strings, quotes inside comments, and unterminated comments — holds.
  - Tested `proofShape` with `abstract contract` + single concrete child, `library`, `interface`, and inheritance from imported tree test contracts: `--match-path` + `--match-contract '^<Name>$'` (`$` escaped; `[A-Za-z_$][\w$]*` admits no other regex metacharacters) + `--match-test '^(...)(\(\))?$'` strictly limits forge to at most 8 zero-arg tests on the single concrete contract.
  - Verified with real `forge` under `FOUNDRY_GAS_LIMIT=500000000` that `constructor()` is also capped (`EvmError: OutOfGas` in 318 ms).
  - Checked `ownedBudgetMs` (`max(60 min, 6 * t)`) interaction with `maxOwned = 16` and `spareCap`: worst-case wall time is bounded.
- **A6-03 (`keccak("own", seed, pid, proofHash) % R`):**
  - Verified `C = min(max(1, copies), R)` and `(start + c) % R` for `c = 0..C-1` always yields `C` strictly distinct owners with zero collision/duplicate slots.
  - Verified canonical lowercase deduplicated sorting of `reviewers` and independence from local package availability.
- **A6-04 (scaled spare-time budget `max(20m, 4 * t)`):**
  - Verified `0 + 2 * t <= 4 * t <= spareCap` for all valid `buildMs <= MAX_BUILD_MS` (600 s), with bounded max runtime (`<= 84 min`) and explicit `budgetMs` overrides preserved.
- **I6-1 (clamped log scan):**
  - Verified `p2.getLogs` clamped to `h2` (skipped when `h2 <= tag`), `p1.getLogs` scanned up to `h1` only when `h1 > h2`, and fail-safe `crossChecked = false` if a change lands in `(h2, h1]` before `p2` catches up.
- **I6-3 (`GovClient.revokePass` local `storedReview` update):**
  - Verified `bits: 0, evidenceHash: proofHash, revoked: true` persisted after `tx.wait()`; crash between tx and file write is safe because on-chain `revokePass` rejects a second call (`no pass`).

Cross-layer sweep & trade-off review:
- Reviewed fixer trade-offs in `docs/audits/AUDIT-6-FIXES.md` (A6-01..A6-04, I6-1, I6-2): all are acceptable and non-exploitable.
- Swept `Timelock.sol`, `StakeSnapshot.sol`, `VerdictAppeals.sol`, `node/src/gov/reviewer.js`, `node/src/agent-gate.js`, `worker/lib/approval-server.cjs`, and `worker/lib/egress-proxy.cjs`: no new material issues.

Verification suites on `396b1c7`:
- Forge (`forge test`): 49 suites, **744 passed, 0 failed, 0 skipped**.
- Node audit suites (`node --test test/audit*/*.test.js`): **47 tests: 46 passed, 0 failed, 1 skipped** (opt-in `A5_SLOW=1`).
- Node unit suite (`npm test`): **346 tests: 340 passed, 0 failed, 5 skipped** (Windows/pwsh-only), 1 todo.
