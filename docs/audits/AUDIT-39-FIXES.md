# Round 39 fixes: linear-time reference/inline rewrites in remote-image.js

Base: `governance-g1` @ `b94b0e7` (fail-closed `remote-image.js`). Branch: `redteam-fixes-39`.

## Finding (Medium, performance)

The first Round 39 verification pass on `b94b0e7` found 0 bypasses but one Medium performance issue: `neutralizeExplicitRefsOnly` (`const closeAlt = s.indexOf("]", i + 2)`) and `trySimpleInlineRewrite` rescanned forward from every `![`. On `'![.repeat(n/2 - 1) + ']'` this is O(N^2): through `AgentGate.finish('job_result', {result: s})` about 189 ms at 256 KiB, 759 ms at 512 KiB and 3,102 ms at 1 MiB (13.9 s at 2 MiB, ~93 s at 4 MiB).

The same quadratic shape reproduced on every `'![...'`-repeated input whose first `]` is at or near the end: `'![...']'`, `'![...']['`, `'![...'][]'`, `'![...'](https://x)'` (all ~3.0 s at 1 MiB). `trySimpleInlineRewrite` has the same `indexOf` pattern but returns `null` at the first `![` that is not a clean inline image, and each successful rewrite advances past its own `( ... )`, so its scans do not overlap; it was converted anyway so that every lookup is table-based.

Other forward scans were checked and are linear: `matchStrictAutolink` stops at the next `<` or returns early and a failed autolink ends `hasNonAutolinkHtml`; the entity, backslash, URL and reference-definition regexes run once per string; `hasRemoteImage` and `defangNonRefDefLines` are single-pass. Benchmarks of 19 shapes (autolinks, `<a` runs, entities, backslashes, protocol-relative runs, reference definitions, blockquotes, long alt text) showed no other super-linear case.

## Fix

`node/src/remote-image.js` only (plus tests/docs). Added right-to-left delimiter tables: `nextDelim(s, code)` builds an `Int32Array` of length n+1 where entry p is the next index >= p holding that character (or n), and `nextBangTable(s)` does the same for `![` starts. `neutralizeExplicitRefsOnly` and `trySimpleInlineRewrite` use these tables for every `]`, `[`, newline, `)` and `![` lookup; substring membership tests (`alt.indexOf("[") === -1` etc.) become comparisons against the next-delimiter position. Tables are built lazily on the first `![` visited. Each table costs one backward pass, so both functions are strictly O(N).

Behavior is unchanged: the decision logic, public API (`hasRemoteImage`, `neutralizeImageString`), output formats (`[remote image removed: alt] (hxxps://...)`, `&#33;[`, `&lt;`, `hxxp`) and all fail-closed guarantees are the same.

## Verification

- **Old vs new differential:** 200,000 generated documents rich in `![`, `]`, `[`, `(`, `)`, `[ref]:` definitions, newlines, `>` blockquotes, `<` tags and URLs (including repeated-bracket shapes and a no-remote bias that exercises the explicit-reference path), comparing `neutralizeImageString` output, `count.n`, `hasRemoteImage`, and re-neutralization: **0 differences**.
- **Regression test:** `node/test/audit39/a39-perf-refs-linear.test.js` covers 13 shapes at 1 and 2 MiB, directly and through `AgentGate.finish`, with generous limits (2.5 s at 1 MiB, 5 s at 2 MiB), plus output-format checks.
- **Targeted Node suite:** `cd node && node --test --test-concurrency=4 test/audit{13..39}/*.test.js test/agent-gate.test.js test/mcp.test.js test/redteam/redteam*.test.js`: 502/502 passed (497 previous + 5 new). One earlier run had a timing-ratio flake in `audit26` A26-01 ("repeated comments" 2->4 MiB ratio 6.05, a case of ~20 ms absolute times); two subsequent full runs passed 502/502 and the case passes in isolation.

### Timings (ms, `neutralizeImageString` / `AgentGate.finish('job_result', {result})`)

| Shape | Before 0.25 / 0.5 / 1 MiB (gate) | After 1 / 2 / 4 MiB (direct) | After 1 / 2 / 4 MiB (gate) |
| --- | --- | --- | --- |
| `'![...']'` | 189 / 759 / 3,102 | 28 / 67 / 120 | 31 / 62 / 138 |
| `'![...']['` | 188 / 750 / 3,000 | 30 / 54 / 101 | 31 / 49 / 114 |
| `'![...'][]'` | 188 / 746 / 2,995 | 21 / 48 / 111 | 24 / 48 / 123 |
| `'![...'](https://x)'` | 196 / 763 / 3,067 | 80 / 210 / 343 | 79 / 209 / 339 |

All other measured shapes (reference definitions, many inline images, long alt text, autolinks, entities, backslashes, protocol-relative runs, blockquotes) stay under a 3x ratio from 2 to 4 MiB.
