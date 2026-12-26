# AUDIT-21: governance-g1 @ 2ae036f (Round 21 Independent Audit)

Authorized internal security audit for Darren (Pinchloaf). Local only: no push, no live RPC broadcasts, no keys, no model downloads.
Branch `audit-21` (worktree `/workspace/cod-work/audit21/wt`), branched from `governance-g1` at `2ae036f`. Review only: production source unchanged.

**Verdict: NOT CLEAN (1 Medium finding in `node/src/remote-image.js`; clean-round counter stays at 0).**

## Round 20 fix verification

- **A20-01 fix holds.** Bogus tag prefixes before a live tag (`<im<<img ...>`, `</<img ...>`, `<!x <img ...>`, unquoted-value cases, plus the A20 variants in the regression suite) are detected and neutralized; markdown-it output confirms the inner tag is live.
- **A20-02 fix holds.** `!<img ...>[x]`, `!<style>@import ...</style>[x]`, `!![a](...)[x]`, `!<img ...><img ...>[x]`, `![a]<img ...>[x]` with `[x]: remote`: the fixed-point neutralization leaves no live remote image (no remote `<img>` in the markdown-it output of the delivered text; leftover `![...]` forms are undefined references rendered as literal text or plain links).
- **A20-03 fix holds.** `<base href>` (quoted, protocol-relative), `<iframe srcdoc>` (entity-encoded, nested), SVG presentation `url()`, `<script href>`, `<meta http-equiv=refresh>` (upper case, spaces around `=`, bare `;URL` form) are detected and neutralized.
- **A18/A19 fixes still hold:** block-quote / list / nested-list / lazy-continuation multi-line reference labels, CR-only line endings, destination on the next line, escaped `\>` in angle destinations, entity / backslash scheme disguises.
- **Performance:** repeated `image-set(` at 0.66 / 1.32 / 2.64 MiB takes 34 / 42 / 87 ms (linear); the A20 1 MiB adversarial perf test passes.

## Finding

| ID | Severity | Title | Impact | PoC |
|---|---|---|---|---|
| **A21-01** | **Medium** | Unquoted `url()` inside `image-set()` / `-webkit-image-set()` is skipped | In `cssHasRemote`, when the `image-set(` token comes before the `url(` inside it, the image-set branch checks only quoted string candidates (so `image-set('https://...')` and `image-set(url('https://...'))` are caught) and then advances past the whole image-set body, assuming "url() candidates are caught by the url( branch)". The unquoted `url(https://...)` inside was never visited. So `<div style="background:image-set(url(https://attacker/...) 1x)">`, the same in a `<style>` element, `-webkit-image-set(url(...))`, multi-candidate lists and SVG `style=` are not flagged, neutralization leaves them unchanged, and `AgentGate.call(run_job)` delivers them verbatim with no `remote_image` flag and no taint. Headless Chrome (markdown-it `html: true` output, local hit-counting server) fetched the URL for the style-attribute, `<style>`-element and `-webkit-image-set` forms, before and after neutralization. | `node/test/audit21/a21-remote-image-bypasses.test.js` |

Suggested fix: in the image-set branch, also scan the body for `url(` (unquoted and quoted), or do not skip past the body and let the main loop visit the inner `url(`; treat `-webkit-image-set(` the same.

## Other constructs checked (no remote load observed or not rendered)

`image('https://...')` (Chrome did not fetch), SVG `<pattern href/xlink:href>` external (no fetch), `<animate values="url(...)"/>` (no fetch), `<portal>`, `<applet>`, `<img lowsrc/dynsrc>`, `<noscript>` content, `<?xml-stylesheet?>`, `<object codebase>`, HTML comments / bogus comments / declarations / CDATA before `<img>` (inner `<img>` still caught), `<template>` (caught), `<textarea>`/`<title>`/`<xmp>` (raw text, not rendered). Inline `<script>` bodies can fetch, but script execution in delivered peer text is outside the remote-image rule's scope and unchanged from earlier rounds.

## Boundary sweep

- `0aae9cd..2ae036f` changes only `node/src/remote-image.js`, its tests and docs. Governance contracts (`Governor`, `ReviewerBook`, `ParamRegistry`, `ReleaseRegistry`, `StakeSnapshot`, `Timelock`), core market contracts (`JobEscrow`, `JobEscrowV2`, `EscrowDisputes`, `VerdictAppeals`, `ProviderRegistry`, `PeerKeyVerifier`), governance node / sandbox / local approval UI / hunter / reviewer tooling, worker and P2P layers are unchanged since the earlier rounds that reviewed them. No new findings there.
- AgentGate / MCP: the finding is in the shared remote-image scanner and reproduces end to end through `AgentGate.call(run_job)`.

## Verification suites on 2ae036f

- Forge (`forge test --summary`): 753 passed, 0 failed, 0 skipped.
- Node audit suite (`node --test test/audit*/*.test.js test/audit8-fixes.test.js`): baseline 96 tests, 95 passed, 0 failed, 1 skipped; with the 2 Round 21 tests: 98 tests, 97 passed, 0 failed, 1 skipped.
