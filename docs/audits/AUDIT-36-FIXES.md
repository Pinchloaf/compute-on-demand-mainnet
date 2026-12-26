# AUDIT-36 Fixes: Round 36 remote-image hardening

Target: `governance-g1` @ `554b726` (fixes on `redteam-fixes-36`, merged fast-forward into `governance-g1`).
Audit report: `docs/audits/AUDIT-36.md` (`audit-36` @ `354f8d0`).

## Summary of Fixes (`node/src/remote-image.js`)

1. **A36-01 (High) — `cmTagEndUncached()` / `skipCmWsBq()` crosses block boundaries via `bqContAfterEol()`:**
   - Removed the context-free `bqContAfterEol()` / `skipWsBq()` / `skipCmWsBq()` helpers and replaced them with `makeModel()`-driven `skipWsM()` and `skipCmWsM()`.
   - Exposed `nextLineContent(eolEnd, startBlockId, allowHtmlGroup)` and `htmlGroupAt(pos)` from `makeModel()` (using the exact `lineStart`, `lineContentStart`, `blockId`, `blockEnd`, and raw HTML block group `htmlGroup` already computed by `makeModel()`), with a per-string `CUR_MODEL` cache (reused from `buildImageLabels()` and saved/restored/cleared with the other scan caches) and O(1) `CM_HAS_NL` single-line fast path.
   - Bounded `cmTagEndUncached(s, start)` (including quoted attribute lookups via `cmNextQuote()`) to `lim = Math.min(n, M.blockEnd[M.blockId[start]])`, so unclosed HTML tags at the end of a paragraph, depth-1 blockquote, or list item can never cross into a new or deeper blockquote block.

2. **A36-02 (High) — `bqContAfterEol()` strips 4+-space/tab-indented literal `>` with trailing text:**
   - Wired `skipWsM()` into `parseTag()` (allowing continuation across lines in the same `blockId` or same raw `htmlGroup` so multi-line loader tags in blockquotes like `> <img\n> src=...` and `> <table\n> background=...` remain detected) and `parseInline()` (bounded to `M.blockEnd[M.blockId[p]]`), and `skipCmWsM()` into `buildImageLabels()` (`linkAt()` and step 3) and `cmTagEndUncached()`.
   - Because `makeModel()`'s `lineContentStart[k]` strips only genuine container prefixes belonging to the active enclosing blockquote/list depth, 4+-space and tab-indented literal `>` tokens with trailing text are never stripped in HTML tags or Markdown inline links.

3. **A36-03 (High) — `simInline()` `noCloseFrom` cache poisoned when `st.skipHtmlSpecial` flips mid-scan:**
   - In `simInline()` -> `parseLinkLabel()`, captured `const prevSkip = st.skipHtmlSpecial` before scanning and guarded the `st.noCloseFrom = start + 1` memoization with `st.skipHtmlSpecial === prevSkip`.
   - When a `parseLinkLabel()` scan flips `st.skipHtmlSpecial` from `false` to `true` after skipping closed `<!--...-->` / `<!A...>` / `<![CDATA[...]]>` constructs, `st.noCloseFrom` is not recorded, so rewound tokens inside those now-literal constructs are properly parsed. Since `st.skipHtmlSpecial` only ever transitions `false -> true` at most once per block, linear scaling is preserved.

4. **Fuzz-discovered edge case (A33-06 `deeperQ` container cleanup):**
   - During 320,000-document differential fuzzing, found that when `makeModel()`'s A33-06 `deeperQ` check resets `lazy = false` (e.g. a tab-indented `<!--` after a nested blockquote inside a list), the `else { cont.length = ci; if (leaf !== "fence") leaf = null; }` branch was skipped, leaving the outer blockquote container open across the following indented code block and merging a subsequent paragraph with a blockquote.
   - Changed `else` to `if (!lazy)` so open containers are always closed whenever `lazy` becomes `false`.

## Verification

- **Headless Chrome (`google-chrome --headless=new` + `markdown-it` 14.3.4 `{ html: true }`):** 17/17 cases (all 15 `AUDIT-36` payloads + 2 controls) detected, flagged in MCP `markUntrusted()`, tainted in `AgentGate`, fetched **1** time before neutralization and **0** times after `neutralizeImageString()`. All `/tmp/rtfix36-chrome*` directories removed.
- **Differential fuzzing (`markdown-it` 14.3.4 `{ html: true }`):** 320,000 randomized documents across Grammars A–D (80,000 each, seed `20260369`) -> **0 detection gaps, 0 neutralization gaps, 0 exceptions**.
- **Linear scaling (1 / 2 / 4 MiB, `hasRemoteImage` + `neutralizeImageString`):**
  - `A35-03_skipHtmlSpecial`: 12 / 19 / 42 ms (1.58x, 2.21x)
  - `R36_nonbq_to_bq_tag`: 904 / 1461 / 2705 ms (1.62x, 1.85x)
  - `R36_4sp_gt_tag`: 627 / 812 / 1574 ms (1.30x, 1.94x)
  - `R36_4sp_gt_link`: 0 / 0 / 1 ms (0.00x, 1.00x)
  - `R36_nested_bq_html`: 305 / 934 / 1531 ms (3.06x, 1.64x)
  - `R36_skipSpecial_bt`: 5 / 9 / 18 ms (1.80x, 2.00x)
  - `R36_bq_table_code`: 0 / 0 / 1 ms (0.00x, 1.00x)
- **Targeted Node tests:** `node/test/audit13`..`node/test/audit36`, `node/test/agent-gate.test.js`, `node/test/mcp.test.js`, and `node/test/redteam/redteam1-3.test.js` — **477/477 passed**.
