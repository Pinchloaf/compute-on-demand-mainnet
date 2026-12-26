# Audit round 26 fixes (branch redteam-fixes-26, 2026-12-19)

Base: `audit-26` @ `e456b0c` (the audit-26 report and PoC). Local only; no push. Rule summary: `docs/governance-design.md` section 35.

The PoC in `node/test/audit26/a26-css-string-url-bypass.test.js` is flipped from a bug reproduction to a regression test. Every blocked payload is checked at the scanner (`hasRemoteImage`), after neutralization, through the AgentGate (remote_image flag, session taint includes remote_image, delivered text inert) and through MCP `markUntrusted("run_job")` (remote_image flag).

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| **A26-01** | **Medium** | **Fixed** | `cssHasRemote()` did not track CSS string literals, so a string ending in `url(` (e.g. `content:"url("`) made it treat the string's closing quote as the opening quote of a quoted `url(...)` argument and skip a later remote `url(...)`. `cssHasRemote()` now tokenizes the raw CSS the way CSS Syntax Level 3 does, in a new `decodeCssAware()`: comments outside strings are removed; escapes outside strings are decoded, with an escaped quote mapped to a placeholder so it can never act as a string delimiter; string literals are copied verbatim (escaped quotes, escaped backslashes, escaped newlines and comment markers inside strings stay literal) and end at the matching unescaped quote, at an unescaped newline (bad-string) or at EOF. The scan then skips every string literal as a whole unless it is the argument of `url(`, `@import` or an `image-set(` candidate, so `url(`, `@import` or `image-set(` inside a string can no longer hide what follows. Both quote characters are searched with the existing forward-only cursors. The three callers (`<style>` bodies, inline `style` attributes, SVG presentation attributes) now pass CSS before `decodeCss()`, because `decodeCss()` removed comments and decoded escapes without regard to strings. `decodeCss()` is still used to decode escapes inside url / string values. | `node/test/audit26/a26-css-string-url-bypass.test.js` |

## Related gaps closed

- **Comments are removed, not replaced by a space.** `decodeCss()` replaced `/* ... */` with a space, so `url/*c*/(https://...)`, which browsers treat as `url(...)`, was missed in `<style>`, inline `style` and SVG presentation attributes. Comments outside strings are now removed entirely.
- **SVG presentation attributes.** `presentationRemote()` only ran `cssHasRemote()` when the value matched `/url\s*\(/i`, which missed `fill="url/**/(https://...)"` and `fill="\75 rl(https://...)"`. Chrome fetched the escaped form. The prefilter was removed; `cssHasRemote()` is linear on these short values anyway.

## Tests

- The 10 PoCs now assert BLOCKED, plus 23 more variants: comment marker inside a string (`content:"/*"`), escaped quotes inside strings (`content:"a\"url("`, single-quoted), escaped backslash before the closing quote, escaped newline inside a string, bad strings ended by newline / CR, string ending in `image-set(` followed by remote `image-set(` (quoted and unquoted `url(`), `@import` string after the string trick, escaped `url(` and `url/*..*/(` after the string trick and plain, escaped and comment forms in inline `style`, SVG presentation `fill`, escaped backslash in a url argument, protocol-relative URL, srcdoc inline style, and `-webkit-image-set`.
- Benign controls: remote-looking text inside CSS strings (including after an escaped quote), `image-set(` text inside a string, local CSS, commented-out remote url, local inline style, local SVG fill, and `<style>div::before{content:"x\n"}div{background:url("https://...")}</style>`. In that last one the newline ends the bad string and the quote after it opens a new string that swallows `url(`, so Chrome loads nothing (0 hits); the old scanner's `true` there was a false positive.
- Linear-time check at 1 / 2 / 4 MiB over 20 CSS adversarial patterns (1 MiB under 1000 ms, 4 MiB under 4000 ms, 2 -> 4 MiB within the linear bound).

## Performance

Detection plus neutralization, 1 / 2 / 4 MiB (ms), from the A26 perf test:

- repeated strings ending in `url(`: 77 / 95 / 199
- repeated strings with escaped quotes: 54 / 120 / 181
- repeated unterminated strings: 46 / 111 / 185
- repeated bad strings + newlines: 54 / 108 / 246
- repeated lone quotes: 116 / 245 / 756
- repeated backslashes in strings: 86 / 173 / 456
- repeated trailing backslashes: 61 / 121 / 237
- repeated comments: 30 / 59 / 117
- repeated unclosed comment starts: 45 / 82 / 164
- repeated comment markers in strings: 52 / 103 / 213
- repeated `url/*..*/(`: 122 / 245 / 508
- repeated local `url()` + strings: 112 / 223 / 446
- repeated `@import` local: 178 / 361 / 736
- repeated `image-set` local: 107 / 214 / 430
- repeated `image-set(` in strings: 49 / 102 / 194
- repeated `<style>` with string trick + close: 76 / 155 / 374
- repeated `<style>` blocks with strings: 130 / 286 / 633
- repeated inline styles with strings: 108 / 220 / 477
- repeated SVG fill: 165 / 345 / 700
- srcdoc repeated styles with strings: 90 / 240 / 489

`decodeCssAware()` returns its input unchanged when there are no quotes, escapes or comments, and otherwise builds its output from slices, so it stays linear.

## Browser check

The A26-01 payloads and added variants were rendered with markdown-it 14 (`html: true`) and loaded in headless Chrome against a local hit-counting server, before and after neutralization (55 recorded cases, some with an added `<div>` so backgrounds are painted). Every payload Chrome fetched before neutralization is flagged, and every neutralized output fetched 0 remote URLs.

## Verification

Targeted suites only (Darren's instruction: skip unchanged suites that passed in the last rounds; only `node/src/remote-image.js` and the audit26 test changed):

- `node --test test/audit1[3-9]/*.test.js test/audit2*/*.test.js test/agent-gate.test.js test/mcp.test.js test/redteam/*.test.js`: 173 tests, 173 passed, 0 failed. By directory: audit13 6, audit14 5, audit15 5, audit16 3, audit18 5, audit19 5, audit2 8, audit20 9, audit21 5, audit22 11, audit23 22, audit24 38, audit26 36, agent-gate 6, mcp 3, redteam 6.
- Not re-run this round (per instruction): `forge build` / `forge test`, root `npm test`, the rest of `node` `npm test`.
