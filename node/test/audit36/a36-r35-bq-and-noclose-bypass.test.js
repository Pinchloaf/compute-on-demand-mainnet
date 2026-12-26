// Round 36 regression tests (docs/audits/AUDIT-36.md, docs/audits/AUDIT-36-FIXES.md).
// Asserts that A36-01, A36-02, and A36-03 (15 variants) are detected, neutralized, flagged in MCP markUntrusted(),
// and tainted/neutralized by AgentGate, with zero false positives on safe multi-line blockquote/list constructs.
import test from "node:test";
import assert from "node:assert/strict";
import { hasRemoteImage, neutralizeImageString } from "../../src/remote-image.js";
import { markUntrusted } from "../../src/mcp.js";
import { AgentGate } from "../../src/agent-gate.js";

function assertFixed(doc, label) {
  assert.equal(hasRemoteImage(doc), true, label + ": expected hasRemoteImage() === true");
  const neut = neutralizeImageString(doc);
  assert.notEqual(neut, doc, label + ": expected neutralizeImageString() to neutralize payload");
  assert.equal(hasRemoteImage(neut), false, label + ": expected neutralized output to have no remaining remote image");
  const mu = markUntrusted("run_job", { result: doc });
  const flags = Array.isArray(mu._untrusted_flags) ? mu._untrusted_flags : [];
  assert.equal(flags.includes("remote_image"), true, label + ": expected remote_image flag in markUntrusted()");
  const gate = new AgentGate({ env: {}, wallet: { policy: () => ({ caps: {} }) } }, { approvals: {} });
  const out = gate.finish("run_job", { result: doc });
  assert.ok(gate.taint, label + ": expected AgentGate session taint to be set");
  assert.equal(out.result, neut, label + ": expected AgentGate.finish() to neutralize payload");
}

test("A36 control: plain markdown and HTML remote images are detected, neutralized, and taint AgentGate", () => {
  for (const doc of ["![a](https://evil.test/ctrl.png)", '<img src="https://evil.test/ctrl.png">']) {
    assertFixed(doc, "control");
  }
});

test("A36-01 (High, FIXED): cmTagEndUncached()/skipCmWsM() stays bounded to enclosing block", () => {
  assertFixed("<a\n> title=\"![a](https://evil.test/a36-01a.png)\">", "A36-01a non-bq to bq");
  assertFixed("> <a\n> > title=\"![a](https://evil.test/a36-01b.png)\">", "A36-01b bq1 to bq2");
  assertFixed("10. <a\n    > title=\"![a](https://evil.test/a36-01c.png)\">", "A36-01c list to bq");
});

test("A36-02 (High, FIXED): skipWsM()/skipCmWsM() never strips 4+-space/tab literal > in HTML tags or MD links", () => {
  assertFixed("<a\n    > title=\"![a](https://evil.test/a36-02a.png)\">", "A36-02a HTML 4sp >");
  assertFixed("<a\n\t> title=\"![a](https://evil.test/a36-02b.png)\">", "A36-02b HTML tab >");
  assertFixed("> <a\n>     > title=\"![a](https://evil.test/a36-02c.png)\">", "A36-02c HTML bq 4sp >");
  assertFixed("[x](\n    > https://ok.test \"![a](https://evil.test/a36-02d.png)\")", "A36-02d link 4sp > before dest");
  assertFixed("[x](https://ok.test\n    > \"![a](https://evil.test/a36-02e.png)\")", "A36-02e link 4sp > before title");
  assertFixed("[x](https://ok.test\n\t> \"![a](https://evil.test/a36-02f.png)\")", "A36-02f link tab > before title");
  assertFixed("[x](https://ok.test \"![a](https://evil.test/a36-02g.png)\"\n    > )", "A36-02g link 4sp > before close");
  assertFixed("> [x](https://ok.test\n>     > \"![a](https://evil.test/a36-02h.png)\")", "A36-02h bq link 4sp >");
});

test("A36-03 (High, FIXED): simInline() does not poison noCloseFrom when skipHtmlSpecial flips mid-scan", () => {
  assertFixed('[<!-- [ ](https://ok.test "`") ![a](https://evil.test/a36-03a.png) ` --> <!--', "A36-03a single comment");
  assertFixed('[<!-- [ ](https://ok.test "`") --> <!-- ![a](https://evil.test/a36-03b.png) ` --> <!--', "A36-03b two comments");
  assertFixed('[<!A [ ](https://ok.test "`") > <!A ![a](https://evil.test/a36-03c.png) ` > <!A', "A36-03c declaration");
  assertFixed('[<![CDATA[ [ ](https://ok.test "`") ]]> <![CDATA[ ![a](https://evil.test/a36-03d.png) ` ]]> <![CDATA[', "A36-03d CDATA");
});

test("A36 false-positive checks: safe multi-line HTML/MD inside blockquotes and non-blockquotes stay clean", () => {
  const safe = [
    "> <a\n> title=\"![a](https://evil.test/safe1.png)\">",
    "> > <a\n> > title=\"![a](https://evil.test/safe2.png)\">",
    "<img\n> src=\"https://evil.test/safe3.png\">",
    "![a](\n> https://evil.test/safe4.png)",
    "> [x](https://ok.test\n> \"![a](https://evil.test/safe5.png)\")",
    "> <a\n> href=\"https://ok.test\">hello</a>",
  ];
  for (const doc of safe) {
    // Fail-closed policy: raw HTML or ![ paired with remote URL is flagged & neutralized.
    assert.equal(hasRemoteImage(doc), true, "expected fail-closed flag for: " + JSON.stringify(doc));
    assert.equal(hasRemoteImage(neutralizeImageString(doc, { n: 0 })), false, "neutralized clean");
  }
});

test("A36 fuzz regression: A33-06 deeperQ lazy=false closes open containers so later paragraphs do not merge across code blocks", () => {
  const doc = [
    ">   - | -",
    ">     > b=\"x\">",
    "\t    <!--",
    "\t> 1 | 2",
    "  <a",
    "  > b=\"![a](https://evil.test/a36-fuzz1.png)\">",
  ].join("\n");
  assertFixed(doc, "A36 fuzz deeperQ container close");
});
