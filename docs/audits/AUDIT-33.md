# AUDIT-33: remote-image scanner review after the Round 32 fixes

Target: `governance-g1` @ `9c3abee` (Round 32 fixes: container-aware CommonMark block model, raw HTML block types 1–7, indented continuations, GFM tables, and backslash-ending reference labels in `node/src/remote-image.js`).
Branch: `audit-33`. Local only; nothing pushed or merged.

## Verdict: NOT CLEAN

Six distinct Medium bypasses were found in `node/src/remote-image.js`. For every finding below, `markdown-it` 14.3.4 (`{ html: true }`) renders a remote `<img>`, headless Chrome fetches it both before and after `neutralizeImageString()`, `hasRemoteImage()` returns `false`, `AgentGate` delivers the payload unchanged without the `remote_image` flag or session taint, and MCP (`markUntrusted`) sets no `remote_image` flag.

| ID | Severity | Summary |
|---|---|---|
| A33-01 | Medium | 1-line pure-Markdown bypass via `markdown-it`'s `backticksScanned` cache quirk (`[` ![a](url) ` ```); scanner pairs the single backticks into a code span while `markdown-it` renders `<img>`. |
| A33-02 | Medium | Lazy continuation lines (`===` / `---`) inside block quotes or list items are misclassified as setext heading underlines, resetting `leaf = null` and splitting multi-line image alt text. |
| A33-03 | Medium | Raw HTML block type 1 closing regex allows whitespace before `>` (`/<\/(script|pre|style|textarea)[ \t]*>/i`); `markdown-it` requires no whitespace, so `</pre >` prematurely ends the block in the scanner and lets a backtick swallow a later image. |
| A33-04 | Medium | GFM tables inside block quotes abort body-row cell splitting because `rawRest` tests `/^>/` without stripping the enclosing block quote prefix, merging body cells into one `blockId` so a backtick in cell 1 hides an image in cell 2. |
| A33-05 | Medium | Raw HTML block type 4 declaration check is case-sensitive (`/^<![A-Z]/`) whereas `markdown-it` matches case-insensitively (`/^<![A-Z]/i`); lowercase `<!doctype html>` splits paragraphs / enables list-indented reference definitions in `markdown-it` but not in the scanner. |
| A33-06 | Medium | Nested block quote interrupted by a 4-space indented HTML block opener (`> > ![`](url)\n    <pre>\n> ``); `markdown-it` terminates the inner block quote at `<pre>` while the scanner checks `indentCols() >= 4` at the outermost failed container and treats `    <pre>` as a lazy continuation. |

Note: `makeModel()` also leaves a debug global assignment `globalThis.__LI = lineInfo;` at `node/src/remote-image.js:628`.

## A33-01 (Medium): `markdown-it` `backticksScanned` cache divergence (1-line pure Markdown)

Example (47 bytes, no HTML or containers):

