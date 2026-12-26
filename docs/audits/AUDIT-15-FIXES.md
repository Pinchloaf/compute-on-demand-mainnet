# Audit round 15 fixes (branch redteam-fixes-15, 2026-12-19)

Base: `audit-15` (`7a7163d`, built on `governance-g1` `664ef86`). Local only; no push, no live RPC broadcasts. Rule summary: `docs/governance-design.md` section 26.

The PoC in `node/test/audit15/a15-entity-bypass.test.js` is flipped to assert **BLOCKED** and extended with uppercase `X`, no-semicolon, 40-digit and 100,000-leading-zero variants, fully entity-encoded `https`, reference-definition URLs, `srcset`, named-entity payloads, huge-digit / out-of-range entities, benign content and a many-definitions performance check.

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| **A15-01** | **Medium** | **Fixed** | `normUrl` (`node/src/remote-image.js`) now matches numeric character references with any number of digits (`/&#x([0-9a-f]+);?/gi`, `/&#(\d+);?/g`). `decodeNumericRef` strips leading zeros, returns `""` when more than 6 hex / 7 decimal significant digits remain (so huge digit runs never lose precision), and otherwise defers to `codePointChar`, which returns `""` above `0x10FFFF` (A14-02). `&#x00000068;`, `&#00000104;`, `&#x00000068ttps` etc. decode to `h`. Named references: `&colon;` -> `:`, `&sol;` -> `/`, `&Tab;` / `&NewLine;` -> `""` (unchanged, case-insensitive as before), plus new `&nbsp;` -> U+00A0, which is stripped when leading like a browser URL parser. | `node/test/audit15/a15-entity-bypass.test.js` (5/5) |
| Hardening | note | **Done** | `defs.remoteOpens` is indexed once per string in a `Map` keyed by the `(LH1, LH2)` normalised-label hash pair (`remoteIndex`), so `labelIsRemote` is O(1) per lookup instead of scanning all remote definitions. Buckets with hash collisions hold a list; the exact `normLabel` comparison still decides, so collisions cannot cause false negatives. 20,000 definitions + 20,000 shortcut references run in about 135 ms. | same file |

Note on named references: HTML5 defines `&colon;`, `&sol;` and `&nbsp;` only in lowercase; the existing case-insensitive matching for `&colon;` / `&sol;` was kept (decoding more than a browser is conservative here, since it can only make more URLs look remote).

## Verification

- `node --test test/audit*/*.test.js test/audit8-fixes.test.js`: 74 tests, 73 passed, 0 failed, 1 skipped (opt-in `A5_SLOW=1`).
- Differential check (not committed): 150,000 random strings without leading-zero entities, new vs `664ef86`: no difference in `hasRemoteImage` or `neutralizeImageString`.
- `node` `npm test`: 348 tests, 342 passed, 0 failed, 5 skipped.
- root `npm test`: 129 tests, 128 passed, 0 failed, 1 skipped.
- `forge test`: 753 passed, 0 failed.
