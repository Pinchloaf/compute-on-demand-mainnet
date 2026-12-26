# Audit round 23 fixes (branch redteam-fixes-23, 2026-12-19)

Base: `governance-g1` @ `4cec294` (includes the audit-23 report and PoC). Local only; no push, no live RPC broadcasts. Rule summary: `docs/governance-design.md` section 33.

The PoCs in `node/test/audit23/a23-rawtext-bogus-tag-bypass.test.js` are flipped to assert **BLOCKED** and extended with more raw-text / `<style>` variants, fail-closed scanning inside valid raw-text bodies, `<script src/href/xlink:href>` checks, remote `<style>` CSS checks, benign controls and a 1 / 2 / 4 MiB linear-time check. Every blocked payload is checked at the scanner (`hasRemoteImage`), after neutralization, through the AgentGate (remote_image flag, session taint includes remote_image, delivered text inert) and through MCP `markUntrusted("run_job")` (remote_image flag).

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| **A23-01** | **Medium** | **Fixed (fail-closed)** | Owner decision: close the whole raw-text skip surface fail-closed. `scanHtmlAt` no longer skips the bodies of `<script>`, `<textarea>`, `<title>`, `<noscript>` and `<xmp>`; scanning continues right after the start tag (or right after `<` when the tag was shortened as bogus), so HTML loaders and markdown images inside or after them are always scanned, whether the start tag is valid or malformed. The start tag's own attributes are still checked, so `<script src/href/xlink:href>` detection is unchanged. For `<style>`, the CSS body is still checked with `cssHasRemote`; when the block is remote (remote CSS, or a remote attribute on the start tag) it is still removed through `</style>`. When it is not remote, scanning continues right after the `<style...>` start tag instead of skipping the body. The now-unused `RAW_TEXT` set was removed. | `node/test/audit23/a23-rawtext-bogus-tag-bypass.test.js` |

## Existing test updated

- `node/test/audit20/a20-remote-image-bypasses.test.js`: the negative controls `script_body_skipped` (`<script>const x = "<img src=https://example.com>";</script>`) and `textarea_body` (`<textarea><img src="https://example.com"></textarea>`) asserted that raw-text bodies are not flagged. Under the fail-closed decision these are now flagged on purpose, so both entries were removed from the benign list, with a comment pointing to the audit23 tests (which check the flagged behaviour). The other benign controls (`<a href>`, `<area href>`, local script src, valid quoted attribute holding a literal `<img>`, plain text) are unchanged and still pass.

## Consequence

Valid raw-text bodies are now scanned too, so e.g. `<noscript><img src="https://..."></noscript>` or an `<img>` inside a `<script>` body is flagged and neutralized even though Chrome does not load it. This is an accepted false positive of the fail-closed approach.

## Performance

- Because non-remote `<style>` bodies are no longer skipped, repeated `<style>` tags made `findCloseTag` and `cssHasRemote` rescan to the end of the string for every tag (the audit19 suite stopped finishing). Two linear-time caches fix this: `findCloseTag` remembers the earliest position from which no close tag exists up to the end, and a non-remote `<style>` CSS range is remembered so later `<style>` tags inside it (same `</style>`) reuse the non-remote result. Both are saved and restored around `srcdoc` recursion and cleared after each top-level call.
- Detection plus neutralization, 1 / 2 / 4 MiB (ms), from the A23 perf test:
  - repeated `<style x="`: 98 / 144 / 344
  - repeated `<script>`: 74 / 136 / 307
  - repeated `<noscript>`: 64 / 103 / 264
  - repeated `<style>`: 131 / 270 / 547
  - repeated `<style></style>`: 93 / 180 / 394
  - repeated `<textarea>`: 50 / 101 / 268
  - repeated `<xmp a="`: 53 / 134 / 192
  - repeated `<title x="<x>`: 61 / 94 / 217
  - repeated `<style>a{}</style>`: 98 / 172 / 388
  - repeated remote style blocks: 86 / 146 / 288
  - `<style>` then many `</style`: 86 / 192 / 399
  - repeated `<script>` then `</script>`: 59 / 98 / 260

## Browser check

The Round 23 payloads and the added variants were rendered with markdown-it (`html: true`) and loaded in headless Chrome against a local hit-counting server, before and after neutralization. Every payload Chrome fetched before neutralization was flagged, and no neutralized output (41 payloads checked) fetched the remote URL.

## Verification

- Node audit tests (`test/audit*/*.test.js` + `test/audit8-fixes.test.js`): 134 tests, 133 passed, 0 failed, 1 skipped.
- `node` `npm test`: 348 tests, 342 passed, 0 failed, 5 skipped.
- root `npm test`: 129 tests, 128 passed, 0 failed, 1 skipped.
- `node --test test/redteam/*.test.js`: 6 passed, 0 failed.
- `forge test`: 753 passed, 0 failed.
