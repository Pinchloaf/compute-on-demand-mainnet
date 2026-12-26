# AUDIT-38: Independent Round 38 Verification of `remote-image.js`

- **Target:** `governance-g1` @ `3b9f87e` (Round 37 fixes)
- **Branch:** `audit-38` (worktree `/workspace/cod-work/audit38/wt`)
- **Scope:** `node/src/remote-image.js` (`hasRemoteImage`, `neutralizeImageString`), `node/src/mcp.js` (`markUntrusted`), `node/src/agent-gate.js` (`AgentGate`), differential fuzzing vs `markdown-it` 14.3.4 (`{ html: true }`), headless Chrome verification, and 1/2/4 MiB scaling benchmarks.
- **Verdict:** **NOT CLEAN** — **3 High** bypass findings (2 incomplete Round 37 fixes, 1 pre-existing A23-01/A37-03 interaction; **25/25** variants confirmed end-to-end in headless Chrome) + **1 Medium** quadratic `O(N^2)` performance regression introduced in Round 37.

---

## Summary of Findings

| ID | Severity | Origin | Component | Summary | Chrome Fetches (Before -> After) |
|----|----------|--------|-----------|---------|----------------------------------|
| **A38-01** | **High** | R37 incomplete fix (A37-01) | `stripLinePrefixes()` | Cross-block / container-exit blockquote `<style>` leaves `> ` unstripped on later lines, hiding `url(\n> http://...)` / `@import url(\n> http://...)` | **5/5** (`1 -> 1`) |
| **A38-02** | **High** | R37 incomplete fix (A37-03) | `isLiveInlineTag()` / `htmlGroupInComment()` | Raw-HTML bogus comments / PIs / declarations / CDATA (`<?`, `<!`, `<!A`, `<!DOCTYPE`, `<![CDATA[`, `</1`, `</!`) allow a fake `<a title="><img ...>">` to swallow live loaders | **9/9** (`1 -> 1`) |
| **A38-03** | **High** | Pre-existing (A23-01 / A37-03) | `scanHtmlAt()` / `canSkipNonRemoteTag()` | HTML5 rawtext/RCDATA elements (`<textarea>`, `<title>`, `<style>`, `<script>`, `<xmp>`, `<iframe>`, `<noembed>`, `<noscript>`) allow a fake `<a title="></rawtext><img ...>">` to swallow live loaders | **11/11** (`1 -> 1`) |
| **A38-04** | **Medium** | R37 regression (A37-03) | `htmlGroupInComment()` | Linear scan from `idx = 0` over all comment intervals per tag in a raw HTML block causes `O(N^2)` slowdown (**27.0 s** at 4 MiB, **3.85x** 2->4 MiB) | N/A (DoS / perf) |

---

## Detailed Findings

### A38-01 (High) — Cross-block / container-exit blockquote `<style>` prefix-stripping bypass

- **Origin:** Incomplete Round 37 fix for A37-01 (`node/src/remote-image.js`, `stripLinePrefixes()`).
- **Root cause:** `stripLinePrefixes(from, to, startPos)` only strips `lineContentStart[k]` on continuation lines when `(startHg > 0 ? htmlGroup[k] === startHg : blockId[ls] === startBlk)`. When `<style>` opens inside a blockquote (`> <style>`, `>> <style>`, or `> - <style>`) and a subsequent blank line, blockquote depth drop (`>>` -> `>`), or list exit (`> -` -> `>`) closes that `htmlGroup`, `markdown-it` still strips the outer `> ` prefix on the following blockquote lines while Chrome remains in HTML5 RAWTEXT mode inside `<style>` until `</style>`. Because `stripLinePrefixes()` leaves `> ` intact on those lines, `cssHasRemote()` sees `url(\n> http://...)` (invalid URL starting with `>`) and returns `false`.
- **Minimal repro:**
  ```markdown
  > <style>

  > {} body{background:url(
  > http://127.0.0.1:PORT/hit/a38-01a.png)}
  > </style>
  ```
- **Verified variants (5/5 confirmed in headless Chrome):**
  - `A38-01a_bq_blank_style`: `hasRemoteImage=false`, `markUntrusted=false`, `AgentGate.taint=false`, Chrome fetches `1 -> 1`
  - `A38-01b_bq_depth_drop_style` (`>> <style>\n> {} body{background:url(\n> BASE/hit/a38-01b.png)}\n> </style>`): `1 -> 1`
  - `A38-01c_bq_list_exit_style` (`> - <style>\n> {} body{background:url(\n> BASE/hit/a38-01c.png)}\n> </style>`): `1 -> 1`
  - `A38-01d_bq_blank_style_comment` (`> <style>/*\n\n> */ body{background:url(\n> BASE/hit/a38-01d.png)}\n> </style>`): `1 -> 1`
  - `A38-01e_bq_depth_style_comment` (`>> <style>/*\n> */ @import url(\n> BASE/hit/a38-01e.css);\n> </style>`): `1 -> 1`

