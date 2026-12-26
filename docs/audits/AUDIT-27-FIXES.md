# Audit round 27 fixes (branch redteam-fixes-27, 2026-12-19)

Base: `audit-27` @ `a595f74` (the audit-27 report and PoC). Local only; no push. Rule summary: `docs/governance-design.md` section 36.

The PoC in `node/test/audit27/a27-css-backslash-url-bypass.test.js` is flipped from a bug reproduction to a regression test. Every blocked payload is checked at the scanner (`hasRemoteImage`), after neutralization, through the AgentGate (remote_image flag, session taint includes remote_image, delivered text inert) and through MCP `markUntrusted("run_job")` (remote_image flag).

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| **A27-01** | **Medium** | **Fixed** | Regression from the Round 26 fix: `decodeCssAware()` decodes CSS escapes outside strings, which includes the argument of an unquoted `url(...)`, and `urlArg()` then ran `decodeCssValue()` on that argument again. After two decodes, `url(\\\\host/x.png)` (4 backslashes) became `\host/x.png` and `url(\\/host/x.png)` became `/host/x.png`, neither of which looks remote, while Chrome decodes once and fetches `//host/x.png`. Now the unquoted `url(...)` argument is checked exactly as `decodeCssAware()` left it (escapes decoded exactly once, as the browser does); only the placeholders `\u0001` / `\u0002` that `decodeCssAware()` uses for escaped quotes are restored to `"` / `'`, so an escaped quote inside an unquoted url is seen as the literal quote character. Quoted arguments (`url("...")`, `@import "..."`, quoted `image-set(...)` candidates) are copied verbatim by `decodeCssAware()`, so they are still decoded exactly once by `decodeCssValue()`. `@import url(...)` and `image-set(url(...))` go through the same `urlArg()`, so they are fixed too. | `node/test/audit27/a27-css-backslash-url-bypass.test.js` |

## Tests

- The control and all 13 PoCs now assert BLOCKED, plus 10 extra blocked variants: quoted and single-quoted `url()` with 4 backslashes, `@import` string with 4 backslashes, `image-set(url())` with 2 backslashes + slash, `-webkit-image-set(url())` and quoted `image-set()` string with 4 backslashes, 8 backslashes, hex-escaped scheme + 4 backslashes, comment before an unquoted 4-backslash url, SVG `<style>`.
- Unflagged controls: one backslash + slash (`url(\/host)`, not fetched by Chrome), and an escaped quote followed by `//host` in unquoted and quoted `url()` (the URL starts with a literal quote, so it is not remote; Chrome 0 hits).
- Note: `url(\\\\local.png)` (4 backslashes before a local name) is flagged again, as it was before Round 26 (`6aca3c2`): decoded once it is `\\local.png`, and the scanner treats backslashes as slashes, so it looks like `//local.png`. This is the pre-Round-26 fail-closed behaviour.
- Linear-time check at 1 / 2 / 4 MiB (detection + neutralization, ms): unquoted 4-backslash local 41 / 87 / 185, escaped quotes in unquoted url 147 / 285 / 570, quoted 4-backslash local 37 / 74 / 151.

## Browser check

The 13 A27 PoCs, the extra variants and the unflagged controls (26 cases) were rendered with markdown-it (`html: true`) and loaded in headless Chrome against a local hit-counting server, before and after neutralization. All 13 PoCs were fetched before neutralization and are now flagged; every neutralized output fetched 0 remote URLs.

## Verification

Targeted suites only (per Darren's instruction):

`node --test test/audit13/*.test.js test/audit14/*.test.js test/audit15/*.test.js test/audit16/*.test.js test/audit18/*.test.js test/audit19/*.test.js test/audit20/*.test.js test/audit21/*.test.js test/audit22/*.test.js test/audit23/*.test.js test/audit24/*.test.js test/audit26/*.test.js test/audit27/*.test.js test/agent-gate.test.js test/mcp.test.js test/redteam/*.test.js`: 191 tests, 191 passed, 0 failed. By group: audit13 6, audit14 5, audit15 5, audit16 3, audit18 5, audit19 5, audit20 9, audit21 5, audit22 11, audit23 22, audit24 38, audit26 36, audit27 26, agent-gate 6, mcp 3, redteam 6.

Not run (per instruction): `forge`, root `npm test`, unrelated `node` tests.
