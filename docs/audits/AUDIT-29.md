# AUDIT-29: governance-g1 line @ c2c51b7 (Round 29 fresh-eyes audit)

Authorized internal defensive QA / security audit for Darren (Pinchloaf). Local only: no push, no merge into governance-g1, no live RPC broadcasts, no keys, no model downloads.
Branch audit-29 (worktree /workspace/cod-work/audit29/wt), from governance-g1 @ c2c51b7 (Round 28 fixes for A28-01 and A28-02). Review only: production source unchanged; only this report and the reproduction test under node/test/audit29/ were added.

**Verdict: NOT CLEAN (1 Medium finding, A29-01, in node/src/remote-image.js; the consecutive-clean counter stays at 0).**

## Findings

### A29-01 (Medium): U+0130 in CSS makes `css.toLowerCase()` longer, so `cssHasRemote()` reads the wrong indices and misses remote loaders

Payloads (rendered as CommonMark HTML blocks by markdown-it with html: true):

    <style>div,İİ{background:url(https://attacker.example/x.png);width:9px;height:9px}</style><div>x</div>
    <style>div,İİ{background:url("https://attacker.example/x.png");width:9px;height:9px}</style><div>x</div>
    <style>@charset "İİ";@import "https://attacker.example/x.css";</style><div>x</div>
    <div style="İİ;background:url(https://attacker.example/x.png);width:9px;height:9px">x</div>
    <div style="&#304;&#x130;;background:url(https://attacker.example/x.png);width:9px;height:9px">x</div>
    <iframe srcdoc="&lt;style&gt;div,İİ{background:url(https://attacker.example/x.png);width:9px;height:9px}&lt;/style&gt;&lt;div&gt;x&lt;/div&gt;"></iframe>
    <svg width=20 height=20><style>rect,İİ{fill:url(https://attacker.example/x.png)}</style><rect width=10 height=10/></svg>

(İ = U+0130 LATIN CAPITAL LETTER I WITH DOT ABOVE.)

Root cause, node/src/remote-image.js `cssHasRemote()`:

    const t = css.toLowerCase();

and then `t.indexOf("url(")`, `t.indexOf("@import")`, `t.indexOf("image-set(")`, the quote searches and `t.startsWith("url(", j)` produce indices that are used to index `css` (`css[j]`, `css.slice(...)`, `eq.has(k)`, the preceding-identifier check). This is only correct while lower-casing preserves length. U+0130 is the only Unicode character whose lower-case mapping is longer than the character itself: "İ".toLowerCase() === "i\u0307" (2 UTF-16 code units). Every U+0130 before a position shifts the indices in `t` one unit to the right relative to `css`.

- One U+0130 before the loader: the index of an unquoted `url(` lands on the "r", and the preceding-identifier check sees "u", so the url is rejected as part of an identifier; `image-set(` / `-webkit-image-set(` are missed the same way. A quoted url() or @import string is still caught with one U+0130 only because the following quote happens to be examined.
- Two or more U+0130: every form is missed (unquoted and quoted url(), @import strings and url(), image-set() strings and url()).

The U+0130 can be literal, produced by a CSS escape (`\130 ` decodes to U+0130 in decodeCssAware), or, in an HTML attribute, produced by a character reference (`&#304;`, `&#x130;`) because attributes are entity-decoded before the CSS scan. It only has to appear somewhere before the loader in the same CSS text (selector, string, declaration), so it is easy to place without changing what Chrome renders (e.g. as an extra selector in a selector list, `div,İİ{...}`).

Pre-existing, not a Round 28 regression: the same payloads are unflagged on b141b6e (the Round 13 scanner), 6aca3c2, 65a04ff, afa5d9e and c2c51b7. U+0130 is the only character affected (checked all scalar values for toLowerCase / toUpperCase length changes; only U+0130 changes length under toLowerCase, and the code never uses toUpperCase on CSS). The per-character lower-casing used for markdown label hashes handles multi-unit mappings, and markdown reference labels containing İ / i̇ are still matched and blocked (checked in Chrome).

Observed on c2c51b7:
- hasRemoteImage(payload) = false; neutralizeImageString(payload) returns the payload unchanged.
- markdown-it (html: true) + headless Chrome against a local hit-counting HTTP server: Chrome fetched the remote URL both before and after neutralization.
- AgentGate run_job: payload delivered verbatim, no remote_image flag, session not tainted. MCP markUntrusted("run_job"): no remote_image flag. Control (<img src=https://attacker.example/x.png> and the same CSS without İ) is neutralized, flagged and taints the session.

Variants confirmed in Chrome (fetched before and after neutralization, scanner false): 1 U+0130 with unquoted url(), image-set() string, -webkit-image-set(url()); 2 and 3 U+0130 with unquoted, double-quoted and single-quoted url(), image-set(), -webkit-image-set(); U+0130 inside a content string before the url(); inline style attribute (literal and &#304;/&#x130;); CSS escape \130 followed by İ; @charset "İ…" and @layer İ… before @import (string and url() forms), for 1 (charset / @import url()), 2 and 3 U+0130; <iframe srcdoc>; SVG <style>; @font-face src url(); after the A26-01 string trick (content:"url("); Markdown paragraph followed by the <style>.
Not gaps: U+0130 after the loader (still blocked); U+0130 outside the CSS text (e.g. in alt text or element content) does not affect the CSS scan; SVG presentation attributes (fill, stroke, filter, clip-path, mask, marker-start, cursor) with a leading "İİ" did not fetch in Chrome because the value is no longer a valid paint / url, and the scanner result there does not matter for fetches.

Impact: same class and severity as A19-02..A28-02, a client-side privacy / exfiltration leak when a buying agent copies untrusted provider output into a chat UI that renders raw HTML and auto-loads remote resources. It cannot move funds, bypass the local approval page, escape the sandbox or affect the contracts.

Suggested fix direction (not applied in this round): do not lower-case the whole CSS string. Either search case-insensitively without changing indices (e.g. compare ASCII characters case-insensitively in place, since "url(", "@import", "image-set(" are ASCII), or map only ASCII A-Z to a-z when building `t`, or use a regular expression with the `i` flag and `lastIndex`. Add the payloads as regression tests and keep the scan linear.

Reproduction: node/test/audit29/a29-css-dotted-i-lowercase-index-bypass.test.js (18 tests: 1 control that is still blocked + 17 A29-01 PoCs; asserts the current buggy behaviour, so it passes on c2c51b7; flip to BLOCKED when fixed). Each PoC is checked at the scanner, after neutralization, through AgentGate and through MCP.

## Round 28 fix re-check

- A28-01 (out-of-band escaped-quote set `eq`): holds. \1 / \2 / \01 prefixes in unquoted url(), raw cases, and escaped quotes are flagged and neutralized. Checked `eq` index alignment with supplementary-plane characters (literal and from \1F600 / \01F600 escapes), lone surrogates, comments, strings and escaped quotes mixed, before escaped quotes outside strings and in image-set(): no misalignment found (scanner misses in that sweep were payloads Chrome does not load, e.g. escaped quotes starting an unquoted url() argument, which is a bad-url).
- A28-02 (cssEscapeEnd for hex escapes followed by whitespace in strings): holds. Quoted url("\1<LF>//host") and the CR, FF, CRLF, 6-digit, @import, escaped-newline continuation forms are flagged; Chrome fetched the original and 0 after neutralization. A 7-digit run (\0000001 + newline) ends the string in both Chrome and the scanner (no fetch). Trailing backslash at EOF, \0, > U+10FFFF and surrogate escapes: no fetch slipped through.
- Other loaders checked: image("...") string form, cross-fade("...") string form and src() were not fetched by Chrome; url()/image() with url() were flagged. link imagesrcset, picture/source, video poster, input type=image, body/table background, meta refresh, base href, feImage, use, object, embed, Markdown reference and angle-bracket images: flagged and neutralized.

## Browser probes

Headless Chrome with markdown-it (html: true) against a local hit-counting server, before and after neutralization:
- Targeted batches: 271 case runs (including repeats of the U+0130 batches and protocol-relative variants): c2 36, c2 repeat 36, c3 20, c3 repeat 20, c5 52, c5 protocol-relative 53, c6 10, c7 22; c1 (22) was discarded because its selectors did not match any element.
- Differential fuzz: 400 random CSS payloads mixing quotes, escapes, hex escapes with LF/CR/FF/CRLF, comments, url(/@import/image-set, controls, supplementary characters and U+0130, wrapped in <style>, inline style, SVG <style>, SVG attributes and srcdoc; 68 fetched originally; 0 gaps.
- All verified gaps belong to A29-01.
- Note: the earlier fixed-wait harness sometimes killed Chrome before it loaded (control fetch 0); the harness was changed to wait for Chrome to exit and retry once on zero hits, and the U+0130 results were reproduced with it.

## Performance

Detection + neutralization, ms, best of runs, 61 patterns from earlier rounds plus 10 new ones (U+0130 repeated, U+0130 + local url, repeated escaped quotes, escaped quote pairs, hex escape + LF / CRLF in strings, unquoted url(\1//h), supplementary character + escaped quote, escaped newlines in strings, unclosed comment after U+0130).
- 16 / 32 / 64 KiB: linear.
- 1 / 2 / 4 MiB: linear overall. Slowest at 4 MiB: repeated escaped-quote pairs 1671 ms, repeated escaped quotes 1519 ms, supplementary + escaped quote 1461 ms, markdown + style mix 1134 ms.
- 2 / 4 / 8 MiB re-check of the patterns with the largest 2->4 MiB step: css lone quotes 256 / 769 / 1349, strings with CR 166 / 815 / 1050, strings with FF 162 / 839 / 1062, CRLF bad strings 216 / 583 / 1581, escaped comment open 184 / 487 / 1148, url-quote unclosed 513 / 1011 / 2439, repeated escaped quotes 699 / 1587 / 3460, escaped quote pairs 737 / 1609 / 3711, supplementary + escaped quote 591 / 1366 / 3303, U+0130 repeated 438 / 976 / 1918. The 4->8 MiB growth is 1.3x-2.7x, so the earlier ~3x steps are constant-factor / GC effects, not superlinear behaviour. No genuine superlinear behaviour found.

## Targeted suites (per Darren's instruction to skip unchanged suites)

node --test test/audit13..audit16, audit18..audit24, audit26, audit27, audit28, test/agent-gate.test.js, test/mcp.test.js, test/redteam/*.test.js (from node/): 240 tests, 240 passed, 0 failed (191 as in Round 28 plus the 49 audit28 regression tests).
New node/test/audit29/: 18 tests, 18 passed (they document the current bypass).
Not run: forge build / forge test, root npm test, the rest of node npm test.

Probe files are kept outside the repo in /workspace/cod-work/audit29/probe/ (chrome.mjs, fz.mjs, g*.py, c*.json, c*.out, fz1.*, gate29b.mjs, t*.mjs, perf29*.mjs, perf-*.out, targeted.out).
