# AUDIT-33 fixes (redteam-fixes-33)

Base: governance-g1 @ 9c3abee. Audit: audit-33 @ fde5926 (docs/audits/AUDIT-33.md). Local only; nothing pushed.

## Findings

| ID | Severity | Summary |
|---|---|---|
| A33-01 | Medium | markdown-it 14.3.4 backticksScanned cache quirk: a silent parseLinkLabel() scan from an unclosed "[" / "![" sets backticksScanned without caching skipped code spans, so markdown-it later treats backtick runs as literal and renders the image, while the scanner paired them into a code span. |
| A33-02 | Medium | A lazy continuation line ("===" / "---") inside a block quote or list item was treated as a setext underline, splitting a multi-line image description. |
| A33-03 | Medium | The type-1 raw HTML block closer allowed whitespace before ">" ("</pre >"), ending the block early in the scanner. |
| A33-04 | Medium | GFM tables inside block quotes stopped splitting body-row cells because the body-row check saw the enclosing ">" prefix. |
| A33-05 | Medium | The type-4 HTML declaration check was case-sensitive, missing lowercase "<!doctype html>". |
| A33-06 | Medium | A 4-space (or tab) indented block start after a nested block quote was treated as a lazy continuation. |

Cleanup: removed the leftover debug assignment "globalThis.__LI = lineInfo;".

## Fixes (node/src/remote-image.js)

- A33-01: after the block model is built, every block is re-tokenized with a faithful copy of markdown-it's inline parser restricted to the rules that move the position (newline, escape, backticks with markdown-it's backtick cache and backticksScanned flag, link, image, autolink, inline HTML), including silent parseLinkLabel() scans, link-label re-tokenization and separate image-alt parsing, with reference labels collected from the block model's definitions. The code spans it records (mdSpanEnd) replace the plain backtick pairing in skipBasic(), so the scanner hides exactly what markdown-it hides. Benign code spans such as `![logo](...)` and ``[x] `![a](...)` `` `` stay unflagged. The simulation uses markdown-it's own skip-token cache and backtick cache, so it stays linear.
- A33-02: a setext underline is only recognised when the line is not a lazy continuation (paraOpen && !lazy).
- A33-03: the type-1 end condition is /<\/(script|pre|style|textarea)>/i (no whitespace before ">").
- A33-04: while inside a table, a body row first skips only the block quote prefixes that enclose the table (the header's block quote depth); a row with fewer prefixes ends the table, and a new block quote or list marker after those prefixes ends it. An early version stripped all prefixes and let a table run into a following block quote; that regression was caught by the Round 32 fuzz generator and fixed, with regression tests.
- A33-05: type-4 declaration check is /^<![A-Z]/i.
- A33-06: when a paragraph's lazy-continuation check fails a block quote that still has a deeper block quote open, and the line is indented 4+ columns, the line is not lazy if, ignoring indentation, it starts a block quote terminator (ATX heading, fence, thematic break, HTML block types 1-6, list marker). This mirrors markdown-it, where the enclosing block quote records sCount = -1 for its lazy line and the deeper block quote then sees a block start.

## Tests

node/test/audit33/a33-block-and-backtick-bypass.test.js now asserts the fixed behaviour (detected, neutralized, nothing remote left, AgentGate neutralizes + flags + taints, MCP flags) for all A33-01..A33-06 variants, plus edge cases: backtick quirk without spaces, double-backtick openers, earlier code spans, successful link labels, closed links before the opener, backticks in HTML attributes, escaped backticks, block quotes and table cells, lazy "===" in nested lists, "</pre\t>", nested block quote tables, CRLF tables, the A33-05 partial-neutralization variant, tab / 5-space indented "<pre>" and list markers after nested block quotes, triple block quotes, and the table-then-block-quote regression; plus negative controls for real code spans. 42 tests, all passing.

## Verification

- Headless Chrome (markdown-it { html: true }, local hit-counting server, detached spawn + kill after load): 17 cases (control, all six findings' payloads and edge variants). Every payload: 1 fetch before neutralization (2 for the two-image partial variant), 0 after neutralization. /tmp/rtfix33-chrome* profiles removed.
- Differential fuzzing against markdown-it 14.3.4: Round 33 generator, 7 seeds x 50,000 documents = 350,000 documents, about 13,400 rendered remote images per seed, 0 gaps, 0 leaks, 0 flag misses. Backtick-quirk generator, 3 seeds x 50,000 = 150,000 documents, about 14,600 rendered per seed, 0 gaps. Audit-33 generator 25,000 trials, 0 gaps. Round 32 generators (fznew, fz32) 5 seeds x 20,000 each, 0 gaps.
- Scaling, hasRemoteImage + neutralizeImageString combined, ms at 1 / 2 / 4 MiB (new / baseline 9c3abee): nested_bq_list 724/586, 1253/970, 2727/2183; alt_html_blocks 820/725, 1387/1288, 2842/2450; refdef_chains 1628/1084, 2762/1806, 5795/3596; table_rows 899/727, 1581/1342, 3471/2918; deep_bq_prefix 419/322, 801/626, 1625/1285; backtick_para 683/584, 906/791, 1890/1771; "[` ![a](/local.png) ` ``" chain 888/390, 1813/711, 3692/1630; unclosed "[ ` a ` ``" chain 1492/515, 2995/925, 6703/2602; "[a `" repeated 2204/521, 4707/940, 10096/2259; block quote table rows 739/460, 1469/878, 3335/2106; nested block quote + indented <pre> 901/520, 1604/1012, 2944/2274; many links with backticks 439/372, 890/698, 1778/1545; images with backticks 1509/418, 3179/803, 6403/1868. Ratios per doubling are about 1.7x-2.3x; no hangs. The backtick simulation adds a constant factor (up to about 4x on bracket-heavy inputs) but stays linear.
- Targeted Node suite (audit13-audit33, agent-gate.test.js, mcp.test.js, redteam/redteam1-3.test.js): 456 tests, 456 passed, 0 failed (414 baseline + 42 audit33). Not run: forge build / forge test, root npm test, unrelated node tests.
