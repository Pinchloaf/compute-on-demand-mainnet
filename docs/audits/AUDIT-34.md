# AUDIT-34: remote-image scanner review after the Round 33 fixes

Target: `governance-g1` @ `b3b76ec` (Round 33 fixes: `simInline` backtick-cache simulation, lazy setext underlines, type-1 HTML closers, blockquote tables, lowercase `<!doctype>`, nested blockquote indentation, and `globalThis.__LI` removal in `node/src/remote-image.js`).
Branch: `audit-34`. Local only; nothing pushed or merged.

## Verdict: NOT CLEAN

Eight distinct gaps were found in `node/src/remote-image.js`: **one High** (trivial 3-character bogus HTML tag prefix swallowing Markdown images), **six Medium** Markdown/inline-parser bypasses (five in the new Round 33 `simInline` / `makeModel` paths and one in `htmlTagEnd`), and **one Medium** DoS crash (`RangeError: Maximum call stack size exceeded` in `RE_OPEN7.test()`).

For every bypass finding (`A34-01` through `A34-07`), `markdown-it` 14.3.4 (`{ html: true }`) renders a remote `<img>`, headless Chrome fetches it both before and after `neutralizeImageString()`, `hasRemoteImage()` returns `false`, `neutralizeImageString()` returns the payload unchanged, `AgentGate` sets no `remote_image` flag or session taint, and MCP (`markUntrusted`) sets no `remote_image` flag.

| ID | Severity | Summary |
|---|---|---|
| A34-01 | High | Unclosed or invalid HTML open tag (`<a ![x](url)` or `<a ![x](url)>`) swallows following Markdown images in `parseTag()` because `a22check` is only set on unclosed quoted attribute values; `findImages()` advances `i = t.end` over the live Markdown image. |
| A34-02 | Medium | HTML-entity-encoded forbidden URL schemes in inline link/image destinations (`[a](java&#115;cript:\` ) \` ![x](url) \``) are accepted by `simInline`'s `bad()` (which only strips backslash escapes, not entities), whereas `markdown-it` unescapes entities and rejects `javascript:` / `vbscript:` / `file:` / `data:`. |
| A34-03 | Medium | `simInline`'s `isSpaceC()` treats vertical tab (`\x0b`) and form feed (`\x0c`) as link/title whitespace (`[a](\x0b\`) \` ![x](url) \``, `[a](u\x0c"\`") \` ![x](url) \``), whereas `markdown-it` only skips space (0x20), tab (0x09), and LF (0x0A). |
| A34-04 | Medium | `simInline()` and `skipBasic()` run on raw `s` with block-quote continuation `>` prefixes intact, so a `>` prefix on the next line closes an inline HTML open tag or declaration (`> <a title="\`"\n> \` ![x](url) \``, `> a <!x \`\n> \` ![x](url) \``) that `markdown-it` never closes because it strips `>` before inline parsing. |
| A34-05 | Medium | `htmlTagEnd()` excludes `\s` (including non-ASCII whitespace such as `\u00a0` / `\u3000`) from unquoted HTML attribute values, whereas `markdown-it` (`HTML_OPEN_CLOSE_TAG_RE`) only excludes `\x00-\x20`; `<a x=\u00a0 y="\`"> ![x](url) \`` fails `htmlTagEnd()`, exposing the backtick inside `y="\`"` to hide the image. |
| A34-06 | Medium | `makeModel()` adds link reference definitions with forbidden URL schemes (`[r]: javascript:x`) to `defOpens` / `refs`, whereas `markdown-it` rejects them via `validateLink()`; `[r]: javascript:x\n\n[r][r](\`) ![x](url) \`` parses `[r][r]` as a reference link in `simInline`, exposing the backtick in `(\`)` to hide the image. |
| A34-07 | Medium | `makeModel()` checks `if (isBlankLine)` instead of `if (isBlankLine || blankHere())`, so container-only blank lines (`> > `, `- `) leave `leaf = "para"`. This breaks A33-06 nested-blockquote pop (`> > \n> a\n\t<? \`\n> \` ![x](url) \``) and suppresses reference definitions indented with a tab / 4+ spaces inside an empty list item (`![r]\n\n- \n\t[r]: url`). |
| A34-08 | Medium | `RE_OPEN7.test(rest)` in `htmlStartType()` throws `RangeError: Maximum call stack size exceeded` on a ~4 MiB single line with 1,048,576 attributes (`<a ` + `"b=1 ".repeat(1048576)` + `> \` ![a](/local.png)`), crashing `hasRemoteImage()` / `neutralizeImageString()` / `AgentGate` / MCP. |

