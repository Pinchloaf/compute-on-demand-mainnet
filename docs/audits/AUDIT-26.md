# AUDIT-26: governance-g1 line @ 6aca3c2 (Round 26 fresh-eyes audit)

Authorized internal defensive QA / security audit for Darren (Pinchloaf). Local only: no push, no live RPC broadcasts, no keys, no model downloads.
Branch `audit-26` (worktree `/workspace/cod-work/audit26/wt`), branched from `6aca3c2` (Round 25 clean report on top of the Round 24 fixes). Review only: production source unchanged; only this report and the reproduction test under `node/test/audit26/` were added.

**Verdict: NOT CLEAN (1 Medium finding, A26-01, in `node/src/remote-image.js`; the consecutive-clean counter resets to 0).**

## Finding

### A26-01 (Medium): a CSS string ending in `url(` makes the CSS scanner skip a later remote `url(...)`

Payload (rendered as a CommonMark HTML block by markdown-it with `html: true`):

```html
<style>div::before{content:"url("}div{background:url(https://attacker.example/x.png);width:10px;height:10px}</style><div>x</div>
```

Root cause, `cssHasRemote()` in `node/src/remote-image.js` (around line 514): the scan looks for the text `url(` and then reads the argument. It does not track whether that `url(` is inside a CSS string. When a string's contents end with `url(` (for example `content:"url("`), the next character is the string's **closing** quote. The scanner treats that closing quote as the **opening** quote of a quoted `url("...")` argument and searches forward for the next matching quote. It then continues after that quote, or, if there is none, runs to the end of the CSS. Any later real `url(...)` in the same `<style>` body or `style` attribute is therefore never examined. The `image-set(` branch has the same problem when a string ends in `image-set(`.

Observed:
- `hasRemoteImage(payload)` = false; `neutralizeImageString(payload)` returns the payload unchanged.
- markdown-it (`html: true`) + headless Chrome against a local hit-counting HTTP server: Chrome fetched the remote URL both before and after neutralization.
- AgentGate `run_job`: the payload is delivered verbatim, no `remote_image` flag, session not tainted. MCP `markUntrusted("run_job")`: no `remote_image` flag. Control (`<img src=...>`) is neutralized, flagged and taints the session.

Variants confirmed the same way (Chrome fetched before and after neutralization, scanner false): single-quoted string, quoted `url("...")` argument, a space after `url(`, CSS-escaped `\75 rl(` in the string, `image-set(` at the end of a string, inline `style` attribute, `@font-face` `src:url()`, SVG `<style>`, and the `<style>` inside `<iframe srcdoc>`.
Not fetched (not additional gaps): `@import` after the string trick (Chrome made 0 requests), the payload as inline HTML after text on the same line.

Impact: same class and severity as A19-02..A24-01. It is a client-side privacy / exfiltration leak (EchoLeak-style) when a buying agent copies untrusted provider output into a chat UI that renders raw HTML and auto-loads remote resources. It cannot move funds, bypass the local approval page, escape the sandbox, or affect the contracts.

Suggested fix direction (not applied in this round): make `cssHasRemote()` CSS-aware about strings, i.e. skip over quoted CSS strings (respecting backslash escapes) when searching for `url(`, `@import` and `image-set(`, or only treat a quote as a url() argument delimiter when it directly follows `url(` / whitespace inside the function and is not the terminator of an enclosing string. Keep the scan linear (forward-only cursors) and add the payloads above as regression tests.

Reproduction: `node/test/audit26/a26-css-string-url-bypass.test.js` (11 tests: 1 control + 10 PoCs; asserts the current buggy behaviour, so it passes on `6aca3c2`; flip to BLOCKED when fixed).

## Other checks (no gap found)

Round 24 fixes re-checked: `<link rel=preload as=image imagesrcset>` (plain, type/media, camel-case attribute, entity `as`, inside srcdoc) is flagged and neutralized. The regressions from earlier rounds (A22 unclosed quoted prefix, A23 bogus raw-text/style start tags) are still flagged.

