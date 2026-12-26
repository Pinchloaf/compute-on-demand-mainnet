// AUDIT-26 regression tests: Round 26 fix for A26-01 in node/src/remote-image.js.
// A26-01: cssHasRemote() did not track CSS string literals, so a CSS string ending in "url(" (content:"url(") made it
// treat the string's closing quote as the opening quote of a quoted url() argument and skip a later remote url().
// Fixed: cssHasRemote() tokenizes raw CSS like CSS Syntax Level 3 (comments outside strings removed, escapes decoded
// outside strings, string literals copied verbatim and skipped as a whole, bad-strings end at an unescaped newline).
// All PoCs are flipped to assert BLOCKED: flagged, neutralized, AgentGate remote_image flag + session taint, MCP
// markUntrusted remote_image flag. See docs/audits/AUDIT-26-FIXES.md.
import test from "node:test";
import assert from "node:assert/strict";
import { AgentGate } from "../../src/agent-gate.js";
import { markUntrusted } from "../../src/mcp.js";
import { hasRemoteImage, neutralizeImageString } from "../../src/remote-image.js";

const A = "https://attacker.example/x.png";
const BS = "\\";

function makeGate() {
  const approvals = {
    async request() {
      return { id: "req-1", url: "http://127.0.0.1:1/a/req-1", expiresAt: new Date(Date.now() + 60000).toISOString() };
    },
  };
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
  assert.equal(hasRemoteImage(p), true, label + ": hasRemoteImage flags the remote image");
  const count = { n: 0 };
  const neut = neutralizeImageString(p, count);
  assert.ok(count.n >= 1, label + ": neutralizeImageString count >= 1");
  assert.notEqual(neut, p, label + ": neutralization changes the payload");
  assert.equal(hasRemoteImage(neut), false, label + ": neutralized output rescans clean: " + JSON.stringify(neut));
  assert.ok(!/(?:https?:)?\/\/attacker\.example/.test(stripDefs(neut)), label + ": remote loader removed: " + JSON.stringify(neut));
  const { gate, out } = await runPeer(p);
  assert.ok(gate.taint, label + ": session tainted");
  assert.ok([].concat(gate.taint.flags || []).includes("remote_image"), label + ": taint includes remote_image");
  assert.ok((out._untrusted_flags || []).includes("remote_image"), label + ": AgentGate remote_image flag: " + JSON.stringify(out._untrusted_flags));
  assert.notEqual(out.result.text, p, label + ": delivered text changed");
  assert.equal(hasRemoteImage(out.result.text), false, label + ": delivered text has no remote image");
  assert.ok(!/(?:https?:)?\/\/attacker\.example/.test(stripDefs(out.result.text)), label + ": delivered text has no remote loader");
  const mcp = markUntrusted("run_job", { content: [{ type: "text", text: p }], structuredContent: { result: { text: p } } });
  assert.ok((mcp._untrusted_flags || []).includes("remote_image"), label + ": MCP remote_image flag: " + JSON.stringify(mcp._untrusted_flags));
}
function assertBenign(p, label) {
  assert.equal(hasRemoteImage(p), false, label + ": not flagged: " + JSON.stringify(p));
  assert.equal(neutralizeImageString(p, { n: 0 }), p, label + ": unchanged");
}

