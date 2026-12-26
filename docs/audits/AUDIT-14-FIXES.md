# Audit round 14 fixes (branch redteam-fixes-14, 2026-12-19)

Base: `audit-14` (`f7a1233`, built on `governance-g1` `b141b6e`). Local only; no push, no live RPC broadcasts. Rule summary: `docs/governance-design.md` section 25.

The PoCs in `node/test/audit14/a14-remote-image.test.js` are flipped to assert **BLOCKED** and extended with more bypass variants, benign-content checks, entity edge cases and 1 MiB linear-time checks (including nested `![`).

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| **A14-01** | **Medium** | **Fixed** | `findImages` (`node/src/remote-image.js`): (1) the `mdDead` flag is removed; a `![` whose `[` never closes now just advances to `bang + 2` (bracket lookups are O(1) on the precomputed table), so an unmatched outer `[` no longer blinds the scan to later images. (2) After a markdown / reference image, the scan skips past the whole span (`inl.end`, `lc` or `close`) only when that span is **remote** (it is flagged and neutralized). When it is not remote (undefined shortcut reference `![...]`, local inline image, local / undefined full or collapsed reference), the scan resumes at `bang + 2`, so remote `<img>` tags and nested `![...]` images inside the alt text are still found and neutralized. (3) Reference-image replacements echo the alt text / label; those echoes now have image openers broken (`![` -> `! [`, `<img` -> `< img`), so a remote image inside the alt of a rewritten non-remote explicit reference cannot survive in the output. | `node/test/audit14/a14-remote-image.test.js` |
| **A14-02** | **Medium** | **Fixed** | `normUrl` decodes numeric character references through `codePointChar(cp)`, which calls `String.fromCodePoint` only when `Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff`, and otherwise returns `""`. `&#x110000;`, `&#9999999;`, `&#xFFFFFF;` etc. no longer throw `RangeError`; valid entities (`&#x68;`, `&#104;`) still decode. | same file |
| Hardening | note | **Done** | `MATCH`/`MATCH_SRC` and `NEXT`/`NEXT_SRC` (plus the new label-hash tables) are cleared in a `finally` block at the end of `hasRemoteImage` and `neutralizeImageString`, so large peer strings and `Int32Array` tables are not retained between calls. | same file |

## Keeping the scan linear

Rescanning inside non-remote spans means deeply nested inputs such as `"![ ".repeat(k) + "]" .repeat(k)` visit every level. Two changes keep that linear:

- Alt text is no longer materialised (`s.slice`) for non-remote spans; it is only copied when a replacement needs it.
- Shortcut and collapsed/full reference labels are no longer normalised by slicing nested alt text. `bracketMatcher` was extended into a single O(n) pass (`buildBracketTables`) that also computes, for every matched bracket pair, a 64-bit hash of its `normLabel`-normalised content (backslash escapes removed, trimmed, whitespace collapsed, lowercased, including multi-character lowercase mappings such as U+0130) and a non-empty flag. Reference definitions with remote URLs record their `[` position. A label is remote if its hash equals a remote definition's hash and the exact `normLabel` comparison agrees, so hash collisions cannot cause false negatives, and a collision only costs one extra exact comparison. Definitions are collected as before (`normLabel` non-empty required).

Measured (detection + neutralization): nested shortcut 480 KB 148 ms, nested shortcut with a remote definition 480 KB 110 ms, nested local inline 1.1 MB 425 ms, nested collapsed 800 KB 160 ms; the A13 1 MiB adversarial set takes about 1.4 s in total; the A14 1 MiB set including nested cases about 1.6 s.

## Verification

- `node --test test/audit*/*.test.js test/audit8-fixes.test.js`: 69 tests, 68 passed, 0 failed, 1 skipped (opt-in `A5_SLOW=1`).
- `node` `npm test`: 348 tests, 342 passed, 0 failed, 5 skipped.
- root `npm test`: 129 tests, 128 passed, 0 failed, 1 skipped.
- `forge test`: 753 passed, 0 failed.
- Differential checks (not committed): 200,000 random strings, no case where the old scanner flagged a remote image and the new one did not; 100,000 random shortcut / full / collapsed reference labels (whitespace, escapes, Unicode case mappings) matched the `normLabel` oracle exactly.