### A38-02 (High) — Raw-HTML bogus comments, PIs, declarations, and CDATA swallowing live loaders

- **Origin:** Incomplete Round 37 fix for A37-03 (`node/src/remote-image.js`, `isLiveInlineTag()` / `htmlGroupInComment()`).
- **Root cause:** For positions inside a raw HTML block (`htmlGroup[k] > 0`), `isLiveInlineTag(lt)` returns `!htmlGroupInComment(hg, lt, k)`, which only checks `<!-- ... -->` comments. It ignores CommonMark HTML block Types 3 (`<? ... ?>`), 4 (`<!A ... >`), and 5 (`<![CDATA[ ... ]]>`), as well as HTML5 bogus comments (`<?`, `<!`, `<!DOCTYPE`, `</1`, `</!`) inside Type 6/7 raw HTML blocks (`<div>\n...`). In Chrome's HTML5 tokenizer, all of these enter the bogus comment state and terminate at the **first** `>` (even inside a quoted attribute like `<a title=">`), leaving a following `<img src=...>` or `<svg><image href=...>` live. Meanwhile `remote-image.js` treats `<a title="><img ...>">` as a live non-remote tag and skips past its closing `">`, completely hiding the loader.
- **Minimal repro:**
  ```html
  <? <a title="><img src='http://127.0.0.1:PORT/hit/a38-02a.png'>">
  ```
  and inside a Type 6 HTML block (also works with `</1` which does not even trigger `hasTagKiller()`):
  ```html
  <div>
  </1 <a title="><img src='http://127.0.0.1:PORT/hit/a38-02g.png'>">
  ```
- **Verified variants (9/9 confirmed in headless Chrome):**
  - `A38-02a_raw_pi_img`, `A38-02b_raw_decl_img`, `A38-02c_raw_cdata_img`, `A38-02d_div_pi_img`, `A38-02e_div_bang_img`, `A38-02f_div_doctype_img`, `A38-02g_div_end1_img`, `A38-02h_div_endbang_img`, `A38-02i_bq_decl_svg`: all `hasRemoteImage=false`, `markUntrusted=false`, `AgentGate.taint=false`, Chrome fetches `1 -> 1`.

### A38-03 (High) — HTML5 rawtext / RCDATA elements swallowing live loaders

- **Origin:** Pre-existing interaction between A23-01 (not skipping rawtext/RCDATA bodies) and `canSkipNonRemoteTag()` / `scanHtmlAt()` (not fixed by A37-03 because `markdown-it` itself parses `<a title="></textarea>...>` as a live inline HTML tag).
- **Root cause:** `scanHtmlAt()` intentionally continues scanning right after a non-remote rawtext/RCDATA start tag (`<textarea>`, `<title>`, `<style>`, `<script>`, `<xmp>`, `<iframe>`, `<noembed>`, `<noscript>`). When a fake non-remote start tag appears inside the rawtext/RCDATA body with a quoted attribute value spanning past the matching closing tag and a following remote loader (e.g., `<textarea><a title="></textarea><img src='...'>">`, or even without `>` before the closing tag: `<textarea><b x='</textarea><img src="...">'>`), `markdown-it` emits both tags verbatim and `isLiveInlineTag()` considers `<a ...>` live, so `scanHtmlAt()` skips right over `</textarea><img ...>`. In Chrome's HTML5 parser, however, `<a title="` is literal rawtext/RCDATA text, `</textarea>` closes the element, and `<img src='...'>` executes live. Works both inline inside a normal paragraph (`x <textarea>...`, where `hasTagKiller()` is `false`) and at block level.
- **Minimal repro:**
  ```html
  x <textarea><a title="></textarea><img src='http://127.0.0.1:PORT/hit/a38-03a.png'>">
  ```
