# Audit round 16 fixes (branch redteam-fixes-16, 2026-12-19)

Base: `audit-16` (`11ef02a`, built on `governance-g1` `5ed09f3`). Local only; no push, no live RPC broadcasts. Rule summary: `docs/governance-design.md` section 27.

The PoC in `node/test/audit16/a16-url-tab-newline-bypass.test.js` is flipped to assert **BLOCKED** and extended with hex / leading-zero entities, mixed controls, markdown inline / angle-bracket / reference destinations, `srcset`, leading/trailing C0 controls and nbsp, and backslash variants, plus benign local-path checks.

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| **A16-01** | **Medium** | **Fixed** | `normUrl` (`node/src/remote-image.js`) now removes ASCII tab, LF and CR **anywhere** in the URL after entity decoding, and strips leading/trailing C0 controls, spaces and U+00A0 (WHATWG URL section 4.3). Leading/trailing U+FFFD and U+241B are also stripped, because `revealHidden` (`node/src/p2p.js`) rewrites C0 controls other than tab/LF/CR to U+FFFD (ESC to U+241B) before peer text reaches the scanner; without this, `<img src="\u0001https://...">` was tainted only as `hidden_characters` and the live `<img>` survived neutralization. Backslashes: `isRemoteUrl` now checks two views of the URL, the markdown view (backslash escapes removed, as before) and a WHATWG view in which every `\` becomes `/`. The second view catches `\\attacker.example/...`, `/\attacker.example/...`, `\/attacker.example/...`, `https:\\...`, `https:\/...` and `https:/\...`. Windows paths such as `C:\foo\bar.png` become `C:/foo/bar.png`, which is not remote, and relative paths such as `./foo` are unchanged. | `node/test/audit16/a16-url-tab-newline-bypass.test.js` (3/3) |

## Note on markdown destinations

A literal LF inside an unquoted or angle-bracket **markdown** destination ends the destination in this scanner (and a line ending inside a markdown image destination is not a loadable image in typical renderers), so the literal-newline markdown case `![x](ht<LF>tps://...)` is not treated as an image; the entity form `![x](ht&#10;tps://...)` is detected. Literal LF/CR/tab inside HTML `<img src>` attributes are detected.

## Verification

- `node --test test/audit*/*.test.js test/audit8-fixes.test.js`: 77 tests, 76 passed, 0 failed, 1 skipped (opt-in `A5_SLOW=1`).
- `node` `npm test`: 348 tests, 342 passed, 0 failed, 5 skipped.
- root `npm test`: 129 tests, 128 passed, 0 failed, 1 skipped.
- `forge test`: 753 passed, 0 failed.
