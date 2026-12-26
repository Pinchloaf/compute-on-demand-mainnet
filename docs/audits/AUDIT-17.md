# AUDIT-17: governance-g1 @ 1f9e3f1 (Round 17 Independent Audit)

Authorized internal security audit for Darren (Pinchloaf). Local only: no push, no live RPC broadcasts, no keys, no model downloads.
Branch `audit-17` (worktree `/workspace/cod-work/audit17/wt`), branched from `governance-g1` at `1f9e3f1`.

**Verdict: CLEAN (0 High / 0 Medium / 0 Low findings; clean-round counter advances to 1).**

## Coverage Summary

- **Round 16 Fix Verification (`node/src/remote-image.js` @ `1f9e3f1`):**
  - Verified `decodeUrlEntities`, `cleanUrl`, `normUrl`, `normUrlBackslash`, and `isRemoteUrl` against 28 adversarial WHATWG URL / HTML5 / CommonMark test payloads: ASCII tab/LF/CR inside schemes (literal and numeric entities `&#9;`/`&#10;`/`&#13;`), leading-zero hex/decimal entities, `&nbsp;`, C0 controls (including `revealHidden` U+FFFD/U+241B markers), backslash-to-slash URL variants (`https:\\`, `\\`), protocol-relative `//`, mixed-case schemes, unquoted/multiline/slash-separated `<img>` tags, `srcset`, quote-escaped `>` inside attributes, unclosed `![`, nested `<img>` / markdown images inside shortcut references, 500-char alt text, angle-bracket destinations, balanced parentheses, and case-insensitive reference definitions. **28/28 caught and neutralized (0 missed).**
  - Verified `buildBracketTables`, `Map`-indexed `remoteIndex`, `inertEcho`, and `finally` cache cleanup (`clearScanCaches`).
- **Full-Codebase Regression Check:**
  - Confirmed no remaining material vulnerabilities across Governance Contracts, Core Market & Crypto Contracts, Governance Node & Sandbox, and AgentGate / MCP / Worker / Easy / P2P boundaries.

## Verification Suites on `1f9e3f1`
- **Full Node audit suite (`node --test test/audit*/*.test.js test/audit8-fixes.test.js`):** **77 tests — 76 passed, 0 failed, 1 skipped** (opt-in `A5_SLOW=1`).
