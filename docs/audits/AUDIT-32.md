# AUDIT-32: remote-image scanner review after the Round 31 fix

Target: `governance-g1` @ `4969601` (Round 31 fix: linear CommonMark inline-span and nested-link bracket matching in `node/src/remote-image.js`).
Branch: `audit-32`. Local only; nothing pushed or merged.

## Verdict: NOT CLEAN

Three gaps were found. Two are Medium bypasses where markdown-it (`html: true`) renders a remote `<img>`, headless Chrome fetches it both before and after neutralization, and AgentGate / MCP set no `remote_image` flag or taint. One is a Low, pre-existing flag miss where the image is still neutralized.

| ID | Severity | Summary |
|---|---|---|
| A32-01 | Medium | Backticks inside raw HTML blocks (CommonMark types 1-5) leak into the following paragraph in the scanner's block model and hide a later A31-01-style image. |
| A32-02 | Medium | Continuation lines indented by 4+ columns (or a tab) that look like an HTML block or ATX heading are treated as block starts, cutting an image description short. Regression introduced by the Round 31 block model. |
| A32-03 | Low | Reference labels ending in a backslash right before a line ending render as remote images but are not detected (still neutralized; flag/taint missing). Pre-existing. |

## A32-01 (Medium): raw HTML block contents join the next paragraph

Example:

