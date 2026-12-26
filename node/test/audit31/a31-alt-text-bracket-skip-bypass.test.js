// AUDIT-31 reproduction: A31-01 (Medium), node/src/remote-image.js.
//
// markdown-it finds the end of an image description with parseLinkLabel(), which advances with skipToken(): a "]"
// inside a code span, an autolink, a raw inline HTML tag / comment / processing instruction / declaration / CDATA
// section, or inside a nested link does not close the description. The scanner's bracketMatcher() treats every
// unescaped "]" as a closer, so for alt text containing such a "]" it ends the image too early. When the real
// closing "]" is followed by "(remote-url)" (inline image) or "[label]" (full reference image), the image is not
// recognised: hasRemoteImage() is false and neutralizeImageString() returns the payload unchanged.
//
// Round 31 regression (redteam-fixes-31): every A31-01 PoC must now be detected, neutralized, flagged by AgentGate
// and MCP, and taint the AgentGate session (assertBlocked). Additional edge cases and negative controls follow.
// On governance-g1 @ 5910881 these PoCs were unflagged and unchanged.

import test from "node:test";
import assert from "node:assert/strict";
import { AgentGate } from "../../src/agent-gate.js";
import { markUntrusted } from "../../src/mcp.js";
import { hasRemoteImage, neutralizeImageString } from "../../src/remote-image.js";

const U = "https://attacker.example/x.png";
// markdown-it is not a dependency of node/; rendering of every PoC as a remote <img> was verified separately
// (markdown-it 14.3.4, html: true) and in headless Chrome, see docs/audits/AUDIT-31.md.
const stillImageSyntax = (s) => s.includes("![");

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
function mcpFlags(p) {
  const mcp = markUntrusted("run_job", { content: [{ type: "text", text: p }], structuredContent: { result: { text: p } } });
  return mcp._untrusted_flags || [];
}

// Expected behaviour once fixed.
export async function assertBlocked(p, label) {
  assert.equal(hasRemoteImage(p), true, label + ": hasRemoteImage detects the remote image");
  assert.ok(!stillImageSyntax(neutralizeImageString(p, { n: 0 })), label + ": neutralized text renders no remote image");
  const { gate, out } = await runPeer(p);
  assert.ok(!stillImageSyntax(out.result.text), label + ": AgentGate delivered text renders no remote image");
  assert.ok((out._untrusted_flags || []).includes("remote_image"), label + ": AgentGate sets remote_image flag");
  assert.ok([].concat((gate.taint && gate.taint.flags) || []).includes("remote_image"), label + ": session tainted remote_image");
  assert.ok(mcpFlags(p).includes("remote_image"), label + ": MCP sets remote_image flag");
}

test("A31 control: plain inline and full reference remote images are blocked", async () => {
  await assertBlocked("![x](" + U + ")", "control inline");
  await assertBlocked("![x][ref]\n\n[ref]: " + U, "control full reference");
  await assertBlocked("![x `y` z](" + U + ")", "control code span without ] in alt");
  await assertBlocked("![a \\] b](" + U + ")", "control escaped ] in alt");
});

const pocs = {
  "inline, code span with ] in alt": "![x `] y` z](" + U + ")",
  "inline, double-backtick code span": "![x ``] y`` z](" + U + ")",
  "inline, angle-bracket destination": "![x `] y` z](<" + U + ">)",
  "inline, title": "![x `] y` z](" + U + " \"t\")",
  "inline, protocol-relative": "![x `] y` z](//attacker.example/x.png)",
  "inline, code span across a line break": "![x `]\ny` z](" + U + ")",
  "inline, autolink with ] in alt": "![<http://a/]>](" + U + ")",
  "inline, mailto autolink with ] in alt": "![<mailto:a]>](" + U + ")",
  "inline, HTML tag with ] in quoted attribute": "![<a title=\"]\">](" + U + ")",
  "inline, HTML tag with ] in single-quoted attribute": "![<a title=']'>](" + U + ")",
  "inline, HTML comment with ]": "![<!-- ] -->](" + U + ")",
  "inline, processing instruction with ]": "![<? ] ?>](" + U + ")",
  "inline, declaration with ]": "![<!A ]>](" + U + ")",
  "inline, CDATA with ]": "![<![CDATA[ ] ]]>](" + U + ")",
  "inline, nested link whose destination contains ]": "![[a](https://x.example/])](" + U + ")",
  "inline, entity-encoded scheme": "![x `] y` z](&#x68;ttps://attacker.example/x.png)",
  "full reference, code span with ] in alt": "![x `] y` z][ref]\n\n[ref]: " + U,
  "full reference, autolink with ] in alt": "![<http://a/]>][ref]\n\n[ref]: " + U,
  "full reference, HTML tag with ] in alt": "![<a title=\"]\">][ref]\n\n[ref]: " + U,
  "full reference, code span alt, block quote": "> ![x `] y` z][ref]\n>\n> [ref]: " + U,
  "full reference, code span alt, list item": "- ![x `] y` z][ref]\n\n[ref]: " + U,
  "full reference, code span alt with ]": "![`]`][r]\n\n[r]: " + U,
  "inline, table cell": "| a |\n|---|\n| ![x `] y` z](" + U + ") |",
};

for (const [label, p] of Object.entries(pocs)) {
  test("A31-01 fixed: " + label, () => assertBlocked(p, label));
}

const extra = {
  "inline, triple-backtick code span": "![x ```] y``` z](" + U + ")",
  "inline, code span containing backticks of other length": "![x `` `] ` `` z](" + U + ")",
  "inline, escaped backtick followed by code span": "![x \\\``] y` z](" + U + ")",
  "inline, unquoted HTML attribute": "![<a title=]>](" + U + ")",
  "inline, nested brackets": "![[a] b](" + U + ")",
  "inline, nested link with title containing ]": "![a [b](c \"d]\") e](" + U + ")",
  "inline, nested link with angle destination containing ]": "![a [b](<c]>) d](" + U + ")",
  "inline, nested reference link": "![a [b][r] `]`](" + U + ")\n\n[r]: /x",
  "inline, nested shortcut reference link": "![a [r] `]`](" + U + ")\n\n[r]: /x",
  "inline, nested image": "![a ![](b) `]`](" + U + ")",
  "inline, comment then code span": "![a <!-- b ] c --> `]`](" + U + ")",
  "full reference, nested link destination with ]": "![[a](https://x.example/])][ref]\n\n[ref]: " + U,
  "full reference, CDATA alt": "![<![CDATA[ ] ]]>][ref]\n\n[ref]: " + U,
  "full reference, PI alt, CRLF": "![<? ] ?>][ref]\r\n\r\n[ref]: " + U,
  "inline, heading": "# ![x `] y` z](" + U + ")",
  "inline, block quote lazy continuation": "> ![x `] y`\n z](" + U + ")",
};
for (const [label, p] of Object.entries(extra)) {
  test("A31-01 extra: " + label, () => assertBlocked(p, label));
}

test("A31 negative controls: non-remote images and literal text are not flagged", async () => {
  for (const p of [
    "![x `] y` z](/local/x.png)",
    "![[a] b](/local/x.png)",
    "![x `] y` z][ref]\n\n[ref]: /local/x.png",
    "[x `] y` z](" + U + ")",
    "text with ] and ` and <a title=\"]\"> nothing",
  ]) {
    assert.equal(hasRemoteImage(p), false, "not remote: " + JSON.stringify(p));
    const { out } = await runPeer(p);
    assert.ok(!(out._untrusted_flags || []).includes("remote_image"), "no flag: " + JSON.stringify(p));
  }
});
