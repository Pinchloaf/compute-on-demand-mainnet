# AUDIT-34 fixes (redteam-fixes-34)

Base: `governance-g1` @ `b3b76ec`. Audit: `audit-34` @ `7df1ec6` (`docs/audits/AUDIT-34.md`). Local only; nothing pushed.

## Findings

| ID | Severity | Summary |
|---|---|---|
| A34-01 | High | Unclosed or invalid HTML open/close/style tags (`<a ![x](url)`, `<a ![x](url)>`, `</a ![x](url)>`) swallowed following Markdown images in `scanHtmlAt()` / `parseTag()`. |
| A34-02 | Medium | HTML-entity-encoded forbidden URL schemes (`java&#115;cript:`, `javascript&colon;`, `&Tab;vb&#115;cript:`, `&#102;ile:`, `data&colon;text&sol;html,`) were accepted by `simInline` / `buildImageLabels` `bad()`. |
| A34-03 | Medium | `simInline`'s `isSpaceC()` treated vertical tab (`\x0b`) and form feed (`\x0c`) as link/title whitespace, whereas `markdown-it` only skips space, tab, and LF. |
| A34-04 | Medium | `simInline()` and `skipBasic()` ran on raw `s` with block-quote continuation `>` prefixes intact, letting a continuation `>` close an inline HTML open tag or declaration. |
| A34-05 | Medium | `htmlTagEnd()` excluded Unicode `\s` (such as `\u00a0` / `\u3000`) from unquoted HTML attribute values, whereas `markdown-it` only excludes `\x00-\x20`. |
| A34-06 | Medium | `makeModel()` and `collectDefs()` accepted forbidden-scheme link reference definitions (`[r]: javascript:x`) in `defOpens` / `refs` / `defs.labels`, whereas `markdown-it` rejects them via `validateLink()`. |
| A34-07 | Medium | `makeModel()` checked `isBlankLine` instead of `isBlankLine || blankHere()`, so container-only blank lines (`> > `, `- `) left `leaf = "para"` and suppressed tab-indented refdefs inside empty list items. |
| A34-08 | Medium | `RE_OPEN7.test(rest)` threw `RangeError: Maximum call stack size exceeded` on ~4 MiB single-line HTML open tags with 1,048,576 attributes. |

## Fixes (`node/src/remote-image.js`)

- **A34-01:** In `scanHtmlAt()`, any non-remote open, close, or `<style>` tag whose parsed end does not match CommonMark's `cmTagEnd(s, lt)` now ends at `lt + 1` so `findImages()` immediately rescans following Markdown images and HTML tags. Remote HTML tags (including broken-quote `<img src="..." alt="unclosed>`) continue to be detected and neutralized.
- **A34-02:** Added `unescapeMdUrl()` and `isBadMdUrl()` matching `markdown-it`'s single-pass `unescapeAll()` (backslash escapes + valid numeric decimal/hex entities + HTML5 named entities) and `validateLink()`, and wired both `simInline()` and `buildImageLabels()` to `isBadMdUrl()`.
- **A34-03:** Restricted `simInline()`'s whitespace helpers to `isSpaceOnly` (`0x20`, `0x09`) for `newline()`/`escape()` and `isSpaceC` (`0x20`, `0x09`, `0x0A`, `0x0D`) for link/title destinations, excluding `\x0b` and `\x0c`.
- **A34-04:** Recorded per-line `lineContentStart`, `lineVirt`, and `lineContentEndArr` in `makeModel()` and built container-prefix-stripped `blockViews` (with 1:1 `Int32Array` offset maps back to raw `s`) for multi-line blocks inside blockquotes/lists. Both `simInline()` and `skipBasic()` scan the stripped view so continuation `>` prefixes never close inline HTML tags, declarations, or autolinks.
- **A34-05:** Replaced `/["'=<>\`\s\x00-\x1f]/` in `htmlTagEndStr()` with `cmUnquotedBad(code)` (ASCII `<= 0x20` + `"'=<>\``), matching `markdown-it`'s `HTML_OPEN_CLOSE_TAG_RE`.
- **A34-06:** In `parseDef()`, captured the destination and rejected forbidden schemes via `isBadMdUrl(destRaw)` (and enforced `labelLen <= 999`), pushing to `defOpens` only after full definition validation succeeds. Also guarded `defs.labels.add(label)` in `collectDefs()` with `!isBadMdUrl(url)` while keeping remote refdef detection intact.
- **A34-07:** Checked `isBlankLine || blankHere()` in `makeModel()` for leaf blank lines, type-6/7 HTML block termination, and list container blank-line matching.
- **A34-08:** Replaced `RE_OPEN7` / `RE_CLOSE7` with a linear, zero-recursion `isHtml7Line(rest)` character scanner.
- **Fuzz-found edge cases fixed alongside A34:**
  - Evaluated `htmlEnds()` on container-stripped line content (`rest` / `restStr()`) instead of raw `s.slice(ls, content)` so a blockquote `>` prefix cannot falsely terminate a type-4 HTML declaration block.
  - Prevented lazy continuation lines and 4+-indented lines from starting a GFM table delimiter inside a list item, and stopped `blockViews` at lines whose `blockId` was overwritten by GFM table cells.
  - Added shortcut-reference fallback in `findImages()` when `![r] (local)` has whitespace before `(` or `![r][undef]` has an undefined explicit reference label, matching `markdown-it`.

## Verification

- **Regression tests (`node/test/audit34/a34-parser-and-tag-bypass.test.js`):** Flipped all 8 findings plus fuzz-found edge cases into regression assertions; targeted Node suite (`audit13`–`audit34`, `agent-gate.test.js`, `mcp.test.js`, `redteam/redteam1-3.test.js`) passes **468/468**.
- **Headless Chrome (`markdown-it` 14.3.4 `{ html: true }`, local hit-counting server):** 19/19 rendered payloads (plain control, HTML `<img>` control, all A34-01..A34-07 payloads, and fuzz-found edge cases) fetched **1** time before neutralization and **0** times after `neutralizeImageString()`; broken-quote `<img src="..." alt="unclosed>` also detected and neutralized (`det=true`, `0` fetches). All `/tmp/rtfix34-chrome*` directories removed.
- **Differential fuzzing (`markdown-it` 14.3.4 `{ html: true }`):** 160,000 randomized documents (80,000 inline/HTML-tag/entity/refdef + 80,000 multi-line block/blockquote/list/table; 91,783 rendered remote images) — **0** missed detections, **0** missed neutralizations, **0** exceptions.
- **Scaling benchmarks (1 / 2 / 4 MiB, `hasRemoteImage` + `neutralizeImageString`):**
  - `deep_nested_brackets`: 647 / 1116 / 2249 ms (1.72x, 2.02x)
  - `deep_nested_imgs`: 449 / 997 / 2209 ms (2.22x, 2.22x)
  - `unclosed_br_bt_paren`: 1014 / 1640 / 3228 ms (1.62x, 1.97x)
  - `long_html_open_tag`: 513 / 888 / 1511 ms (1.73x, 1.70x) — 0 `RangeError`
  - `long_autolink_fail`: 287 / 576 / 1075 ms (2.01x, 1.87x)
  - `nested_links_bt`: 447 / 888 / 1945 ms (1.99x, 2.19x)
  - `gfm_table_bt`: 712 / 1358 / 2942 ms (1.91x, 2.17x)
  - `repeated_bogus_lt_a`: 693 / 1553 / 3226 ms (2.24x, 2.08x)
