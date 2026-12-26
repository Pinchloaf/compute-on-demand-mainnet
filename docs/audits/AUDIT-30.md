# AUDIT-30: governance-g1 line @ bc9fb19 (Round 30 fresh-eyes audit)

Authorized internal defensive QA / security audit for Darren (Pinchloaf). Local only: no push, no merge into governance-g1, no live RPC broadcasts, no keys, no model downloads.
Branch audit-30 (worktree /workspace/cod-work/audit30/wt), from governance-g1 @ bc9fb19 (Round 29 fix for A29-01). Review only: production source unchanged; only this report and the reproduction test under node/test/audit30/ were added.

**Verdict: NOT CLEAN (1 Medium finding, A30-01, plus 1 Low related flag miss, A30-02, both in node/src/remote-image.js; the consecutive-clean counter stays at 0).**

## Findings

### A30-01 (Medium): shortcut reference images whose label matches a remote definition only under Unicode case folding are not flagged and not neutralized

Payloads (markdown-it with html: true renders each as a remote `<img>`):

    ![µ] text

    [Μ]: https://attacker.example/x.png

    ![ß] text

    [SS]: https://attacker.example/x.png

    > ![µ]
    >
    > [Μ]: https://attacker.example/x.png

    - ![µ] item

    [Μ]: https://attacker.example/x.png

    [Μ]: https://attacker.example/x.png

    ![µ] text

Also confirmed in Chrome: `![Μ] text` / `[µ]:`, `![µ]` at the end of a paragraph, `see ![µ] and [Μ] here`, `![ẞ] text` / `[ss]:`, `![ſ] text` / `[s]:`, `![ı] text` / `[i]:`, `![ﬁ] text` / `[fi]:`, Greek mu `![μ] text` / `[µ]:` with CRLF, protocol-relative definition `//host/...`.

Root cause: CommonMark matches reference labels by Unicode case folding; markdown-it implements it as `str.toLowerCase().toUpperCase()` (`normalizeReference`, lib/common/utils.mjs). The scanner normalises labels with plain `toLowerCase()` (`normLabel()`, and the per-character `String.fromCharCode(c).toLowerCase()` in the streaming label hash built by `buildBracketTables()` and looked up by `labelIsRemote()`). Plain lower-casing does not fold e.g. `µ` (U+00B5) to `μ`, `ß` to `ss`, `ſ` to `s`, `ı` to `i`, or ligatures to their letters, so the lookup fails and the shortcut reference is treated as undefined. Neutralization only rewrites shortcut references that were found remote, so the payload is delivered unchanged.

An exhaustive comparison of all scalar values grouped by markdown-it's folding found 3244 ordered label pairs that markdown-it treats as equal. For the shortcut form, the misses are exactly the pairs that differ under `toLowerCase()` but agree under `toLowerCase().toUpperCase()` (920 of the 3244 pairs).

Special case, not a bypass: when `![µ]` is followed only by blank lines and then `[Μ]: ...`, the scanner treats `]`, whitespace, `[` as a full reference `![µ][Μ]` and rewrites it (explicit references are always rewritten). That is why that plain form is neutralized; any text between the shortcut and the definition (or block-quote / list context, or the definition placed before the shortcut) exposes the miss.

Observed on bc9fb19:
- `hasRemoteImage(payload)` = false; `neutralizeImageString(payload)` returns the payload unchanged.
- markdown-it (html: true) + headless Chrome against a local hit-counting HTTP server: Chrome fetched the remote URL both before and after neutralization (14 shortcut variants, all fetched after neutralization).
- AgentGate run_job: payload delivered verbatim, no remote_image flag, session not tainted. MCP `markUntrusted("run_job")`: no remote_image flag.
- Controls (`![abc] text` / `[ABC]:`, `![K] text` / `[k]:`; the Kelvin sign lower-cases to k) are flagged and neutralized.

Pre-existing, not a Round 29 regression: the same shortcut payload is unflagged and unchanged on b141b6e (Round 13 scanner), 6aca3c2, afa5d9e and c2c51b7.

Suggested fix direction (not applied): normalise reference labels with the same folding markdown-it uses (`toLowerCase().toUpperCase()`), both in `normLabel()` and in the streaming per-character hash (handle expansions such as `ß` -> `SS` and surrogate pairs consistently), and keep it linear.

### A30-02 (Low): full and collapsed reference images with the same case-fold-only mismatch are not flagged (but are neutralized)

