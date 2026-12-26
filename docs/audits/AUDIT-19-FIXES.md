# Audit round 19 fixes (branch redteam-fixes-19, 2026-12-19)

Base: `governance-g1` @ `3798eb6` (includes the audit-19 report and PoCs). Local only; no push, no live RPC broadcasts. Rule summary: `docs/governance-design.md` section 29.

The PoCs in `node/test/audit19/a19-remote-image-bypasses.test.js` are flipped to assert **BLOCKED** and extended with nested / CRLF / CR block-quote usages, more HTML / SVG / CSS constructs, negative controls and a 1 MiB adversarial linear-time check.

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| **A19-01** | **Medium** | **Fixed** | Reference labels are normalised after removing block-quote continuation prefixes: on every line after the first line of a label, a prefix matching `[ \t]{0,3}(>[ \t]?)+` is dropped, for LF, CRLF and CR line endings. This is done identically in `normLabel` (used for exact comparison, definitions and reference sites such as `> ![a\n> b]`) and in the streaming label-hash computation (`buildBracketTables`), so the hash prefilter and the exact comparison agree. Nested markers (`> >`), markers without a following space, and labels inside list items containing block quotes are covered. | `node/test/audit19/a19-remote-image-bypasses.test.js` |
| **A19-02** | **Medium** | **Fixed** | The HTML scanner now considers every `<` that starts a tag (forward-only cursor) and parses the tag quote-aware (`parseTag`). A tag is remote when it loads a remote resource: `src` / `srcset` on `img`, `image` (the HTML alias of `img`), `href` / `xlink:href` on `image`, `feimage` and `use`; `src` / `srcset` on `source`; `src` on `input type=image`, `audio`, `embed`, `iframe`, `frame`, `track`, `video`, `bgsound`; `poster` on `video`; `data` on `object`; `href` on `link`; legacy `background` on any tag; and CSS `url()`, `image-set()` strings and `@import` in a `style` attribute of any tag. `href` on `<a>`, `<area>` and `<base>` is not treated as a resource. `<style>` blocks are scanned as raw text up to `</style>`; `<script>`, `<textarea>`, `<title>`, `<noscript>` and `<xmp>` contents are skipped. `srcset` is split into candidates (URLs may contain commas) and each candidate is checked with `isRemoteUrl`. CSS is decoded for HTML entities in `style` attributes, CSS backslash escapes (hex escapes with optional trailing whitespace, escaped characters, escaped newlines) and `/* ... */` comments. Remote tags are replaced with `[html image removed]`; remote `<style>` blocks are removed through `</style>`. | same file |

## Performance

- `image-set(` scanning originally rescanned nested / repeated occurrences (quadratic); it now continues after the scanned body. A 1 MiB `image-set(` input went from hanging (> 5 s, killed) to about 40 ms.
- `srcset` is parsed on the raw attribute value and split on spaces and commas only, so entity-encoded tab / LF / CR inside a candidate stays part of the URL and is removed by `isRemoteUrl` (keeps the A16-01 behaviour).
- 1 MiB adversarial cases (many tags, unclosed tags / quotes / styles, CSS comments, escapes, srcset commas, block-quote label lines) all finish detection plus neutralization in about 4.7 s total; the slowest single case ("many tags", `<div>` repeated) is about 2.5 s.

## Verification

- Node audit tests (`test/audit*/*.test.js` + `test/audit8-fixes.test.js`): 87 tests, 86 passed, 0 failed, 1 skipped (opt-in `A5_SLOW=1`).
- `node` `npm test`: 348 tests, 342 passed, 0 failed, 5 skipped.
- root `npm test`: 129 tests, 128 passed, 0 failed, 1 skipped.
- `forge test`: 753 passed, 0 failed.
