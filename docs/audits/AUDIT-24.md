# AUDIT-24: governance-g1 @ 3fe975a (Round 24 fresh-eyes audit)

Authorized internal defensive QA / security audit for Darren (Pinchloaf). Local only: no push, no live RPC broadcasts, no keys, no model downloads.
Branch `audit-24` (worktree `/workspace/cod-work/audit24/wt`), branched from `governance-g1` at `3fe975a`. Review only: production source unchanged; only this report and reproduction tests were added.

**Verdict: NOT CLEAN (2 Medium findings in `node/src/remote-image.js`: A24-01 remote-image bypass via `<link imagesrcset>`, A24-02 quadratic blowup on repeated `<style>` with a later `</style>`; clean-round counter stays at 0).**

## Round 23 fix verification (A23-01, bogus raw-text / `<style>` start tag hid the image after it)

- All Round 23 probe cases (`/workspace/cod-work/audit23/probe/t1.json`..`t8.json`, 70+ cases) re-run with markdown-it (`html: true`) + headless Chrome against a local hit-counting server: every payload is now `scan=true`, and no neutralized output fetched the remote URL. This covers unclosed-quote and bare-`<` bogus starts on `script`, `textarea`, `title`, `noscript`, `xmp`, `style`, `pre`, `plaintext`, `iframe`, upper case, single quotes, form feed, bad attribute names, unquoted values with quotes/backticks, list/blockquote contexts, markdown and reference images, and the srcdoc variants.
- Fail-closed raw-text scanning: images inside valid `<noscript>`, `<template>`, `<textarea>`, `<xmp>` bodies are flagged (accepted false positive per the owner decision) and removed.
- `<style>` handling: non-remote `<style>` bodies containing `<img>` or markdown images are scanned and neutralized; remote `<style>` blocks are removed through `</style>`; `</style x>`, `</style/>`, `</stylex>` before the real close, CSS comments/strings containing `</style>`, nested `<style>`, and a remote `<style>` followed by an `<img>` all behaved correctly.
- `<iframe srcdoc>` cache isolation: srcdoc documents with repeated/nested `<style>`, srcdoc with remote CSS inside followed by an outer non-remote `<style>` containing an `<img>`, nested srcdoc, and `<style>` text inside attribute values did not corrupt the outer scan; every case Chrome fetched was flagged and the neutralized output fetched nothing.
- Other loaders re-checked and still blocked: `background=` on table/tbody/th/td/body, `<input type=image>`, `<video poster/src>`, `<audio>`, `<object>`, `<embed>`, `<source srcset>`, `<img srcset>`, SVG `<image>`/`<feImage>`/`<use>`/`<cursor><image>`, SVG presentation `url()`, CSS `cursor`, `list-style-image`, `border-image`, `content:url()`, `mask-image`, `shape-outside`, `@import`, `@import ... supports()`, quoted and `url()` `image-set()`, escaped `url(`, `<meta refresh>`, `<base href>`, `<link rel=stylesheet>`, `<script src>`, and Markdown inline/angle/reference/collapsed/shortcut/protocol-relative/entity images.
- Not fetched by Chrome (so not gaps): CSS `image("https://...")`, `src()` font function, `@import layer(x) "..."`, `<link imagesrc>`, `<img lowsrc>`, `<img dynsrc>`, `<portal>`, `<fencedframe>`, unquoted-string `image-set(http... 1x)`.

## Findings

| ID | Severity | Title | Impact | PoC |
|---|---|---|---|---|
| **A24-01** | **Medium** | `<link rel=preload as=image imagesrcset="...">` loads a remote image that the scanner misses | `tagRemote()` handles `<link>` by checking only `href`. The responsive-preload attribute `imagesrcset` (used with `rel=preload as=image`) is a separate image loader and is never inspected. `hasRemoteImage()` returns `false`, neutralization is a no-op, AgentGate `run_job` delivers the text verbatim with no `remote_image` flag and no taint, and MCP `markUntrusted("run_job")` sets no `remote_image` flag. markdown-it passes the tag through unchanged and headless Chrome fetched the URL before **and** after neutralization. Same class as the EchoLeak-style client leak of A20-03. | `node/test/audit24/a24-link-imagesrcset-bypass.test.js` |
| **A24-02** | **Medium** | Quadratic blowup: repeated non-remote `<style>` tags followed by one `</style>` | Since A23-01, every non-remote `<style>` start tag calls `findCloseTag(s, tag.end, "style")` to get its CSS range. `findCloseTag()` caches only misses (`noneFrom`); when a close tag exists, each call rescans forward to it. With N `<style>` tags and one `</style>` near the end this is O(n^2). A malicious provider can stall the buyer's agent/MCP process (single-threaded) with a small text response. | `node/test/audit24/a24-style-close-quadratic.test.js` |