## Round 33 Fix Verification (`b3b76ec`)

- `globalThis.__LI` is removed and no `globalThis` debug assignments remain in `node/src/remote-image.js`.
- All six Round 33 fixes (A33-01..A33-06) pass their 42 regression tests, and the full targeted baseline suite passes **456/456**.
- Standard HTML/SVG/CSS loaders (`<img>`, `srcset`, `<picture>/<source>`, `<video poster>`, `<svg>/<image>/<feImage>/<use>`, `<object data>`, `<embed src>`, `<link rel=preload imagesrcset>`, `<style>` `url()`/`@import`/`image-set()`, inline `style=`, `<meta http-equiv=refresh>`, `<iframe srcdoc>`, `<base href>`, `<input type=image>`, `<body/table background>`, `<audio>/<track>`) are all detected and neutralized.

## Detailed Findings

### A34-01 (High): Bogus / unclosed HTML open tag swallows following Markdown images

Examples:

```markdown
<a ![x](https://attacker.example/a34-01a.png)
```

```markdown
<a ![x](https://attacker.example/a34-01b.png)>
```

Root cause: In `parseTag()` (`node/src/remote-image.js:1998-2035`), `a22check` is only set when a quoted attribute value is unterminated before `<` or EOF. When an open tag has no quoted attributes and either reaches EOF without `>` (`<a ![x](url)`) or hits `>` after invalid attribute syntax (`<a ![x](url)>`), `parseTag()` returns `{ end: s.length }` or `{ end: gt + 1 }` without validating against the CommonMark tag grammar (`cmTagEnd()`). `findImages()` (`node/src/remote-image.js:2399`) then advances `i = Math.max(t.end, lt + 1)`, skipping directly over the Markdown image while `markdown-it` escapes `<a` as literal text and renders `<img>`.

### A34-02 (Medium): HTML entities in forbidden URL schemes bypass `simInline` `bad()`

Examples:

```markdown
[a](java&#115;cript:`) ` ![x](https://attacker.example/a34-02.png) `
```

```markdown
![a](java&#115;cript:`) ` ![x](https://attacker.example/a34-02.png) `
```

Also reproduces with `javascript&#58;`, `vb&#115;cript:`, `&#102;ile:`, and `&#100;ata:`.

Root cause: `markdown-it`'s `parseLinkDestination()` calls `unescapeAll()` (decoding HTML entities as well as backslash escapes) before `validateLink()` rejects `javascript:`, `vbscript:`, `file:`, and non-image `data:`. In `simInline` (`node/src/remote-image.js:974`), `bad(u)` only strips backslash escapes (`u.replace(/\\(.)/g, "$1")`), so `simInline` accepts `[a](java&#115;cript:\`)` as a valid link, consumes the first backtick, and pairs the second and third backticks into a fake code span around `![x](url)`.

### A34-03 (Medium): `\x0b` / `\x0c` treated as link/title whitespace in `simInline`

Examples:

```markdown
[a](\x0b`) ` ![x](https://attacker.example/a34-03a.png) `
```

```markdown
[a](u\x0c"`") ` ![x](https://attacker.example/a34-03b.png) `
```

Root cause: `simInline` (`node/src/remote-image.js:891`) defines `isSpaceC = (c) => c === 32 || c === 9 || c === 10 || c === 11 || c === 12 || c === 13`. `markdown-it`'s `link.mjs` and `image.mjs` only skip `isSpace(code) || code === 0x0A` (0x20, 0x09, 0x0A). Because `simInline` skips `\x0b` / `\x0c`, it parses `[a](\x0b\`)` and `[a](u\x0c"\`")` as valid links, hiding the first backtick and pairing the remaining two around `![x](url)`. Note: `AgentGate`'s control-character stripper removes `\x0b`/`\x0c` before delivery, but `hasRemoteImage()`, `neutralizeImageString()`, `AgentGate` `remote_image` flag/taint, and MCP `markUntrusted()` all miss the payload, and `neutralizeImageString()` leaks directly in Chrome.

### A34-04 (Medium): Block-quote continuation `>` closes inline HTML tag / declaration

Examples:

```markdown
> <a title="`"
> ` ![x](https://attacker.example/a34-04a.png) `
```

```markdown
> a <!x `
> ` ![x](https://attacker.example/a34-04b.png) `
```

Root cause: `markdown-it` strips block-quote `>` prefixes when constructing a paragraph's inline `state.src`, so neither `<a title="\`"` nor `<!x \` ` has a closing `>` in `markdown-it`. `remote-image.js` runs `simInline()`, `htmlTagEnd()`, and `htmlSpecialEnd()` on the raw document `s`, where line 2's `>` prefix matches as the closing `>` of the open tag / declaration, swallowing the first backtick and pairing the second and third backticks around `![x](url)`.

### A34-05 (Medium): Non-ASCII whitespace in unquoted HTML attribute values

Example:

```markdown
<a x=  y="`"> ![x](https://attacker.example/a34-05.png) `
```

Also reproduces with other Unicode whitespace such as `\u3000`.

Root cause: `markdown-it` (`lib/common/html_re.mjs`) defines unquoted attribute values as `[^"'=<>`\x00-\x20]+`, which permits non-ASCII whitespace (`\u00a0`). `htmlTagEnd()` (`node/src/remote-image.js:826`) uses `/["'=<>`\s\x00-\x1f]/`, where `\s` rejects `\u00a0`. `htmlTagEnd()` therefore rejects the valid tag `<a x=\u00a0 y="\`">`, exposing the backtick inside `y="\`"` to pair with the trailing backtick and hide `![x](url)`.

### A34-06 (Medium): Forbidden-scheme link reference definitions included in `simInline` `refs`

Example:

```markdown
[r]: javascript:x

[r][r](`) ![x](https://attacker.example/a34-06.png) `
```

Root cause: `markdown-it`'s `reference.mjs` validates reference destinations via `validateLink()` and discards `[r]: javascript:x`. `makeModel()` (`node/src/remote-image.js:341, 874`) records `[r]: javascript:x` in `defOpens` / `refs`. In `simInline`, `[r][r]` therefore parses as a full reference link, leaving `(\`)` as plain text whose backtick pairs with the trailing backtick around `![x](url)`; in `markdown-it`, `[r]` is plain text and the second `[r](\`)` is an inline link that consumes the first backtick, leaving `![x](url)` live.

### A34-07 (Medium): Container-only blank lines (`> > `, `- `) leave `leaf = "para"`

Examples:

```markdown
> > 
> a
	<? `
> ` ![x](https://attacker.example/a34-07a.png) `
```

```markdown
![r]

- 
	[r]: https://attacker.example/a34-07b.png
```

Root cause: In `makeModel()` (`node/src/remote-image.js:600`), `if (isBlankLine)` only checks whether the entire raw line is blank, not `blankHere()` (blank after consuming container prefixes). Consequently, `> > ` and `- ` fall into `else { kind = "para"; leaf = "para"; }`:
1. On `> > \n> a\n\t<? \`...`, the dead inner `q` container is kept alive by lazy continuation on `> a`, causing the A33-06 deeper-blockquote check to fire on `\t<? \` ` and split the paragraph.
2. On `![r]\n\n- \n\t[r]: url`, `- ` leaves `leaf = "para"`, so `\t[r]: url` (indented 2 cols past the list item's `contentCol = 2`) sets `continues = true` and skips `parseDef()`; `findDefs()` therefore misses the reference definition completely.

### A34-08 (Medium): `RE_OPEN7.test()` stack overflow DoS on long HTML open tags

Example (~4 MiB):

```js
const s = "<a " + "b=1 ".repeat(1048576) + "> ` ![a](/local.png)";
hasRemoteImage(s); // RangeError: Maximum call stack size exceeded at RE_OPEN7.test(rest)
```

Root cause: `RE_OPEN7` (`node/src/remote-image.js:221, 232`) uses a repeated non-capturing attribute group `(?:...)*`. On ~1,048,576 attributes (~4 MiB) on one line, V8's RegExp engine exhausts the call stack and throws `RangeError: Maximum call stack size exceeded`. Replacing `RE_OPEN7` with a linear character scan eliminates the crash.

## Verification

### Headless Chrome (`markdown-it` 14.3.4 `{ html: true }`, local hit-counting server)

| Case | `hasRemoteImage` | Chrome fetches (orig) | Chrome fetches (after `neutralizeImageString`) |
|---|---:|---:|---:|
| `CONTROL_plain` | `true` | 1 | 0 |
| `A34-01a_bogus_tag_eof` | `false` | 1 | 1 |
| `A34-01b_bogus_tag_gt` | `false` | 1 | 1 |
| `A34-02_entity_js_link` | `false` | 1 | 1 |
| `A34-03a_vtab_link_ws` | `false` | 1 | 1 |
| `A34-03b_ff_title_ws` | `false` | 1 | 1 |
| `A34-04a_bq_tag_gt` | `false` | 1 | 1 |
| `A34-04b_bq_decl_gt` | `false` | 1 | 1 |
| `A34-05_nbsp_unquoted` | `false` | 1 | 1 |
| `A34-06_refdef_js_bt` | `false` | 1 | 1 |
| `A34-07a_blank_bq_pi` | `false` | 1 | 1 |
| `A34-07b_blank_list_ref` | `false` | 1 | 1 |

All `/tmp/a34-chrome*` temporary profile directories were deleted after verification.

### Differential Fuzzing against `markdown-it` 14.3.4 (`{ html: true }`)

- Initial inline fuzzer (30,000 docs, 22,575 rendered remote images): surfaced A34-02, A34-03, A34-05, A34-06.
- Initial block+inline fuzzer (30,000 docs, 13,288 rendered remote images): surfaced A34-01, A34-04, A34-07.
- Second-pass clean inline fuzzer (40,000 docs, 29,846 rendered remote images): 18 gaps, all A34-06 (`[r]: javascript:x`).
- Second-pass clean block+inline fuzzer (40,000 docs, 17,993 rendered remote images): confirmed A34-07 (`M4_list_tab_refdef`).

### Scaling Benchmarks (1 / 2 / 4 MiB, `hasRemoteImage` + `neutralizeImageString`, with `![a](/local.png)` tail)

| Input shape | 1 MiB (ms) | 2 MiB (ms) | 4 MiB (ms) | Ratios |
|---|---:|---:|---:|---|
| `deep_nested_brackets` | 2350 | 4914 | 9882 | 2.09x, 2.01x |
| `deep_nested_imgs` | 4227 | 8602 | 18259 | 2.04x, 2.12x |
| `unclosed_br_bt_paren` | 607 | 1105 | 2258 | 1.82x, 2.04x |
| `long_html_open_tag` | OK | OK | **RangeError** | A34-08 (throws at 4 MiB) |
| `long_autolink_fail` | 396 | 757 | 1445 | 1.91x, 1.91x |
| `nested_links_bt` | 576 | 907 | 1841 | 1.57x, 2.03x |
| `gfm_table_bt` | 876 | 1599 | 3599 | 1.83x, 2.25x |
| `repeated_bogus_lt_a` | 357 | 680 | 1404 | 1.90x, 2.06x |

All non-crashing shapes scale linearly (~1.6x–2.25x per doubling).

### Targeted Node Test Suite

- Baseline (`audit13`–`audit33`, `agent-gate.test.js`, `mcp.test.js`, `redteam/redteam1-3.test.js`): **456/456 passing**.
- With `node/test/audit34/a34-parser-and-tag-bypass.test.js`: **470/470 passing** (reproducing A34-01..A34-08 on `b3b76ec`).
