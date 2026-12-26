# AUDIT-31: governance-g1 line @ 5910881 (Round 31 fresh-eyes audit)

Authorized internal defensive QA / security audit for Darren (Pinchloaf). Local only: no push, no merge into governance-g1, no live RPC broadcasts, no keys, no model downloads.
Branch audit-31 (worktree /workspace/cod-work/audit31/wt), from governance-g1 @ 5910881 (Round 30 fix for A30-01 / A30-02). Review only: production source unchanged; only this report and the reproduction test under node/test/audit31/ were added.

**Verdict: NOT CLEAN (1 Medium finding, A31-01, in node/src/remote-image.js; the consecutive-clean counter stays at 0).**

## Findings

### A31-01 (Medium): a "]" that markdown-it skips inside image alt text ends the image early for the scanner, so inline and full-reference remote images are neither flagged nor neutralized

markdown-it finds the end of an image description with `parseLinkLabel()`, which advances with `skipToken()`. A `]` that is part of a code span, an autolink, a raw inline HTML construct (open tag with a quoted or unquoted attribute value, comment, processing instruction, declaration, CDATA section) or a nested link does not close the description. The scanner's `bracketMatcher()` (used through `closeBracket()` in `findImages()`) treats every unescaped `]` as a closer. When the alt text contains such a `]`, the scanner ends the image at that `]`; the text after it is not `](` / `][` of that image, so the inline or full-reference image is never recognised.

