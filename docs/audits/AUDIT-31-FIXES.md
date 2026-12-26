# AUDIT-31 fixes (redteam-fixes-31)

Base: `governance-g1` @ `5910881`. Audit: `audit-31` @ `3619699` (`docs/audits/AUDIT-31.md`).

## Finding

- **A31-01 (Medium).** markdown-it finds the end of an image description with `parseLinkLabel()` / `skipToken()`, which
  skips a `]` inside a code span, autolink, raw inline HTML construct (tag with quoted or unquoted attributes, comment,
  processing instruction, declaration, CDATA) or nested link. The scanner's bracket matcher treated every unescaped `]`
  as the closer, so it ended the alt text early, did not see the following `](` / `][`, and missed the image.
  Example: `![x \`] y\` z](https://attacker.example/x.png)`. `hasRemoteImage()` returned `false`,
  `neutralizeImageString()` left the payload unchanged, Chrome fetched the remote URL, and AgentGate / MCP set no
  `remote_image` flag or taint. Inline and full-reference images were affected.

## Root cause

`findImages()` located the end of an image's alt text with `closeBracket()`, which is built from the generic
`bracketMatcher()` tables. Those tables pair each `[` with the next unescaped `]` at the right nesting level, with no
knowledge of inline constructs that markdown-it treats as opaque while scanning a link label. A `]` that appears inside
such a construct therefore closed the image description for the scanner but not for the renderer.

## Fix

`node/src/remote-image.js`:

- New image-label pass `buildImageLabels()` (model built by `makeModel()`, label scan in `labelEnd()`) computes, for the
  `[` of every `![`, the index after the `]` that markdown-it would take as the end of the description. It follows
  `parseLinkLabel()` / `skipToken()`: matching backtick runs (code spans), backslash escapes, autolinks (URI and email),
  inline HTML tags with quoted / unquoted attributes, comments, processing instructions, declarations and CDATA, and
  nested links / images (inline, full, collapsed and shortcut references resolved against the definition set), with plain
  nested `[` raising the bracket level. Block structure (paragraph boundaries, block quotes, lists, fences, HTML blocks,
  headings) limits where inline constructs can span lines, as in CommonMark.
- Results are stored in a new table `IMG`; `closeImageBracket()` returns `IMG[open]` when the `[` belongs to an image
  (`![...`) and falls back to the existing `MATCH` table otherwise, so plain links and reference definitions keep their
  previous behaviour.
- The pass is linear: inline token ends are memoised per position, plain-bracket matching uses a stack, nested link
  results are memoised, and nested brackets are resolved iteratively (no recursion), so deeply nested input cannot
  overflow the stack. The CommonMark 999-character label limit is respected.

## Tests

`node/test/audit31/a31-alt-text-bracket-skip-bypass.test.js` now asserts the fixed behaviour: all 23 original A31-01
PoCs and 16 added edge cases (triple-backtick and mixed-length code spans, escaped backtick before a code span, unquoted
HTML attribute, nested brackets, nested links with `]` in a title or angle destination, nested full / shortcut reference
links, nested images, comment followed by a code span, full-reference forms with nested-link / CDATA / PI alt text,
heading and block-quote lazy continuation) are detected, neutralized, flagged by AgentGate and MCP, and taint the
AgentGate session. Negative controls check that local images, shortcut / collapsed references whose label contains `]`,
plain links, and invalid HTML-like constructs that markdown-it does not treat as opaque are not flagged. 41/41 pass.

## Verification

- Headless Chrome (markdown-it `html: true`, local hit-counting server): 40 cases (the 39 A31-01 cases from the test
  file plus a plain-image control), with the attacker host, the protocol-relative destination and the entity-encoded
  scheme all pointed at the local server. All 40 were detected and rescanned clean after neutralization; all 40 fetched
  the remote image once before neutralization and **0** times after neutralization.
- Scaling, 1 / 2 / 4 MiB, `hasRemoteImage` / `neutralizeImageString` ms (fixed scanner). Growth is about 2x per
  doubling, i.e. linear:

| input | 1 MiB | 2 MiB | 4 MiB |
|---|---|---|---|
| unmatched backticks in alt | 224/170 | 354/350 | 702/646 |
| varying backtick runs | 254/232 | 376/394 | 917/827 |
| `<` without `>` | 196/289 | 371/469 | 648/885 |
| unclosed comments | 162/131 | 253/189 | 401/382 |
| nested `![` | 386/342 | 765/739 | 1703/1814 |
| nested links | 188/164 | 329/325 | 672/707 |
| open brackets | 385/353 | 864/859 | 1643/1621 |
| unclosed autolinks | 169/179 | 255/336 | 567/702 |
| unclosed CDATA | 180/285 | 340/587 | 686/1266 |
| tags with unclosed quote | 173/180 | 302/374 | 677/768 |
| repeated A31-01 code-span images | 208/462 | 425/864 | 768/1780 |
| escaped backticks | 315/282 | 497/438 | 1183/1110 |
| unclosed processing instructions | 116/93 | 185/183 | 406/381 |
| many definitions + references | 250/292 | 293/330 | 612/646 |

  The new pass adds a constant factor over the baseline on these adversarial inputs, but no pattern grows
  super-linearly through 4 MiB.
- Targeted Node tests (audit13-audit31, agent-gate.test.js, mcp.test.js, redteam/redteam1-3.test.js): 351/351 pass.
  Not run: forge build / forge test, root npm test, unrelated node tests.

Chrome profiles were created under `/tmp/rtfix31-chrome-*` and removed afterwards.