`![µ][]` / `[Μ]: https://...`, `![x][µ]` / `[Μ]: https://...`, `![ß][]` / `[SS]: https://...`, and the block-quoted collapsed form are rendered by markdown-it as remote `<img>` and fetched by Chrome before neutralization, but `hasRemoteImage()` is false, so AgentGate and MCP set no remote_image flag and the session is not tainted. Neutralization rewrites every explicit (`![a][b]` / `![a][]`) reference image regardless of the remote flag, so the delivered AgentGate text is inert (Chrome: 0 fetches after neutralization). Impact is limited to the missing flag / taint. Same root cause as A30-01.

## Round 29 fix and other checks

- A29-01 (U+0130 index shift): holds. 7 variants (style url, @import after @charset, image-set, inline style, SVG style, srcdoc, upper-case URL) flagged and neutralized; Chrome fetched the originals and 0 after neutralization.
- Case-folding / special characters İ, ẞ, ı, ſ, K, U+200B, combining acute, lone surrogate, emoji placed before `<img>`, inside `<style>`, as a tag-name prefix, in Markdown, and inside a `</style` close tag: no missed loader. `<Ximg ...>` with such a prefix is not an img in Chrome either. `httpſ://` is not fetched by Chrome. Enumerated all scalar values: only ASCII letters lower-case to s/t/y/l/e, so the per-character `indexOfCI()` used to find `</style>` has no Unicode alias.
- HTML loaders: picture/source srcset, video poster, link stylesheet, meta refresh, base + relative img, object, embed, SVG image / feImage / use, input type=image, body / table / td background, @font-face, bogus comment, CDATA, entity-encoded src, noscript / textarea / xmp / template: every case Chrome fetched was flagged and fetched 0 after neutralization (raw-text cases are flagged conservatively although Chrome does not load them).
- Markdown: angle-bracket destination, backslash-escaped scheme, full reference with angle destination, leading backslash: flagged (the escaped / backslash forms were not fetched by Chrome).
- Differential CSS fuzz: 400 random CSS payloads (quotes, escapes, hex escapes with newlines, comments, url(/@import/image-set, U+0130, controls, supplementary characters) across <style>, inline style, SVG style, SVG attributes and srcdoc, each loaded in headless Chrome until exit: 132 fetched originally; 0 gaps (every payload Chrome fetched was flagged and fetched 0 after neutralization). The Round 26-29 CSS fixes hold.

## Chrome probe summary

118 targeted cases rendered with markdown-it (html: true) and loaded in headless Chrome (waiting for Chrome exit), before and after neutralization: 99 fetched before neutralization. After neutralization, 23 still fetched: all of them are the A30-01 shortcut reference cases (the duplicates across batches included); every other fetched case, including all A29-01, case-folding, HTML/SVG/CSS loader and Markdown cases, fetched 0. The A30-02 full/collapsed cases fetched before neutralization and 0 after.

## Performance

Detection + neutralization, ms, best of runs, 1 / 2 / 4 MiB over the Round 25-29 pattern set (62 patterns) plus 7 new label patterns (collapsed µ/Μ references, shortcut ß / SS, many Unicode definitions, combining marks, İ labels, nested brackets, ZWJ emoji labels): linear overall. Label patterns at 1 / 2 / 4 MiB: collapsed µ/Μ 265 / 529 / 1124, shortcut ß 209 / 430 / 856, combining marks 101 / 203 / 425, İ labels 348 / 734 / 1503, nested brackets 221 / 504 / 1146, ZWJ emoji 163 / 323 / 708.
Re-check with median of 7 runs, 1 / 2 / 4 / 8 MiB, for patterns with larger 2->4 MiB steps: css lone quotes 139 / 294 / 792 / 1552; lone single quotes 124 / 284 / 793 / 1610; repeated escaped quotes 287 / 691 / 1710 / 4303 (about 2.4x per doubling, same as the 2 / 4 / 8 MiB numbers accepted in Round 29: 699 / 1587 / 3460). No quadratic behaviour.

## Tests

Reproduction: `node/test/audit30/a30-shortcut-reference-casefold-bypass.test.js` (16 tests: 1 control, 14 A30-01 bypass cases, 1 A30-02 flag-miss case), all passing on bc9fb19 as bug documentation.

Targeted suites only (per Darren's instruction): audit13-audit29, agent-gate.test.js, mcp.test.js, redteam/*.test.js: 280 tests, 280 passed, 0 failed. Not run: forge build / forge test, root npm test, unrelated node tests.

Chrome profiles were kept in /tmp/a30-chrome-run and removed afterwards.