- **Verified variants (11/11 confirmed in headless Chrome):**
  - Inline paragraph: `<textarea>`, `<title>`, `<style>`, `<script>`, `<xmp>`, `<iframe>`, `<noembed>`, `<noscript>` (`A38-03a`..`A38-03h`) — all `hasRemoteImage=false`, `markUntrusted=false`, `AgentGate.taint=false`, Chrome fetches `1 -> 1`.
  - Block level (no `>` before close tag): `<textarea>`, `<style>`, `<script>` (`A38-03i`..`A38-03k`) — all `hasRemoteImage=false`, `markUntrusted=false`, `AgentGate.taint=false`, Chrome fetches `1 -> 1`.

### A38-04 (Medium) — Quadratic `O(N^2)` DoS in `htmlGroupInComment()`

- **Origin:** Round 37 regression introduced in `3b9f87e` (`node/src/remote-image.js`, `htmlGroupInComment()`).
- **Root cause:** `htmlGroupInComment(hg, pos, kHint)` caches all `<!-- ... -->` intervals for an `htmlGroup` as a flat array, then performs a linear `for (let idx = 0; idx < intervals.length; idx += 2)` scan from index 0 on every `isLiveInlineTag(lt)` call in that group. On a single raw HTML block containing `M` comments interleaved with `M` tags (`"<div>\n" + "<!-- x --> <a title=\"y\">\n".repeat(M)`), total work is `O(M^2) = O(N^2)`.
- **Measured scaling (`hasRemoteImage` + `neutralizeImageString`):**
  - 1 MiB: **1,910.6 ms**
  - 2 MiB: **7,021.2 ms** (3.67x)
  - 4 MiB: **27,012.5 ms** (**3.85x** for 2->4 MiB)
- **Fix note:** Binary search `intervals` (or maintain a monotonic cursor when queries are non-decreasing) to restore `O(N log N)` / `O(N)` scaling.

---

## Verification Summary

### 1. Targeted Node Test Suite
`node --test test/audit{13..37}/*.test.js test/agent-gate.test.js test/mcp.test.js test/redteam/redteam1-3.test.js`
- **482/482 passed** (0 failed, 0 skipped, 55.5 s).

### 2. Differential Fuzzing (`markdown-it` 14.3.4 `{ html: true }`)
- **Total:** **320,000** randomized documents across 4 grammars (80,000 each), **0 exceptions**:
  - **Grammar A (80,000 docs — R37 tables, blockquote `<style>`/srcdoc, `lineBqDepth`):** 788 detection/neutralization gaps — all belonging to **A38-01** (0 GFM table gaps, 0 `lineBqDepth` gaps).
  - **Grammar B (80,000 docs — `isLiveInlineTag`, `hasTagKiller`, comments/PIs/decls/CDATA/rawtext, links/escapes):** 928 detection/neutralization gaps — all belonging to **A38-02** (609) and **A38-03** (319).
  - **Grammar C (80,000 docs — HTML5 `<` inside start tags, `TAG_TAIL`, alternating quotes):** **0 detection gaps, 0 neutralization gaps, 0 exceptions**.
  - **Grammar D (80,000 docs — broad multi-layer combinations):** **0 detection gaps, 0 neutralization gaps, 0 exceptions**.

### 3. Linear-Time Scaling Check (1 / 2 / 4 MiB)

| Workload | 1 MiB (ms) | 2 MiB (ms) | 4 MiB (ms) | 2->4 MiB Ratio | Status |
|----------|------------|------------|------------|----------------|--------|
| `TAG_TAIL_nested_lt` | 494.8 | 820.1 | 1,270.6 | 1.55x | Linear |
| `TAG_TAIL_alt_quotes` | 214.7 | 442.2 | 920.7 | 2.08x | Linear |
| `TAG_TAIL_many_src` | 234.8 | 461.0 | 1,006.3 | 2.18x | Linear |
| `isLiveInlineTag_killers` | 571.4 | 1,013.8 | 2,126.4 | 2.10x | Linear |
| `isLiveInlineTag_htmlGrp` | 1,910.6 | 7,021.2 | 27,012.5 | **3.85x** | **QUADRATIC (A38-04)** |
| `Pass1_GFM_tables` | 0.1 | 0.4 | 0.7 | 1.88x | Linear |
| `Pass1_GFM_nonpara_hdr` | 509.0 | 881.5 | 1,761.9 | 2.00x | Linear |
| `stripLinePrefixes_style` | 272.9 | 555.9 | 830.5 | 1.49x | Linear |
| `stripLinePrefixes_many` | 440.5 | 782.3 | 1,792.1 | 2.29x | Linear |
| `lineBqDepth_blank_html` | 531.0 | 1,092.8 | 2,019.4 | 1.85x | Linear |
