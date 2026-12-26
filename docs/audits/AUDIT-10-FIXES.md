# Audit round 10 fixes (branch redteam-fixes-10, 2026-12-19)

Base: `audit-10` (`9379681`, built on `governance-g1` `c3bc79c`). Local only; no push, no proxies, every contract strictly under the 24,576-byte limit. Rule summary: `docs/governance-design.md` section 22.

Both PoCs in `contracts/test/audit10/Audit10.t.sol` and `node/test/audit10/a10-hunt-search.test.js` are flipped to assert **BLOCKED**, with expanded edge-case regression tests.

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| **A10-01** | **High** | **Fixed** | `ReviewerBook._confirm` now tracks the leading confirmed proof: whenever a proof reaches `c >= HUNT_CONFIRMS` and either `huntWinner[id] == 0` or `c > huntConfirms[id][huntWinner[id]]`, `huntWinner[id]` updates to that proof. `huntBounty[id]` is computed once when the first winner is set (never double-counted). `claimHunt` already enforces `block.timestamp >= voteEnd`, so no early claim is possible and only the final leading proof receives `huntBounty[id]` when `challenged(id)` is true. No ABI change. | `contracts/test/audit10/Audit10.t.sol`: overtake on reveal restores `challenged()`, `extendForHunt`, Class G bump, honest bounty + exact fee/bond accounting; early `claimHunt` reverts (`"pending"`); overtake via `revokePass` updates `huntWinner` and fires `extendForHunt` once; tie at 4 confirms vs 3 passers still triggers `challenged()`. |
| **A10-02** | **High** | **Fixed** | 1. `govClassify` in `node/src/gov/tools.js` now requires owner approval (`owner: "if_set"`) for `governance_hunt_search` whenever `gate.taint` is set (L-01). 2. `assertLoopbackLlmUrl` in `node/src/gov/hunter.js` enforces `http:` loopback-only hosts (`127.0.0.1`, `localhost`, `[::1]`), rejects credentials in URLs, and `listModels`/`chat` pass `redirect: "error"` to `fetch`. 3. `resolveContainedFile` in `node/src/gov/tools.js` resolves `current_dir` and `template_file` via `fs.realpathSync`, rejecting absolute paths, `..` traversal, and escaping symlinks. 4. `hunter.savePackage` (`A10-02b`) validates `proposalId` (`/^(?:0x[0-9a-fA-F]{1,64}\|[0-9]{1,78})$/`), `proofHash` (`/^0x[0-9a-fA-F]{8,64}$/`), and enforces `realpathSync` containment inside the target `hunts/` directory. | `node/test/audit10/a10-hunt-search.test.js`: taint gating (clean vs tainted), absolute/`..`/symlink `template_file` rejection + valid relative template acceptance, non-loopback/non-http/credentialed/redirect `llm_url` rejection, and `savePackage` traversal rejection + valid write containment. |

## Sibling Governance Tool Sweep (`node/src/gov/tools.js`)

Audited all 8 `governance_*` MCP tools:
- `governance_status`: read-only; output marked `_untrusted` by `PEER_DATA_TOOLS` (sets `gate.taint` on injection flags).
- `governance_propose`, `governance_flag`, `governance_hunt_submit`: always require owner approval (`owner: "if_set"`).
- `governance_vote`: `decide()` forces `auto: false, decision: "ask"` whenever `gate.taint` is set.
- `governance_attest`: takes only `proposal_id`; uses node-configured `rt.govReviewer`, no caller-supplied paths or URLs.
- `governance_adopt_release`: takes no args; prompts owner on its own approval page.
- `governance_hunt_search`: **hardened in A10-02** (taint-gated, loopback-only `llm_url`, `realpathSync`-contained `template_file`, validated `current_dir`/`proposed_dir`).

## Design Notes & Invariants

- **A10-01 winner invariant:** For every proposal `id`, if any registered proof has `huntConfirms[id][p] >= HUNT_CONFIRMS`, then `huntWinner[id] != 0` and `huntConfirms[id][huntWinner[id]] == max_p huntConfirms[id][p]`. Consequently `challenged(id)` (`huntConfirms[id][huntWinner[id]] > passN`) and `_huntExtend(id, t)` (`huntConfirms[id][huntWinner[id]] > reviewers.length - failN`) always reflect the highest-confirmed proof, regardless of reveal order or decoy proofs.
- **A10-01 accounting:** `huntBounty[id]` is computed once on the first proof reaching `HUNT_CONFIRMS`. Because `claimHunt` requires `block.timestamp >= voteEnd` (after all reveals and revokes are closed), at most one proof equals `huntWinner[id]` at claim time. Overtaken proofs with `>= HUNT_CONFIRMS` receive their bond back with 0 bounty; unconfirmed proofs forfeit their bond to `tip`; reviewer `claimFee` deducts `huntBounty[id]` iff `challenged(id)` is true.

## Contract Sizes (`forge inspect <Contract> deployedBytecode`)

All production contracts remain strictly under the 24,576-byte EIP-170 limit:

| Contract | Runtime Size (B) | Margin (B) |
|---|---:|---:|
| `Governor` | 23,116 | 1,460 |
| `ParamRegistry` | 21,010 | 3,566 |
| `ReviewerBook` | 15,091 | 9,485 |
| `StakeSnapshot` | 5,895 | 18,681 |
| `ReleaseRegistry` | 5,680 | 18,896 |
| `Timelock` | 2,390 | 22,186 |

## Verification

All suites were run on `redteam-fixes-10` after the fixes:

| Suite | Result |
|---|---|
| `forge test --summary` | 52 suites: **753 passed, 0 failed, 0 skipped** (includes 3/3 `Audit10Test`) |
| `forge test --match-contract RedTeamGas --isolate` | **5 passed, 0 failed** |
| `node` `npm test` | 348 tests: **342 passed, 0 failed**, 5 skipped, 1 todo |
| `node` audit suites (`test/audit*/*.test.js test/audit8-fixes.test.js`) | 53 tests: **52 passed, 0 failed**, 1 skipped (`A5_SLOW=1` opt-in) |
| root `npm test` | 129 tests: **128 passed, 0 failed**, 1 skipped |
| Anvil lifecycle (`node scripts/gov-sim/lifecycle.mjs`) | **12/12 ok**, `failed: []`, EXIT 0 (including `forgeRun: 753`) |
