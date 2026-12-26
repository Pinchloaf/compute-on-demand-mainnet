# AUDIT-23: governance-g1 @ 2ba70e0 (Round 23 fresh-eyes audit)

Authorized internal defensive QA / security audit for Darren (Pinchloaf). Local only: no push, no live RPC broadcasts, no keys, no model downloads.
Branch `audit-23` (worktree `/workspace/cod-work/audit23/wt`), branched from `governance-g1` at `2ba70e0`. Review only: production source unchanged; only the report and a reproduction test were added.

**Verdict: NOT CLEAN (1 Medium finding, A23-01, in `node/src/remote-image.js`; clean-round counter stays at 0).**

## Round 22 fix verification (A22-01, unclosed quoted attribute swallows a live image)

- The A22-01 payloads and the variants added by the fix (double / single quotes, closing tags, newlines, code-span variant, markdown images after an unclosed quote, `!<...>[x]` reconstruction) are flagged and neutralized; AgentGate flags `remote_image`, taints the session and delivers inert text. Negative controls (valid tags whose quoted value contains a literal `<img>`) are unchanged.
- Comments (`<!--`, `<!-->`, `<!--->`, `--!>`), processing instructions (`<? ... ?>`, unclosed), declarations (`<!DOCTYPE ...>`, unclosed), CDATA (closed / unclosed, inside SVG) and `<! ...`: the scanner does not treat `<!` / `<?` as tag starts, so it scans through them. Where Chrome does not load the image (inside a comment / PI / declaration) this is at most a false positive; every case Chrome did fetch was flagged and the neutralized output fetched nothing.
- `<iframe srcdoc>` with the new CommonMark caches: srcdoc documents containing A22-style bogus tags, nested srcdoc, srcdoc preceded or followed by `<a b="`, `<span y='`, or reference definitions, and an outer remote `<img>` / `![q](...)` after a srcdoc were all flagged and neutralized. No outer-cache corruption was observed. Plain and entity-encoded remote `<img>` inside srcdoc are flagged; Chrome fetched the original and not the neutralized output.
- Performance (detection + neutralization, 1 / 2 / 4 MiB, ms): repeated `<style x="` 29 / 48 / 94, `x <noscript x="` 21 / 43 / 79, `<xmp a="` 27 / 41 / 80, `<script x='` 21 / 40 / 80, `<title x="<x>` 24 / 56 / 82, `<style x="</style>` 38 / 55 / 106, srcdoc with A22 payload 160 / 296 / 635, nested srcdoc 136 / 256 / 516, A22 baseline `<a b="` 55 / 129 / 202. Linear.

## Finding

| ID | Severity | Title | Impact | PoC |
|---|---|---|---|---|
| **A23-01** | **Medium** | A bogus raw-text or `<style>` start tag still hides the image after it | `scanHtmlAt()` skips the body of `script`, `textarea`, `title`, `noscript`, `xmp` (raw text) and of `<style>` up to the matching close tag (or end of string) based only on the tag **name** returned by `parseTag()`. When the start tag is not a valid CommonMark tag, markdown-it escapes its `<` as text, so what follows is ordinary inline content, not a raw-text body. The A20-01 and A22-01 fixes shorten such a bogus tag so it ends right after its `<`, but `scanHtmlAt()` still uses the name and skips to the close tag, so a `<img>`, markdown image or reference image in between is never scanned. | `node/test/audit23/a23-rawtext-bogus-tag-bypass.test.js` |

Triggers (all confirmed: `hasRemoteImage` false, neutralization a no-op, AgentGate `run_job` delivers the text with no `remote_image` flag and no remote-image taint, MCP `markUntrusted("run_job")` sets no `remote_image` flag; markdown-it 14.3.4 `html: true` output loaded in headless Chrome against a local hit-counting server fetched the URL before **and** after neutralization):

- unclosed quoted attribute (A22 shape) on a raw-text tag: `<noscript x="<img src="URL"></noscript>`, the same without `</noscript>`, `<xmp x="<img src="URL"></xmp>`, and inline (not at the start of an HTML block) `foo <style x="<img src="URL"></style>`, `foo <style x='<img src=URL></style>`, `foo <script x="...`, `foo <textarea x="...`, `foo <title x="...`, upper-case `<STYLE>`, no close tag, inside a list item continuation (`foo\n- bar <style x="...`).
- bare `<` in the start tag (A20-01 shape): `<noscript <img src="URL"></noscript>`, `<xmp <img ...></xmp>`, `foo <style <img ...></style>`, `foo <style x=<b <img ...></style>`.
- other CommonMark-invalid start tags: invalid attribute name `foo <style 1x="a"><img ...></style>`, form feed `foo <style\fx="a"><img ...></style>`, `<noscript/x <img ...></noscript>`, `<noscript =x <img ...>`, `<noscript x=a"b <img ...>`, `<noscript x=`a <img ...>`, `foo <style => <img ...>`.
- markdown images: `<noscript x="![a](URL)</noscript>`, `foo <style x="![a](URL)</style>`, reference images `<xmp x="![q]</xmp>` + `[q]: URL`, `foo <script x="![a][r]</script>` + `[r]: URL`; SVG `<image href>` inside inline `<style>`.

Not gaps: when the raw-text / style tag starts an HTML block (line start, block quote, list marker), markdown-it passes the block through as raw HTML and Chrome treats it as the real element, so nothing loads (e.g. line-start `<noscript ...>`, `<title ...>`, `<style ...>`, `> <style ...>`, `- <style ...>`, `foo\n<style ...>`). Valid `<noscript>` bodies are not loaded by Chrome. `<pre>` is not skipped by the scanner and is handled. srcdoc variants of the finding did not load in Chrome.

Pre-existing: the same payloads were also missed by the pre-A22 scanner (`f43a926`), so this is a gap the A22 fix did not reach rather than a regression.

Suggested fix: in `scanHtmlAt()`, skip a raw-text / `<style>` body only when the start tag was accepted as a complete tag (not shortened by the A20-01 `<` rule or the A22-01 CommonMark check) and itself matches the CommonMark open-tag grammar (`cmTagEnd(s, lt) === tag.end`); otherwise continue scanning right after the `<`. Keep the close-tag search cached so the scan stays linear. Alternatively, neutralize raw HTML in peer text wholesale.

## Boundary sweep

- `f43a926..2ba70e0` changes only `node/src/remote-image.js`, its tests and docs. Governance contracts, core market contracts, the governance node / sandbox / local approval UI / hunter / reviewer tooling, and the worker and P2P layers are unchanged since the rounds that reviewed them. Forge and the red-team Node tests pass.
- AgentGate / MCP use the shared scanner, and the finding reproduces through both.

## Verification suites on 2ba70e0

- `forge test` (contracts/): 753 passed, 0 failed, 0 skipped.
- Node audit suite (`node --test test/audit*/*.test.js test/audit8-fixes.test.js`): baseline 112 tests, 111 passed, 0 failed, 1 skipped; with the 18 new Round 23 tests: 130 tests, 129 passed, 0 failed, 1 skipped.
- `node` `npm test`: 348 tests, 342 passed, 0 failed, 5 skipped.
- root `npm test`: 129 tests, 128 passed, 0 failed, 1 skipped.
- `node --test test/redteam/*.test.js`: 6 passed, 0 failed.