Payloads (markdown-it 14.3.4, html: true, renders each as a remote `<img>`):

    ![x `] y` z](https://attacker.example/x.png)

    ![<http://a/]>](https://attacker.example/x.png)

    ![<a title="]">](https://attacker.example/x.png)

    ![<!-- ] -->](https://attacker.example/x.png)

    ![[a](https://x.example/])](https://attacker.example/x.png)

    ![x `] y` z][ref]

    [ref]: https://attacker.example/x.png

Also confirmed: double-backtick code spans, angle-bracket destinations, destinations with a title, protocol-relative destinations, entity-encoded scheme (`&#x68;ttps://`), code span across a line break, `mailto:` autolink, single-quoted and unquoted HTML attributes, processing instruction `<? ] ?>`, declaration `<!A ]>`, CDATA, block quote / list / table / heading / setext contexts, and `![`]`][r]` with `[r]: ...`.

Observed on 5910881:
- `hasRemoteImage(payload)` = false; `neutralizeImageString(payload)` returns the payload unchanged.
- Headless Chrome (markdown-it html: true, local hit-counting server): 18 of 19 A31-01 variants fetched the remote URL before neutralization and all 18 fetched it again after neutralization (the entity-encoded-scheme variant rendered as a remote `<img>` in markdown-it but Chrome made no request for it).
- AgentGate run_job: payload delivered verbatim, no remote_image flag, session not tainted. MCP `markUntrusted("run_job")`: no remote_image flag.
- Controls (`![x](url)`, `![x][ref]`, a code span without `]` in the alt, an escaped `\]` in the alt) are flagged and neutralized.

Shortcut and collapsed references are not affected in practice: their label is the alt text, and a reference definition label ends at its first unescaped `]`, so a definition for a label containing `]` cannot exist. Plain links (`[x `]` y` z][ref]`) are not images.

Pre-existing, not a Round 30 regression: the same payloads are unflagged and unchanged on b141b6e (Round 13 scanner) and bc9fb19.

Suggested fix direction (not applied): make the bracket matching used for image descriptions agree with markdown-it's `parseLinkLabel()` skipToken rules, i.e. when scanning for the matching `]` of an image's `[`, skip over code spans (matching backtick runs), backslash escapes, autolinks, inline HTML tags / comments / processing instructions / declarations / CDATA, and nested links / images, or conservatively treat an image whose alt text contains a `]` inside any such construct as extending to the later `]` that is followed by `(` or `[`. Keep it linear (precompute skip ranges in one forward pass).

## Round 30 fix verification

- Exhaustive single-code-point sweep: all ordered pairs of characters that markdown-it's `normalizeReference()` fold treats as equal (9282 pair/form combinations over shortcut, collapsed and full forms) are rendered by markdown-it as remote images; 0 missed detections, 0 missed neutralizations.
- Per-code-point folding vs whole-label folding: checked every scalar value in context and 200,000 random multi-character strings (BMP, ligatures, mathematical alphanumerics, astral); the streaming per-character fold in `buildBracketTables()` never differed from `foldLabel()` of the whole label (context-sensitive final sigma is undone by the following toUpperCase).
- Label edge cases, all agreeing with markdown-it: whitespace normalisation (tab, VT, FF, NBSP, U+2003, mixed runs; U+0085 is not whitespace for either), lone high / low surrogates, astral case pairs (Deseret), backslash escapes including `\µ`, nested block quotes, list continuation, definitions at EOF (with and without trailing newline), multi-line labels, block-quote continuation in multi-line labels, 999 / 1000 character labels, definitions in lists / block quotes, destination or title on the next line, CR line endings, first-definition-wins (local then remote, remote then local), 3- and 4-space indented definitions, entity references in labels (not decoded by either).
- NUL in labels: markdown-it replaces U+0000 with U+FFFD before parsing, so `![a\u0000b]` matches `[a\uFFFDb]:`. `hasRemoteImage()` on the raw string returns false, but AgentGate and MCP run `revealHidden()` first, which also replaces NUL (and other C0 controls) with U+FFFD; through AgentGate / MCP these payloads are flagged, tainted and neutralized. Not a gap in the delivered path.
- Headless Chrome: 7 Round 30 case-fold variants (µ/Μ shortcut, ß/SS, ſ/s, ﬁ/fi, collapsed, full, block quote) and the Round 29 İ CSS case were flagged and fetched 0 times after neutralization.

## Broader differential checks

- HTML / SVG / CSS loaders in headless Chrome: picture/source srcset, video poster / src, audio, track, link stylesheet, link imagesrcset, SVG image / use / foreignObject, input type=image, body / table background, object, embed, meta refresh, @font-face, image-set(), iframe srcdoc, base + relative img, entity-encoded and upper-case img src, Markdown in SVG desc, angle-bracket destinations: every case Chrome fetched was flagged and fetched 0 after neutralization. Autolinks are not fetched by Chrome as images.
- Random Markdown differential fuzz against markdown-it (two seeds, 20,000 payloads each, alt text built from backticks, brackets, autolinks, HTML constructs, escapes, entities, Unicode fold characters, with inline / full / collapsed / shortcut forms and container prefixes): 8,791 and 8,814 payloads rendered as remote images; 2,329 and 2,328 gaps (missed detection or still rendered after neutralization); every gap has a literal `]` in the alt text, i.e. all belong to A31-01.
- Differential CSS fuzz in headless Chrome: 150 random CSS payloads (quotes, escapes, hex escapes with newlines, comments, url(/@import/image-set, U+0130, controls, supplementary characters) across <style>, inline style, SVG style, SVG attributes and srcdoc: 47 fetched originally; 0 gaps.

## Performance

Detection / neutralization, ms, 1 / 2 / 4 MiB: nested `![` + µ 87/68, 111/134, 219/256; repeated `![ß]` + [SS] definitions 257/266, 467/529, 913/1200; ligature definitions 135/124, 250/246, 524/520; Deseret labels 80/84, 147/168, 281/331; collapsed sigma 176/223, 335/467, 687/1007; mixed brackets 147/179, 290/421, 585/773; repeated A31-01 code-span images 28/22, 45/58, 94/96; backticks only 51/50, 98/105, 202/203; lone surrogates in labels 157/136, 263/283, 573/578; astral + ß mixed labels 64/93, 96/197, 190/389; combining marks 171/170, 326/393, 678/792; many <img> 36/30, 56/57, 121/115. Linear (about 2x per doubling).

## Tests

Reproduction: `node/test/audit31/a31-alt-text-bracket-skip-bypass.test.js`, 24 tests (1 control test with 4 blocked controls, 23 A31-01 bug-documentation cases), all passing on 5910881 as bug documentation.

Targeted suites only (per Darren's instruction): audit13-audit30, agent-gate.test.js, mcp.test.js, redteam/redteam1-3.test.js: 318 tests, 318 passed, 0 failed. Not run: forge build / forge test, root npm test, unrelated node tests.

Chrome profiles were kept in /tmp/a31-chrome-run and removed afterwards.
