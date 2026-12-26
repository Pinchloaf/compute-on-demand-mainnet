# AUDIT-36: Round 36 Fresh-Eyes Verification of `governance-g1` (`554b726`)

**Target:** `governance-g1` @ `554b726` (audited on local branch `audit-36` in `/workspace/cod-work/audit36/wt`)
**Date:** 2026-12-20
**Verdict:** **NOT CLEAN** — 3 distinct **High**-severity detection + neutralization + taint bypasses in `node/src/remote-image.js`, all introduced by Round 35's `bqContAfterEol()`/`skipCmWsBq()` and `simInline()` `noCloseFrom` changes. All 15 test variants were verified end-to-end in `markdown-it` 14.3.4 (`{ html: true }`), headless Chrome (actual HTTP fetches before & after `neutralizeImageString()`), MCP `markUntrusted()`, and `AgentGate`.

---

## Findings

### A36-01 (High) — `cmTagEndUncached()` / `skipCmWsBq()` crosses block boundaries via `bqContAfterEol()`

- **Location:** `node/src/remote-image.js` — `bqContAfterEol()`, `skipCmWsBq()`, `cmTagEndUncached()`
- **Root cause:** Round 35 wired `skipCmWsBq(s, i)` into `cmTagEndUncached()` so multi-line HTML tags inside a blockquote strip `>` continuation prefixes after newlines. However, `cmTagEndUncached()` does not bound scanning to the enclosing block (`M.blockEnd[M.blockId[start]]`) and `bqContAfterEol()` strips any leading `>` prefixes regardless of whether the opening `<` was inside a blockquote or at what nesting depth.
- **Impact:** When an unclosed HTML open tag (`<a`, `<span`, `<object`, etc.) ends a paragraph, depth-1 blockquote, or list item and the next line opens a new (or deeper) blockquote whose text completes a valid HTML attribute containing a Markdown image, `markdown-it` closes the first paragraph as literal `&lt;a` and renders the `<img>` inside the new `<blockquote>`. `cmTagEndUncached()` instead skips across the block boundary, parses both blocks as one HTML tag, and suppresses the Markdown image inside the phantom attribute.
- **Reproductions:**
  - Non-blockquote to blockquote: `"<a\n> title=\"![a](https://evil.test/a36-01a.png)\">"`
  - Depth-1 blockquote to depth-2 blockquote: `"> <a\n> > title=\"![a](https://evil.test/a36-01b.png)\">"`
  - Ordered list item to nested blockquote: `"10. <a\n    > title=\"![a](https://evil.test/a36-01c.png)\">"`
- **Verification:** `hasRemoteImage() === false`, `markUntrusted()` omits `remote_image`, `AgentGate` leaves `gate.taint === null`, headless Chrome fetches `1` time before neutralization and `1` time after `AgentGate.finish()` / `neutralizeImageString()`.
- **Recommended fix:** Bound `cmTagEnd()` / `cmTagEndUncached()` to the enclosing block end (`M.blockEnd[M.blockId[start]]`) and only strip blockquote continuation prefixes belonging to the enclosing block's active blockquote depth (or scan against the block's stripped `blockViews` text).

---

### A36-02 (High) — `bqContAfterEol()` misclassifies 4+-space/tab-indented literal `>` with trailing text as a blockquote prefix (HTML tags & Markdown inline links)

