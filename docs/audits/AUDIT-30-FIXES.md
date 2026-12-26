# AUDIT-30 fixes (redteam-fixes-30)

Base: `governance-g1` @ `bc9fb19`. Audit: `audit-30` @ `f765157` (`docs/audits/AUDIT-30.md`).

## Findings

- **A30-01 (Medium).** Shortcut reference images whose label equals a remote reference definition's label only under
  Unicode case folding, e.g. `![µ] text\n\n[Μ]: https://attacker.example/x.png` (also `ß`/`SS`, `ẞ`/`ss`,
  `ſ`/`s`, `ı`/`i`, `ﬁ`/`fi`), are rendered by markdown-it / CommonMark as `<img src="https://...">`.
  `hasRemoteImage()` returned `false` and `neutralizeImageString()` left them unchanged, so Chrome fetched the
  remote URL and AgentGate / MCP set no `remote_image` flag or taint.
- **A30-02 (Low).** Full (`![x][µ]`) and collapsed (`![µ][]`) reference images with the same mismatch were
  neutralized (explicit references are rewritten regardless of the remote flag) but not flagged or tainted.

## Root cause

`normLabel()` normalised reference labels with plain `.toLowerCase()`, and the streaming normalised-label hash in
`buildBracketTables()` (used by `labelIsRemote()` to look up remote definitions in O(1)) lower-cased one UTF-16
code unit at a time. markdown-it normalises labels with `normalizeReference()`, which trims, collapses whitespace
and applies `str.toLowerCase().toUpperCase()`, an approximation of Unicode full case folding. Plain lower-casing
does not map, for example, the micro sign U+00B5 to Greek mu, `ß` to `SS`, long s to `s`, dotless i to `i`,
Greek final sigma to sigma, or ligatures to their letters, so the scanner's labels differed where the renderer
matched. Because the hash lookup is keyed by the same lower-cased normalisation, the remote definition was not
found at all, which also explains A30-02: the flag path missed the reference even though neutralization rewrote it.

## Fix

`node/src/remote-image.js`:

- New `foldLabel(l) = l.toLowerCase().toUpperCase()`, the same fold markdown-it uses, and `normLabel()` ends with
  it instead of `.toLowerCase()`.
- The streaming hash folds the same way: ASCII letters are upper-cased; other characters are folded per code point
  with `foldLabel`, and a surrogate pair is folded as one supplementary code point (the low surrogate is then
  skipped). Every expansion (`ß` -> `SS`, ligatures -> letters) is pushed into both hashes, exactly as
  `foldLabel` of the whole normalised label would produce.
- Whitespace handling, backslash-escape removal and block-quote continuation stripping are unchanged. The fold is
  applied after them, as in `normLabel()`, and folding never turns a non-whitespace character into whitespace.

Because both the definition index keys and the reference lookups use the folded hash, and the exact comparison uses
the folded `normLabel()`, detection, flagging and neutralization all follow markdown-it's label matching. Each
character is still processed a constant number of times, so the scan stays O(n).

Other `.toLowerCase()` calls in `remote-image.js` (named character references, HTML entity names, tag and
attribute names, `type`, `http-equiv`, the case-insensitive index search) compare ASCII HTML / CSS names or
values, where Unicode case folding plays no role; the CSS search uses the ASCII-only `asciiLower()` from Round 29.

### Note on İ (U+0130)

`"İ".toLowerCase()` is `"i\u0307"`, so `"İ".toLowerCase().toUpperCase()` is `"I\u0307"`, not `"I"`.
markdown-it therefore does **not** match `![İ]` with `[i]:`, and Chrome does not load such an image. The scanner
uses the same fold and agrees (not flagged). The Round 29 İ fix concerned CSS index shifting, a different code path.

## Tests

`node/test/audit30/a30-shortcut-reference-casefold-bypass.test.js` now asserts the fixed behaviour: all 14 A30-01
PoCs and the A30-02 cases are detected by `hasRemoteImage()`, neutralized, flagged by AgentGate and MCP, and taint
the AgentGate session. Added: Greek final / small sigma vs `Σ`, ligatures `ﬀ` `ﬂ` `ﬃ` `ﬄ`, Kelvin sign,
Angstrom sign, a supplementary Deseret capital / small pair, an escaped micro sign in a label, a multi-line label
with collapsed whitespace, extra A30-02 variants, an exhaustive sweep of every ordered pair of distinct single
characters that fold equally (shortcut, collapsed and full forms), a check that `İ` / `i` is not matched (as in
markdown-it), and negative controls (local destinations, labels that differ after folding, plain links, inline local
images). 30/30 pass.

## Verification

- Headless Chrome (markdown-it `html: true`, local hit-counting server), 33 cases (control, 25 A30-01 variants, 7
  A30-02 variants): every case detected; 32 fetched the remote image before neutralization, and all 33 made 0
  remote fetches after neutralization. The escaped-micro label is not rendered as an image by markdown-it but is
  flagged conservatively, as it was before Round 30.
- Differential sweep against markdown-it over 3,094 ordered single-character case-fold pairs x 4 forms (12,376
  rendered images): 0 missed detections, 0 missed neutralizations, 0 disagreements.
- Scaling, 1 / 2 / 4 MiB, `hasRemoteImage` / `neutralizeImageString` ms: nested `![` + micro sign,
  repeated `![ß]` shortcuts with `[SS]` definitions, many ligature definitions, Deseret supplementary labels,
  collapsed `![ς][]` with `[Σ]`, mixed brackets. Times roughly double per doubling (linear):

| input | 1 MiB | 2 MiB | 4 MiB | baseline bc9fb19, 4 MiB |
|---|---|---|---|---|
| nested `![` + micro sign | 81/66 | 116/132 | 215/251 | 220/223 |
| repeated `![ß]` shortcuts + `[SS]` defs | 262/268 | 473/553 | 952/1235 | 509/995 |
| many ligature defs | 133/122 | 251/246 | 517/516 | 431/414 |
| Deseret supplementary labels | 80/83 | 145/165 | 289/339 | 115/112 |
| collapsed `![ς][]` + `[Σ]` | 174/228 | 338/467 | 691/1024 | 289/571 |
| mixed brackets | 143/181 | 289/406 | 583/800 | 286/389 |

The fixed scanner is somewhat slower on non-ASCII text because each non-ASCII code point is folded with
`toLowerCase().toUpperCase()`, but the growth stays linear.
- Targeted Node tests (audit13-audit30, agent-gate, mcp, redteam): 310/310 pass.