const payloads = {
  "double-quoted string, unquoted url": '<style>div::before{content:"url("}div{background:url(' + A + ');width:10px;height:10px}</style><div>x</div>',
  "single-quoted string": "<style>div::before{content:'url('}div{background:url(" + A + ");width:10px;height:10px}</style><div>x</div>",
  "quoted url() argument": '<style>div::before{content:"url("}div{background:url("' + A + '");width:10px;height:10px}</style><div>x</div>',
  "space after url(": '<style>div::before{content:"url( "}div{background:url(' + A + ");width:10px;height:10px}</style><div>x</div>",
  "CSS-escaped url in string": '<style>div::before{content:"' + BS + '75 rl("}div{background:url(' + A + ");width:10px;height:10px}</style><div>x</div>",
  "image-set( at end of string": '<style>div::before{content:"image-set("}div{background:url(' + A + ");width:10px;height:10px}</style><div>x</div>",
  "inline style attribute": "<div style=\"content:'url(';background:url(" + A + ');width:10px;height:10px">x</div>',
  "@font-face src": '<style>div::before{content:"url("}@font-face{font-family:x;src:url(' + A + ")}div{font-family:x}</style><div>x</div>",
  "svg <style>": '<svg><style>rect::before{content:"url("}rect{fill:url(' + A + ')}</style><rect width=10 height=10/></svg>',
  "inside iframe srcdoc": '<iframe srcdoc="&lt;style&gt;div::before{content:&quot;url(&quot;}div{background:url(' + A + ');width:10px;height:10px}&lt;/style&gt;&lt;div&gt;x&lt;/div&gt;"></iframe>',
  // extra variants
  "comment marker inside string": '<style>div::before{content:"/*"}div{background:url(' + A + ")}/*x*/</style>",
  "comment marker inside string, no later comment end": "<style>div::before{content:'/*'}div{background:url(" + A + ")}</style>",
  "escaped quote inside string": '<style>div::before{content:"a' + BS + '"url("}div{background:url(' + A + ")}</style>",
  "escaped single quote inside single-quoted string": "<style>div::before{content:'a" + BS + "'url('}div{background:url(" + A + ")}</style>",
  "escaped backslash then closing quote": '<style>div::before{content:"a' + BS + BS + '"}url("")}div{background:url(' + A + ")}</style>",
  "escaped newline inside string": '<style>div::before{content:"a' + BS + "\n" + 'url("}div{background:url(' + A + ")}</style>",
  "bad string ended by newline": '<style>div::before{content:"x\nurl("")}div{background:url(' + A + ")}</style>",
  "bad string ended by CR": '<style>div::before{content:"url(\r}div{background:url(' + A + ")}</style>",
  "unterminated string at EOF then nothing": '<style>a{background:url(' + A + ')}b{content:"url(}</style>',
  "string ending in image-set( then remote image-set": '<style>div::before{content:"image-set("}div{background:image-set("' + A + '" 1x)}</style>',
  "string ending in image-set( then unquoted image-set url": '<style>div::before{content:"image-set("}div{background:image-set(url(' + A + ") 1x)}</style>",
  "@import string after string trick": '<style>div::before{content:"url("}@import "' + A + '";</style>',
  "escaped url( outside string after string trick": '<style>div::before{content:"url("}div{background:' + BS + "75 rl(" + A + ")}</style>",
  "comment between url and ( after string trick": '<style>div::before{content:"url("}div{background:url/**/(' + A + ")}</style>",
  "comment between url and ( plain": "<style>div{background:url/*c*/(" + A + ")}</style>",
  "escaped url( in inline style": '<div style="background:' + BS + "75 rl(" + A + ')">x</div>',
  "comment url in inline style": '<div style="background:url/**/(' + A + ')">x</div>',
  "svg presentation fill with comment": '<svg><rect fill="url/**/(' + A + ')" width=10 height=10/></svg>',
  "svg presentation fill escaped": '<svg><rect fill="' + BS + "75 rl(" + A + ')" width=10 height=10/></svg>',
  "escaped backslash in url argument": '<style>div{background:url("' + A + BS + BS + '")}</style>',
  "protocol-relative after string trick": '<style>div::before{content:"url("}div{background:url(//attacker.example/x.png)}</style>',
  "srcdoc inline style attribute": '<iframe srcdoc="&lt;div style=&quot;content:\'url(\';background:url(' + A + ')&quot;&gt;x&lt;/div&gt;"></iframe>',
  "remote url only inside image-set after string": '<style>a::before{content:"\'"}b{background:-webkit-image-set(url("' + A + '") 1x)}</style>',
};

test("A26-01 control: the same remote <style> without the CSS-string trick is flagged and neutralized", () => {
  const p = "<style>div{background:url(" + A + ");width:10px;height:10px}</style><div>x</div>";
  assert.equal(hasRemoteImage(p), true);
  assert.equal(hasRemoteImage(neutralizeImageString(p)), false);
});

for (const [label, p] of Object.entries(payloads)) {
  test("A26-01 (BLOCKED): " + label, async () => {
    await assertBlocked(p, label);
  });
}