About 180 markdown-it + headless Chrome cases were run, including:
- HTML comment edge cases: abrupt close `<!-->`, `<!--->`, nested `<!--<!-->`, bogus comments `<?-->`, `<!x>`, CDATA, SVG comment. All flagged when Chrome fetched.
- Raw-text / special containers: noscript, plaintext, xmp, textarea, title, script, select/option, frameset, math, annotation-xml, svg desc, table foster parenting. Flagged where loaded.
- URL disguises: protocol-relative, backslash and slash-backslash forms, leading control entity, upper-case scheme, entity-encoded scheme letter, named `&colon`, tab/CR/FF between tag name and attribute. Not fetched by Chrome and not flagged: leading ZWSP entity, FF inside the scheme, `dynsrc`, `lowsrc`, `imagesrcset` on `<img>`/`<source>`, `<style src>`, entities inside `<style>` CSS (not decoded there by browsers), `@import layer(x)`, CSS `image()`.
- srcset variants, `<link>` rel variants, `<base>` + relative img (including in srcdoc), meta refresh forms, SVG loaders (feImage, pattern/image, foreignObject, use, image, script href, svg style CDATA), CSS `url()` properties (cursor, mask, border-image, list-style-image, content, shape-outside, clip-path, custom properties), `-webkit-cross-fade`.
- Markdown: angle and titled destinations, multiline labels, entity URLs, reference definitions in blockquotes/lists/next line/CR endings.

Performance (detection + neutralization): the Round 25 set of 24 patterns was re-run at 16/32/64 KiB and 1/2/4 MiB. All stayed linear; the slowest at 4 MiB was repeated `<style>url(/l)` without a close (923 ms) and repeated `<style> @import "` + close (870 ms).

## Surrounding boundaries

Since the last clean round (Round 17, `0aae9cd`), production changes are limited to `node/src/remote-image.js` (plus its tests and docs). The governance contracts (`Governor`, `Timelock`, `ParamRegistry`, `ReleaseRegistry`, `StakeSnapshot`, `ReviewerBook`), core market contracts (`JobEscrow`, `JobEscrowV2`, `ProviderRegistry`, `EscrowDisputes`, `VerdictAppeals`, `PeerKeyVerifier`), `node/src/gov/` (adopter, client, hunter, reviewer, sandbox, tools), `agent-gate.js` and `mcp.js` are unchanged. They were spot-checked again (adopter stages artifacts and requires the approval page; hunter template paths are confined with realpath; TAINT_GATED covers the state-changing tools) and their suites pass. No new findings there.

Deployed bytecode sizes (all under 24,576 bytes): Governor 23,116; ParamRegistry 21,010; JobEscrowV2 20,228; JobEscrow 20,189; ProviderRegistry 17,125; ReviewerBook 15,091; VerdictAppeals 14,408; PeerKeyVerifier 13,552; EscrowDisputes 13,462; StakeSnapshot 5,895; ReleaseRegistry 5,680; Timelock 2,390.

## Baseline suites (on 6aca3c2)

| Suite | Result |
|---|---|
| `forge test` (`contracts/`, after `forge build --sizes`) | 753 passed, 0 failed, 0 skipped (52 suites) |
| Node audit suite (`node --test test/audit*/*.test.js test/audit8-fixes.test.js`) | 172 tests: 171 pass, 0 fail, 1 skipped |
| `node` `npm test` | 348 tests: 342 pass, 0 fail, 5 skipped, 1 todo |
| root `npm test` | 129 tests: 128 pass, 0 fail, 1 skipped |
| `node/test/redteam` | 6 tests: 6 pass, 0 fail |
| new `node/test/audit26/` (run alone) | 11 tests: 11 pass (document the current bypass); with it the Node audit suite is 183 tests: 182 pass, 0 fail, 1 skipped |

Probe files are kept outside the repo in `/workspace/cod-work/audit26/probe/` (`c1.json`..`c4.json`, `c*.out`, `chrome.mjs`, `gate26.mjs`, `perf*.out`).
