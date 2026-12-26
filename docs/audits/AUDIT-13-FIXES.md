# Audit round 13 fixes (branch redteam-fixes-13, 2026-12-19)

Base: `audit-13` (`0d68920`, built on `governance-g1` `ed2ab58`). Local only; no push, no live RPC broadcasts. Rule summary: `docs/governance-design.md` section 24.

The three PoCs in `node/test/audit13/a13-remote-image-bypass.test.js` are flipped to assert **BLOCKED**, and the file is expanded with long alt/attribute/label/URL cases, quoted `>` in `<img>`, `srcset`, unquoted and entity-encoded `src`, distant / shortcut / collapsed reference images, 128 KiB chunk-boundary straddles, benign-content checks, and 1 MiB adversarial linear-time checks.

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| **A13-01** | **Medium** | **Fixed** | New `node/src/remote-image.js` replaces the capped regexes `remote_image` (`FLAG_RES`, `node/src/mcp.js`) and `IMG_MD` / `IMG_REF` / `IMG_TAG` (`node/src/agent-gate.js`) with an index-based, linear-time scanner with **no length caps**. It recognises inline markdown images `![alt](url)` / `![alt](<url> "title")` with `http(s)://` or protocol-relative `//` destinations (also tolerating whitespace between `]` and `(`, and `&#58;` / `&colon;` / backslash-escaped schemes), full `![alt][label]`, collapsed `![alt][]` and shortcut `![label]` reference images whose definition (anywhere in the same string, case-insensitive, whitespace-collapsed label) is remote, and HTML `<img ...>` tags scanned quote-aware (a `>` inside a quoted attribute does not end the tag) with a remote `src` or remote `srcset` candidate. `scanFlags` runs `hasRemoteImage` once over the **whole** string rather than per 128 KiB chunk, so an image spanning a chunk boundary cannot be missed. `neutralizeImages` keeps the previous output format (`[remote image removed: alt] (hxxps://...)`, `[remote image removed: alt][label]`, `[html image removed]`) and now also rewrites remote shortcut references. | `node/test/audit13/a13-remote-image-bypass.test.js` (6/6) |

## Regex sweep for length caps

- `FLAG_RES` (`node/src/mcp.js`): `remote_image` removed (scanner). `wallet_tool_mention`, `host_tool_mention`, `instruction_like` use only `\b`, literal tokens and `\s+`; no length caps, linear.
- `node/src/agent-gate.js`: `IMG_MD`, `IMG_REF`, `IMG_TAG` removed (scanner). `TOKEN_RES`: `{20,}`, `{30,}`, `{40,}`, `{10,}` are minimum lengths (unbounded above); `{16}` / `{35}` are the exact fixed lengths of AWS access key ids and Google API keys, so they are format definitions, not truncation caps. The 64-hex private-key pattern and the 48-char `KEY_CONTEXT` window are format/context definitions and fit well inside the 4 KB `scanText` chunk overlap. `PEM` header uses `[A-Z ]+` (unbounded).
- The pre-existing `revealHidden` replacements are character-class based and unbounded.

## Linear-time design

- Bracket matching for `![alt]` / `[label]` is precomputed once per string with a stack (`Int32Array`), so lookups are O(1) even for inputs like repeated `"![a]["`.
- Inline destinations and titles jump to the next delimiter through lazily built next-occurrence tables (backslash-escape aware), instead of rescanning.
- The next `<img` candidate is tracked by a forward-only cursor, so strings with many `![` and no `<` are not rescanned.
- An unquoted markdown destination ends at the first `)` or whitespace; this is a superset of CommonMark (balanced parentheses inside destinations stop earlier), which never hides the scheme because it comes first.
- Measured: all 1 MiB adversarial cases (repeated `![`, `![a]`, `![a](`, `![a][`, `<img `, unclosed quotes, bracket soup, ...) finish detection plus neutralization in about 1 s total.
