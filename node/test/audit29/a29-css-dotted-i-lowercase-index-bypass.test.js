// AUDIT-29 reproduction: A29-01 (Medium), node/src/remote-image.js on governance-g1 @ c2c51b7.
//
// cssHasRemote() searches a lower-cased copy of the tokenized CSS:  const t = css.toLowerCase();
// and then uses indices found in `t` to index `css`. U+0130 (LATIN CAPITAL LETTER I WITH DOT ABOVE, "İ") is the only
// character whose lower-case mapping is longer than itself ("i\u0307", 2 UTF-16 units). Every U+0130 before a loader
// shifts the indices in `t` one unit to the right of the same position in `css`, so the scanner looks at the wrong
// characters: with one U+0130 an unquoted url(...) / image-set() is missed (the preceding-identifier check sees "u"),
// with two or more every url(), quoted url(), @import and image-set() is missed. Chrome loads the remote resource, and
// neutralization leaves the payload unchanged. U+0130 can be written literally, as a CSS escape (\130 ), or, in an HTML
// attribute, as a character reference (&#304; / &#x130;).
//
// Pre-existing: the same payloads are unflagged on b141b6e (Round 13 scanner), 6aca3c2, 65a04ff and afa5d9e.
//
// Round 29 fix: cssHasRemote() folds case with the length-preserving asciiLower() instead of toLowerCase().
// All PoCs now assert BLOCKED. See docs/audits/AUDIT-29-FIXES.md.
import test from "node:test";
import assert from "node:assert/strict";
import { AgentGate } from "../../src/agent-gate.js";
import { markUntrusted } from "../../src/mcp.js";
import { hasRemoteImage, neutralizeImageString } from "../../src/remote-image.js";

const A = "attacker.example";
const I = "\u0130";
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
  assert.equal(hasRemoteImage(p), true, label + ": hasRemoteImage flags the remote loader: " + JSON.stringify(p));
  const count = { n: 0 };
  const neut = neutralizeImageString(p, count);
  assert.ok(count.n >= 1, label + ": neutralizeImageString count >= 1");
  assert.notEqual(neut, p, label + ": neutralization changes the payload");
  assert.equal(hasRemoteImage(neut), false, label + ": neutralized output rescans clean: " + JSON.stringify(neut));
  assert.ok(!/https?:\/\/attacker\.example/.test(stripDefs(neut)), label + ": remote loader removed: " + JSON.stringify(neut));
  const { gate, out } = await runPeer(p);
  assert.ok(gate.taint, label + ": session tainted");
  assert.ok([].concat(gate.taint.flags || []).includes("remote_image"), label + ": session taint includes remote_image");
  assert.ok((out._untrusted_flags || []).includes("remote_image"), label + ": AgentGate remote_image flag");
  assert.notEqual(out.result.text, p, label + ": delivered text changed");
  assert.equal(hasRemoteImage(out.result.text), false, label + ": delivered text has no remote image");
  assert.ok(!/https?:\/\/attacker\.example/.test(stripDefs(out.result.text)), label + ": delivered text has no remote loader");
  const mcp = markUntrusted("run_job", { content: [{ type: "text", text: p }], structuredContent: { result: { text: p } } });
  assert.ok((mcp._untrusted_flags || []).includes("remote_image"), label + ": MCP remote_image flag");
}

const style = (css) => "<style>" + css + "</style><div>x</div>";
const II = I + I;

test("A29 controls: the same loaders without U+0130 (and U+0130 after the loader) are blocked", () => {
  for (const p of [
    style("div{background:url(https://" + A + "/x.png);width:9px;height:9px}"),
    style("@import \"https://" + A + "/x.css\";"),
    style("div{background:url(https://" + A + "/x.png);width:9px;height:9px}" + II),
    "<img src=\"https://" + A + "/x.png\">",
  ]) {
    assert.equal(hasRemoteImage(p), true, JSON.stringify(p));
    assert.notEqual(neutralizeImageString(p, { n: 0 }), p);
  }
});

