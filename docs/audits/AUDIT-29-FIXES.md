# Audit round 29 fixes (branch redteam-fixes-29, 2026-12-19)

Base: `governance-g1` @ `c2c51b7`, plus the audit-29 report and PoC from `audit-29` @ `a530497` (`docs/audits/AUDIT-29.md`, `node/test/audit29/`). Local only; no push. Rule summary: `docs/governance-design.md` section 38.

The PoC in `node/test/audit29/a29-css-dotted-i-lowercase-index-bypass.test.js` is flipped from a bug reproduction to a regression test. Every blocked payload is checked at the scanner (`hasRemoteImage`), after neutralization, through the AgentGate (remote_image flag, session taint includes remote_image, delivered text inert) and through MCP `markUntrusted("run_job")` (remote_image flag).

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| **A29-01** | **Medium** | **Fixed** | Pre-existing. `cssHasRemote()` searched `const t = css.toLowerCase()` and used positions from `t` to index `css` (and the escaped-quote set `eq`). JavaScript `toLowerCase()` turns U+0130 (`İ`) into two UTF-16 code units (`i\u0307`), so every `İ` before a loader shifted later positions and the loader was missed. A new helper `asciiLower(s)` folds only ASCII `A`-`Z` to `a`-`z`, so its result always has the same length as the input. `cssHasRemote()` now uses `asciiLower(css)`. HTML and CSS case-insensitive matching only concerns ASCII letters, so detection is otherwise unchanged. `asciiLower()` returns the input unchanged when it has no ASCII upper-case letter, otherwise folds runs of `A`-`Z` in one pass (linear). | `node/test/audit29/a29-css-dotted-i-lowercase-index-bypass.test.js` |

## Audit of `toLowerCase()` / `toUpperCase()` sites

`node/src/remote-image.js`:

| Line (before fix) | Code | Index-bearing? | Action |
|---|---|---|---|
| 656 | `const t = css.toLowerCase();` in `cssHasRemote()` | Yes: positions from `t` index `css` and `eq` | Replaced with `asciiLower(css)` |
| 43 | `name.toLowerCase()` in `namedRef()` | No: maps a whole entity name | Unchanged |
| 131 | `String.fromCharCode(c).toLowerCase()` in label normalization | No: builds a normalized label character by character; Unicode folding is intended there | Unchanged |
| 246 | `normLabel()` | No: whole-label key | Unchanged |
| 469 | `name.toLowerCase()` for HTML named entities | No: whole-name key | Unchanged |
| 788 | tag name `s.slice(ns, i).toLowerCase()` | No: the slice uses original indices; the result is only compared with tag names | Unchanged |
| 807 | attribute name `s.slice(as, i).toLowerCase()` | No: same as tag names | Unchanged |
| 939, 960 | `type` / `http-equiv` value `.trim().toLowerCase()` | No: whole-value comparison | Unchanged |
| 1042 | bogus-comment tag name | No: whole-name comparison | Unchanged |
| 1140 | `indexOfCI()`: `s[i + k].toLowerCase() === needle[k]` | No: compares one character at a time at original indices | Unchanged |

`node/src/agent-gate.js` line 70: `wm[0].toLowerCase()` lowercases a regex match used as a map key; no index maps back. `node/src/mcp.js`: no `toLowerCase()` / `toUpperCase()`.

## Tests

- The control and all 17 PoCs now assert BLOCKED, plus 20 extra cases: `İ` before `<img>`, upper-case `<IMG>`, `<style>`, SVG `<style>`, SVG presentation `fill`, `<iframe srcdoc>`, `<link imagesrcset>`, `<meta refresh>`, `<base>` + relative img, inline `style`, attribute area, `<noscript>`, markdown images (inline, reference, angle-bracket), combined with escaped quotes, the A28-02 hex escape + LF form and the A27-01 4-backslash form, and many `İ`. Benign controls with `İ`.
- Linear-time check at 1 / 2 / 4 MiB over 8 patterns.
- `asciiLower` length invariance checked: `İ`, `ẞ`, a surrogate pair and a lone surrogate keep their length (plain `toLowerCase()` doubles `İ`). Micro-benchmark, `asciiLower` vs `toLowerCase()`, 1 / 2 / 4 MiB: upper-case ASCII 3 / 5 / 8 ms vs 2 / 1 / 2 ms; `İaB` repeated 49 / 95 / 165 ms vs 13 / 26 / 56 ms.

## Performance

Detection plus neutralization, 1 / 2 / 4 MiB (ms):

- `İ` repeated + url: 141 / 284 / 567
- `İ` + upper-case CSS: 176 / 354 / 913
- only `İ`: 1 / 3 / 6
- upper-case ASCII only: 1 / 2 / 3
- mixed case tags: 116 / 246 / 556
- `İ` in markdown: 426 / 839 / 1675
- repeated `<style>` + `</style>` at end: 114 / 268 / 588
- escaped quotes outside strings: 110 / 208 / 552

## Browser check

The 17 A29-01 PoCs and 20 extras (37 cases) were rendered with markdown-it (`html: true`) and loaded in headless Chrome against a local hit-counting server, before and after neutralization. Every payload Chrome fetched before neutralization is flagged, and every neutralized output fetched 0 remote URLs. The `/tmp/rtfix29-chrome-*` profile directories were removed afterwards.

## Verification

Targeted suites only (per Darren's instruction):

`node --test test/audit13/*.test.js ... test/audit29/*.test.js test/agent-gate.test.js test/mcp.test.js test/redteam/*.test.js`: 280 tests, 280 passed, 0 failed. By group: audit13 6, audit14 5, audit15 5, audit16 3, audit18 5, audit19 5, audit20 9, audit21 5, audit22 11, audit23 22, audit24 38, audit26 36, audit27 26, audit28 49, audit29 40, agent-gate 6, mcp 3, redteam 6.

The first combined run failed 1 timing test (`A22: linear time on 1 / 2 / 4 MiB unclosed-quote adversarial inputs`, "repeated </a b=\" scaling 40/81/334") while the box was busy; rerun alone, audit22 passed 11/11 twice, and the full targeted run then passed 280/280.

Not run (per instruction): `forge build` / `forge test`, root `npm test`, unrelated `node` tests.
