// Round 37 regression tests (docs/audits/AUDIT-37.md & AUDIT-37-FIXES.md).
// Verifies fixes for A37-01..A37-04 in node/src/remote-image.js: detection, neutralization,
// MCP markUntrusted(), AgentGate taint/neutralization, and zero false positives on safe controls.
import test from "node:test";
import assert from "node:assert/strict";
import { hasRemoteImage, neutralizeImageString } from "../../src/remote-image.js";
import { markUntrusted } from "../../src/mcp.js";
import { AgentGate } from "../../src/agent-gate.js";

function assertFixed(doc, label) {
  assert.equal(hasRemoteImage(doc), true, label + ": expected hasRemoteImage() === true");
  const neut = neutralizeImageString(doc, { n: 0 });
  assert.notEqual(neut, doc, label + ": expected neutralizeImageString() to modify payload");
  assert.equal(hasRemoteImage(neut), false, label + ": expected neutralized output to be clean");
  const mu = markUntrusted("run_job", { result: doc });
  const flags = Array.isArray(mu._untrusted_flags) ? mu._untrusted_flags : [];
  assert.equal(flags.includes("remote_image"), true, label + ": expected remote_image flag in markUntrusted()");
  const gate = new AgentGate({ env: {}, wallet: { policy: () => ({ caps: {} }) } }, { approvals: {} });
  const out = gate.finish("run_job", { result: doc });
  assert.equal(Boolean(gate.taint), true, label + ": expected AgentGate taint to be set");
  assert.notEqual(out.result, doc, label + ": expected AgentGate.finish() to neutralize payload");
  assert.equal(hasRemoteImage(out.result), false, label + ": expected AgentGate output to be clean");
}

function assertSafe(doc, label) {
  assert.equal(hasRemoteImage(doc), false, label + ": expected safe control hasRemoteImage() === false");
  assert.equal(neutralizeImageString(doc, { n: 0 }), doc, label + ": expected safe control untouched");
}

test("A37-01 (High, FIXED): blockquote-wrapped <style> blocks and > <iframe srcdoc='<style>...'>", () => {
  assertFixed(
    "> <style>\n> body{background:url(\n> https://evil.test/a37-01a.png)}\n> </style>",
    "A37-01a bq <style> url() newline"
  );
  assertFixed(
    "> <style>\n> @import\n> \"https://evil.test/a37-01b.css\";\n> </style>",
    "A37-01b bq <style> @import newline"
  );
  assertFixed(
    "> <style>\n> body{background:url(\"ht\\\n> tps://evil.test/a37-01c.png\")}\n> </style>",
    "A37-01c bq <style> CSS line-continuation escape"
  );
  assertFixed(
    "- > <style>\n  > body{background:url(\n  > https://evil.test/a37-01d.png)}\n  > </style>",
    "A37-01d list-nested bq <style>"
  );
  const srcdoc = "> <iframe srcdoc=\"<style>\n> body{background:url(\n> https://evil.test/a37-01e.png)}</style>\"></iframe>";
  assertFixed(srcdoc, "A37-01e bq <iframe srcdoc='<style>...'>");
  const neut = neutralizeImageString(srcdoc, { n: 0 });
  assert.equal(neut.includes("<style>"), false, "A37-01e: neutralization must not leave inner <style> exposed");
});

test("A37-02 (High, FIXED): GFM table headers starting with non-paragraph block syntax", () => {
  assertFixed("<a title=\" | ![x](https://evil.test/a37-02a.png) \">\n--- | ---", "A37-02a HTML type 7 header");
  assertFixed("<a title=\" | <img src=https://evil.test/a37-02b.png> \">\n--- | ---", "A37-02b HTML type 7 header + <img>");
  assertFixed("<div title=\" | ![x](https://evil.test/a37-02c.png) \">\n--- | ---", "A37-02c HTML type 6 header");
  assertFixed("<!-- | ![x](https://evil.test/a37-02d.png) -->\n--- | ---", "A37-02d HTML type 2 comment header");
  assertFixed("<? | ![x](https://evil.test/a37-02e.png) ?>\n--- | ---", "A37-02e HTML type 3 PI header");
  assertFixed("<!A | ![x](https://evil.test/a37-02f.png) >\n--- | ---", "A37-02f HTML type 4 decl header");
  assertFixed("<![CDATA[ | ![x](https://evil.test/a37-02g.png) ]]>\n--- | ---", "A37-02g HTML type 5 CDATA header");
  assertFixed("# <a title=\" | ![x](https://evil.test/a37-02h.png) \">\n--- | ---", "A37-02h ATX heading header");
  assertFixed("``` <a title=\" | ![x](https://evil.test/a37-02i.png) \">\n--- | ---", "A37-02i fence header");
  assertFixed("- <a title=\" | ![x](https://evil.test/a37-02j.png) \">\n  --- | ---", "A37-02j list header");
  assertFixed("> <!-- | b -->\n> --- | ---\n> ` | ![x](https://evil.test/a37-02k.png) `", "A37-02k bq comment header + body backtick");
});

