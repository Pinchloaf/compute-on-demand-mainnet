# AUDIT-19: governance-g1 @ de160dc (Round 19 Independent Audit)

Authorized internal security audit for Darren (Pinchloaf). Local only: no push, no live RPC broadcasts, no keys, no model downloads.
Branch `audit-19` (worktree `/workspace/cod-work/audit19/wt`), branched from `governance-g1` at `de160dc`.

**Verdict: NOT CLEAN (2 Medium-severity findings in `node/src/remote-image.js`; clean-round counter stays at 0).**

## Round 18 fix verification

- **A18-01 fix holds for the reported cases:** block-quote, list, ordered-list, nested and combined container definitions (`> [x]:`, `>[x]:`, `> > [x]:`, `> - [x]:`, `- > [x]:`, `- [x]:`, `* `, `+ `, `1.`, `1)`), destination on the next line inside containers, CRLF / CR-only line endings, and multi-line labels outside block quotes or in list items (continuation indentation is whitespace, which `normLabel` collapses) are all detected and neutralized.
- **A18-02 fix holds:** escaped `\>` / `\<` in inline and reference-definition angle destinations are detected (confirmed rendered by markdown-it). The next-unescaped table keeps scans linear: 1 MiB nested `> ` containers 1 ms, 760 KB of block-quote definitions 1 ms, 1 MiB of escaped `\>` in an unterminated angle destination 80 ms (detection + neutralization).
- **Gap left by the A18-01 fix:** multi-line labels whose continuation lines repeat block-quote `>` markers (A19-01 below).

## Findings

| ID | Severity | Title | Preconditions | Cost | Impact | Minimal fix | PoC |
|---|---|---|---|---|---|---|---|
| **A19-01** | **Medium** | Multi-line reference labels with repeated block-quote markers bypass `collectDefs`, `remote_image` taint and neutralization (`node/src/remote-image.js` `collectDefs` / `normLabel`) | Untrusted peer returning text through a `PEER_DATA_TOOLS` call (`run_job`, `job_result`, `job_fetch`, `host_session_exec`, ...) | 0 USDC | A definition written `> [a\n> b]: https://attacker/...` defines label `a b` in CommonMark, because the block parser strips the `>` markers of continuation lines before the label is read. `collectDefs` slices the raw source, so the stored label is `a > b`; `labelIsRemote` then fails to match `![a b]` / `![a\nb]`. markdown-it renders `<img src="https://evil.example/a.png" alt="a b">` while `hasRemoteImage` is false, neutralization leaves the text unchanged, and `AgentGate.call(run_job)` returns it with no `_untrusted_flags`, no session taint. Works with LF, CRLF and CR-only endings, nested quotes (`> >`), quotes inside list items (`- >`), no space after `>`, and the destination on the next line. Explicit full references `![alt][label]` are still rewritten (they are always neutralized), so the exploit uses shortcut references. | When a definition starts inside a block quote, record the quote depth of its opening line and, for each continuation line of the label (and of a destination on the next line), strip that many block-quote markers before building the label; compare using the container-stripped label text (hash tables must hash the same stripped text, or fall back to exact comparison for multi-line labels). | `node/test/audit19/a19-remote-image-bypasses.test.js` (`A19-01`) |
| **A19-02** | **Medium** | HTML image loads other than `<img>` are not detected or neutralized: `<image>` alias, SVG `<image>`, `<picture><source srcset>`, `<input type=image>`, `<video poster>`, CSS `url()` (`node/src/remote-image.js` `isImgTag` / `scanImgTag`) | Same as A19-01, where the chat client renders raw HTML in Markdown (markdown-it with `html: true` passes all of these through unchanged) | 0 USDC | `isImgTag` only recognizes `<img`. The HTML5 parser treats a start tag named `image` as `img`, so `<image src="https://attacker/...">` loads exactly like `<img>`. Headless Chrome (offline, `evil.example` mapped to loopback, requests observed in a net log) fetched the remote URL for `<image src>`, `<svg><image href>`, `<picture><source srcset>` (with a local `<img>` fallback), `<input type=image src>`, `<video poster>` and `style="background:url(...)"`. All of these pass `AgentGate` verbatim with no flags and no taint, so the EchoLeak-style exfiltration that image neutralization is meant to stop still works. | Recognize `<image` as `<img` (src / srcset). Also scan `<image>` in SVG (`href`, `xlink:href`), `<source srcset>`, `<input type=image src>`, poster/background attributes, and CSS `url(...)` / `image-set()` in `style` attributes and `<style>` blocks, using the existing `isRemoteUrl`; or neutralize raw HTML blocks/inline HTML in peer text wholesale. Keep the scan linear (forward-only tag cursor). | `node/test/audit19/a19-remote-image-bypasses.test.js` (`A19-02`) |

Notes:
- A19-02 depends on the rendering client passing raw HTML. If a client strips all HTML, neither `<img>` nor these tags load; the existing design treats raw `<img>` in peer text as in scope, so the same applies to its `<image>` alias and the other image-loading elements.
- Checked and not exploitable: tab-indented `[x]:` definition (renders as a code block, markdown-it confirms), NBSP-indented definition, entity-encoded tag names (`<&#105;mg`, not parsed as tags by HTML), NUL between `img` and `src` (Chrome did not load it).

## Coverage summary

- **Round 18 fixes (`remote-image.js`):** container stripping, CR line endings, multi-line labels, escape-aware angle destinations, next-unescaped tables, cache cleanup; ~45 payload variants plus markdown-it render checks and 1 MiB performance checks.
- **Boundary 1, governance contracts:** unchanged since `0aae9cd` (the `0aae9cd..de160dc` diff touches only `remote-image.js`, its tests and docs). `Governor`, `ReviewerBook`, `Timelock`, `ParamRegistry`, `ReleaseRegistry`, `StakeSnapshot` logic unchanged; no new findings.
- **Boundary 2, core market contracts:** unchanged; no new findings.
- **Boundary 3, governance node / sandbox / hunter / adopter:** unchanged; no new findings.
- **Boundary 4, AgentGate / MCP / worker / P2P:** `TAINT_GATED` compared with every registered MCP tool: the ungated tools are read-only, owner-required (`export_key`, `set_payout_address`), or governance tools handled by `govClassify`. Findings are in the remote-image scanner, reproduced end-to-end through `AgentGate.call(run_job)`.

## Verification suites on `de160dc`
- **Forge (`forge test --summary`):** 753 passed, 0 failed, 0 skipped.
- **Node audit suite (`node --test test/audit*/*.test.js test/audit8-fixes.test.js`):** baseline 82 tests, 81 passed, 0 failed, 1 skipped (opt-in `A5_SLOW=1`); with the 3 Round 19 tests: 85 tests, 84 passed, 0 failed, 1 skipped.
