# AUDIT-35 Fixes: Round 35 remote-image hardening

Target: `governance-g1` @ `6667e35` (fixes on `redteam-fixes-35`, merged fast-forward into `governance-g1`).
Audit report: `docs/audits/AUDIT-35.md` (`audit-35` @ `0ff12c6`).

## Summary of Fixes (`node/src/remote-image.js`)

1. **A35-01 (High) — Multi-line HTML loader tags inside blockquotes:**
   - Added `bqContAfterEol()`, `skipWsBq()`, and `skipCmWsBq()` to strip blockquote continuation `>` prefixes immediately after LF/CR/CRLF (including nested `> >` and list-nested `- >` blockquotes) while preserving literal `>` on 4+-space-indented closing lines (`<img src=x\n    >`).
   - Wired `skipWsBq()` into `parseTag()` (and stripped continuation `>` prefixes inside multi-line quoted attribute values) and `skipCmWsBq()` into `cmTagEndUncached()`, so multi-line HTML loaders across blockquote continuations are parsed and neutralized accurately.

2. **A35-02 (High) — Multi-line Markdown inline image destinations/titles inside blockquotes:**
   - Updated `parseInline()` to use `skipWsBq()` after `(`, after the destination, and after the title.
   - Updated `buildImageLabels()` (`linkAt()` and step 3) to use `skipCmWsBq()` bounded by the enclosing block end `M.blockEnd[M.blockId[p]]`.

3. **A35-03 (High) — `markdown-it` `skipHtmlSpecial` cache quirk:**
   - Added `mdSpecialDisabled` and `specialFailedBlocks` in `makeModel()`: whenever a block contains both an unclosed special HTML construct (`<!--`, `<?`, `<!A`, `<![CDATA[`) and `[`, `simInline()` runs on that block and records every special HTML construct disabled on rewind by `st.skipHtmlSpecial = true`.
   - Checked `mdSpecialDisabled` in `htmlSpecialEnd()` and `htmlSpecialEndView()`.
   - Added a linear fast-exit in `simInline()` for backtick-free blocks once `st.skipHtmlSpecial` becomes `true` and a `noCloseFrom` guard in `parseLinkLabel()` so repeated `[<!--...--><!--]` blocks scale linearly.

4. **A35-04 (Medium) — Boolean HTML attribute before another attribute in `htmlTagEndStr()`:**
   - Preserved whitespace before the next attribute (`i = k` instead of `i = m`) when `src[m] !== "="`, matching `cmTagEndUncached()` and `parseTag()`.

5. **A35-05 (Medium) — Incomplete HTML entity decoding in `unescapeMdUrl()`:**
   - Added all remaining HTML5 whitespace named entities (`emsp13`, `emsp14`, `numsp`, `puncsp`, `hairsp`) plus `fjlig` to `MD_NAMED_ENTITIES`, covering all 16 HTML5 whitespace named entities from `entities`.
   - Added the >8-digit numeric entity fallback matching `markdown-it`'s fallthrough to `entities.decodeHTML()` (handling arbitrary leading zeros up to the 31-char `MD_UNESCAPE_ALL_RE` limit, plus invalid/surrogate/C1 replacement to `U+FFFD`).

6. **A35-06 (Medium) — Indented code block after GFM table merged as lazy continuation:**
   - Added `colIndentFrom()` in `makeModel()` Pass 2 so 4+-column/tab-indented lines terminate GFM tables (both inside and outside blockquotes) and any Pass-1 `para` lines immediately following a terminated table with `>= 4` column indent are split into fresh `code` block IDs so they cannot share a `blockId` with a following paragraph.

7. **Fuzz-discovered edge cases:**
   - Bounded `buildImageLabels()` link destination/title parsing (`skipCmWsBq`, `dest`, `title`) to `M.blockEnd[M.blockId[p]]` so `[](![](url)\n>"")` cannot cross into a new blockquote block and swallow the image.
   - Updated `makeModel()` Pass 1 open-blockquote continuation matching (`while (curSpace()) step()`) and `bqContAfterEol()` nested `>` handling to match `markdown-it/lib/rules_block/blockquote.mjs:70` (continuation lines of an already-open blockquote match `>` after arbitrary leading indentation).

## Verification

- **Headless Chrome (`google-chrome --headless=new` + `markdown-it` 14.3.4 `{ html: true }`):** 25/25 cases (21 `AUDIT-35` payloads + 2 controls + 2 fuzz-discovered cases) fetched **1** time before neutralization and **0** times after `neutralizeImageString()`. All `/tmp/rtfix35-chrome*` directories removed.
- **Differential fuzzing (`markdown-it` 14.3.4 `{ html: true }`):** 250,000 randomized documents across 5 seeds (50,000 each) -> **0 detection gaps, 0 neutralization gaps, 0 exceptions**.
- **Linear scaling (1 / 2 / 4 MiB, `hasRemoteImage` + `neutralizeImageString`):**
  - `A35-01_bq_html_tags`: 122 / 211 / 390 ms (1.73x, 1.85x)
  - `A35-02_bq_md_inline`: 859 / 1493 / 2670 ms (1.74x, 1.79x)
  - `A35-03_skipHtmlSpecial`: 799 / 1220 / 2283 ms (1.53x, 1.87x)
  - `A35-04_bool_attr_tags`: 99 / 195 / 436 ms (1.97x, 2.24x)
  - `A35-05_long_entities`: 497 / 947 / 1966 ms (1.91x, 2.08x)
  - `A35-06_bq_table_code`: 939 / 1542 / 3072 ms (1.64x, 1.99x)
  - `FUZZ_open_bq_indent`: 546 / 1097 / 2238 ms (2.01x, 2.04x)
- **Targeted Node tests:** `audit13`..`audit35`, `agent-gate.test.js`, `mcp.test.js`, `redteam1-3.test.js` — **471/471 passed** (0 failed, 0 skipped).