test("A37-03 (High, FIXED): escaped, backtick, comment/PI/decl/CDATA, and link/image-title <tag>", () => {
  assertFixed("\\<a title=\"![x](https://evil.test/a37-03a.png)\">", "A37-03a backslash-escaped <a + MD image");
  assertFixed("\\<a title=\"<img src=https://evil.test/a37-03b.png>\">", "A37-03b backslash-escaped <a + <img>");
  assertFixed("`<a title=\"`![x](https://evil.test/a37-03c.png)\">", "A37-03c backtick-enclosed <a + MD image");
  assertFixed("`<a title=\"`<img src=https://evil.test/a37-03d.png>\">", "A37-03d backtick-enclosed <a + <img>");
  assertFixed("x <!-- <a title=\" --> ![x](https://evil.test/a37-03e.png) \">", "A37-03e inline HTML comment + <a");
  assertFixed("x <? <a title=\" ?> ![x](https://evil.test/a37-03f.png) \">", "A37-03f inline HTML PI + <a");
  assertFixed("x <!A <a title=\" > ![x](https://evil.test/a37-03g.png) \">", "A37-03g inline HTML decl + <a");
  assertFixed("x <![CDATA[ <a title=\" ]]> ![x](https://evil.test/a37-03h.png) \">", "A37-03h inline HTML CDATA + <a");
  assertFixed("[x](https://a.com/ \"<a title=\")![y](https://evil.test/a37-03i.png)\">", "A37-03i link title + <a");
  assertFixed("![x](local.png \"<a title=\")![y](https://evil.test/a37-03j.png)\">", "A37-03j local image title + <a");
  assertFixed("<div>\n<!-- <a title=\" --> <img src=https://evil.test/a37-03k.png> \">\n</div>", "A37-03k raw HTML block comment + <a");
});

test("A37-04 (High, FIXED): HTML5 raw-block start tags with </... or <x before loader attributes", () => {
  assertFixed("<div </a style=\"background:url(https://evil.test/a37-04a.png)\">x</div>", "A37-04a <div </a style=...>");
  assertFixed("<table </a background=\"https://evil.test/a37-04b.png\"><tr><td>x</td></tr></table>", "A37-04b <table </a background=...>");
  assertFixed("<div><img </a src=\"https://evil.test/a37-04c.png\"></div>", "A37-04c <div><img </a src=...></div>");
  assertFixed("<div><svg><image </a href=\"https://evil.test/a37-04d.png\"/></svg></div>", "A37-04d <div><svg><image </a href=.../></svg></div>");
  assertFixed("<table\n</a style=\"background:url(https://evil.test/a37-04e.png)\"><tr><td>x</td></tr></table>", "A37-04e multiline <table\\n</a style=...>");
  assertFixed("<div <x style=\"background:url(https://evil.test/a37-04f.png)\">x</div>", "A37-04f <div <x style=...>");
  assertFixed("<div><img <x src=\"https://evil.test/a37-04g.png\"></div>", "A37-04g <div><img <x src=...></div>");
  assertFixed("></div> >\r\n  > <a b=\"x\"\r\n  >  \r\n><!--\r\n>style=\"background:url(https://evil.test/a37-fuzz1.png)\">", "A37-fuzz1 bq blank-line htmlGroup stitch");
});

test("A37 controls: benign text, local styles, and live non-remote HTML tags remain unflagged", () => {
  assertSafe("> <style>\n> body > div { color: red; background: url(/local.png); }\n> </style>", "safe bq <style> local url");
  assertSafe("\\<a title=\"hello\">plain text</a>", "safe escaped <a without image");
  assertSafe("<div </a class=\"box\">x</div>", "safe <div </a class=...>");
  assertSafe("| a | b |\n| --- | --- |\n| hello | world |", "safe GFM table");
  assertSafe("x <!-- safe comment --> plain text", "safe inline comment");
});