- **Location:** `node/src/remote-image.js` — `bqContAfterEol()`, `skipCmWsBq()`, `cmTagEndUncached()`, `buildImageLabels()`
- **Root cause:** `bqContAfterEol(s, i)` only treats a 4+-space/tab-indented `>` as literal content when nothing follows `>` on the line:
  `if (sp >= 4 && (j + 1 >= n || s[j + 1] === "\n" || s[j + 1] === "\r")) return i;`
  In CommonMark / `markdown-it`, a continuation line of a non-blockquote paragraph (or after an enclosing blockquote's own `>` prefixes) with 4+ spaces or a tab before `>` is **never** a blockquote marker — the `>` is always literal content, even when followed by spaces and text.
- **Impact:** Two independent bypass surfaces:
  1. **HTML open tags (`cmTagEndUncached`):** On `<a\n    > title="![a](https://evil.test/...)>"`, `markdown-it` closes `<a>` at the literal `>` and renders `<img>` after it; `bqContAfterEol()` strips `    > `, so `cmTagEndUncached()` swallows the image inside `title="..."`.
  2. **Markdown inline links (`buildImageLabels` via `skipCmWsBq`):** On `[x](https://ok.test\n    > "![a](https://evil.test/...)")` (and 4-space/tab `>` before destination, before title, before `)`, or inside a depth-1 blockquote `> [x](...\n>     > ...)`), `markdown-it` fails the inline link at the literal `>` and renders `<img>`; `skipCmWsBq()` strips `    > `, so `buildImageLabels()` treats `[x](...)` as a valid link whose title swallows the image.
- **Reproductions:**
  - HTML 4-space `>`: `"<a\n    > title=\"![a](https://evil.test/a36-02a.png)\">"`
  - HTML tab `>`: `"<a\n\t> title=\"![a](https://evil.test/a36-02b.png)\">"`
  - HTML inside blockquote + 4-space `>`: `"> <a\n>     > title=\"![a](https://evil.test/a36-02c.png)\">"`
  - Link 4-space `>` before dest: `"[x](\n    > https://ok.test \"![a](https://evil.test/a36-02d.png)\")"`
  - Link 4-space `>` before title: `"[x](https://ok.test\n    > \"![a](https://evil.test/a36-02e.png)\")"`
  - Link tab `>` before title: `"[x](https://ok.test\n\t> \"![a](https://evil.test/a36-02f.png)\")"`
  - Link 4-space `>` before `)`: `"[x](https://ok.test \"![a](https://evil.test/a36-02g.png)\"\n    > )"`
  - Link inside blockquote + 4-space `>`: `"> [x](https://ok.test\n>     > \"![a](https://evil.test/a36-02h.png)\")"`
- **Verification:** All 8 variants: `hasRemoteImage() === false`, `mcp === false`, `taint === false`, headless Chrome `1` fetch before and `1` fetch after neutralization.
- **Recommended fix:** Never strip `>` on lines outside an active blockquote (or beyond the enclosing block's blockquote depth). Use `makeModel()`'s per-line blockquote depth / stripped `blockViews` rather than a context-free heuristic in `bqContAfterEol()`.

---

### A36-03 (High) — `simInline()` `noCloseFrom` cache poisoned when `st.skipHtmlSpecial` flips during `parseLinkLabel()`

- **Location:** `node/src/remote-image.js` — `makeModel()` -> `simInline()` -> `parseLinkLabel()`
- **Root cause:** Round 35 added `noCloseFrom` memoization to `parseLinkLabel()` to keep repeated `[<!--...--><!--]` blocks linear:
  `if (!found && lastClose === start && max === b1 && start + 1 < st.noCloseFrom) st.noCloseFrom = start + 1;`
  However, if `st.skipHtmlSpecial` was `false` at the start of `parseLinkLabel(start)` and flipped to `true` during that scan (upon hitting an unclosed `<!--`, `<!A`, or `<![CDATA[`), any earlier closed special HTML constructs that were skipped by `scanSpecial()` during the scan become literal text after rewind — exposing `[` and `]` tokens that `parseLinkLabel()` never observed (`lastClose === start`). Recording `st.noCloseFrom = start + 1` permanently blocks subsequent `parseLinkLabel()` calls from seeing those newly-exposed `]` tokens.
- **Impact:** When a closed special HTML construct contains a link with a backtick in its title (`[ ](https://ok.test "\x60")`) and a Markdown image + trailing backtick (`![a](https://evil.test/...) \x60`) before an unclosed tail construct, `markdown-it` parses the link after rewind (consuming the first backtick) and renders the `<img>`. In `remote-image.js`, `start >= st.noCloseFrom` forces the link to fail, so the unconsumed backtick pairs with the trailing backtick and wraps `![a](...)` in a phantom code span.
- **Reproductions:**
  - Single comment: `[<!-- [ ](https://ok.test "\x60") ![a](https://evil.test/a36-03a.png) \x60 --> <!--`
  - Two comments: `[<!-- [ ](https://ok.test "\x60") --> <!-- ![a](https://evil.test/a36-03b.png) \x60 --> <!--`
  - Declaration: `[<!A [ ](https://ok.test "\x60") > <!A ![a](https://evil.test/a36-03c.png) \x60 > <!A`
  - CDATA: `[<![CDATA[ [ ](https://ok.test "\x60") ]]> <![CDATA[ ![a](https://evil.test/a36-03d.png) \x60 ]]> <![CDATA[`
- **Verification:** All 4 variants: `hasRemoteImage() === false`, `mcp === false`, `taint === false`, headless Chrome `1` fetch before and `1` fetch after neutralization.
- **Recommended fix:** Only update `st.noCloseFrom` when `st.skipHtmlSpecial` did not change during the `parseLinkLabel()` call (e.g., `const prevSkip = st.skipHtmlSpecial; ... if (!found && lastClose === start && max === b1 && st.skipHtmlSpecial === prevSkip && start + 1 < st.noCloseFrom) st.noCloseFrom = start + 1;`).

---

## AgentGate & MCP Taint Boundary Sweep

- Reviewed `node/src/mcp.js` (`markUntrusted`, `inertPeerData`, `isPureEncodedBlob`, `PEER_DATA_TOOLS`) and `node/src/agent-gate.js` (`neutralizeImages`, `AgentGate.finish`, `TAINT_GATED`).
- Object keys and nested values are scanned and neutralized with fail-closed depth (64), node (100,000), and cycle limits. No new taint-boundary bypasses were found outside the `remote-image.js` parser gaps above.
- Minor hardening note (non-exploitable on current tool shapes): `markUntrusted()` spreads `...clean` after `_untrusted_flags`; placing `_untrusted` / `_untrusted_flags` after `...clean` would prevent any future tool that passes through peer-controlled top-level keys from shadowing those fields.

---

## Verification Summary

- **Differential fuzzing (`markdown-it` 14.3.4 `{ html: true }`):**
  - 240,000 docs across Grammars A–D (seed `20260361`, 16.96 s, 0 exceptions): surfaced A36-01 and A36-02 (2,976 detection gaps / 4,714 neutralization gaps across 52 buckets).
  - 200,000 additional targeted docs across Grammars B–E (seed `20260362`, 0 exceptions): confirmed no additional distinct parser gaps outside A36-01..A36-03.
  - Total: **440,000** differential fuzz docs, **0** exceptions.
- **Headless Chrome (`google-chrome --headless=new` + `markdown-it` 14.3.4 `{ html: true }`):**
  - 15/15 A36-01..A36-03 payloads: `det=false, mcp=false, taint=false, chrome_orig=1, chrome_neut=1`.
  - 2/2 controls (`CONTROL_md`, `CONTROL_html`): `det=true, mcp=true, taint=true, chrome_orig=1, chrome_neut=0`.
  - All `/tmp/a36-chrome*` directories removed.
- **Linear scaling (1 / 2 / 4 MiB, `hasRemoteImage` + `neutralizeImageString`):**
  - `R36_nonbq_to_bq_tag`: 176 / 289 / 570 ms (1.64x, 1.97x)
  - `R36_4sp_gt_tag`: 94 / 183 / 412 ms (1.95x, 2.25x)
  - `R36_4sp_gt_link`: 0 / 0 / 1 ms
  - `R36_nested_bq_html`: 65 / 109 / 229 ms (1.68x, 2.10x)
  - `R36_skipSpecial_bt`: 5 / 9 / 18 ms (1.80x, 2.00x)
  - `R36_bq_table_code`: 0 / 0 / 1 ms
- **Targeted Node tests:** `audit13`..`audit36`, `agent-gate.test.js`, `mcp.test.js`, `redteam1-3.test.js` (see test run summary below).