```markdown
[` ![a](https://attacker.example/x.png) ` ``
```

Also works with `![` opener (`![` ![a](...) ` ```) and reference images (`[` ![r] ` ``\n\n[r]: https://attacker.example/x.png`).

Root cause: In `markdown-it` 14.3.4 (`lib/rules_inline/backticks.mjs`), when `parseLinkLabel()` scans silently from `[`, it matches the first single-backtick pair and then reaches the unmatched ``` `` ``` run, which scans to the end of the paragraph and sets `state.backticksScanned = true` without caching `state.backticks[1]`. When `parseLinkLabel()` fails (no closing `]`) and rewinds `state.pos`, `state.backticksScanned` remains `true`, so `markdown-it` treats the first `` ` `` as literal text and renders `![a](...)` as `<img>`. `remote-image.js` assumes standard backtick pairing, treats `![a](...)` as inside a code span, and misses the image.

## A33-02 (Medium): lazy continuation line treated as a setext heading underline

Examples:

```markdown
> ![a
===
](https://attacker.example/x.png)
```

```markdown
- ![a
===
](https://attacker.example/x.png)
```

Also reproduces with nested block quotes (`> > ![a\n> ===\n](url)`) and up to 3 spaces of indentation (`> ![a\n   ===\n](url)`).

Root cause: In `makeModel()` (`node/src/remote-image.js:598`), setext heading underlines are matched with:

```js
else if (paraOpen && /^(=+|-+)[ \t]*$/.test(rest)) { kind = "setext"; continues = true; leaf = null; }
```

In CommonMark / `markdown-it`, a lazy continuation line (`lazy === true`) cannot be a setext heading underline; `===` is plain paragraph text and the paragraph stays open. Because `makeModel()` does not check `!lazy`, it sets `leaf = null` on `===`, so line 3 (`](url)`) gets a new `blockId` and the image description never finds its closing `]`.

## A33-03 (Medium): type-1 raw HTML block closer allows trailing whitespace before `>`

Examples:

```markdown
<pre>
</pre >
`
</pre>
![a](https://attacker.example/x.png) `
```

Reproduces for all four type-1 tags (`<pre>`, `<script>`, `<style>`, `<textarea>`), uppercase tags (`<SCRIPT>\n</SCRIPT >`), and tabs (`</script\t>`).

Root cause: `htmlEnds()` (`node/src/remote-image.js:236`) uses `/<\/(script|pre|style|textarea)[ \t]*>/i`. CommonMark and `markdown-it` require `</pre>` / `</script>` / `</style>` / `</textarea>` with no whitespace before `>`. Thus `</pre >` closes the HTML block prematurely in the scanner; line 3 (`` ` ``) starts a paragraph, line 4 (`</pre>`) does not interrupt an open paragraph (type 7 is disabled when `paraOpen` is true), and line 5's `![a](url) `` is swallowed into a fake code span with line 3's backtick while `markdown-it` closes `<pre>` on line 4 and renders line 5 as `<img>`.

## A33-04 (Medium): GFM tables inside block quotes abort body-row cell splitting

Examples:

```markdown
> a | b
> --- | ---
> ` | ![a](https://attacker.example/x.png) `
```

```markdown
> | a | b |
> | - | - |
> | ` | ![a](https://attacker.example/x.png) ` |
```

Root cause: In the table pass of `makeModel()` (`node/src/remote-image.js:705-709`), while `inTable` is true, `rawRest` is computed by stripping only leading spaces from the raw line (not the enclosing block quote's `>` prefix), and `if (/^>/.test(rawRest) ...) { inTable = false; }` immediately terminates the table on the very first body row inside a block quote. All cells on body rows therefore share one `blockId`, letting a backtick in cell 1 pair with a backtick in cell 2 (or across rows) and hide the image.

## A33-05 (Medium): case-sensitive type-4 HTML declaration check misses lowercase `<!doctype html>`

Examples:

```markdown
` ![a](https://attacker.example/x.png)
<!doctype html>
`
```

```markdown
- <!doctype html>
    [r]: https://attacker.example/x.png
![r]
```

Partial-neutralization variant (where `hasRemoteImage()` is `true` due to the second image, but `neutralizeImageString()` leaves the first image live):

```markdown
![`](https://attacker.example/x.png)
<!doctype html>
` ![a](https://attacker.example/x.png)
```

Root cause: `htmlStartType()` (`node/src/remote-image.js:229`) checks `/^<![A-Z]/.test(rest)` (case-sensitive). `markdown-it` checks `/^<![A-Z]/i` (case-insensitive), so lowercase `<!doctype html>` (or `<!entity x>`) starts and closes a type-4 HTML block in `markdown-it`, interrupting paragraphs and allowing a subsequent list-indented link reference definition, while the scanner treats it as paragraph text.

## A33-06 (Medium): nested block quote interrupted by 4-space indented HTML block opener

Example:

```markdown
> > ![`](https://attacker.example/x.png)
    <pre>
> `
```

Root cause: In `markdown-it`, `> >` sets the inner block quote's `blkIndent` so that line 2 (`    <pre>`, 4 spaces, no `>`) has `< 4` columns of indentation relative to the inner block quote, allowing `html_block` to terminate the inner block quote; at the outer level `    <pre>` becomes an indented code block, so line 1's paragraph closes and `![`](url)` renders as `<img>`. In `makeModel()`, `startsBlock(true)` checks `indentCols() >= 4` at `ci = 0` (the outermost failed container), treats `    <pre>` as a lazy continuation, and merges line 1 and line 3 into one block so their backticks pair and hide the image.

## Verification

### Headless Chrome (`markdown-it` 14.3.4 `{ html: true }`, local hit-counting HTTP server)

| Case | `hasRemoteImage()` | Chrome before | Chrome after `neutralizeImageString()` |
|---|---|---|---|
| Control: `![a](url)` | `true` | 1 | 0 |
| A33-01: `[` ![a](url) ` `` ` | `false` | 1 | 1 |
| A33-02: `> ![a\n===\n](url)` | `false` | 1 | 1 |
| A33-02: `- ![a\n===\n](url)` | `false` | 1 | 1 |
| A33-03: `<pre>\n</pre >\n`\n</pre>\n![a](url) `` | `false` | 1 | 1 |
| A33-03: `<script>\n</script\t>\n`\n</script>\n![a](url) `` | `false` | 1 | 1 |
| A33-04: `> a \| b\n> --- \| ---\n> ` \| ![a](url) `` | `false` | 1 | 1 |
| A33-05: `` ![a](url)\n<!doctype html>\n`` | `false` | 1 | 1 |
| A33-05: `- <!doctype html>\n    [r]: url\n![r]` | `false` | 1 | 1 |
| A33-06: `> > ![`](url)\n    <pre>\n> `` | `false` | 1 | 1 |

All `/tmp/a33-chrome*` temporary profiles were removed after verification.

### AgentGate & MCP integration

For all six findings (A33-01 through A33-06):
- `AgentGate.call()` on a peer `run_job` result delivered `out.result.text` **unchanged**, with `_untrusted_flags: []` and no `remote_image` session taint.
- `markUntrusted()` (MCP) returned `_untrusted_flags: []`.

### Differential fuzzing & broader probes

- 25,000-trial randomized multi-line differential fuzz against `markdown-it` (`{ html: true }`) combining container prefixes, raw HTML blocks, tables, setext underlines, fences, reference definitions, backticks, and inline HTML attributes surfaced A33-01, A33-05, and A33-06 (6 detection bypasses + 1 partial-neutralization bypass).
- Targeted probes also verified HTML/SVG/CSS loaders (`<svg><image>`, `<feImage>`, `<style>` `url()`/`@import`/`image-set()`/`cross-fade()`, `<video poster>`, `<object data>`, `<embed src>`, `<link imagesrcset/href>`, `srcset`, `<input type=image>`), reference definition edge cases, and inline HTML/comment/PI/CDATA spans — all detected and neutralized with 0 gaps.
- Round 30 updated test (`escaped micro`) confirmed matching `markdown-it` (backslashes are preserved in `normalizeReference`).

### Scaling (1 / 2 / 4 MiB with trailing local image so `makeModel()` executes)

| Workload | 1 MiB | 2 MiB | 4 MiB | Doubling ratios |
|---|---|---|---|---|
| `nested_bq_list` | 303.2 ms | 563.8 ms | 1180.9 ms | 1.86x, 2.09x |
| `alt_html_blocks` | 320.2 ms | 685.7 ms | 1284.3 ms | 2.14x, 1.87x |
| `refdef_chains` | 437.8 ms | 838.9 ms | 1745.5 ms | 1.92x, 2.08x |
| `table_rows` | 334.4 ms | 667.4 ms | 1544.8 ms | 2.00x, 2.31x |
| `deep_bq_prefix` | 169.4 ms | 305.1 ms | 559.8 ms | 1.80x, 1.83x |
| `backtick_para` | 358.4 ms | 468.3 ms | 841.4 ms | 1.31x, 1.80x |

Linear ~2x scaling per doubling across all Round 32 block-model paths; no super-linear blowup or hang observed.

### Targeted Node test suite

- Baseline targeted suite (`audit13`–`audit32`, `agent-gate.test.js`, `mcp.test.js`, `redteam/redteam1..3.test.js`): **414/414 passed**.
- New Round 33 reproduction suite (`node/test/audit33/a33-block-and-backtick-bypass.test.js`): documents all six findings (A33-01..A33-06) plus controls on `9c3abee`.
