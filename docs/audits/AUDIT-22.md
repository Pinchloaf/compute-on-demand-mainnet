# AUDIT-22: governance-g1 @ f43a926 (Round 22 Independent Audit)

Authorized internal security audit for Darren (Pinchloaf). Local only: no push, no live RPC broadcasts, no keys, no model downloads.
Branch `audit-22` (worktree `/workspace/cod-work/audit22/wt`), branched from `governance-g1` at `f43a926`. Review only: production source unchanged.

**Verdict: NOT CLEAN (1 Medium finding in `node/src/remote-image.js`; clean-round counter stays at 0).**

## Round 21 fix verification (A21-01, unquoted `url()` inside `image-set()`)

- Draft probes in `/workspace/cod-work/audit22/probe/` (`cases1.json`..`cases5.json`, plus new case sets `c6`..`c18`, `g0`..`g3`, `h0`..`h1`) were run against `hasRemoteImage`, `neutralizeImageString`, markdown-it (`html: true`) and headless Chrome with a local hit-counting server.
- `image-set(` / `-webkit-image-set(` with unquoted `url(...)`, quoted `url('...')` / `url("...")`, bare string candidates, multi-candidate lists, nested `image-set(image-set(...))`, empty `image-set()` followed by another, `type("image/png")`, CSS escapes (`\69 mage-set`, `\75 rl(`, `\68 ttps`), comments, HTML entities (`&colon;`, `&#104;ttp`), upper case, whitespace inside `url( ... )`, and parentheses / escaped quotes inside string candidates: all flagged, and neutralization leaves nothing that rescans as remote. Chrome fetched the original for the rendered variants and never fetched the neutralized output.
- Other CSS/HTML loaders rechecked: `-webkit-cross-fade`, `content:url()`, `list-style-image`, `border-image`, `cursor:url()`, `@import` (string, `url()`, media / supports suffixes), `@font-face src`, `<style>` with HTML comment wrappers and SVG `<style>` CDATA, SVG `<image>` / `<use>` / `<feImage>` (href and xlink:href), `<pattern>` / `<mask>` with inner `<image>`, presentation `fill="url()"`, `background=` attributes, `<picture><source srcset>`, `<input type=image>`, `<video poster/src>`, `<audio>`, `<track>`, `<object>`, `<embed>`, `<iframe src>` / `srcdoc` (depths 1-7, fail closed), `<base href>` + relative `<img>`, `<link>` stylesheet/preload/prefetch, `<meta refresh>`.
- Not loaded by Chrome and so not gaps: CSS `image()`, `src()`, `paint()`, `url/**/(...)` (comment between `url` and `(`), backslash forms `http:\host` in CSS, `<img dynsrc/lowsrc>`, `<mglyph>`, `<?xml-stylesheet?>`, `<object codebase>`, `<applet>`, a duplicate later `src` attribute, entity-quoted unquoted attribute values (`src=&quot;http...`), and content of `<textarea>`, `<title>`, `<xmp>`, `<noscript>`, `<script>`.
- Markdown reference images: 168 generated cases covering multi-line labels, lazy continuation lines, destinations on the next line, full / collapsed / shortcut references, block quotes (depth 1-2 and 20), lists, list+quote combos, LF / CRLF / CR-only endings, escaped brackets, entities in labels, duplicate definitions and a setext underline. Every case that markdown-it renders as a remote `<img>` is flagged and neutralized (0 misses). The A18/A19/A20 fixes still hold.
- Performance: detection + neutralization on 1 / 2 / 4 MiB inputs is linear for repeated `image-set(`, `image-set(url(`, `-webkit-image-set(url(`, nested and unclosed image-set, unclosed quotes, backslashes, `<style>` / `</style` / `<script>` repeats, `<iframe srcdoc="`, `!<b `, `<img <img ` (e.g. `image-set(url(` 65 / 140 / 239 ms; `!<b ` 160 / 317 / 641 ms).

## Finding

| ID | Severity | Title | Impact | PoC |
|---|---|---|---|---|
| **A22-01** | **Medium** | An unclosed quoted attribute value swallows a following live image | In `parseTag()`, when an attribute value opens with `"` or `'` and the quote is never closed, the value runs to the end of the string, including any later `<` that starts a real tag. markdown-it does not accept e.g. `<a b="` as an HTML tag (the quoted value is unterminated before the next `<`), escapes the prefix as text and leaves the inner `<img src="https://attacker/...">` live. So `<a b="<img src="https://attacker/...">`, the single-quoted form `<a b='<img src=...>`, `</a b="<img ...>`, a newline before the `<img>`, a code-span variant, and `text <span x="![a](https://attacker/...) y` are not flagged, neutralization is a no-op, and `AgentGate.call(run_job)` delivers them verbatim with no `remote_image` flag and no session taint. Headless Chrome (markdown-it `html: true` output, local hit server) fetched the URL before and after neutralization. Same class as A20-01 (a bogus tag prefix swallowing an inner tag), reached through an unterminated quoted value instead of a bare `<`. | `node/test/audit22/a22-unclosed-quote-bypass.test.js` |

Suggested fix: when a quoted attribute value is unterminated, do not let it swallow a later `<` that begins a tag (for example end the unterminated value at the next `<`, as A20-01 already does for `<` outside quotes, or end the bogus tag there), while keeping the scan linear. Alternatively, neutralize raw HTML in peer text wholesale.

Negative controls: `<a b="x"><img src="https://...">` (quote closed before the image) is still caught and neutralized. If a quote closes after the inner `<img` (`<a b="<img ...>" c=1>`), the browser treats the inner text as the attribute value and nothing loads, so not flagging it is correct.

## Boundary sweep

- `0aae9cd..f43a926` changes only `node/src/remote-image.js`, its tests and docs. Governance contracts (`contracts/src/gov/`: Governor, ReviewerBook, ParamRegistry, ReleaseRegistry, StakeSnapshot, Timelock), core market contracts (JobEscrow, JobEscrowV2, EscrowDisputes, VerdictAppeals, ProviderRegistry, PeerKeyVerifier), the governance node / sandbox / local approval UI / hunter / reviewer tooling, and the worker and P2P layers are unchanged since the earlier rounds that reviewed them. Forge and the red-team Node tests pass. No new findings there.
- AgentGate / MCP: the finding is in the shared remote-image scanner and reproduces end to end through `AgentGate.call(run_job)`.

## Verification suites on f43a926

- `forge build`: up to date. `forge test`: 753 passed, 0 failed, 0 skipped.
- Node audit suite (`node --test test/audit*/*.test.js test/audit8-fixes.test.js`): baseline 101 tests, 100 passed, 0 failed, 1 skipped (opt-in `A5_SLOW=1`); with the 8 new Round 22 tests: 109 tests, 108 passed, 0 failed, 1 skipped.
- `node` `npm test`: 348 tests, 342 passed, 0 failed, 5 skipped.
- root `npm test`: 129 tests, 128 passed, 0 failed, 1 skipped.
- `node --test test/redteam/*.test.js`: 6 passed, 0 failed.
