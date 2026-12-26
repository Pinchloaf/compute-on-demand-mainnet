# Audit round 18 fixes (branch redteam-fixes-18, 2026-12-19)

Base: `governance-g1` @ `7922b01` (includes the audit-18 report and PoCs). Local only; no push, no live RPC broadcasts. Rule summary: `docs/governance-design.md` section 28.

The PoCs in `node/test/audit18/a18-commonmark-image-bypasses.test.js` are flipped to assert **BLOCKED** and extended with more container / list / line-ending / multi-line-label variants, more escaped angle-bracket destinations, benign negative controls and a large adversarial linear-time check.

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| **A18-01** | **Medium** | **Fixed** | `collectDefs` (`node/src/remote-image.js`): lines are split on LF, CRLF or CR-only endings (`lineEndAt` / `nextLineAt`). Before looking for `[`, repeated CommonMark container prefixes are skipped (`stripContainers`): block quotes (`>`, optionally followed by one space or tab) and list markers (`-`, `*`, `+`, or 1-9 digits followed by `.` or `)`, followed by whitespace), each optionally preceded by up to 3 spaces; this covers `> [x]:`, `>[x]:`, `> > [x]:`, `- [x]:`, `* [x]:`, `+ [x]:`, `1. [x]:`, `1) [x]:` and combinations such as `> - [x]:`. The end of line used to decide whether the destination is on the next line is computed after `]:`, so multi-line labels (`[a\nb]: https://...`) work; a destination on the next line may also carry container prefixes. Label normalisation (`normLabel` and the label-hash tables) already treats `\r`, `\n`, `\t` and spaces as whitespace, so multi-line labels match references written with spaces. | `node/test/audit18/a18-commonmark-image-bypasses.test.js` |
| **A18-02** | **Medium** | **Fixed** | `parseInline` finds the end of an angle-bracket destination with `nextUnescaped` for `>` and `<`, so backslash-escaped `\>` / `\<` no longer end it, while unescaped `<`, LF and CR still end it (and make it invalid; CR is now also a terminator). The `<...>` branch of `collectDefs` uses the same rule. `nextUnescaped` now uses a next-unescaped-character table built once per string and character in one backward pass (escape flags computed in one forward pass), because skipping many escaped `>` one by one made repeated `![a](<.../\>` inputs quadratic (about 30 s for 1 MiB); it is now about 0.2 s. The table is released with the other caches in `clearScanCaches`. | same file |

## Other edge cases checked

- `\r` line endings: handled in `collectDefs`; inline destinations already treat `\r` as whitespace in bare destinations.
- Backslash escapes in bare destinations and titles were already escape-aware (`nextUnescaped`); HTML `<img>` attribute values are not backslash-escaped in HTML, so no change there.
- Container prefixes are stripped only at line starts, and a list marker must be followed by whitespace, so text such as `-[x]:` is not treated as a list item.

## Verification

- Node audit tests: 82 tests, 81 passed, 0 failed, 1 skipped (opt-in `A5_SLOW=1`).
- `node` `npm test`: 348 tests, 342 passed, 0 failed, 5 skipped.
- root `npm test`: 129 tests, 128 passed, 0 failed, 1 skipped.
- `forge test`: 753 passed, 0 failed (no contract changes).
- Differential check (not committed): 200,000 random strings, new vs `7922b01`: no difference in `hasRemoteImage` or `neutralizeImageString`.