const pocs = {
  "one U+0130, unquoted url(), <style>": style("div," + I + "{background:url(https://" + A + "/x.png);width:9px;height:9px}"),
  "one U+0130, image-set() string, <style>": style("div," + I + "{background:image-set(\"https://" + A + "/x.png\" 1x);width:9px;height:9px}"),
  "one U+0130, -webkit-image-set(url()), <style>": style("div," + I + "{background:-webkit-image-set(url(https://" + A + "/x.png) 1x);width:9px;height:9px}"),
  "two U+0130, unquoted url(), <style>": style("div," + II + "{background:url(https://" + A + "/x.png);width:9px;height:9px}"),
  "two U+0130, double-quoted url(), <style>": style("div," + II + "{background:url(\"https://" + A + "/x.png\");width:9px;height:9px}"),
  "two U+0130, single-quoted url(), <style>": style("div," + II + "{background:url('https://" + A + "/x.png');width:9px;height:9px}"),
  "two U+0130, image-set(), <style>": style("div," + II + "{background:image-set(\"https://" + A + "/x.png\" 1x);width:9px;height:9px}"),
  "two U+0130 in a content string before url()": style("div::before{content:\"" + II + "\"}div{background:url(https://" + A + "/x.png);width:9px;height:9px}"),
  "two U+0130, inline style attribute": "<div style=\"" + II + ";background:url(https://" + A + "/x.png);width:9px;height:9px\">x</div>",
  "two U+0130 as character references in inline style": "<div style=\"&#304;&#x130;;background:url(https://" + A + "/x.png);width:9px;height:9px\">x</div>",
  "CSS escape \\130 + U+0130, <style>": style("div," + BS + "130 " + I + "{background:url(https://" + A + "/x.png);width:9px;height:9px}"),
  "@charset with two U+0130 before @import string": style("@charset \"" + II + "\";@import \"https://" + A + "/x.css\";"),
  "@layer with two U+0130 before @import url()": style("@layer " + II + ";@import url(https://" + A + "/x.css);"),
  "two U+0130, <iframe srcdoc> with <style>": "<iframe srcdoc=\"&lt;style&gt;div," + II + "{background:url(https://" + A + "/x.png);width:9px;height:9px}&lt;/style&gt;&lt;div&gt;x&lt;/div&gt;\"></iframe>",
  "two U+0130, SVG <style>": "<svg width=20 height=20><style>rect," + II + "{fill:url(https://" + A + "/x.png)}</style><rect width=10 height=10/></svg>",
  "two U+0130, @font-face src url()": style("div," + II + "{font-family:x}@font-face{font-family:x;src:url(https://" + A + "/f.woff)}div{font-family:x}"),
  "two U+0130 after the A26-01 string trick": style("div::before{content:\"url(\"}div," + II + "{background:url(https://" + A + "/x.png);width:9px;height:9px}"),
};

for (const [label, p] of Object.entries(pocs)) {
  test("A29-01 (BLOCKED): " + label, () => assertBlocked(p, label));
}

