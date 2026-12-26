// AUDIT-28 reproduction: two Medium bypasses in node/src/remote-image.js (afa5d9e).
//
// A28-01 (regression introduced by the Round 27 fix, afa5d9e): decodeCssAware() maps an escaped quote outside strings to
// the placeholders U+0001 (") / U+0002 ('), and the Round 27 helper decodedUnquotedUrl() restores those placeholders to
// quotes in an unquoted url(...) argument. A CSS hex escape that decodes to U+0001 / U+0002 (\1, \2, \01, \000001, ...)
// produces the same characters, so it is turned into a literal quote. The URL parser strips leading C0 controls, so
// url(\1//host/x.png) loads //host/x.png, but the scanner sees "//host/x.png" prefixed by a quote and does not flag it.
// Before the Round 27 fix (6aca3c2 and 65a04ff) these payloads were flagged.
//
// A28-02 (regression introduced by the Round 26 fix, 65a04ff): cssStringEnd() skips an escape inside a string as
// backslash + one character, but a hex escape also consumes one following whitespace, including LF / CR / FF / CRLF.
// So in url("\1<LF>//host/x.png") the newline after \1 is part of the escape (the browser keeps reading the string and
// loads //host/x.png), while the scanner ends the string at that newline and only checks "\1".
// Before the Round 26 fix (6aca3c2) these payloads were flagged.
//
// Round 28 fix: escaped quotes outside strings are tracked out-of-band (no U+0001 / U+0002 placeholders), and escapes
// inside strings (and string boundaries) consume hex escapes with their optional trailing whitespace, including
// LF / CR / CRLF / FF. All payloads now assert BLOCKED. See docs/audits/AUDIT-28-FIXES.md.
import test from "node:test";
import assert from "node:assert/strict";
import { AgentGate } from "../../src/agent-gate.js";
import { markUntrusted } from "../../src/mcp.js";
import { hasRemoteImage, neutralizeImageString } from "../../src/remote-image.js";

const A = "attacker.example/x.png";
const BS = "\\";

function makeGate() {
  const approvals = { async request() { return { id: "req-1", url: "http://127.0.0.1:1/a/req-1", expiresAt: new Date(Date.now() + 60000).toISOString() }; } };
  return new AgentGate({ env: {}, wallet: { exists: () => false } }, { approvals });
}
async function runPeer(payload) {
  const gate = makeGate();
  const tool = { name: "run_job", run: async () => ({ status: "Paid", result: { text: payload } }) };
  const out = await gate.call(tool, { tool: "llm_chat", max_price_usd: 0.01, args: { prompt: "hi" } }, [tool]);
  return { gate, out };
}

const stripDefs = (s) => String(s).split("\n").filter((l) => !/^\s{0,3}\[[^\]]+\]:/.test(l)).join("\n");
async function assertBlocked(p, label) {
  assert.equal(hasRemoteImage(p), true, label + ": hasRemoteImage flags the remote url: " + JSON.stringify(p));
  const count = { n: 0 };
  const neut = neutralizeImageString(p, count);
  assert.ok(count.n >= 1, label + ": neutralizeImageString count >= 1");
  assert.notEqual(neut, p, label + ": neutralization changes the payload");
  assert.equal(hasRemoteImage(neut), false, label + ": neutralized output rescans clean: " + JSON.stringify(neut));
  assert.ok(!/(?:https?:)?\/\/attacker\.example/.test(stripDefs(neut)), label + ": remote loader removed: " + JSON.stringify(neut));
  const { gate, out } = await runPeer(p);
  assert.ok(gate.taint, label + ": session tainted");
  assert.ok([].concat(gate.taint.flags || []).includes("remote_image"), label + ": session taint includes remote_image");
  assert.ok((out._untrusted_flags || []).includes("remote_image"), label + ": AgentGate remote_image flag");
  assert.notEqual(out.result.text, p, label + ": delivered text changed");
  assert.equal(hasRemoteImage(out.result.text), false, label + ": delivered text has no remote image");
  assert.ok(!/(?:https?:)?\/\/attacker\.example/.test(stripDefs(out.result.text)), label + ": delivered text has no remote loader");
  const mcp = markUntrusted("run_job", { content: [{ type: "text", text: p }], structuredContent: { result: { text: p } } });
  assert.ok((mcp._untrusted_flags || []).includes("remote_image"), label + ": MCP remote_image flag");
}

const style = (css) => "<style>" + css + "</style><div>x</div>";
const bg = (u) => "div{background:url(" + u + ");width:10px;height:10px}";

test("A28 controls: plain remote url(), quoted \\1 prefix and the A27 backslash forms are still blocked", () => {
  for (const p of [
    style(bg("//" + A)),
    style(bg('"' + BS + "1//" + A + '"')),
    style(bg(BS + BS + BS + BS + A)),
    style(bg('"' + BS + "1 //" + A + '"')),
  ]) {
    assert.equal(hasRemoteImage(p), true, JSON.stringify(p));
    assert.notEqual(neutralizeImageString(p, { n: 0 }), p);
  }
});