test("A26-01: CSS strings are literal, so remote-looking text inside a string is not over-flagged", () => {
  for (const [label, p] of [
    ["local css", "<style>div{background:url(/local.png)}div::before{content:\"url(\"}</style>"],
    ["local inline style", "<div style=\"content:'url(';background:url(/a.png)\">x</div>"],
    ["local svg fill", '<svg><rect fill="url(#grad)"/></svg>'],
    // A newline ends a bad string; the quote after it opens a new string that swallows "url(", so Chrome loads nothing
    // (verified: 0 hits) and the old scanner's "true" here was a false positive.
  ]) assertBenign(p, label);
});

test("A26-01: linear time on 1 / 2 / 4 MiB CSS adversarial inputs", () => {
  const MiB = 1024 * 1024;
  const rep = (u, k) => u.repeat(Math.floor(k / u.length));
  const cases = {
    "repeated strings ending in url(": (k) => "<style>" + rep('a::before{content:"url("}', k) + "</style>",
    "repeated strings with escaped quotes": (k) => "<style>" + rep('a::before{content:"a' + BS + '"url("}', k) + "</style>",
    "repeated unterminated strings": (k) => "<style>" + rep('a{content:"', k) + "</style>",
    "repeated bad strings + newlines": (k) => "<style>" + rep('a{content:"x\n', k) + "</style>",
    "repeated lone quotes": (k) => "<style>" + rep('"', k) + "</style>",
    "repeated backslashes in strings": (k) => "<style>" + rep('"' + BS + BS, k) + '"</style>',
    "repeated trailing backslashes": (k) => "<style>" + rep('a{content:"' + BS, k) + "</style>",
    "repeated comments": (k) => "<style>" + rep("/*c*/", k) + "</style>",
    "repeated unclosed comment starts": (k) => "<style>" + rep("/*", k) + "</style>",
    "repeated comment markers in strings": (k) => "<style>" + rep('a{content:"/*"}', k) + "</style>",
    "repeated url( comments": (k) => "<style>" + rep("a{background:url/**/(/l)}", k) + "</style>",
    "repeated local url() + strings": (k) => "<style>" + rep('a{background:url(/l);content:"x"}', k) + "</style>",
    "repeated @import local": (k) => "<style>" + rep('@import "/l.css";', k) + "</style>",
    "repeated image-set local": (k) => "<style>" + rep('a{background:image-set("/l" 1x)}', k) + "</style>",
    "repeated image-set( in strings": (k) => "<style>" + rep('a{content:"image-set("}', k) + "</style>",
    "repeated <style> with string trick + close": (k) => rep('<style>a{content:"url("}', k - 8) + "</style>",
    "repeated <style> blocks with strings": (k) => rep('<style>a{content:"url("}b{c:url(/l)}</style>', k),
    "repeated inline styles with strings": (k) => rep("<div style=\"content:'url(';background:url(/l)\">", k),
    "repeated svg fill": (k) => rep('<svg><rect fill="url(/l)"/></svg>', k),
    "srcdoc repeated styles with strings": (k) => '<iframe srcdoc="' + rep("&lt;style&gt;a{content:&quot;url(&quot;}", k - 60) + '&lt;/style&gt;">',
  };
  const timed = (s) => { const t0 = performance.now(); hasRemoteImage(s); neutralizeImageString(s, { n: 0 }); return performance.now() - t0; };
  for (const [label, fn] of Object.entries(cases)) {
    timed(fn(MiB));
    const t = [1, 2, 4].map((m) => Math.min(timed(fn(m * MiB)), timed(fn(m * MiB))));
    console.log("A26-01", label, "1/2/4 MiB ms:", t.map((x) => x.toFixed(0)).join(" / "));
    assert.ok(t[0] < 1000, label + ": 1 MiB took " + t[0].toFixed(0) + " ms");
    assert.ok(t[2] < 4000, label + ": 4 MiB took " + t[2].toFixed(0) + " ms");
    assert.ok(t[2] < 3.2 * Math.max(t[1], 20) + 50, label + ": 2->4 MiB ratio " + (t[2] / t[1]).toFixed(2));
  }
});
