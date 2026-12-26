# Audit round 21 fixes (branch redteam-fixes-21, 2026-12-19)

Base: `governance-g1` @ `4e26611` (includes the audit-21 report and PoC). Local only; no push, no live RPC broadcasts. Rule summary: `docs/governance-design.md` section 31.

The PoC in `node/test/audit21/a21-remote-image-bypasses.test.js` is flipped to assert **BLOCKED** and extended with multi-candidate, nested, whitespace, upper-case, entity, unclosed, SVG presentation, reconstruction and bogus-prefix variants, negative controls and a 1 MiB repeated `image-set(` linear-time check. Every blocked payload is checked at the scanner (`hasRemoteImage`), after neutralization, and through the AgentGate (remote_image flag, session tainted, delivered text inert).

| Finding | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| **A21-01** | **Medium** | **Fixed** | In `cssHasRemote`, the `image-set(` / `-webkit-image-set(` branch now checks, in the same single pass over the image-set body, both quoted string candidates and `url(...)` candidates, quoted (`url("...")` / `url('...')`, backslash escapes skipped) or unquoted (ends at `)` or CSS whitespace), with optional whitespace after `url(` and case-insensitive `URL(`. A `url(` must be a function token (the preceding character is not an identifier character), as in the top-level `url(` branch. The body loop still tracks parenthesis depth, so nested `image-set(` bodies are covered, and still continues after the scanned body, so nested or repeated `image-set(` are not rescanned (linear). | `node/test/audit21/a21-remote-image-bypasses.test.js` |

## Other branches of cssHasRemote

- `url(`: consumes only its own argument (quoted string or unquoted token up to `)` / whitespace) and continues right after it, so nothing after it is skipped.
- `@import`: checks a quoted URL after it and then continues right after `@import`, so `@import url(...)` and anything later are visited by the following iterations.
- No other CSS function is skipped as a whole.

## Performance

- 1 MiB repeated `image-set(`, `image-set(url(`, `-webkit-image-set(url(`, nested `image-set(`, `image-set('` and `image-set(url("` inputs finish detection plus neutralization in 1-2 ms; repeated `<div style="background:image-set(url(/a.png) 1x)">` (about 1 MiB) takes about 105 ms; many remote `image-set(url(https://...))` (about 1.2 MiB) about 45 ms.

## Verification

- Node audit tests (`test/audit*/*.test.js` + `test/audit8-fixes.test.js`): 101 tests, 100 passed, 0 failed, 1 skipped.
- `node` `npm test`: 348 tests, 342 passed, 0 failed, 5 skipped.
- root `npm test`: 129 tests, 128 passed, 0 failed, 1 skipped.
- `forge test`: 753 passed, 0 failed.
- A first run of the audit suite and node `npm test`, made before `forge build` in the fresh worktree, failed artifact-dependent tests (missing `contracts/artifacts`); after `forge build` both passed.