const a28_01 = {
  "\\1 prefix, <style>": style(bg(BS + "1//" + A)),
  "\\2 prefix, <style>": style(bg(BS + "2//" + A)),
  "\\01 prefix, <style>": style(bg(BS + "01//" + A)),
  "\\01 + space prefix, <style>": style(bg(BS + "01 //" + A)),
  "\\000001 prefix, <style>": style(bg(BS + "000001//" + A)),
  "\\000002 prefix, <style>": style(bg(BS + "000002//" + A)),
  "\\1 + LF prefix, <style>": style(bg(BS + "1\n//" + A)),
  "\\1 prefix before absolute https URL": style(bg(BS + "1https://" + A)),
  "\\1 prefix + 4 backslashes": style(bg(BS + "1" + BS.repeat(4) + A)),
  "inline style attribute": '<div style="background:url(' + BS + "1//" + A + ');width:10px;height:10px">x</div>',
  "inline style cursor": '<div style="cursor:url(' + BS + "2//" + A + '),auto">x</div>',
  "SVG <style>": '<svg><style>rect{fill:url(' + BS + "1//" + A + ")}</style><rect width=\"10\" height=\"10\"/></svg>",
  "SVG presentation fill": '<svg><rect width="10" height="10" fill="url(' + BS + "1//" + A + ')"/></svg>',
  "iframe srcdoc": '<iframe srcdoc="&lt;style&gt;div{background:url(' + BS + "1//" + A + ')}&lt;/style&gt;&lt;div&gt;x&lt;/div&gt;"></iframe>',
  "@import url()": "<style>@import url(" + BS + "1//" + A + ");</style>",
  "image-set(url())": style("div{background:image-set(url(" + BS + "2//" + A + ") 1x)}"),
  "-webkit-image-set(url())": style("div{background:-webkit-image-set(url(" + BS + "1//" + A + ") 1x)}"),
  "after the A26 string trick": style('div::before{content:"url("}' + bg(BS + "1//" + A)),
};
for (const [label, p] of Object.entries(a28_01)) test("A28-01 (BLOCKED): " + label, () => assertBlocked(p, label));

const a28_02 = {
  'quoted url "\\1<LF>//host"': style(bg('"' + BS + "1\n//" + A + '"')),
  "single-quoted url '\\2<CR>//host'": style(bg("'" + BS + "2\r//" + A + "'")),
  'quoted url "\\000001<CRLF>//host"': style(bg('"' + BS + "000001\r\n//" + A + '"')),
  '@import string "\\1<LF>//host"': "<style>@import \"" + BS + "1\n//" + A + "\";</style>",
  '@import string "\\2<CR>//host"': "<style>@import \"" + BS + "2\r//" + A + "\";</style>",
  'image-set string "\\1<LF>//host"': style('div{background:image-set("' + BS + "1\n//" + A + '" 1x)}'),
  "inline style attribute, quoted url": '<div style="background:url(&quot;' + BS + "1\n//" + A + '&quot;)">x</div>',
};
for (const [label, p] of Object.entries(a28_02)) test("A28-02 (BLOCKED): " + label, () => assertBlocked(p, label));

const extra01 = {
  "raw U+0001 byte prefix": style(bg("\u0001//" + A)),
  "raw U+0002 byte prefix": style(bg("\u0002//" + A)),
  "\\1 + CR prefix": style(bg(BS + "1\r//" + A)),
  "\\1 + FF prefix": style(bg(BS + "1\f//" + A)),
  "\\1 + CRLF prefix": style(bg(BS + "1\r\n//" + A)),
  "\\1 + tab prefix": style(bg(BS + "1\t//" + A)),
  "\\2 prefix before absolute https URL": style(bg(BS + "2https://" + A)),
  "image-set unquoted? url after \\2 prefix in srcdoc": '<iframe srcdoc="&lt;style&gt;div{background:url(' + BS + "2//" + A + ')}&lt;/style&gt;&lt;div&gt;x&lt;/div&gt;"></iframe>',
  "escaped quote then url in string trick": style('div::before{content:"' + BS + '"url("}' + bg("//" + A)),
};
for (const [label, p] of Object.entries(extra01)) test("A28-01 (BLOCKED, extra): " + label, () => assertBlocked(p, label));

