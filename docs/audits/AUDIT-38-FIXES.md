# AUDIT-38 Fixes: Round 38 remote-image hardening

Target: `governance-g1` @ `3b9f87e` (fixes on `redteam-fixes-38`, merged fast-forward into `governance-g1`).
Audit report: `docs/audits/AUDIT-38.md` (`audit-38` @ `08edfd8`).

## Summary of Fixes (`node/src/remote-image.js`)

1. **A38-01 (High) — Cross-block / container-exit blockquote `<style>` prefix-stripping & inline `&quot;` CSS check:**
   - Updated `stripLinePrefixes(from, to)` in `makeModel()` to strip `lineContentStart[k]` on every continuation line `k` inside a `<style>` RAWTEXT body, including across blank lines (`> <style>\n\n> ...`), blockquote depth drops (`>> <style>\n> ...`), and list exits (`> - <style>\n> ...`), matching how `markdown-it` strips container prefixes while Chrome remains in RAWTEXT mode until `</style>`.
   - Simplified `STYLE_OK` caching (removing `STYLE_OK_GRP`/`STYLE_OK_BLK`) and gated `STYLE_OK` population on `canSkipNonRemoteTag(s, lt, tag.end)` so a non-live `<style>` (e.g. inside backticks/comments) cannot poison caching for a later live `<style>`.
   - **Fuzz-found adjacent fix:** For inline `<style>` tags (`htmlGroupAt(lt) === 0`) whose body contains `"`, `markdown-it` escapes `"` to `&quot;` before Chrome parses the RAWTEXT CSS, so an unclosed `"` cannot hide a following CSS rule (`x <style>" {} body{background:url(...)}</style>`). `scanHtmlAt()` now re-checks `cssHasRemote(css.replaceAll('"', "&quot;"))` when `htmlGroupAt(lt) === 0` (leaving Type 1 raw HTML `<style>` blocks untouched to preserve zero false positives).

2. **A38-02 (High) — Raw-HTML bogus comments, PIs, declarations, and CDATA swallowing live loaders:**
   - Replaced `htmlGroupInComment()`'s `<!-- ... -->`-only scanner with a single-pass HTML5-aligned raw-HTML-block tokenizer covering `<!-- ... -->` (including `<!-->`, `<!--->`, and `--!>` with a forward-only `nextBangClose` cursor), `<![CDATA[ ... ]]>`, declarations/bogus comments (`<!A ...`, `<!DOCTYPE ...`, `<! ...`), PIs (`<? ...`), and non-alpha end-tag bogus comments (`</1`, `</!`, `<//`, `</ `), while respecting blockquote container prefixes (`findGt`) across multi-line raw HTML blocks and skipping real HTML5 start tags (`html5StartTagEnd`) so comment tokens inside real tag attributes do not open fake intervals (and recording `[lt + 1, end)` when `<` appears inside a real tag's attributes).
   - Extended `hasTagKiller(s)` to also detect `</` and rawtext/RCDATA/plaintext start tags (`RAWTEXT_OPEN_RE`), closing the `</1` / `</!` / `<//` fast-path bypass.

3. **A38-03 (High) — HTML5 rawtext / RCDATA / plaintext elements swallowing live loaders:**
   - Added lazy document-wide `inRawtextBody(pos)` to `makeModel()` covering all 10 HTML5 rawtext/RCDATA/plaintext elements (`<style>`, `<script>`, `<textarea>`, `<title>`, `<xmp>`, `<iframe>`, `<noembed>`, `<noframes>`, `<noscript>`, and `<plaintext>` to EOF), built in strict O(N) time by advancing past only **live** rawtext start tags (never backticked, commented, or attribute-embedded tags) to their matching `findCloseTag()` end, and queried in O(log M) via binary search.
   - Wired `!inRawtextBody(lt)` into `isLiveInlineTag(lt)`, automatically protecting both `canSkipNonRemoteTag()` and `buildImageLabels()`'s `plainMatch` across inline paragraphs, raw HTML blocks, and cross-block continuations with zero false positives on safe controls.

4. **A38-04 (Medium) — Quadratic `O(N^2)` DoS in `htmlGroupInComment()`:**
   - Replaced the linear `idx = 0` interval scan in `htmlGroupInComment()` with O(log M) binary search (`posInIntervals()`) shared by both raw-HTML comment/bogus-comment intervals and rawtext/RCDATA intervals.
   - Reduced 4 MiB `isLiveInlineTag_htmlGrp` runtime from **27,012.5 ms (3.85x 2->4 MiB)** down to **1,177.6 ms (1.95x 2->4 MiB)** — a **22.9x speedup**.

## Verification

- **Targeted Node tests:** **487/487 passed** (`test/audit{13..38}/*.test.js`, `test/agent-gate.test.js`, `test/mcp.test.js`, `test/redteam/redteam1-3.test.js`), including all 25 `AUDIT-38` Chrome-confirmed variants, 9 adjacent/edge variants (`<plaintext>`, `<noframes>`, inline & `<div>` `<svg><![CDATA[...]]>`, cross-block `<textarea>`, multi-line blockquote `<!A`, `<//`, inline `<style>` `&quot;`), MCP `markUntrusted()`, `AgentGate`, 9 safe controls with 0 false positives, and the 1 MiB `A38-04` linear-time regression test.
- **Headless Chrome:** **31/31** live bypass cases (all 25 `AUDIT-38` payloads + 6 extra edge cases): **31 fetches before neutralization -> 0 fetches after `neutralizeImageString()`**, plus 3 fuzz CSS-string verification controls (34/34 OK).
- **Differential fuzzing (`markdown-it` 14.3.4 `{ html: true }`):** **320,000** randomized documents across Grammars A–D (80,000 each): **0 detection gaps, 0 neutralization gaps, 0 exceptions**.
- **Linear scaling (1 / 2 / 4 MiB):** All 13 workloads (all 10 `bench38` workloads + 3 new bogus-comment/rawtext workloads) strictly linear (**1.42x–2.26x** for 2->4 MiB on all >1 ms workloads; `isLiveInlineTag_htmlGrp` **27,012.5 ms -> 1,177.6 ms**, **1.95x**; all 4 MiB runs < 2.2 s).