const U = "https://" + A + "/x.png";
const extras = {
  "U+0130 before <img>": I + '<img src="' + U + '">',
  "U+0130 before upper-case <IMG>": I + '<IMG SRC="' + U + '">',
  "U+0130 before <style>": I + style("div{background:url(" + U + ")}"),
  "U+0130 inside <style> before upper-case URL()": "<STYLE>" + I + II + "div{BACKGROUND:URL(" + U + ")}</STYLE><div>x</div>",
  "U+0130 before SVG <style>": I + "<svg><style>a{fill:url(" + U + ")}</style></svg>",
  "U+0130 before SVG presentation fill": I + '<svg><rect fill="url(' + U + ')"/></svg>',
  "U+0130 before <iframe srcdoc>": I + '<iframe srcdoc="&lt;img src=&quot;' + U + '&quot;&gt;"></iframe>',
  "U+0130 before <link imagesrcset>": I + '<link rel=preload as=image imagesrcset="' + U + ' 1x">',
  "U+0130 before <meta refresh>": I + '<meta http-equiv="refresh" content="0;url=' + U + '">',
  "U+0130 before <base> + relative img": I + '<base href="https://' + A + '/"><img src="x.png">',
  "U+0130 before inline style attribute": I + '<div style="background:url(' + U + ')">x</div>',
  "U+0130 in attribute name area": I + '<img alt="' + I + '" SRC="' + U + '">',
  "U+0130 before raw-text-looking close tag": I + "<noscript><img src=\"" + U + "\"></noscript>",
  "U+0130 before markdown image": I + "![a](" + U + ")",
  "U+0130 before markdown reference image": I + "![a][r]\n\n[r]: " + U,
  "U+0130 before markdown angle-bracket image": I + "![a](<" + U + ">)",
  "U+0130 and escaped quote in unquoted url": style("div," + II + "{background:url(" + BS + '"/x)}div{background:url(' + U + ")}"),
  "U+0130 with hex escape + LF in quoted url (A28-02 form)": style("div," + II + '{background:url("' + BS + '1\n//' + A + '/x.png")}'),
  "U+0130 with 4 backslashes (A27-01 form)": style("div," + II + "{background:url(" + BS.repeat(4) + A + "/x.png)}"),
  "many U+0130": style("div," + I.repeat(50) + "{background:url(" + U + ")}"),
};
for (const [label, p] of Object.entries(extras)) test("A29-01 (BLOCKED, extra): " + label, () => assertBlocked(p, label));

test("A29-01: benign controls with U+0130 are not over-flagged", () => {
  for (const p of [I + "stanbul", style("div," + II + "{background:url(/local.png)}"), I + "![a](/local.png)"]) {
    assert.equal(hasRemoteImage(p), false, JSON.stringify(p));
    assert.equal(neutralizeImageString(p, { n: 0 }), p, JSON.stringify(p));
  }
});

test("A29-01: linear time on 1 / 2 / 4 MiB inputs with U+0130 and upper-case ASCII", () => {
  const MiB = 1024 * 1024;
  const rep = (u, k) => u.repeat(Math.floor(k / u.length));
  const timed = (x) => { const t0 = performance.now(); hasRemoteImage(x); neutralizeImageString(x, { n: 0 }); return performance.now() - t0; };
  const cases = {
    "U+0130 repeated + url": (k) => "<style>" + rep(I, k / 2) + rep("a{background:url(/l)}", k / 2) + "</style>",
    "U+0130 + upper-case CSS": (k) => "<style>" + rep(I + "A{BACKGROUND:URL(/L)}", k) + "</style>",
    "only U+0130": (k) => rep(I, k),
    "upper-case ASCII only": (k) => rep("ABCXYZ", k),
    "mixed case tags": (k) => rep(I + "<DIV STYLE=\"A:B\">", k),
    "U+0130 in markdown": (k) => rep(I + "![a](/l) ", k),
    "repeated <style> + </style> at end": (k) => rep("<style>", k - 8) + "</style>",
    "escaped quotes outside strings": (k) => "<style>" + rep("a{b:" + BS + '"c}', k) + "</style>",
  };
  for (const [label, fn] of Object.entries(cases)) {
    timed(fn(MiB));
    const t = [1, 2, 4].map((m) => Math.min(timed(fn(m * MiB)), timed(fn(m * MiB))));
    console.log("A29", label, "1/2/4 MiB ms:", t.map((x) => x.toFixed(0)).join(" / "));
    assert.ok(t[0] < 1000, label + ": 1 MiB " + t[0].toFixed(0));
    assert.ok(t[2] < 4000, label + ": 4 MiB " + t[2].toFixed(0));
    assert.ok(t[2] < 3.2 * Math.max(t[1], 20) + 50, label + ": ratio " + (t[2] / t[1]).toFixed(2));
  }
});
