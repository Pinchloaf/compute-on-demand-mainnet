# AUDIT-37 Fixes: Round 37 remote-image hardening

Target: `governance-g1` @ `514da03` (fixes on `redteam-fixes-37`, merged fast-forward into `governance-g1`).
Audit report: `docs/audits/AUDIT-37.md` (`audit-37` @ `4d62178`).

## Summary of Fixes (`node/src/remote-image.js`)

1. **A37-01 (High) — Blockquote-wrapped `<style>` blocks & `> <iframe srcdoc="<style>...">` neutralization:**
   - Exposed `stripLinePrefixes(from, to, startPos)` from `makeModel()`, stripping active container/blockquote prefixes (`lineContentStart[k]`) across continuation lines of multi-line `<style>` bodies belonging to the same raw `htmlGroup` (or `blockId`) before calling `cssHasRemote()`, while keying the `STYLE_OK` cache on `(STYLE_OK_GRP, STYLE_OK_BLK)` and using cached `cmHasNl(s)`.
   - In `parseTag()`, when `a22check` shortens `tag.end` to `start + 1` on a closing `>`, preserved `rawEnd: i + 1`; when `scanHtmlAt()` finds `tagRemote(tag, depth) === true`, it returns `tag.rawEnd ?? tag.end` so multi-line blockquote `> <iframe srcdoc="<style>...">` tags are neutralized in full rather than leaving the inner `<style>` exposed.

2. **A37-02 (High) — GFM table headers starting with non-paragraph block syntax:**
   - Moved GFM table detection directly into `makeModel()` Pass 1 at `markdown-it` 14.3.4's exact first-priority block-rule order (before new containers, fences, ATX headings, HRs, HTML blocks, reference definitions, and paragraphs), using `isTableDelimStr()`, `tableCellCountStr()` (matching `markdown-it`'s `escapedSplit`), `checkNextLineDelim()`, and `startsTableAt()`.
   - Replaced the post-Pass-1 table heuristic with a clean per-cell `blockId` splitter over `table_h` and `table_b` lines using `lineContentStart[k]` / `lineContentEndArr[k]`, and sized `blockStart`/`blockEnd` to `maxBlockId + 2`.

3. **A37-03 (High) — Escaped, backtick, comment/PI/decl/CDATA, and link/image-title `<tag>` swallowing live images:**
   - Added lazy per-block `isLiveInlineTag(lt)` to `makeModel()` (reusing `simInline()` to record live `htmlInline` start positions, plus `htmlGroupInComment()` for `<!-- ... -->` comments inside raw HTML blocks), gated behind a per-string O(1) `hasTagKiller(s)` fast path (`\\`, `\``, `<!`, `<?`, `[`).
   - Wired `canSkipNonRemoteTag(s, lt, tagEnd)` into `scanHtmlAt()` so non-live non-remote tags never skip past `lt + 1`, and guarded `buildImageLabels()`'s `plainMatch` so non-live HTML tags inside link/image titles cannot hide following `![...]` images.

4. **A37-04 (High) — HTML5 raw-block start tags containing `</...` or `<x` before loader attributes:**
   - Updated `parseTag()` to treat `<` outside quotes inside an open start tag as an HTML5 attribute-name character (covering both `</a` and `<x` before `style=`, `background=`, `src=`, `href=`, etc.), while keeping closing tags stopping on `<`.
   - Added a per-string `TAG_TAIL` `Map` (recording `REMOTE_ATTR_NAMES` with monotonic per-attribute cursors per scan parity) so repeated `<div </a `, `<img <img `, `<foo <foo ... src=...>`, and alternating unclosed-quote `<a b="` inputs stay strictly O(N) linear.

5. **Fuzz-found edge case — Blockquote blank-line `htmlGroup` stitch:**
   - Recorded `lineBqDepth[k]` in `makeModel()` Pass 1 and allowed `nextLineContent()` (when `allowHtmlGroup > 0`) to continue across `"blank"` lines and subsequent raw `htmlGroup` blocks at the same `lineBqDepth`, catching open tags like `></div>\n> <a b="x"\n> \n><!--\n>style="background:url(...)">` that `markdown-it` emits as contiguous raw HTML.

## Verification

- **Targeted Node tests:** **482/482 passed** (`test/audit{13..37}/*.test.js`, `test/agent-gate.test.js`, `test/mcp.test.js`, `test/redteam/redteam1-3.test.js`), including all 28 `AUDIT-37` variants, 7 additional adjacent/fuzz variants, MCP `markUntrusted()`, `AgentGate`, and 0 false positives on safe controls.
- **Headless Chrome:** **35/35** cases (all 28 `AUDIT-37` payloads + 7 extra/fuzz payloads): **35 fetches before neutralization -> 0 fetches after `neutralizeImageString()`**.
- **Differential fuzzing (`markdown-it` 14.3.4 `{ html: true }`):** **320,000** randomized documents across Grammars A–D (80,000 each): **0 detection gaps, 0 neutralization gaps, 0 exceptions**.
- **Linear scaling (1 / 2 / 4 MiB):** All 10 touched/R36 workloads strictly linear (**1.76x–2.22x** for 2->4 MiB, all < 2.0 s at 4 MiB, 0 exceptions).
