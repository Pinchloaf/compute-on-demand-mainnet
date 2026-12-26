# AUDIT-27: governance-g1 line @ 65a04ff (Round 27 fresh-eyes audit)

Authorized internal defensive QA / security audit for Darren (Pinchloaf). Local only: no push, no live RPC broadcasts, no keys, no model downloads.
Branch audit-27 (worktree /workspace/cod-work/audit27/wt), from 65a04ff (Round 26 fix for A26-01 on top of governance-g1). Review only: production source unchanged; only this report and the reproduction test under node/test/audit27/ were added.

**Verdict: NOT CLEAN (1 Medium finding, A27-01, a regression in node/src/remote-image.js introduced by the Round 26 fix; the consecutive-clean counter stays at 0).**

## Finding

### A27-01 (Medium): CSS escapes in an unquoted url(...) are decoded twice, hiding backslash-disguised remote URLs

Payloads (rendered as CommonMark HTML blocks by markdown-it with html: true):

    <style>div{background:url(\\\\attacker.example/x.png);width:10px;height:10px}</style><div>x</div>
    <style>div{background:url(\\/attacker.example/x.png)}</style>
    <style>div{background:url(\5c/attacker.example/x.png)}</style>

(The first has 4 backslashes before the host, the second 2 backslashes followed by a slash.) CSS unescaping turns \\\\ into \\ and \\/ into \/, and browsers treat a backslash like a slash in these positions, so Chrome resolves them as the protocol-relative //attacker.example/x.png and fetches it.

Root cause, node/src/remote-image.js: the Round 26 fix made cssHasRemote() tokenize raw CSS with the new decodeCssAware(), which decodes escapes outside strings, including the argument of an unquoted url(...). urlArg() then returns isRemoteUrl(decodeCssValue(...)) on that argument, and decodeCssValue() (= decodeCss()) decodes escapes a second time. After two decodes, four backslashes before the host become one backslash, and two backslashes plus a slash become a single slash, and neither looks remote. Before the fix (6aca3c2) callers passed CSS through decodeCss() once and the url argument was checked without a second decode, so these payloads were flagged; the same payloads give hasRemoteImage = true on 6aca3c2 and false on 65a04ff. Quoted url("...") arguments are not affected because decodeCssAware() copies string contents verbatim, so they are decoded only once (the quoted 4-backslash form is still blocked).

