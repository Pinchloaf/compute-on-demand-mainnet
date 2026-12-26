# Audit round 28 fixes (branch redteam-fixes-28, 2026-12-19)

Base: `governance-g1` @ `afa5d9e`, plus the audit-28 report and PoC from `audit-28` @ `292410a` (`docs/audits/AUDIT-28.md`, `node/test/audit28/`). Local only; no push. Rule summary: `docs/governance-design.md` section 37.

The PoC in `node/test/audit28/a28-css-control-escape-url-bypass.test.js` is flipped from a bug reproduction to a regression test. Every blocked payload is checked at the scanner (`hasRemoteImage`), after neutralization, through the AgentGate (remote_image flag, session taint includes remote_image, delivered text inert) and through MCP `markUntrusted("run_job")` (remote_image flag).

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| **A28-01** | **Medium** | **Fixed** | Regression from Round 27. `decodeCssAware()` mapped escaped quotes outside strings to the in-band placeholders U+0001 / U+0002, and the Round 27 helper `decodedUnquotedUrl()` turned those placeholders back into `"` / `'` in unquoted `url(...)` arguments. A CSS escape that legitimately decodes to U+0001 / U+0002 (`\1`, `\2`, `\01`, `\000001`) or a raw U+0001 / U+0002 byte produced the same characters and became a quote, hiding the remote URL. Now no placeholder characters are used: `decodeCssAware()` returns `{ text, eq }`, where `eq` is an out-of-band `Set` of output indices holding quote characters that came from an escape (or `null`). `cssHasRemote()` treats a quote as a string delimiter only when its index is not in `eq`, everywhere a quote can start a string: the top-level scan, `urlArg()`, `@import` strings and `image-set()` candidates. An escaped quote is written to the output as the literal `"` / `'`, and an unquoted `url(...)` argument is checked exactly as decoded (still decoded once, so A27-01 stays fixed). The placeholder constants and `decodedUnquotedUrl()` were removed. The output index is tracked with a running length, so recording escaped quotes stays linear. | `node/test/audit28/a28-css-control-escape-url-bypass.test.js` |
| **A28-02** | **Medium** | **Fixed** | Regression from Round 26. Inside quoted strings, `decodeCssAware()` and `cssStringEnd()` skipped an escape as backslash + one character. A CSS hex escape also consumes one optional trailing whitespace character, and whitespace includes LF, CR, FF and CRLF, so in `url("\1<LF>//host/x.png")` the scanner treated that newline as ending a bad-string and checked only `"\1"`. A new helper `cssEscapeEnd()` implements the CSS Syntax Level 3 escape consumption (escaped newline; hex escape of 1-6 digits plus one optional trailing whitespace, with CRLF counted as one; backslash + other character; trailing backslash at EOF) and is used by both string scans. `decodeCssEscape()` and `decodeCss()` already consumed the trailing whitespace of hex escapes outside strings and inside string values. | same |

## Tests

- The control and all 25 PoCs (18 A28-01, 7 A28-02) now assert BLOCKED, plus 9 extra A28-01 cases (raw U+0001 / U+0002 bytes, `\1` followed by CR / FF / CRLF / tab, `\2` before https, srcdoc, escaped quote in the A26 string trick) and 12 extra A28-02 cases (FF, CRLF, single-quoted outer, escaped newline continuation, image-set / -webkit-image-set / image-set(url()) strings, `@import` with FF, srcdoc, SVG `<style>`, after the string trick, content string with hex escape + LF).
- Behaviour checks: A27-01 backslash forms still blocked; escaped quotes in unquoted and quoted `url()` stay unflagged (the URL starts with a literal quote; Chrome 0 hits); the A26-01 string trick still blocked; an unescaped newline still ends a bad string.
- Linear-time check at 1 / 2 / 4 MiB over 14 patterns (see below).

## Performance

Detection plus neutralization, 1 / 2 / 4 MiB (ms):

- escaped quotes outside strings: 102 / 232 / 529
- escaped quotes + unquoted url: 169 / 335 / 698
- `\1` escapes in unquoted url: 156 / 311 / 635
- raw U+0001 / U+0002: 25 / 50 / 99
- hex escape + LF inside strings: 67 / 125 / 257
- hex escape + CRLF inside strings: 62 / 123 / 263
- quoted url hex escape + LF: 165 / 325 / 686
- backslash-newline inside strings: 57 / 102 / 218
- repeated lone quotes: 117 / 247 / 782
- repeated strings ending in `url(`: 51 / 95 / 196
- unquoted 4-backslash local: 48 / 95 / 193
- repeated comments: 35 / 65 / 126
- repeated `<style>` + `</style>` at end: 127 / 294 / 648
- `@import` local strings: 190 / 390 / 840

## Browser check

The A28-01 and A28-02 payloads, the extra variants and A26-01 / A27-01 spot checks were rendered with markdown-it (`html: true`) and loaded in headless Chrome against a local hit-counting server, before and after neutralization. Every payload Chrome fetched before neutralization is flagged, and every neutralized output fetched 0 remote URLs. (An earlier Chrome run reported 0 hits before neutralization for the A28-02 LF cases only because the box had run out of free inodes, mostly from leftover headless Chrome profile directories in `/tmp`; after removing the finished probe profiles the rerun showed the expected hits.)

## Verification

Targeted suites only (per Darren's instruction):

`node --test test/audit13/*.test.js test/audit14/*.test.js test/audit15/*.test.js test/audit16/*.test.js test/audit18/*.test.js test/audit19/*.test.js test/audit20/*.test.js test/audit21/*.test.js test/audit22/*.test.js test/audit23/*.test.js test/audit24/*.test.js test/audit26/*.test.js test/audit27/*.test.js test/audit28/*.test.js test/agent-gate.test.js test/mcp.test.js test/redteam/*.test.js`: 240 tests, 240 passed, 0 failed. By group: audit13 6, audit14 5, audit15 5, audit16 3, audit18 5, audit19 5, audit20 9, audit21 5, audit22 11, audit23 22, audit24 38, audit26 36, audit27 26, audit28 49, agent-gate 6, mcp 3, redteam 6.

Not run (per instruction): `forge build` / `forge test`, root `npm test`, unrelated `node` tests.