### A24-01 variants confirmed in Chrome (scan=false, neutralized output still fetched)

- `<link rel=preload as=image imagesrcset="URL 1x">`, upper-case tag/attributes, single quotes, unquoted value, inline in a paragraph, blockquote, `type=`/`media=` present, `rel="preload prefetch"`, local `href` plus remote `imagesrcset`, entity-encoded scheme (`&#104;ttps://`), protocol-relative `//host/...`, inside `<iframe srcdoc>`, after a non-remote `<style>`, and behind the A22 bogus prefix `<a b="`.
- Control: `<link rel=preload as=image href="URL">` is flagged and neutralized.
- Not fetched: `imagesrcset` without `as=image`, `rel=prefetch as=image imagesrcset`, `<link/rel=preload/as=image/imagesrcset=...>` (slash-separated attributes), `<link imagesrc>`.
- Suggested fix: in `tagRemote()`, for `name === "link"`, also treat `imagesrcset` as a srcset (`srcsetRemote(decodeHtmlAll(attrs.get("imagesrcset")))`). Checking it regardless of `rel`/`as` is fail-closed and cheap.

### A24-02 measurements (detection + neutralization, this box)

| Input | 16 KiB | 32 KiB | 64 KiB |
|---|---|---|---|
| repeated `<style>` (no close tag, control) | 14 ms | 9 ms | 15 ms |
| repeated `<style>` + `</style>` at end | 382 ms | 1428 ms | 5192 ms |
| repeated `<style>` + `</STYLE>` at end | 423 ms | 1545 ms | 6163 ms |
| repeated `<style></style` | 217 ms | 781 ms | 3031 ms |
| srcdoc: repeated `&lt;style&gt;` + `&lt;/style&gt;` at end | 122 ms | 420 ms | 1553 ms |

About 3.5-4x per doubling, i.e. quadratic; 1 MiB would take on the order of 20 minutes. Two earlier runs of the 1 / 2 / 4 MiB version of "repeated `<style>` + `</style>` at end" spun at 100% CPU for 22 and 12 minutes before being killed.
Linear (16/32/64 KiB, all under ~20 ms at 64 KiB): repeated `<style>` alone, repeated `<style>a{}</style>`, repeated `</style>`, repeated `</stylex>`, `<style>` + many `</stylex`, repeated remote `<style>` blocks, repeated local `<style>` with remote CSS at the end (first block is remote and removed), alternating remote/local style, repeated `<style x="`, repeated `<style>` inside srcdoc without a close, outer `<style>` around srcdocs, repeated srcdoc remote style, repeated `<script>`, `<noscript>`, `<textarea>` + close, repeated `<link imagesrcset>`, `<style><img>`, `<style a="<`, repeated srcdoc iframes, `<style>` + `</style`.
- Suggested fix: cache close-tag hits in `findCloseTag()` as well (e.g. remember found close positions per name in increasing order, or record that the close found from an earlier position is also the answer for any later position up to that close), so each character is scanned a constant number of times.

## Surrounding boundaries

No regressions observed: contracts, governance node, sandbox, AgentGate and MCP suites all pass (counts below). AgentGate/MCP correctly flag and (AgentGate) neutralize the plain `<img>` control and the A23 payload; they miss only the A24-01 `imagesrcset` payloads.

## Baseline suites

| Suite | Result |
|---|---|
| `forge test` (`contracts/`) | 753 passed, 0 failed, 0 skipped (52 suites) |
| Node audit suite (`node --test test/audit*/*.test.js test/audit8-fixes.test.js`) | 134 tests: 133 pass, 0 fail, 1 skipped (includes the 18 new audit24 tests, all passing as bug reproductions) |
| `node` `npm test` | 348 tests: 342 pass, 0 fail, 5 skipped, 1 todo |
| root `npm test` | 129 tests: 128 pass, 0 fail, 1 skipped |
| `node/test/redteam` | 6 tests: 6 pass, 0 fail |

Note: the first audit-suite run failed 1 test (`A2 Ed25519 differential`) only because `contracts/` had not been built yet (missing artifact); after `forge build` it passed.