const extra02 = {
  'quoted url "\\1<FF>//host"': style(bg('"' + BS + "1\f//" + A + '"')),
  'quoted url "\\01<CRLF>//host"': style(bg('"' + BS + "01\r\n//" + A + '"')),
  'quoted url "\\1<LF>//host", single quotes outer': style(bg("'" + BS + "1\n//" + A + "'")),
  'quoted url with escaped newline continuation': style(bg('"' + BS + "\n//" + A + '"')),
  'image-set string "\\2<CR>//host"': style('div{background:image-set("' + BS + "2\r//" + A + '" 1x)}'),
  '-webkit-image-set string "\\1<LF>//host"': style('div{background:-webkit-image-set("' + BS + "1\n//" + A + '" 1x)}'),
  'image-set(url("\\1<LF>//host"))': style('div{background:image-set(url("' + BS + "1\n//" + A + '") 1x)}'),
  '@import string "\\1<FF>//host"': "<style>@import \"" + BS + "1\f//" + A + "\";</style>",
  'srcdoc quoted url with hex escape + LF': '<iframe srcdoc="&lt;style&gt;div{background:url(&quot;' + BS + "1\n//" + A + '&quot;)}&lt;/style&gt;&lt;div&gt;x&lt;/div&gt;"></iframe>',
  'SVG <style> quoted url with hex escape + LF': '<svg><style>rect{fill:url("' + BS + "1\n//" + A + '")}</style><rect width="10" height="10"/></svg>',
  'string trick then quoted url with hex escape + LF': style('div::before{content:"url("}' + bg('"' + BS + "1\n//" + A + '"')),
  'content string with hex escape + LF containing remote-looking url, then real url': style('div::before{content:"' + BS + "1\n url(x)\"}" + bg("//" + A)),
};
for (const [label, p] of Object.entries(extra02)) test("A28-02 (BLOCKED, extra): " + label, () => assertBlocked(p, label));

test("A28: A27-01 backslash forms and escaped quotes in unquoted url() keep their behaviour", () => {
  for (const p of [style(bg(BS.repeat(4) + A)), style(bg(BS + BS + "/" + A)), style(bg(BS + "5c/" + A)), style(bg('"' + BS.repeat(4) + A + '"'))]) {
    assert.equal(hasRemoteImage(p), true, JSON.stringify(p));
  }
  // An escaped quote decodes to a literal quote, so the URL starts with a quote and is not remote (Chrome: 0 hits).
  for (const p of [style(bg(BS + '"//' + A)), style(bg(BS + "'//" + A)), style(bg('"' + BS + '"//' + A + '"'))]) {
    assert.equal(hasRemoteImage(p), true, JSON.stringify(p));
  }
  // A26-01 string trick still blocked; unescaped newline still ends a bad string.
  assert.equal(hasRemoteImage(style('div::before{content:"url("}' + bg("//" + A))), true);
  assert.equal(hasRemoteImage(style('div::before{content:"x\n"}' + bg('"//' + A + '"'))), true);
});

test("A28: linear time on 1 / 2 / 4 MiB CSS escape / quote / string patterns", () => {
  const MiB = 1024 * 1024;
  const rep = (u, k) => u.repeat(Math.floor(k / u.length));
  const timed = (x) => { const t0 = performance.now(); hasRemoteImage(x); neutralizeImageString(x, { n: 0 }); return performance.now() - t0; };
  const cases = {
    "escaped quotes outside strings": (k) => "<style>" + rep("a{b:" + BS + '"c}', k) + "</style>",
    "escaped quotes + unquoted url": (k) => "<style>" + rep("a{background:url(" + BS + '"/l)}', k) + "</style>",
    "\\1 escapes in unquoted url": (k) => "<style>" + rep("a{background:url(" + BS + "1/l)}", k) + "</style>",
    "raw U+0001 / U+0002": (k) => "<style>" + rep("a{b:\u0001\u0002}", k) + "</style>",
    "hex escape + LF inside strings": (k) => "<style>" + rep('a{content:"' + BS + '1\n/l"}', k) + "</style>",
    "hex escape + CRLF inside strings": (k) => "<style>" + rep('a{content:"' + BS + "1\r\n/l\"}", k) + "</style>",
    "quoted url hex escape + LF": (k) => "<style>" + rep('a{background:url("' + BS + '1\n/l")}', k) + "</style>",
    "backslash-newline inside strings": (k) => "<style>" + rep('a{content:"' + BS + '\n/l"}', k) + "</style>",
    "repeated lone quotes": (k) => "<style>" + rep('"', k) + "</style>",
    "repeated strings ending in url(": (k) => "<style>" + rep('a::before{content:"url("}', k) + "</style>",
    "unquoted 4-backslash local": (k) => "<style>" + rep("a{background:url(" + BS.repeat(4) + "l.png)}", k) + "</style>",
    "repeated comments": (k) => "<style>" + rep("/*c*/", k) + "</style>",
    "repeated <style> + </style> at end": (k) => rep("<style>", k - 8) + "</style>",
    "@import local strings": (k) => "<style>" + rep('@import "/l.css";', k) + "</style>",
  };
  for (const [label, fn] of Object.entries(cases)) {
    timed(fn(MiB));
    const t = [1, 2, 4].map((m) => Math.min(timed(fn(m * MiB)), timed(fn(m * MiB))));
    console.log("A28", label, "1/2/4 MiB ms:", t.map((x) => x.toFixed(0)).join(" / "));
    assert.ok(t[0] < 1000, label + ": 1 MiB " + t[0].toFixed(0));
    assert.ok(t[2] < 4000, label + ": 4 MiB " + t[2].toFixed(0));
    assert.ok(t[2] < 3.2 * Math.max(t[1], 20) + 50, label + ": ratio " + (t[2] / t[1]).toFixed(2));
  }
});
