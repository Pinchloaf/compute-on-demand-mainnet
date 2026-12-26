# AUDIT-35: remote-image scanner review after the Round 34 fixes

Target: `governance-g1` @ `6667e35` (Round 34 fixes: bogus HTML tags, entity URL validation, control-char whitespace, blockquote-stripped `blockViews`, non-ASCII unquoted attributes, refdef validation, container-only blank lines, and linear `isHtml7Line()` scanner in `node/src/remote-image.js`).
Branch: `audit-35`. Local only; nothing pushed or merged.

## Verdict: NOT CLEAN

Six distinct gaps were found in `node/src/remote-image.js`: **three High** (multi-line HTML loader tags inside blockquotes, multi-line Markdown inline image destinations/titles inside blockquotes, and `markdown-it`'s `skipHtmlSpecial` cache quirk disabling `<!--`, `<?`, `<!A`, and `<![CDATA[` after a failed link/image label scan) and **three Medium** (boolean HTML attribute before another attribute breaking `htmlTagEndStr()`, incomplete HTML entity decoding in `unescapeMdUrl()`, and indented code blocks after a blockquote GFM table merged as lazy paragraph continuation).

For every finding (`A35-01` through `A35-06`), `markdown-it` 14.3.4 (`{ html: true }`) renders a remote image/loader, headless Chrome fetches it **1** time both before and after `neutralizeImageString()`, `hasRemoteImage()` returns `false`, `neutralizeImageString()` returns the payload unchanged, `AgentGate` sets no `remote_image` flag or session taint, and MCP (`markUntrusted`) sets no `remote_image` flag.

| ID | Severity | Summary |
|---|---|---|
| A35-01 | High | Multi-line HTML loader tags inside blockquotes (`> <img\n> src="url">`, `> <div\n> style="background:url(url)">`, `> <svg><image\n> href="url"/>`, `> <video\n> poster="url">`, `> <picture><source\n> srcset="url 1x">`, `> <iframe\n> src="url">`, and list-nested `- > <img\n  > src="url">`) are truncated at line 2's `>` blockquote prefix by `parseTag()` / `cmTagEnd()`, dropping the remote attribute outside the tag. |
| A35-02 | High | Multi-line Markdown inline image destinations and titles inside blockquotes (`> ![a](\n> url)`, `> ![a](\n> <url>)`, `> ![a](url\n> "t")`, `> ![a](url\n> )`, `> > ![a](\n> > url)`, `- > ![a](\n  > url)`, CRLF `> ![a](\r\n> url)`) fail `parseInline()` because `skipWs()` stops at the continuation `>` prefix instead of skipping blockquote continuations. |
| A35-03 | High | `markdown-it` 14.3.4's `skipHtmlSpecial` cache quirk: a failed `[...]` or `![...]` label scan containing an unclosed `<!--` / `<?` / `<!A` / `<![CDATA[` sets `state.skipHtmlSpecial = true` permanently for that inline block, so earlier closed `<!-- ... -->`, `<? ... ?>`, `<!A ...>`, or `<![CDATA[ ... ]]>` are emitted as literal text on rewind and embedded Markdown images (`[<!--![x](url)--><!--]`, `[<?![x](url)?><!--]`, `[<!A ![x](url)><!--]`, `[<![CDATA[![x](url)]]><!--]`) render live while `findImages()` skips over them. |
| A35-04 | Medium | In `makeModel()`'s `htmlTagEndStr()`, a boolean HTML attribute followed by another attribute (`<a b c="\`"> ![img](url) \``, `> <a b\n> c="\`"> ![img](url) \``) advances `i = m` past the whitespace before the next attribute when `src[m] !== "="`, causing the next iteration to see `ws === 0` and return `-1`. `simInline()` then fails to recognize the tag and pairs the backtick inside `c="\`"` with the trailing backtick, hiding the image. |
| A35-05 | Medium | `unescapeMdUrl()` misses 5 HTML5 named whitespace entities decoded by `entities.decodeHTML` and stripped by JS `.trim()` (`&emsp13;` U+2004, `&emsp14;` U+2005, `&numsp;` U+2007, `&puncsp;` U+2008, `&hairsp;` U+200A) and caps `MD_DIGITAL_ENT_RE` at `{1,8}` digits whereas `decodeHTML` accepts 9+ digits with leading zeros (`&#x00000006a;`, `&#000000106;`), letting entity-encoded forbidden schemes pass `isBadMdUrl()` in links and refdefs. |
| A35-06 | Medium | An indented code block immediately following a blockquote GFM table (`> a | b\n> --- | ---\n    x \`\n![x](url) \``, `>\ta | b\n> --- | ---\n\tx \`\n![x](url) \``) is absorbed as a lazy paragraph continuation during `makeModel()` Pass 1 (before Pass 2 converts lines 1–2 into a table), leaving lines 3–4 merged in one `blockId` so the code-block backtick pairs with line 4 and hides the image. |

## Round 34 Fix Verification (`6667e35`)

- Baseline targeted Node test suite (`audit13`–`audit34`, `agent-gate.test.js`, `mcp.test.js`, `redteam/redteam1-3.test.js`) passes **468/468**.
- All eight Round 34 fixes (`A34-01`–`A34-08`) pass their regression tests, and `isHtml7Line()` shows linear scaling with 0 `RangeError`s at 4 MiB.
- CSS loaders (`image-set()`, `-webkit-image-set()`, `cross-fade()`, `@import`, CSS hex escapes, CSS comments, `<style>` inside blockquotes) and `<picture>/<source srcset>` single-line tags are detected and neutralized.

## Detailed Findings

### A35-01 (High): Multi-line HTML loader tags inside blockquotes

Examples:

```markdown
> <img
> src="https://attacker.example/a35-01a.png">
```

```markdown
> <div
> style="background:url(https://attacker.example/a35-01b.png)">x</div>
```

```markdown
- > <img
  > src="https://attacker.example/a35-01d.png">
```

Root cause: `parseTag()` and `cmTagEnd()` scan raw `s` directly without stripping blockquote continuation `>` prefixes. When an HTML start tag spans lines inside a blockquote (or a blockquote nested inside a list), the `>` prefix on line 2 terminates `parseTag()` early (`<img\n>`), leaving `src="..."` / `style="..."` / `href="..."` / `poster="..."` / `srcset="..."` outside the parsed tag. `tagRemote()` returns `false`, while `markdown-it` strips `> ` before HTML/inline parsing and emits a live remote loader.

### A35-02 (High): Multi-line Markdown inline image destinations/titles inside blockquotes

Examples:

```markdown
> ![a](
> https://attacker.example/a35-02a.png)
```

```markdown
> ![a](https://attacker.example/a35-02c.png
> "t")
```

```markdown
> ![a](https://attacker.example/a35-02d.png
> )
```

Root cause: `parseInline()` (`node/src/remote-image.js:1676-1708`) uses `skipWs(s, ...)` after `(`, after the URL, and after the title, never skipping blockquote continuation `>` prefixes (`bqContEnd()`). When a newline inside `(...)` is followed by `> `, `parseInline()` encounters `>` instead of the destination, title, or `)` and returns `null`, so `findImages()` misses the image entirely.

### A35-03 (High): `markdown-it` `skipHtmlSpecial` cache quirk disables `<!--`, `<?`, `<!A`, `<![CDATA[`

Examples:

```markdown
[<!--![x](https://attacker.example/a35-03a.png)--><!--]
```

```markdown
[<?![x](https://attacker.example/a35-03b.png)?><!--]
```

```markdown
[<!A ![x](https://attacker.example/a35-03c.png)><!--]
```

```markdown
[<![CDATA[![x](https://attacker.example/a35-03d.png)]]><!--]
```

Root cause: In `markdown-it` 14.3.4, `parseLinkLabel()` scans silently inside `[...]` / `![...]`. When `scanSpecial()` encounters a later unclosed `<!--` / `<?` / `<!A` / `<![CDATA[`, it sets `state.skipHtmlSpecial = true` permanently for that block. When the outer bracket fails and rewinds, `markdown-it` does not match earlier closed special HTML constructs and instead emits them as literal text, rendering embedded Markdown images live. `findImages()` skips `<!-- ... -->`, `<? ... ?>`, `<!...>`, and `<![CDATA[ ... ]]>` unconditionally without tracking `skipHtmlSpecial`.

### A35-04 (Medium): Boolean HTML attribute followed by another attribute breaks `htmlTagEndStr()`

Examples:

```markdown
<a b c="`"> ![img](https://attacker.example/a35-04a.png) `
```

```markdown
> <a b
> c="`"> ![img](https://attacker.example/a35-04b.png) `
```

Root cause: In `makeModel()`'s `htmlTagEndStr()`, after reading an attribute name up to `k`, `m` skips trailing whitespace to check for `=`. When `src[m] !== "="`, the loop still sets `i = m` (after the whitespace) instead of `i = k`. On the next iteration `ws === 0`, breaking out of the attribute loop and returning `-1`. `simInline()` then misses the HTML tag and pairs the backtick in `c="`"` with the trailing backtick, hiding the remote image.

### A35-05 (Medium): Incomplete HTML entity decoding in `unescapeMdUrl()`

Examples:

```markdown
[a](&emsp13;javascript:`) ` ![img](https://attacker.example/a35-05a.png) `
```

```markdown
[r]: &hairsp;javascript:x

[r][r](`) ![img](https://attacker.example/a35-05b.png) `
```

```markdown
[a](&#x00000006a;avascript:`) ` ![img](https://attacker.example/a35-05c.png) `
```

```markdown
[a](&#000000106;avascript:`) ` ![img](https://attacker.example/a35-05d.png) `
```

Root cause: `MD_NAMED_ENTITIES` omits 5 HTML5 named whitespace entities (`emsp13` U+2004, `emsp14` U+2005, `numsp` U+2007, `puncsp` U+2008, `hairsp` U+200A) that `entities.decodeHTML` decodes and JS `.trim()` strips. In addition, `MD_DIGITAL_ENT_RE` caps numeric entities at `{1,8}` digits, whereas `decodeHTML` accepts leading-zero numeric entities up to the 31-character `UNESCAPE_ALL_RE` cap.

### A35-06 (Medium): Indented code block after blockquote GFM table merged as lazy paragraph continuation

Examples:

```markdown
> a | b
> --- | ---
    x `
![x](https://attacker.example/a35-06a.png) `
```

```markdown
>	a | b
> --- | ---
	x `
![x](https://attacker.example/a35-06b.png) `
```

Root cause: `makeModel()` Pass 1 runs before GFM table detection, so lines 1–2 (`> a | b` / `> --- | ---`) leave `leaf = "para"` open. Line 3 (`    x `` or `\tx ``) and line 4 (`![x](url) ``) are absorbed as lazy continuations with the same `blockId`. Pass 2 converts lines 1–2 into GFM table cells but leaves lines 3–4 merged in one block, whereas `markdown-it` terminates the blockquote at the table and parses line 3 as an indented code block (`<pre><code>`).

## Headless Chrome Verification

Verified with `markdown-it` 14.3.4 (`{ html: true }`) and real headless `google-chrome --headless=new` against a local hit-counting HTTP server (`127.0.0.1`):

| Case | `hasRemoteImage` | Chrome fetches (before) | Chrome fetches (after `neutralizeImageString`) |
|---|---:|---:|---:|
| `CONTROL_plain_md` | `true` | 1 | 0 |
| `CONTROL_plain_html` | `true` | 1 | 0 |
| `A35-01a_bq_html_img` | `false` | 1 | 1 |
| `A35-01b_bq_div_style` | `false` | 1 | 1 |
| `A35-01c_bq_svg_image` | `false` | 1 | 1 |
| `A35-01d_list_bq_html_img` | `false` | 1 | 1 |
| `A35-02a_bq_md_dest` | `false` | 1 | 1 |
| `A35-02b_bq_md_angle_dest` | `false` | 1 | 1 |
| `A35-02c_bq_md_title` | `false` | 1 | 1 |
| `A35-02d_bq_md_close` | `false` | 1 | 1 |
| `A35-02e_list_bq_md_dest` | `false` | 1 | 1 |
| `A35-03a_skipSpecial_comment` | `false` | 1 | 1 |
| `A35-03b_skipSpecial_pi` | `false` | 1 | 1 |
| `A35-03c_skipSpecial_decl` | `false` | 1 | 1 |
| `A35-03d_skipSpecial_cdata` | `false` | 1 | 1 |
| `A35-04a_bool_attr_bt` | `false` | 1 | 1 |
| `A35-04b_bool_attr_bq` | `false` | 1 | 1 |
| `A35-05a_ent_emsp13` | `false` | 1 | 1 |
| `A35-05b_ent_hairsp_ref` | `false` | 1 | 1 |
| `A35-05c_ent_9digit_hex` | `false` | 1 | 1 |
| `A35-05d_ent_9digit_dec` | `false` | 1 | 1 |
| `A35-06a_bq_table_code_sp` | `false` | 1 | 1 |
| `A35-06b_bq_table_code_tab` | `false` | 1 | 1 |

All `/tmp/a35-chrome*` temporary user-data directories were removed after verification.

## Scaling & Differential Fuzzing Summary

- **Differential fuzzing (`markdown-it` 14.3.4 `{ html: true }`):** 180,000 randomized documents across two runs (80,000 general + 100,000 excluding `A35-02`/`A35-04` to isolate remaining mismatches), surfacing `A35-03` and `A35-06` alongside the code-review findings `A35-01`, `A35-02`, `A35-04`, and `A35-05`.
- **Scaling benchmarks (1 / 2 / 4 MiB, `hasRemoteImage` + `neutralizeImageString`):**
  - `blockViews_bq_lines`: 87 / 144 / 323 ms (1.66x, 2.24x)
  - `isHtml7Line_attrs`: 62 / 117 / 194 ms (1.89x, 1.66x)
  - `unescapeMdUrl_ents`: 1 / 1 / 3 ms (1.00x, 3.00x)
  - `scanHtmlAt_bogus_lt`: 191 / 361 / 812 ms (1.89x, 2.25x)
  - `simInline_bool_tags`: 184 / 364 / 815 ms (1.98x, 2.24x)
  - 0 exceptions, 0 hangs.
