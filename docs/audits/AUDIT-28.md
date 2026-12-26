# AUDIT-28: governance-g1 line @ afa5d9e (Round 28 fresh-eyes audit)

Authorized internal defensive QA / security audit for Darren (Pinchloaf). Local only: no push, no live RPC broadcasts, no keys, no model downloads.
Branch audit-28 (worktree /workspace/cod-work/audit28/wt), from afa5d9e (Round 27 fix for A27-01 on top of governance-g1). Review only: production source unchanged; only this report and the reproduction test under node/test/audit28/ were added.

**Verdict: NOT CLEAN (2 Medium findings, A28-01 and A28-02, both regressions in node/src/remote-image.js; the consecutive-clean counter stays at 0).**

## Findings

### A28-01 (Medium): the Round 27 escaped-quote placeholders U+0001 / U+0002 collide with CSS escapes for U+0001 / U+0002 in unquoted url(...)

Payloads (rendered as CommonMark HTML blocks by markdown-it with html: true):

    <style>div{background:url(\1//attacker.example/x.png);width:10px;height:10px}</style><div>x</div>
    <style>div{background:url(\2//attacker.example/x.png)}</style>
    <style>div{background:url(\01 //attacker.example/x.png)}</style>
    <style>div{background:url(\000001//attacker.example/x.png)}</style>

CSS decodes \1 to U+0001 (and \2 to U+0002). The URL parser strips leading C0 controls, so Chrome loads //attacker.example/x.png.

Root cause, node/src/remote-image.js: decodeCssAware() (Round 26) maps an escaped quote outside strings to the placeholders CSS_ESC_DQ = U+0001 and CSS_ESC_SQ = U+0002 so an escaped quote cannot act as a string delimiter. The Round 27 fix (A27-01) added decodedUnquotedUrl(), which checks an unquoted url(...) argument as decodeCssAware() left it, "only restoring the placeholders" with replaceAll(U+0001, '"') and replaceAll(U+0002, "'"). A hex escape that legitimately decodes to U+0001 or U+0002 is indistinguishable from a placeholder, so it becomes a literal quote: the scanner sees "\"" + "//attacker.example/x.png", which does not look remote. Raw U+0001 / U+0002 bytes in the input collide the same way in the scanner, but a raw non-printable character makes an unquoted url() a bad-url token, so Chrome does not fetch those (not a gap). Quoted url("\1//host"), @import "\1//host" and image-set("\1//host") are still flagged, because quoted contents are copied verbatim and decoded by decodeCss(), which does not use placeholders.

Regression check: hasRemoteImage is true for these payloads on 6aca3c2 (before Round 26) and on 65a04ff (Round 26 fix), and false on afa5d9e.

Observed on afa5d9e:
- hasRemoteImage(payload) = false; neutralizeImageString(payload) returns the payload unchanged.
- markdown-it (html: true) + headless Chrome against a local hit-counting HTTP server: Chrome fetched the remote URL both before and after neutralization.
- AgentGate run_job: payload delivered verbatim, no remote_image flag, session not tainted. MCP markUntrusted("run_job"): no remote_image flag. Control (<img src=https://attacker.example/x.png>) is neutralized, flagged and taints the session.

Variants confirmed the same way (Chrome fetched before and after neutralization, scanner false): \1, \2, \01, \02, \01 followed by space, \000001, \000002, \1 followed by LF, prefix before an absolute https:// URL, prefix before 4 backslashes + //host; <style>, inline style attribute (background and cursor), SVG <style>, SVG presentation attribute fill, <iframe srcdoc>, @import url(...), image-set(url(...)), -webkit-image-set(url(...)), and after the A26-01 string trick (content:"url(").
Not gaps: every other leading escaped control U+0000, U+0003..U+0020 in an unquoted url() is flagged; leading U+007F / U+0085 are not fetched by Chrome; quoted forms are flagged; a control in the middle of the URL (/ then \1) is not fetched by Chrome.

### A28-02 (Medium): a hex escape followed by a newline inside a CSS string ends the string early in the scanner

Payloads:

    <style>div{background:url("\1<LF>//attacker.example/x.png")}</style>
    <style>div{background:url('\2<CR>//attacker.example/x.png')}</style>
    <style>@import "\1<LF>//attacker.example/x.png";</style>
    <style>div{background:image-set("\1<LF>//attacker.example/x.png" 1x)}</style>

A CSS hex escape consumes one following whitespace character, and whitespace includes LF, CR, FF and CRLF. So "\1<LF>//host" is one valid string whose value is U+0001 + "//host"; the URL parser strips the leading U+0001 and Chrome loads //host.

Root cause: cssStringEnd() (used for quoted url() arguments, @import strings, image-set() strings and for skipping strings outside them since Round 26) skips an escape as backslash plus one character (or backslash + CRLF), and then treats the following LF / CR / FF as the end of a bad string. It therefore stops at the newline that the hex escape consumed, and decodeCssValue() only sees "\1". A quoted url whose argument is cut down to a control character is not remote. Space or TAB after the hex escape do not end a string, so those forms are still flagged.

Regression check: hasRemoteImage is true on 6aca3c2 and false on 65a04ff and afa5d9e, so this was introduced by the Round 26 tokenizer and missed by Rounds 26 and 27.

Observed on afa5d9e: scanner false, neutralization unchanged, Chrome fetched before and after neutralization, AgentGate delivered verbatim without remote_image flag or taint, MCP without remote_image flag. Confirmed for LF, CR, FF and CRLF after \1, \01, \000001 and \2, in double- and single-quoted url(), @import strings, image-set() strings and inline style attributes. Note: when the payload contains a raw FF, AgentGate's hidden-character handling rewrites it and flags remote_image, so the FF form is caught on the AgentGate path but not by hasRemoteImage / neutralizeImageString themselves; LF, CR and CRLF forms pass through AgentGate unflagged.

Impact (both): same class and severity as A19-02..A27-01, a client-side privacy / exfiltration leak when a buying agent copies untrusted provider output into a chat UI that renders raw HTML and auto-loads remote resources. It cannot move funds, bypass the local approval page, escape the sandbox or affect the contracts.

Suggested fix direction (not applied in this round):
- A28-01: do not restore placeholders by character replacement. Either keep escaped quotes as an escape sequence that cannot occur otherwise (for example leave \" / \' verbatim outside strings and teach the string skipper that a backslash-quote is not a delimiter), or record placeholder positions separately, or decode the unquoted argument from the raw input in one URL-aware pass.
- A28-02: in cssStringEnd() (and the string copy loop in decodeCssAware()), after a backslash + hex digits, also consume one following whitespace including LF / CR / FF / CRLF, matching decodeCssEscape().
- Add the payloads above as regression tests and keep the scan linear.

Reproduction: node/test/audit28/a28-css-control-escape-url-bypass.test.js (26 tests: 1 control that is still blocked + 18 A28-01 PoCs + 7 A28-02 PoCs; asserts the current buggy behaviour, so it passes on afa5d9e; flip to BLOCKED when fixed).

## A27-01 fix re-check

The single-decode fix itself holds: the A27 payloads (4 backslashes, 2 backslashes + slash, quoted forms, @import, image-set, SVG, srcdoc) are flagged again and their neutralized output fetched 0 remote URLs in Chrome; node/test/audit27 (26 tests) passes. The new defect is the placeholder restoration added by that fix (A28-01).

## Browser probes

552 markdown-it (html: true) + headless Chrome cases against a local hit-counting server, before and after neutralization (batches c1..c6). 219 were gaps, all belonging to A28-01 or A28-02. Every other case that Chrome fetched was flagged and its neutralized output fetched 0 remote URLs. Besides the two findings, covered: raw and entity-encoded control characters in <img src>, markdown images, inline style and <style> (raw, quoted, unquoted), leading escaped controls U+0000..U+0020, U+007F, U+0085, U+00A0 and trailing escaped controls, escaped quotes, and the A27 backslash forms.

## Performance

Detection + neutralization, ms, best of runs, 61 patterns from Round 27 plus 11 new patterns (repeated unquoted \1 url, raw U+0001 / U+0002, quoted \1 + LF / CR strings, @import \2 + FF, image-set quoted \1 LF, SVG fill \1, style attribute \01).
- 16 / 32 / 64 KiB: all linear.
- 1 / 2 / 4 MiB: linear overall. Slowest at 4 MiB: quoted \1 + CR unclosed 1601 ms, markdown + style mix 1201 ms, <style> url-quote unclosed about 1167 ms. A few quote/CR/CRLF-heavy patterns (css lone quotes 130 / 264 / 767, css strings with CR 99 / 189 / 660, css CRLF bad strings 114 / 257 / 783) grew about 3x from 2 to 4 MiB, but from 4 to 8 MiB they grew about 2x (767 / 1630, 660 / 1419, 783 / 1715), so this is a constant-factor step, not a superlinear blowup. No genuine superlinear behaviour found.

## Targeted suites (per Darren's instruction to skip unchanged suites)

node --test test/audit13..audit16, audit18..audit24, audit26, audit27, test/agent-gate.test.js, test/mcp.test.js, test/redteam/*.test.js (from node/): 191 tests, 191 passed, 0 failed. By group: audit13 6, audit14 5, audit15 5, audit16 3, audit18 5, audit19 5, audit20 9, audit21 5, audit22 11, audit23 22, audit24 38, audit26 36, audit27 26, agent-gate 6, mcp 3, redteam 6.
The first run had 1 timing failure (audit23 "repeated <noscript> scaling 53/124/460") while a 4 MiB perf run was competing for CPU; the rerun on an idle box passed 191/191, and the noscript scaling was 66/172/319.
New node/test/audit28/: 26 tests, 26 passed (they document the current bypasses).
Not run: forge build / forge test, root npm test, the rest of node npm test.

Probe files are kept outside the repo in /workspace/cod-work/audit28/probe/ (gen*.py, c1..c6.json, c*.out, chrome.mjs, scan.mjs, cmp.mjs, gate28.mjs, perf28*.mjs, perf-*.out, targeted*.out).
