# AUDIT-32 fixes (redteam-fixes-32)

Base: governance-g1 @ 4969601. Audit: audit-32 @ 8bbd46c (docs/audits/AUDIT-32.md). Local only; nothing pushed.

## Findings

| ID | Severity | Summary |
|---|---|---|
| A32-01 | Medium | Backticks inside raw HTML blocks (CommonMark types 1-5) leaked into the following paragraph in the scanner's block model and hid a later image whose alt text relies on a code span. |
| A32-02 | Medium (Round 31 regression) | Continuation lines indented 4+ columns that look like an HTML block or ATX heading were treated as block starts, cutting an image description short. |
| A32-03 | Low (pre-existing) | Reference labels ending in a backslash right before a line ending (or followed by a tab/space) rendered as remote images but were not flagged. |

While fixing these, three further block-boundary gaps of the same kind were found and closed: link reference definitions (whose title holds a backtick) were merged with the following paragraph; GFM table cells were merged, so a backtick in one cell/row hid an image in another; and reference definitions indented to a list item's content column (e.g. 4 spaces after a blank line inside a list) were not collected, so shortcut references to them were unflagged.

## Fixes (node/src/remote-image.js)

### Block model (A32-01, A32-02 and the related gaps)

makeModel() now builds the block structure with a container stack (block quotes and list items, with content columns computed with tab stops), so indentation is measured relative to the innermost container:

- Raw HTML blocks: types 1-5 (<pre>/<script>/<style>/<textarea>, <!-- -->, <? ?>, <!DECLARATION>, <![CDATA[ ]]>) start a raw block that runs through the line containing the terminator (as in markdown-it, a type-1 block ends at any of <\/script>, </pre>, </style>, </textarea>), including single-line blocks; types 6-7 run to a blank line. HTML block lines get their own block ids, so their backticks never pair with a following paragraph. A block ends early when its container ends.
- A line indented 4 or more columns (spaces or tabs, relative to the container) cannot start an HTML block, ATX heading, thematic break, fence or setext underline and cannot interrupt a paragraph; such a line continues an open paragraph, including inside block quotes and list items.
- Link reference definitions are recognised as separate blocks (label, destination and optional multi-line title), and their "[" positions are recorded; collectDefs() adds those definitions, which covers definitions indented to a list item's content column.
- GFM tables: a header row followed by a delimiter row starts a table; each cell of the header and of the body rows gets its own block id, and the table ends at a blank line or another block start (heading, thematic break, fence, HTML block, block quote, list marker).
- Empty list items and ordered lists starting other than 1 are handled as markdown-it does, including sibling markers that close a list.

The block pass is a single forward pass over lines; each character is visited a constant number of times.

### Reference labels (A32-03)

markdown-it's normalizeReference() only trims, collapses whitespace and case-folds; it does not remove backslashes. normLabel() and the streaming label-hash computation in buildBracketTables() previously dropped the backslash of "\x" escapes, which made a label such as backslash + newline (or backslash + tab/space) normalise to the empty string, so the label was treated as empty (LNE = 0) or not collected. Both now keep backslashes; a backslash still makes the following "[" or "]" literal for bracket matching. Labels are therefore compared exactly as markdown-it compares them.

Consequence: the Round 30 test case "escaped micro" (![\] + micro sign, defined as Greek mu) asserted detection, but markdown-it renders no image for it because the label contains a literal backslash. That case was changed to assert markdown-it parity (not flagged), and the unescaped micro sign case still asserts detection.

## Tests

node/test/audit32/a32-block-boundary-image-bypass.test.js now asserts the fixed behaviour for all A32-01, A32-02 and A32-03 variants (detected, neutralized, no remote image left after neutralization, AgentGate neutralizes + flags + taints, MCP flags) and adds edge cases: single-line <pre> block, closing tag on the backtick line, <pre> closed by </textarea> / <\/SCRIPT>, multi-line declaration, HTML block in a list item, blockquote with CRLF, collapsed/shortcut references, reference-definition titles holding a backtick, table cells and body rows, mixed space/tab indentation, indented thematic breaks / fences / setext underlines inside an alt text, ordered and nested list items, CR / CRLF / tab / space after a backslash in a label, blockquote labels, escaped "]" in a label, and list-indented definitions; plus two negative controls. 64 tests in the audit32 file, all passing.

## Verification

- Headless Chrome (markdown-it html: true, local hit-counting server, detached-spawn kill-after-load harness): 61 cases (2 controls, all audit32 payloads, the added edge cases, and the 3-space <pre> control). Every payload with a remote image was detected and fetched once before neutralization and 0 times after neutralization; the 3-space control is not an image and fetched 0 times both ways. Profiles under /tmp/rtfix32-chrome* were removed.
- Differential fuzzing against markdown-it: Round 32 generator seed 1234: 9,407 rendered remote images, 0 gaps; seed 99: 9,398 rendered, 0 gaps. Fresh generator (seed values 777, 2024, 5, 42, 31337) covering HTML blocks, reference-definition titles, tables, indented continuation lines, backticks, blockquotes, lists and backslash labels: about 7,350 rendered remote images per seed, 0 gaps, 0 leaks after neutralization, 0 flag misses.
- Scaling, hasRemoteImage / neutralizeImageString ms at 1 / 2 / 4 MiB: see docs/governance-design.md section 41. Growth is about 2x per doubling; no hangs.
- Targeted Node suite (audit13-audit32, agent-gate.test.js, mcp.test.js, redteam/redteam1-3.test.js): 414 tests, 414 passed, 0 failed. Not run: forge build / forge test, root npm test, unrelated node tests.