Observed on 65a04ff:
- hasRemoteImage(payload) = false; neutralizeImageString(payload) returns the payload unchanged.
- markdown-it (html: true) + headless Chrome 157 against a local hit-counting HTTP server: Chrome fetched the remote URL both before and after neutralization.
- AgentGate run_job: payload delivered verbatim, no remote_image flag, session not tainted. MCP markUntrusted("run_job"): no remote_image flag. Controls (plain <img src=...>, quoted backslash form, plain url(//host)) are neutralized, flagged and taint the session.

Variants confirmed the same way (Chrome fetched before and after neutralization, scanner false): 6 leading backslashes, http: followed by 4 backslashes, hex \5c/ and \5c \5c host, inline style attribute (including &#92; entity-encoded backslashes), SVG presentation attribute fill, <iframe srcdoc>, @import url(...), image-set(url(...)), and after the A26-01 string trick (content:"url(").
Not fetched by Chrome (not gaps): one backslash + slash (\/host), slash + one backslash, two backslashes, and the http:\/ and http:/\ forms.

Impact: same class and severity as A19-02..A26-01, a client-side privacy / exfiltration leak when a buying agent copies untrusted provider output into a chat UI that renders raw HTML and auto-loads remote resources. It cannot move funds, bypass the local approval page, escape the sandbox or affect the contracts.

Suggested fix direction (not applied in this round): decode escapes only once. Either keep escapes verbatim in decodeCssAware() output outside strings (and let decodeCssValue() decode them), or have urlArg() / the @import and image-set string checks skip decodeCssValue() when the text was already escape-decoded, or decode the unquoted argument with a URL-aware single pass. Add the payloads above as regression tests and keep the scan linear.

Reproduction: node/test/audit27/a27-css-backslash-url-bypass.test.js (14 tests: 1 control that is still blocked + 13 PoCs; asserts the current buggy behaviour, so it passes on 65a04ff; flip to BLOCKED when fixed).

## A26-01 tokenizer re-check (no other gap found)

The new CSS string / comment / escape tokenization holds for the A26-01 class. 199 markdown-it + headless Chrome cases were run in total (173 in the first batch, 24 backslash variants, 2 srcdoc quoting checks). Every case Chrome fetched before neutralization other than the A27-01 payloads was flagged, and every neutralized output of a flagged case fetched 0 remote URLs. Covered:
- Escaped quotes and escaped backslashes inside and outside strings, escaped newlines and unescaped LF / CR / CRLF / FF ending strings, EOF inside strings, comments and after a backslash.
- Hex escapes: 6-digit, <6-digit followed by space / tab / LF / CR / CRLF / FF, upper-case, \0, out-of-range and surrogate values, around url(, @import, image-set(, parentheses and quotes.
- Comments inside url(, @import and image-set(, comment markers and quotes inside strings, nested-looking / unclosed comments, stray */, escaped comment openers.
- Quoted and unquoted url() arguments (whitespace, escaped ), escaped space, escaped quote, newline, unclosed, upper-case, protocol-relative), @import with string, url(), layer, layer(...), supports(...), media queries (the layer(...) / supports(...) prefix forms before a bare string were not fetched by Chrome and are not gaps), image-set with quoted / unquoted url() candidates, -webkit-image-set, type().
- Inline style with entities, comments, escapes, newlines; SVG <style> with and without CDATA, SVG presentation attributes fill, stroke, filter, clip-path, mask, marker-*, cursor with comments, escapes and entities; <iframe srcdoc> variants.
- Scanner false and Chrome 0 hits (not gaps): escaped quotes outside strings that break the rule, bad strings followed by a quote, \0 inside url, xurl(, src(), image(), @import layer prefix forms, unquoted image-set string.

## Performance

Detection + neutralization, ms, best of 2 runs. 61 patterns (the Round 25 set, the 20 A26 tokenizer patterns and 20 new tokenizer patterns: repeated */, unclosed /*, backslash-newline, hex escapes, quote/backslash alternation, CR/FF/CRLF strings, unquoted backslash url args, nested image-set quotes, SVG fill and style attributes, markdown/style mix).

- 16 / 32 / 64 KiB: all linear; slowest at 64 KiB was css url( unquoted backslash args (18 ms) and markdown + style mix (16 ms).
- 1 / 2 / 4 MiB: all linear (about 2x per doubling). Slowest at 4 MiB: css url( unquoted backslash args 1417 ms, markdown + style mix 1313 ms, <style> url-quote unclosed 1128 ms, <style>url(/l) repeated no close 908 ms, css @import local 877 ms, css url/*c*/( 870 ms. No quadratic rescans from the new tokenizer.

## Scope note

Since the last clean round the only production change is node/src/remote-image.js (65a04ff vs 6aca3c2: node/src/remote-image.js plus tests/docs). Contracts, governance node, sandbox, AgentGate and MCP are unchanged, so per Darren's instruction they were not re-reviewed in depth and their unchanged suites were not re-run.

## Targeted suites (on 65a04ff, per Darren's instruction to skip unchanged suites)

node --test test/audit13..audit16, audit18..audit24, audit26, test/agent-gate.test.js, test/mcp.test.js, test/redteam/*.test.js (from node/): 165 tests, 165 passed, 0 failed. By group: audit13 6, audit14 5, audit15 5, audit16 3, audit18 5, audit19 5, audit20 9, audit21 5, audit22 11, audit23 22, audit24 38, audit26 36, agent-gate 6, mcp 3, redteam 6.
New node/test/audit27/: 14 tests, 14 passed (they document the current bypass).
The first run failed 2 tests (mcp deploy, redteam RT2-04) only because contracts/artifacts was missing in this fresh worktree; after copying the identical build artifacts from rtfix26 (same contracts/src) both passed. Not re-run: forge build / forge test, root npm test, the rest of node npm test.

Probe files are kept outside the repo in /workspace/cod-work/audit27/probe/ (c1..c3.json, c*.out, chrome.mjs, perf27.mjs, perf-*.out, bs*.mjs, gate27b.mjs, targeted.out).