```
<pre>
`
</pre>
![x `] y` z](https://attacker.example/x.png)
```

markdown-it treats `<pre> ... </pre>` as a raw HTML block that ends at the closing tag, so the backtick inside it is literal text and the image paragraph is parsed on its own: the code span ``] y`` hides the `]`, and the image renders.

In `makeModel()`, only the opening line of the HTML block matches `htmlBlock`. The closing line `</pre>` does not match (the type-1 alternative is `/^<(script|pre|style|textarea)(\s|>|$)/i`, without the optional `/`), and content lines are ordinary lines. Because there is no blank line, `</pre>` and the image line are merged into the same block as the backtick line. The backtick in the raw HTML block then pairs with the first backtick of the image description, and the `![` opener lies inside that "code span", so it is marked hidden (`plainMatch = -2`) and the image is never matched. Debug dump of block ids for the example: line `<pre>` = block 1, lines ```, `</pre>`, image = block 2; `IMG[open] = -1`.

Affected raw HTML block types: `<pre>`, `<script>`, `<style>`, `<textarea>` (type 1), multiline `<!-- ... -->` (type 2), `<? ... ?>` (type 3), `<![CDATA[ ... ]]>` (type 5). Also with upper case tags, attributes, 0-3 spaces indent, block quotes, full reference images, protocol-relative destinations, and a paragraph line between the closing tag and the image. Not affected: fenced and indented code blocks, a blank line after the block, type 4 declarations, and HTML `<img>` after the block (still detected).

Type 6/7 HTML blocks (`<div>` etc.) are not affected because they continue until a blank line, so a following image line without a blank line is raw HTML and is not rendered as Markdown.

Result: `hasRemoteImage()` false, `neutralizeImageString()` returns the input unchanged, AgentGate delivers it unchanged with no `remote_image` flag or taint, MCP sets no flag.

## A32-02 (Medium): indented continuation lines treated as block starts

Example: `![a\n    <pre>](https://attacker.example/x.png)`

A line indented by 4 or more columns cannot interrupt a paragraph, so markdown-it keeps it as paragraph text and renders the image (alt `a\n<pre>`). In `makeModel()`, `htmlBlock` and `atx` are evaluated on the line content after stripping all indentation, and the break rule uses them regardless of indentation:

```
else if (c.blank || c.atx || c.hr || c.htmlBlock || c.list || (c.indent >= 4 && !(prev && prev.para))) brk = true;
```

So a continuation line such as `    <pre>`, `\t<pre>`, `    <div>`, `    <!--`, `    # h` or `\t# h` ends the block, the image description cannot reach its closing `]`, and the image is missed. Indented fences, thematic breaks, setext underlines and list markers did not reproduce.

Affected: inline, full, collapsed and shortcut reference images; block quotes (`> ![a\n>     <pre>](...)`) and list items (`- ![a\n      <pre>](...)`).

Regression check: the pre-Round-31 scanner (`5910881`) detects `![a\n    <pre>](...)` and `![a\n\t# h](...)`, so A32-02 was introduced by the Round 31 block model. A32-01 was already missed on `5910881` (it is an A31-01 payload), and the Round 31 fix did not close this variant.

## A32-03 (Low, pre-existing): backslash at end of a reference label line

`![\\\n][]` with definition `[\\\n]: https://attacker.example/x.png` (label = backslash followed by a line ending) renders as a remote `<img>` in markdown-it and is fetched once by Chrome, but `hasRemoteImage()` is false, so AgentGate and MCP set no `remote_image` flag and the session is not tainted. Collapsed, shortcut and full reference forms are affected. Neutralization still rewrites these references (explicit references are always rewritten, and the shortcut form was rewritten too), and Chrome made 0 fetches after neutralization. Also missed by the `5910881` scanner, so not a Round 31 regression.

## Verification

Headless Chrome (markdown-it 14.3.4 `html: true`, local hit-counting server, detached-spawn kill-after-load harness):

| case | scan | Chrome before | Chrome after neutralization |
|---|---|---|---|
| control plain `![x](url)` | true | 1 | 0 |
| control A31-01 code-span alt | true | 1 | 0 |
| control fenced code with backtick before image | true | 1 | 0 |
| control HTML `<img>` after `<pre>` block | true | 1 | 0 |
| A32-01 pre / script / style / textarea | false | 1 | 1 |
| A32-01 multiline comment / PI / CDATA | false | 1 | 1 |
| A32-01 blockquote `<pre>` | false | 1 | 1 |
| A32-01 full reference / protocol-relative | false | 1 | 1 |
| A32-02 4-space `<pre>`, tab `<pre>`, 4-space `# h`, 4-space `<div>` | false | 1 | 1 |
| A32-02 blockquote / list item / full reference | false | 1 | 1 |
| A32-02 control 3-space `<pre>` (not an image in markdown-it) | false | 0 | 0 |
| A32-03 collapsed / shortcut / full | false | 1 | 0 |

AgentGate (`call` with a peer `run_job` result) and MCP (`markUntrusted`): A32-01 and A32-02 payloads were delivered unchanged, render as remote images, and carried no `remote_image` flag; A32-03 payloads were delivered neutralized but unflagged. Controls were flagged and neutralized.

Targeted cases for the Round 31 fix: 69 hand-written cases covering escaped and multi-backtick code spans, code spans across lines, block quotes, lists, CRLF/CR, fences, indented code, comments (`<!-->`, `<!--->`), PI, CDATA, declarations, quoted attributes, autolinks, nested links/images/references, images inside links, tables, headings, NUL, and the 999-character label; the only gap was the `<pre>` case that became A32-01. Additional block-boundary probes found A32-02.

Randomized differential fuzz against markdown-it (alt text from backticks, brackets, escapes, autolinks, HTML constructs, entities, Unicode fold characters; inline/full/collapsed/shortcut forms; raw HTML block prefixes; container prefixes), 20,000 payloads per seed:
- seed 1234: 9,327 rendered remote images, 223 gaps; 189 preceded by a raw HTML block (A32-01), 34 the indented-continuation pattern (A32-02).
- seed 99: 9,326 rendered remote images, 224 gaps; 188 A32-01, 28 A32-02, 2 A32-03, the rest repeats of those patterns.
No other gap class was found.

Scaling, `hasRemoteImage` / `neutralizeImageString` ms at 0.5 / 1 / 2 / 4 MiB (best of 3): unclosed `<pre>` with backtick lines 222/224, 583/479, 1080/1025, 2490/2449; repeated closed `<pre>` blocks 21/17, 33/33, 77/78, 165/177; backtick lines 9/9, 17/18, 35/35, 71/70; block-quote backtick lines 115/96, 222/221, 472/454, 1126/1097. At 1 / 2 / 4 MiB: repeated `<pre>` + A31-01 image 239/243, 393/346, 750/784; indented `<pre>` lines inside an image 276/204, 394/321, 696/699; nested links with titles 146/154, 279/276, 546/569; unmatched varying backtick runs 207/165, 343/371, 659/596; escaped backticks 278/222, 487/476, 1255/1131; many `![` 106/76, 185/169, 497/439; unclosed CDATA/PI 49/30, 65/67, 137/131; many reference images plus definition 348/358, 610/787, 1244/1593. Growth is about 2x per doubling; no super-linear hang found.

Tests: `node/test/audit32/a32-block-boundary-image-bypass.test.js`, 29 tests (controls plus bug-documentation cases for A32-01, A32-02, A32-03), all passing on `4969601`.

Targeted Node suites only (audit13-audit31 directories present, agent-gate.test.js, mcp.test.js, redteam/redteam1-3.test.js): 351 tests, 351 passed, 0 failed. Not run: forge build / forge test, root npm test, unrelated node tests.

Chrome profiles under `/tmp/a32-chrome*` were removed after the runs.
