# Audit round 24 fixes (branch redteam-fixes-24, 2026-12-19)

Base: `audit-24` @ `baa01c2` (the audit-24 report and PoCs). Local only; no push, no merge into `governance-g1`. Rule summary: `docs/governance-design.md` section 34.

The PoCs in `node/test/audit24/` are flipped from bug reproductions to regression tests. Every blocked A24-01 payload is checked at the scanner (`hasRemoteImage`), after neutralization, through the AgentGate (remote_image flag, session taint includes remote_image, delivered text inert) and through MCP `markUntrusted("run_job")` (remote_image flag).

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| **A24-01** | **Medium** | **Fixed** | `tagRemote()` handled `<link>` by checking only `href`, so `<link rel=preload as=image imagesrcset="...">` loaded a remote image the scanner missed. For `name === "link"`, `imagesrcset` is now also checked as a srcset (`srcsetRemote(decodeHtmlAll(attrs.get("imagesrcset")))`), regardless of `rel`/`as` (fail-closed, as the audit suggested). Other `<link>` loader attributes were checked in headless Chrome: `src`, `srcset` and `imagesrc` on `<link>` are not fetched, and `imagesrcset` on `<source>`/`<img>` is not fetched either, so no other attribute needed adding. `href` behaviour is unchanged (any remote `<link href>`, including `rel=canonical`, was already flagged). | `node/test/audit24/a24-link-imagesrcset-bypass.test.js` |
| **A24-02** | **Medium** | **Fixed** | `findCloseTag()` cached only misses (`noneFrom`). It now also caches the last found close tag per name: the close found from position q is the first close tag for every position in `[q, close.start]`, so repeated `<style>` tags before one `</style>` reuse it instead of rescanning the suffix. A second quadratic path was found while testing: `cssHasRemote()` searched for `url(`, `@import` and `image-set(` from the current position on every token, so one `<style>` body full of local `url(...)` tokens (e.g. repeated `<style>a{x:url(/l)}` + `</style>`) was quadratic inside a single call (about 1.4 / 6.2 / 45.7 s at 1 / 2 / 4 MiB). `cssHasRemote()` now keeps forward-only cursors for the three needles, so each is searched forward only. The `<style>` body is also only copied (`slice`) when it is actually checked, not on a cache hit. The close-tag hit cache lives in the per-string `CLOSE` map, which is already saved/restored around `<iframe srcdoc>` recursion and cleared after each top-level call; the CSS cursors are local to one `cssHasRemote()` call. | `node/test/audit24/a24-style-close-quadratic.test.js` |

## Tests

- `a24-link-imagesrcset-bypass.test.js`: the 12 PoCs now assert BLOCKED, plus 9 more variants (behind the A22 bogus prefix, local-then-remote and remote-then-local srcset candidates, width descriptors, entity-encoded tab, numeric entities with leading zeros, self-closing, newlines between attributes, `imagesrcset` without `rel`). Benign controls: local-only `imagesrcset`, local stylesheet/icon, relative `imagesrcset` with `imagesizes`, `data:` `imagesrcset`, slash-separated attributes (not parsed as a tag, not fetched by Chrome), `<a href>`, plain text. Existing behaviour check: remote `<link rel=canonical href>` and `<link rel=stylesheet href>` stay flagged. A 1 / 2 / 4 MiB linearity check on repeated `<link imagesrcset>`.
- `a24-style-close-quadratic.test.js`: the 4 quadratic PoCs now assert linear time at 1 / 2 / 4 MiB (1 MiB under 1000 ms, 4 MiB under 4000 ms, 2 -> 4 MiB ratio under 3.2), plus 8 more patterns (local `url()` bodies, unclosed `url("`, `@import "`, `image-set(`, srcdoc with local `url()` bodies, remote style after the repeated styles, outer styles around srcdocs, repeated `<style>` then many `</style>`). A correctness test checks that cached close tags stay right across srcdoc nesting and across several separate `</style>` tags.

## Performance

Detection plus neutralization, 1 / 2 / 4 MiB (ms), from the A24-02 test:

- control, repeated `<style>` (no close tag): 164 / 239 / 431
- repeated `<style>` + `</style>` at end: 102 / 186 / 397
- repeated `<style>` + `</STYLE>` at end: 102 / 192 / 386
- repeated `<style></style`: 77 / 162 / 308
- srcdoc: repeated `&lt;style&gt;` + `&lt;/style&gt;` at end: 109 / 232 / 559
- repeated `<style>a{x:url(/l)}` + `</style>` at end: 154 / 293 / 581
- repeated `<style>url("` + `</style>` at end: 149 / 313 / 592
- repeated `<style>@import "` + `</style>` at end: 219 / 437 / 843
- repeated `<style>image-set(` + `</style>` at end: 65 / 128 / 256
- srcdoc with local `url()` style bodies + `</style>`: 148 / 301 / 630
- repeated `<style>` + `</style>` then remote style: 145 / 292 / 610
- outer styles around srcdocs with style + close: 128 / 254 / 513
- repeated `<style>` then many `</style>`: 79 / 136 / 353

Before the fix the four PoC patterns took about 0.4 / 1.4 / 5.2 s at 16 / 32 / 64 KiB.

## Browser check

The A24-01 payloads and added variants (28 cases, plus 10 more loader-attribute probes) were rendered with markdown-it 14 (`html: true`) and loaded in headless Chrome against a local hit-counting server, before and after neutralization. Every payload Chrome fetched before neutralization was flagged, and no neutralized output fetched a remote URL (0 hits in every case).

## Verification

- Node audit tests (`test/audit*/*.test.js` + `test/audit8-fixes.test.js`): 172 tests, 171 passed, 0 failed, 1 skipped.
- `node` `npm test`: 348 tests, 342 passed, 0 failed, 5 skipped, 1 todo.
- root `npm test`: 129 tests, 128 passed, 0 failed, 1 skipped.
- `node --test test/redteam/*.test.js`: 6 passed, 0 failed.
- `forge test`: 753 passed, 0 failed (52 suites).
