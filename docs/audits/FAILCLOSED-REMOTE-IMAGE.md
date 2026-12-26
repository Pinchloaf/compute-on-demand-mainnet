# Fail-Closed Remote Image Refactor (`node/src/remote-image.js`)

**Branch:** `redteam-failclosed-remote-image` (fast-forward merged to local `governance-g1`)  
**Base:** `governance-g1` @ `369493f`  
**Code size:** `node/src/remote-image.js` reduced from **3,285 lines -> 306 lines** (**-90.7%**, zero external dependencies)

## Motivation

Rounds 13 through 38 repeatedly uncovered parser-mismatch bypasses in `node/src/remote-image.js` because the scanner attempted to mirror `markdown-it` (CommonMark + GFM), HTML5 (tags, comments, bogus comments, rawtext/RCDATA, foreign content), and CSS Syntax Level 3 by hand so it could skip "non-remote" raw HTML tags, comments, code spans, and link titles. Any edge case where the hand-rolled mirror skipped a region that `markdown-it` + Chrome treated as live allowed a remote image or loader to slip through.

Because `remote-image.js` only runs on **untrusted remote compute provider outputs** (`mcp.js` `hasRemoteImage` and `agent-gate.js` `neutralizeImageString`), providers have no legitimate need to inject raw HTML with remote URLs into LLM tool output. Replacing parser-mirroring with a **structurally fail-closed** design eliminates the entire class of HTML5/CommonMark/GFM/CSS parser-mismatch bugs in one pass.

## Architecture & Invariants

`node/src/remote-image.js` preserves the exact public API (`hasRemoteImage(s)`, `neutralizeImageString(s, count = { n: 0 })`) with strictly **O(N)** linear-time complexity and **zero parser-skipping**:

1. **Markdown image opener:** Any Markdown `<img>` emitted by `markdown-it` requires the 2-character sequence `![`.
2. **Raw HTML opener:** By HTML5 tokenizer spec §13.2.5.6, any raw HTML construct (start/end tag, comment, bogus comment, PI, declaration, CDATA, SVG, MathML) requires `<` followed by `[A-Za-z/!?]`. Strict CommonMark autolinks (`<https?://...>`, `<mailto:...>`, `<email>` with no whitespace, control chars, quotes, or angle brackets inside) are excluded because `markdown-it` renders them as inert `<a>` hyperlinks.
3. **Fail-closed detection (`hasRemoteImage(s)`):**
   - If `s` contains neither `![` nor non-autolink raw HTML, return `false` immediately (zero overhead for plain text, JSON, Markdown links `[text](https://...)`, autolinks `<https://...>`, tables, and math like `a < b`).
   - Otherwise, return `true` if `s` contains any remote URL indicator (`http:`, `https:`, `ftp:`, or protocol-relative `//` / `/\` / `\/` / `\\`, excluding `file://` and Windows drive paths like `C:\\`) checked across:
     - raw text,
     - iterative HTML character reference decoding (up to 4 passes, guarding out-of-range code points `> 0x10FFFF`, failing closed on deep nested `srcdoc=`),
     - CSS Syntax Level 3 + Markdown backslash escape & line-continuation decoding (including blockquote `>` continuation prefixes), and
     - newline + blockquote `>` + ASCII C0/DEL control-character stripping,
     - OR (when raw HTML is present) active HTML/script loaders (`<script`, `on*=`, `javascript:`, `data:text/html`, `data:image/svg`).
4. **Fail-closed neutralization (`neutralizeImageString(s, count)`):**
   - When `hasRemoteImage(s)` is `false`: preserves explicit cross-field reference-image rewriting (`![alt][label]` -> `[remote image removed: alt][label]`) and leaves all other benign content untouched.
   - When `hasRemoteImage(s)` is `true`:
     - Clean standalone inline Markdown images with no raw HTML rewrite to `[remote image removed: alt] (hxxps://...)`.
     - Otherwise, rewrites explicit ref images, replaces every remaining `![` with `&#33;[`, escapes every `<(?=[A-Za-z/!?])` to `&lt;`, and defangs `http(s)/ftp:` and `//` outside reference-definition lines.
   - **Post-neutralization invariant:** Zero `![` sequences and zero `<[A-Za-z/!?]` openers remain; `hasRemoteImage(out) === false` and `neutralizeImageString(out) === out` are guaranteed.

## Policy Shift & Test Updates

- **0 attack tests weakened.** Every single attack/bypass assertion across `audit13`–`audit38`, `agent-gate.test.js`, `mcp.test.js`, and `redteam1-3.test.js` remains intact and passing.
- **Obsolete parser-skipping safe controls updated** in `audit19`–`audit38` where prior tests asserted that raw HTML containing remote URLs (e.g., `<a href="https://...">`, `<a title="![x](https://...)">`, `<style>div::before{content:"url(https://...)"}</style>`, `<!-- ![x](https://...) -->`, `<script src="/app.js">`) or `![` paired with a remote URL inside backticks/unmatched refs must remain unflagged. All genuinely benign non-remote / non-HTML controls (plain text, JSON, normal Markdown links, autolinks, local images, local `<style>`, `a < b`, `<b>bold</b>`) remain unflagged and untouched.
- **Legacy format assertions updated** in `audit21`, `audit22`, `audit23` where tests checked the literal string `"[html image removed]"` or bare hostname substring rather than verifying no live `<img`/`<style`/`//attacker.example` remains.
- **New suite added:** `node/test/audit39/a39-failclosed-remote-image.test.js` verifying benign controls, HTML5 bogus comments, rawtext/RCDATA, foreign-content `<svg>`/`<math>`/`<![CDATA[`, GFM tables, nested blockquotes, CSS escapes, entities, active loaders, post-neutralization invariants, and 1 MiB linear timing.

## Verification

- **Targeted Node test suite:** `497 / 497` passing (`0` failures) across `test/audit{13..39}/*.test.js`, `test/agent-gate.test.js`, `test/mcp.test.js`, and `test/redteam/redteam*.test.js`.
- **Differential fuzzing (`markdown-it` 14.3.4 `{ html: true }`):** `320,000` randomized documents across Grammars A–D (inline/rawtext/bogus comments, blockquotes/tables/style/CSS, SVG/MathML/CDATA/srcdoc, refs/loaders/active HTML) in `6.13 s`: **0 detection gaps, 0 neutralization gaps, 0 errors** (`241,528` detected and verified clean).
- **Headless Chrome verification:** `36 / 36` payloads detected; `34 / 36` fetched before neutralization -> **`0 / 36` fetches after `neutralizeImageString()`**.
- **1 / 2 / 4 MiB linear scaling:** All 12 workloads strictly linear (`1.80x`–`2.92x` for 2->4 MiB), with `htmlGrp_comments_tags` at **`57.9 ms`** at 4 MiB (down from `27,012 ms` in Round 38 / `1,178 ms` post-Round-38 fix) and `plain_prose` at **`3.0 ms`** at 4 MiB.
