# AUDIT-37: Round 37 Fresh-Eyes Verification of `remote-image.js`

**Target:** `governance-g1` @ `514da03`  
**Branch:** `audit-37` (local only)  
**Date:** 2026-12-20 (America/Chicago)  
**Verdict:** **NOT CLEAN** — **4 High-severity reproducible gaps** (all confirmed in `markdown-it` 14.3.4 `{ html: true }`, real headless Chrome, MCP `markUntrusted()`, and `AgentGate`).

---

## Executive Summary

Fresh-eyes code review of `node/src/remote-image.js` (including Round 36's `makeModel()`-bounded line traversal and `noCloseFrom` changes), targeted probes, and 300,000-document differential fuzzing against `markdown-it` 14.3.4 `{ html: true }` uncovered **4 distinct High-severity bypasses** (all pre-existing rather than Round 36 regressions; Round 36's `A36-01..A36-03` fixes held cleanly with linear 1/2/4 MiB scaling):

| ID | Severity | Summary | Detection | Neutralization | Chrome Fetches (Orig -> Neut) |
|---|---|---|---|---|---|
| **A37-01** | **High** | Blockquote-wrapped `<style>` blocks bypass `cssHasRemote()` (and `> <iframe srcdoc="<style>...">` neutralization leaves live `<style>`) | `false` (direct) / `true` (srcdoc) | Bypassed | **1 -> 1** |
| **A37-02** | **High** | GFM table headers starting with non-paragraph block syntax (`<a...>`, `<div>`, `<!--`, `<?`, `<!A`, `<![CDATA[`, `#`, ` ``` `, `-`, `>`) are missed by `makeModel()`'s table pass | `false` | Bypassed | **1 -> 1** |
| **A37-03** | **High** | Backslash-escaped (`\<tag>`), backtick-enclosed (` `<tag>` `), and inline HTML comment/PI/declaration/CDATA-enclosed non-remote HTML open tags swallow live images | `false` | Bypassed | **1 -> 1** |
| **A37-04** | **High** | HTML5 raw-block start tags containing `</...` before a loader attribute (`<div </a style="background:url(...)">`, `<table </a background="...">`, `<div><img </a src="..."></div>`) bypass `parseTag()` + `scanHtmlAt()` | `false` | Bypassed | **1 -> 1** |

---

## Detailed Findings

### A37-01 (High): Blockquote-wrapped `<style>` blocks bypass `cssHasRemote()` and `srcdoc` neutralization

**Root cause:**
1. In `scanHtmlAt()` (`node/src/remote-image.js:2692-2706`), `const css = s.slice(tag.end, close.start)` passes the raw `<style>` body to `cssHasRemote(css)` without stripping enclosing blockquote continuation prefixes (`> `, `> > `, `  > `). When `markdown-it` renders a blockquote-wrapped `<style>` block, it strips the blockquote `>` prefix from each line before emitting raw `<style>` HTML, so `url(\nhttps://...)`, `@import\n"https://..."`, and CSS line-continuation escapes (`"ht\\\ntp://..."`) become valid remote CSS loaders in Chrome while `cssHasRemote()` sees `>` at the start of the URL/string/continuation and returns `false`.
2. For `> <iframe srcdoc="<style>\n> body{background:url(\n> http://...)}\n> </style>"></iframe>`, `hasRemoteImage()` returns `true` (via `parseTag()`'s blockquote-prefix strip on quoted attributes), **but** `parseTag()`'s `a22check` calls `cmTagEnd(s, start)`, which is bounded to single-line `M.blockEnd[sb]` rather than `htmlGroup`. `cmTagEnd()` returns `-1`, shortening `tag.end` to `start + 1`. `neutralizeImageString()` therefore replaces only the leading `<` of `<iframe`, leaving the inner `<style>` block exposed in the blockquote where it hits (1) and executes live in Chrome.

**Reproducers:**
- `> <style>\n> body{background:url(\n> https://evil.test/a37-01a.png)}\n> </style>`
- `> <style>\n> @import\n> "https://evil.test/a37-01b.css";\n> </style>`
- `> <style>\n> body{background:url("ht\\\n> tps://evil.test/a37-01c.png")}\n> </style>`
- `> <iframe srcdoc="<style>\n> body{background:url(\n> https://evil.test/a37-01e.png)}</style>"></iframe>` (neutralization bypass: `hasRemoteImage() === true`, but rendered neutralized output still fetches 1 time in Chrome)

**Recommended fix:**
- Strip active blockquote continuation prefixes (or use `makeModel()`'s per-line `lineContentStart[k]` across the `<style>` body lines belonging to the same `htmlGroup`) before calling `cssHasRemote()`.
- In `parseTag()`, when `tagRemote(tag, depth)` is `true` (or when shortening a tag due to `a22check` inside a raw HTML block `htmlGrp > 0`), do not truncate a genuinely remote HTML block start tag to `start + 1` (or allow `cmTagEnd` / neutralization to cover the full `<iframe>` start tag).

---

### A37-02 (High): GFM table headers starting with non-paragraph block syntax are missed by `makeModel()`

**Root cause:**
In `markdown-it` 14.3.4, `table` is the **first** block rule (`table, code, fence, blockquote, hr, list, reference, html_block, heading, lheading, paragraph`). Any line with `< 4` spaces of indentation containing `|` and followed by a valid delimiter row (`--- | ---`) starts a GFM table, even when that header line begins with `<a ...>`, `<div>`, `<!--`, `<?`, `<!A`, `<![CDATA[`, `#`, ` ``` `, `-`, or `>`.

However, `makeModel()`'s table pass (`node/src/remote-image.js:912`) only starts a table when:
```js
if (k + 1 < L && (lineInfo[k] === "para" || lineInfo[k] === "def") && !lineLazy[k + 1] && lineIndent[k + 1] < 4)
```
When Pass 1 classifies line `k` as `"html"`, `"atx"`, `"fence"`, or opens a new `"blockquote"`/`"list"` container that does not continue onto line `k + 1`, `makeModel()` skips the table entirely. Neither header nor body rows are split at `|` into separate `blockId`s, so an HTML open tag (`<a title=" | ...">`), HTML comment (`<!-- | ... -->`), or backtick (` ` | ... ` `) in cell 1 swallows remote Markdown/HTML images in cell 2.

**Reproducers:**
- `<a title=" | ![x](https://evil.test/a37-02a.png) ">\n--- | ---`
- `<a title=" | <img src=https://evil.test/a37-02b.png> ">\n--- | ---`
- `<div title=" | ![x](https://evil.test/a37-02c.png) ">\n--- | ---`
- `<!-- | ![x](https://evil.test/a37-02d.png) -->\n--- | ---`
- `# <a title=" | ![x](https://evil.test/a37-02e.png) ">\n--- | ---`
- ` ``` <a title=" | ![x](https://evil.test/a37-02f.png) ">\n--- | ---`
- `- <a title=" | ![x](https://evil.test/a37-02g.png) ">\n  --- | ---`
- `> <!-- | b -->\n> --- | ---\n> ` | ![x](https://evil.test/a37-02h.png) ` `

**Recommended fix:**
Align `makeModel()`'s table detection with `markdown-it`'s block rule priority: allow any non-blank line `k` that is not inside an already-open fence/HTML block/indented code block from an earlier line (and has `< 4` indent relative to the active container depth matching line `k + 1`) to start a GFM table when followed by a valid delimiter row `k + 1`, splitting both header and body cells at unescaped `|` and resetting `lineInfo`/`htmlGroup` accordingly.

---

### A37-03 (High): Backslash-escaped, backtick-enclosed, and inline HTML comment/PI/declaration/CDATA-enclosed `<tag>` swallows live images

**Root cause:**
In `findImages()` (`node/src/remote-image.js:2790-2797`), `nextImg(i)` jumps directly to the next `<tag` and calls `scanHtmlAt(s, lt, depth)`. If `scanHtmlAt()` sees a non-remote tag matching `cmTagEnd(s, lt) === tag.end`, it advances `i = tag.end`, skipping everything inside the tag's attributes.

However, `findImages()` does not check whether `s[lt]` is actually an active inline HTML tag in `markdown-it`:
1. **Backslash escape:** `\<a title="![x](...)">` (or any odd number of preceding `\`) escapes `<` as literal `&lt;`; `![x](...)` and `<img src=...>` inside `title="..."` render live.
2. **Backtick code span:** ` `<a title="`![x](...)"> ` consumes `<a title="` inside `<code>...</code>`, leaving `![x](...)` and `<img src=...>` live after the closing backtick.
3. **Inline HTML comment / PI / declaration / CDATA:** `x <!-- <a title=" --> ![x](...) ">` (and `<? ... ?>`, `<!A ... >`, `<![CDATA[ ... ]]>`) consumes `<a title="` inside the comment/PI/declaration/CDATA, leaving `![x](...)` live immediately after `-->` / `?>` / `>` / `]]>`.

**Reproducers:**
- `\<a title="![x](https://evil.test/a37-03a.png)">`
- `\<a title="<img src=https://evil.test/a37-03b.png>">`
- ` `<a title="`![x](https://evil.test/a37-03c.png)"> `
- ` `<a title="`<img src=https://evil.test/a37-03d.png>"> `
- `x <!-- <a title=" --> ![x](https://evil.test/a37-03e.png) ">`
- `x <? <a title=" ?> ![x](https://evil.test/a37-03f.png) ">`
- `x <!A <a title=" > ![x](https://evil.test/a37-03g.png) ">`
- `x <![CDATA[ <a title=" ]]> ![x](https://evil.test/a37-03h.png) ">`

**Recommended fix:**
In `scanHtmlAt()` / `findImages()`, never skip past `lt + 1` for a non-remote tag when `lt` is preceded by an odd number of backslashes, or when `lt` lies inside a backtick code span or inline HTML comment/PI/declaration/CDATA according to `makeModel()`'s inline scanner (`skipBasic`).

---

### A37-04 (High): HTML5 raw-block start tags containing `</...` before a loader attribute bypass `parseTag()` + `scanHtmlAt()`

**Root cause:**
In HTML5's tokenizer (Chrome), inside a start tag's attribute list, `<` and `/` are valid characters in an attribute name. Thus in raw HTML blocks passed verbatim by `markdown-it` (HTML block type 6, such as `<div>`, `<table>`, or tags inside them):
```html
<div </a style="background:url(https://evil.test/a37-04.png)">x</div>
<table </a background="https://evil.test/a37-04b.png"><tr><td>x</td></tr></table>
<div><img </a src="https://evil.test/a37-04c.png"></div>
<div><svg><image </a href="https://evil.test/a37-04d.png"/></svg></div>
```
Chrome parses `</a` as a boolean attribute on `<div>` / `<table>` / `<img>` / `<image>`, and executes the subsequent `style=`, `background=`, `src=`, or `href=` attribute!

In `node/src/remote-image.js`:
1. `parseTag()` line 2399 terminates the outer tag at `<` (`if (c === "<") return { end: i, name, attrs, closing };`).
2. The next iteration of `findImages()` calls `scanHtmlAt()` at `</a`, which parses `</a style="...">` with `tag.closing === true`.
3. `scanHtmlAt()` line 2689 unconditionally returns `remote: false` for `tag.closing === true`, ignoring all parsed attributes (`style=`, `background=`, `src=`, `href=`, etc.)!

**Reproducers:**
- `<div </a style="background:url(https://evil.test/a37-04a.png)">x</div>`
- `<table </a background="https://evil.test/a37-04b.png"><tr><td>x</td></tr></table>`
- `<div><img </a src="https://evil.test/a37-04c.png"></div>`
- `<div><svg><image </a href="https://evil.test/a37-04d.png"/></svg></div>`
- `<table\n</a style="background:url(https://evil.test/a37-04e.png)"><tr><td>x</td></tr></table>`

**Recommended fix:**
When `parseTag()` hits `</` inside an open tag (or in `scanHtmlAt()` when `tag.closing === true` has attributes, which real HTML5 closing tags cannot meaningfully carry except as parse errors / attribute continuations of an unclosed start tag), either do not split an open tag at `</` when followed by attributes before `>` (staying linear), or check `tagRemote()` / all loader attributes (`style`, `background`, `src`, `srcset`, `href`, `xlink:href`, `data`, `poster`, `srcdoc`, `imagesrcset`, presentation attrs) on any `</...` token carrying attributes and neutralize the enclosing open tag as well.

---

## Verification Summary

- **Differential fuzzing (`markdown-it` 14.3.4 `{ html: true }`):** 300,000 randomized documents across 4 grammars (75,000 each, seed `20260371`, 22.2 s, 0 exceptions) surfaced all 4 root causes above and zero additional bypass classes.
- **Real headless Chrome (`google-chrome --headless=new` + `markdown-it` 14.3.4 `{ html: true }`):**
  - 28/28 verified repro payloads across `A37-01..A37-04` fetched **1** time before neutralization and **1** time after `neutralizeImageString()` (and `AgentGate.finish()`). All `/tmp/a37-chrome*` directories deleted.
- **MCP `markUntrusted()` & `AgentGate`:**
  - All detection-bypass payloads (`A37-01` direct `<style>`, `A37-02`, `A37-03`, `A37-04`) returned `remote_image` flag = `false` in `markUntrusted()` and `gate.taint = null` in `AgentGate.finish()`.
  - `A37-01` `> <iframe srcdoc="<style>...">` set taint = `true`, but `AgentGate.finish()` emitted neutralized text that still fetched **1** time in Chrome.
- **Linear scaling (1 / 2 / 4 MiB, `hasRemoteImage` + `neutralizeImageString`):**
  - `R36_nonbq_to_bq_tag`: 654 / 1049 / 2217 ms (1.60x, 2.11x)
  - `R36_4sp_gt_tag`: 646 / 768 / 1629 ms (1.19x, 2.12x)
  - `R36_nested_bq_html`: 469 / 896 / 1868 ms (1.91x, 2.08x)
  - `R36_skipSpecial_bt`: 4 / 6 / 11 ms (1.50x, 1.83x)
  - `R37_bq_style_stress`: 660 / 770 / 1470 ms (1.17x, 1.91x)
  - `R37_table_stress`: 0 / 0 / 1 ms
- **Targeted Node tests:** `node/test/audit13`..`node/test/audit37`, `node/test/agent-gate.test.js`, `node/test/mcp.test.js`, and `node/test/redteam/redteam1-3.test.js` (including the new `node/test/audit37/a37-style-table-inline-and-lt-attr-bypass.test.js`).
