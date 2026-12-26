# Audit round 22 fixes (branch redteam-fixes-22, 2026-12-19)

Base: `governance-g1` @ `6e10003` (includes the audit-22 report and PoC). Local only; no push, no live RPC broadcasts. Rule summary: `docs/governance-design.md` section 32.

The PoCs in `node/test/audit22/a22-unclosed-quote-bypass.test.js` are flipped to assert **BLOCKED** and extended with style / SVG / iframe srcdoc / base / link / video / picture loaders behind an unclosed quote, quote mismatches, CRLF, markdown reference images (full / collapsed / shortcut) after an unclosed quote, the `!<...>[x]` reconstruction pattern, negative controls for valid CommonMark tags, and a 1 / 2 / 4 MiB linear-time check. Every blocked payload is checked at the scanner (`hasRemoteImage`), after neutralization (output rescans clean and the remote loader is removed), and through the AgentGate (remote_image flag, session tainted, delivered text inert).

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| **A22-01** | **Medium** | **Fixed** | markdown-it (CommonMark) only passes an open or closing tag through as raw HTML when it matches the CommonMark tag grammar (`html_re`). When a quoted attribute value is unterminated before a later `<`, or never closed at all, the outer tag can be invalid; markdown-it then escapes that `<` as text and a following `<img>`, other loader, or markdown image (`![...](...)` / reference image) inside the "value" is live, while `parseTag` had swallowed it as part of the quoted value. `parseTag` now records when a quoted value (`"` or `'`) is unterminated before the next `<` or never closed. When such a tag ends (at `>` or at the end of the string), it is checked against the CommonMark grammar (`cmTagEnd`): open tag `<` name attributes* whitespace* `/?` `>`, closing tag `</` name whitespace* `>`, with CommonMark attribute names, quoted values (which may contain `<`) and unquoted values. If the tag does not match, or its CommonMark end differs from the parsed end, the bogus tag ends right after its own `<` (`end = start + 1`), so the content is rescanned. Tags that do match the grammar keep the previous behaviour, so a valid tag whose quoted value contains a literal `<img ...>` (e.g. `<a b="<img src=https://...>" c=1>`) is still not flagged, and `<a b="x"><img src="https://...">` is still caught. Opening, closing and other bogus tags, newlines inside the unclosed value, and code-span variants are covered. | `node/test/audit22/a22-unclosed-quote-bypass.test.js` |

## Performance

- The CommonMark check runs only for tags that contain a quoted value unterminated before a `<` or never closed. Its lookups for the next `"`, `'` and `>` use forward-only cursors, and results are cached per tag start, so inputs where many candidate tags fail only near the end of the string stay linear.
- Detection plus neutralization, 1 / 2 / 4 MiB (ms), from the A22 perf test:
  - repeated `<a b="`: 85 / 146 / 279
  - repeated `<a b="<x>`: 73 / 162 / 473
  - repeated `<a b="<img `: 104 / 143 / 343
  - repeated `<a b="<x>">`: 141 / 317 / 757
  - repeated `<a b='<a b='`: 90 / 177 / 378
  - repeated `<a b="x`: 104 / 133 / 367
  - `<a b="` repeated then one `"``: 91 / 147 / 355
  - repeated `<a b="![a](`: 198 / 452 / 786
  - many `<a b="` before a remote `<img>`: 94 / 172 / 412
  - repeated `</a b="`: 43 / 72 / 193
  - repeated `<a  b = "`: 57 / 86 / 206

## Browser check

The Round 22 payloads and the added variants were rendered with markdown-it (`html: true`) and loaded in headless Chrome against a local hit-counting server, before and after neutralization. Every payload that Chrome fetched before neutralization was flagged, and no neutralized output fetched the remote URL. The negative controls (valid tags whose quoted value contains a literal `<img>`) were not fetched by Chrome and are not flagged.

## Verification

- Node audit tests (`test/audit*/*.test.js` + `test/audit8-fixes.test.js`): 112 tests, 111 passed, 0 failed, 1 skipped.
- `node` `npm test`: 348 tests, 342 passed, 0 failed, 5 skipped.
- root `npm test`: 129 tests, 128 passed, 0 failed, 1 skipped.
- `node --test test/redteam/*.test.js`: 6 passed, 0 failed.
- `forge test`: 753 passed, 0 failed.
