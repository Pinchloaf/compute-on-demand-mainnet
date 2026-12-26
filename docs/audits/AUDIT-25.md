# AUDIT-25: governance-g1 line @ ab55e36 (Round 25 fresh-eyes audit)

Authorized internal defensive QA / security audit for Darren (Pinchloaf). Local only: no push, no live RPC broadcasts, no keys, no model downloads.
Branch `audit-25` (worktree `/workspace/cod-work/audit25/wt`), branched from `ab55e36` (Round 24 fixes on top of `governance-g1`). Review only: production source unchanged; only this report was added.

**Verdict: CLEAN (no genuine Medium+ defect found; no production code changed).**

## Round 24 fix verification

### A24-01 (`<link imagesrcset>`)
`tagRemote()` now checks `imagesrcset` on `<link>` as a srcset in addition to `href`. Rendered with markdown-it 14 (`html: true`) and loaded in headless Chrome against a local hit-counting server, before and after neutralization. All of these were flagged (`hasRemoteImage` = true) and fetched nothing after neutralization:
- double-quoted, single-quoted, unquoted, self-closing, upper-case tag/attributes, spaces around `=`, CRLF / LF / form-feed between attributes, `imagesizes` present, entity-encoded `as=image`
- leading comma, comma inside parentheses in the URL, leading form feed / nbsp, backslash host form, upper-case scheme, tab entity in the scheme
- inside `<iframe srcdoc>` (also nested srcdoc and upper-case), inside `<svg>` and `<foreignObject>`, blockquote, list, HTML block, after `</textarea>`, after `</style x>`
- duplicate `imagesrcset` (first remote: flagged; first local: not flagged, and Chrome uses the first value too, so not a gap)
- AgentGate `run_job`: `<link ... imagesrcset>` and its srcdoc form are neutralized, flagged `remote_image`, session tainted. MCP `markUntrusted("run_job")` sets `remote_image` for both; a local-only `imagesrcset` is not flagged.
- Not fetched by Chrome and not flagged (not gaps): `imagesrcset` on `rel=modulepreload`, `imagesrcset&#61;` (entity in attribute name is not parsed as an attribute), the tag inside another attribute value, and the bogus-prefix forms `<style x="<link ... imagesrcset='URL'>"`, `<a b="<link ... imagesrcset='URL'>"` (the unclosed/quoted prefix makes the browser treat the `<link` as text/attribute, 0 hits).

### A24-02 (close-tag hit cache and `cssHasRemote` cursors)
Code review of `findCloseTag()`: the cached hit `{from, start, end}` is the first close tag at or after `from`, so it is also the first close tag for any query in `[from, start]`; a query after `start` misses the cache and searches forward, replacing the hit. `noneFrom` still short-circuits only positions at or after a search that reached the end. The cache lives in the per-string `CLOSE` map, which is reset when the string changes, saved/restored around `<iframe srcdoc>` recursion and cleared after each call. `cssHasRemote()` cursors are local to one call and `i` only moves forward, so a cached "-1 = none" or a found position stays valid.
`STYLE_OK` (non-remote `<style>` body reuse) only applies when the later `<style>` shares the same close position, i.e. it is text inside the same raw-text `<style>` element, so the browser parses one CSS body; a suffix reinterpretation cannot make the browser load something the whole body did not.

Correctness probes (all Chrome fetches were flagged and neutralized output fetched nothing): nested `<style>` inside a style body (`<style>x<style>url(...)`, `<style>a{}</style><style><style>...`), `/*<style>*/` and string `"<style>"` inside CSS, two separate `</style>` closes, `</style>` inside a CSS string, srcdoc between outer styles, srcdoc containing nested styles, outer style before srcdoc and after, bogus `<style a="` / `<style <a>` followed by a real remote `<style>`, `</style >`, `</style/>`, `</style foo=bar>`, `</style\n>`, remote `<style>` followed by local `<style>`.

Performance (detection + neutralization, ms), linear in every case:

| Input | 16 / 32 / 64 KiB | 1 / 2 / 4 MiB |
|---|---|---|
| repeated `<style>` + `</style>` at end | 13 / 6 / 10 | 149 / 228 / 405 |
| repeated `<style>a{x:url(/l)}` + `</style>` | 4 / 5 / 10 | 161 / 304 / 602 |
| repeated `<style>image-set(` + `</style>` | 2 / 5 / 7 | 75 / 158 / 266 |
| repeated `<style>@import "` + `</style>` | 4 / 6 / 13 | 208 / 405 / 816 |
| repeated `<style>` + many `</stylex>` + `</style>` | 2 / 3 / 5 | 78 / 146 / 279 |
| repeated `<style></style>` | 3 / 5 / 7 | 70 / 160 / 260 |
| srcdoc: repeated `&lt;style&gt;` + `&lt;/style&gt;` | 2 / 2 / 4 | 60 / 112 / 283 |
| repeated srcdoc iframes with styles, interleaved outer styles | 3 / 4 / 6 | 103 / 198 / 387 |
| nested srcdoc with styles | 2 / 4 / 7 | 100 / 201 / 419 |
| repeated `<style>/*` (unclosed comment) + `</style>` | 1 / 3 / 5 | 87 / 185 / 395 |
| repeated `<style>url("` + `</style>` | 3 / 6 / 9 | 170 / 312 / 628 |
| repeated `<style>image-set("` + `</style>` | 3 / 4 / 7 | 123 / 232 / 473 |
| repeated `<style>url(/l)` no close | 3 / 6 / 12 | 219 / 405 / 808 |
| repeated `<a b="` + repeated `<style>` + `</style>` | 1 / 2 / 5 | 75 / 162 / 367 |
| repeated `<style>` then remote style at end | 3 / 6 / 10 | 170 / 369 / 798 |
| repeated `<link imagesrcset>` | 4 / 3 / 6 | 91 / 154 / 333 |
| repeated unclosed `<iframe srcdoc="` | 3 / 3 / 5 | 78 / 129 / 255 |
| `<style>` then many `</style>` / many `</style>` then `<style>` | <= 2 | 46 / 70 / 206 ; 42 / 71 / 201 |

## Other loader constructs checked (markdown-it + headless Chrome)
No gap (every URL Chrome fetched was flagged, and no neutralized output fetched anything): SVG `<pattern><image>`, `<filter><feImage>` (href and xlink:href), `<svg><style>` (incl. CDATA and `@import`), `<image xlink:href>`, `<use href>` external, `<cursor><image>`, `<svg><script href>`, SVG `fill="url(...)"`, `<video poster>`, `<audio src>`, `<track src>`, `<source src/srcset>` in picture/video/audio, `<object data>`, `<embed src>`, `background=` on body/table/div/marquee, `<input type=image>`, `<meta refresh>`, `<base href>` + relative img, `<link rel=icon/prefetch>`, `<script src>`, `<iframe src>`, `<select>`/`<title>`/`<textarea>`/`<xmp>` contents; CSS `@font-face src:url()`, `mask`, `cursor`, `-webkit-image-set(url())`, `image-set()` with unquoted and `type()` candidates, `@import` with `supports()`, comments, upper case and escapes, escaped `url(`, `list-style-image`, `border-image-source`, `content:url()`, `shape-outside`, `filter:url()`, inline `style`; Markdown inline, protocol-relative, upper-case scheme, entity scheme, CR line endings in reference definitions, blockquote/list reference definitions, image inside link, nested image alt.
Not fetched by Chrome (so not gaps): `<svg><mpath href>`, `formaction`, `<form action>`, `<?xml-stylesheet?>`, `@import layer(x)`, `-webkit-image-set(unquoted)`, unquoted `image-set()` in a style attribute, `data-src`, `<html manifest>`, `<object codebase>`, `<applet>`, `<img lowsrc>`, `<bgsound>`/`<frame>` (flagged anyway).

Probe files are kept outside the repo in `/workspace/cod-work/audit25/probe/` (`c1.json`..`c4.json`, `c*.out`, `perf.mjs`).

## Surrounding boundaries
`git diff 3fe975a ab55e36` touches only `node/src/remote-image.js`, the two audit24 test files and docs, so AgentGate, `mcp.js`, governance node, sandbox and contracts are unchanged apart from the scanner they call. Their suites pass (below), and AgentGate/MCP flag and handle the A24 payloads correctly.

## Baseline suites

| Suite | Result |
|---|---|
| `forge test` (`contracts/`, after `forge build`) | 753 passed, 0 failed, 0 skipped (52 suites) |
| Node audit suite (`node --test test/audit*/*.test.js test/audit8-fixes.test.js`) | 172 tests: 171 pass, 0 fail, 1 skipped |
| `node` `npm test` (`node --test test/*.test.js`) | 348 tests: 342 pass, 0 fail, 5 skipped, 1 todo |
| root `npm test` | 129 tests: 128 pass, 0 fail, 1 skipped |
| `node/test/redteam` | 6 tests: 6 pass, 0 fail |
