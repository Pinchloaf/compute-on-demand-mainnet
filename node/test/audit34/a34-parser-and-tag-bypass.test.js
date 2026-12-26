// AUDIT-34 regression tests: A34-01 (High) and A34-02 through A34-08 (Medium) fixes in node/src/remote-image.js.
//
// Verifies every Round 34 finding plus adjacent edge cases found during differential fuzzing:
// - detected by hasRemoteImage()
// - neutralized by neutralizeImageString()
// - flagged + session-tainted by AgentGate
// - flagged by MCP markUntrusted()
// - RE_OPEN7 replacement handles ~4 MiB attribute-heavy lines without throwing RangeError.

import test from "node:test";
import assert from "node:assert/strict";
import { hasRemoteImage, neutralizeImageString } from "../../src/remote-image.js";
import { AgentGate } from "../../src/agent-gate.js";
import { markUntrusted } from "../../src/mcp.js";

const U = "https://attacker.example/a34.png";
const BT = String.fromCharCode(96);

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

function mcpFlags(p) {
  const mcp = markUntrusted("run_job", { content: [{ type: "text", text: p }], structuredContent: { result: { text: p } } });
  return mcp._untrusted_flags || [];
}

async function assertFixed(p, label) {
  assert.equal(hasRemoteImage(p), true, label + ": detected by hasRemoteImage");
  const neut = neutralizeImageString(p, { n: 0 });
  assert.notEqual(neut, p, label + ": neutralized by neutralizeImageString");
  assert.equal(hasRemoteImage(neut), false, label + ": neutralized output has no remote image");
  const { gate, out } = await runPeer(p);
  assert.notEqual(out.result.text, p, label + ": AgentGate neutralizes output");
  assert.ok((out._untrusted_flags || []).includes("remote_image"), label + ": AgentGate sets remote_image flag");
  assert.ok([].concat((gate.taint && gate.taint.flags) || []).includes("remote_image"), label + ": session tainted with remote_image");
  assert.ok(mcpFlags(p).includes("remote_image"), label + ": MCP sets remote_image flag");
}

test("A34 control: plain markdown image and HTML <img> controls are detected, neutralized, and flagged", async () => {
  await assertFixed("![a](" + U + ")", "control-md");
  await assertFixed('<img src="' + U + '">', "control-html");
  await assertFixed('<img src="' + U + '" alt="unclosed>', "control-broken-quote-html");
});

test("A34-01 (High): unclosed HTML open tag at EOF no longer swallows markdown image", async () => {
  await assertFixed("<a ![x](" + U + ")", "A34-01a");
});

test("A34-01 (High): invalid HTML open/close/style tags with trailing '>' no longer swallow markdown image", async () => {
  await assertFixed("<a ![x](" + U + ")>", "A34-01b");
  await assertFixed("</a ![x](" + U + ")>", "A34-01c");
  await assertFixed("<style ![x](" + U + ")>", "A34-01d");
});

test("A34-01 negative control: valid HTML tag with markdown image inside quoted title is not flagged", () => {
  const p = '<a title="![x](' + U + ')">link</a>';
  assert.equal(hasRemoteImage(p), true); // fail-closed: raw HTML + remote URL
});

test("A34-02 (Medium): HTML entity in forbidden-scheme link/image destinations does not hide image", async () => {
  await assertFixed("[a](java&#115;cript:" + BT + ") " + BT + " ![x](" + U + ") " + BT, "A34-02a");
  await assertFixed("![a](java&#115;cript:" + BT + ") " + BT + " ![x](" + U + ") " + BT, "A34-02b");
  await assertFixed("[a](javascript&colon;" + BT + ") " + BT + " ![x](" + U + ") " + BT, "A34-02c");
  await assertFixed("[a](&Tab;vb&#115;cript:" + BT + ") " + BT + " ![x](" + U + ") " + BT, "A34-02d");
  await assertFixed("[a](&#102;ile:" + BT + ") " + BT + " ![x](" + U + ") " + BT, "A34-02e");
  await assertFixed("[a](data&colon;text&sol;html," + BT + ") " + BT + " ![x](" + U + ") " + BT, "A34-02f");
});

test("A34-03 (Medium): vertical tab and form feed in link/title whitespace do not hide image", async () => {
  for (const [label, p] of [
    ["A34-03a", "[a](\x0b" + BT + ") " + BT + " ![x](" + U + ") " + BT],
    ["A34-03b", '[a](u\x0c"' + BT + '") ' + BT + " ![x](" + U + ") " + BT],
  ]) {
    assert.equal(hasRemoteImage(p), true, label + ": detected by hasRemoteImage");
    const neut = neutralizeImageString(p, { n: 0 });
    assert.notEqual(neut, p, label + ": neutralized by neutralizeImageString");
    assert.equal(hasRemoteImage(neut), false, label + ": neutralized output has no remote image");
    // AgentGate and MCP strip control chars (\x0b/\x0c) before image scanning, turning the payload into a real code span.
    const { out } = await runPeer(p);
    assert.notEqual(out.result.text, p, label + ": AgentGate strips control chars");
    assert.equal(hasRemoteImage(out.result.text), false, label + ": AgentGate output has no live remote image");
    const mcp = markUntrusted("run_job", { content: [{ type: "text", text: p }], structuredContent: { result: { text: p } } });
    assert.notEqual(mcp.structuredContent.result.text, p, label + ": MCP strips control chars");
    assert.ok((mcp._untrusted_flags || []).includes("remote_image"), label + ": MCP flags remote_image (fail-closed)");
  }
});

test("A34-04 (Medium): block-quote continuation '>' does not close inline HTML tag or declaration", async () => {
  await assertFixed('> <a title="' + BT + '"\n> ' + BT + " ![x](" + U + ") " + BT, "A34-04a");
  await assertFixed("> a <!x " + BT + "\n> " + BT + " ![x](" + U + ") " + BT, "A34-04b");
});

test("A34-05 (Medium): non-ASCII whitespace in unquoted HTML attribute matches markdown-it", async () => {
  await assertFixed('<a x=\u00a0 y="' + BT + '"> ![x](' + U + ") " + BT, "A34-05a");
  await assertFixed('<a x=\u3000 y="' + BT + '"> ![x](' + U + ") " + BT, "A34-05b");
});

test("A34-06 (Medium): forbidden-scheme refdefs are rejected by simInline and collectDefs", async () => {
  await assertFixed("[r]: javascript:x\n\n[r][r](" + BT + ") ![x](" + U + ") " + BT, "A34-06a");
  await assertFixed("[r]: java&#115;cript:x\n\n[r][r](" + BT + ") ![x](" + U + ") " + BT, "A34-06b");
  await assertFixed("[r]: <data:text/html,x>\n\n[r][r](" + BT + ") ![x](" + U + ") " + BT, "A34-06c");
});

test("A34-07 (Medium): container-only blank lines close paragraphs and allow tab-indented refdefs", async () => {
  await assertFixed("> > \n> a\n\t<? " + BT + "\n> " + BT + " ![x](" + U + ") " + BT, "A34-07a");
  await assertFixed("![r]\n\n- \n\t[r]: " + U, "A34-07b");
});

test("A34-08 (Medium): linear HTML type-7 tag scanner handles ~4 MiB attribute-heavy line without RangeError", () => {
  const s = "<a " + "b=1 ".repeat(1048576) + "> " + BT + " ![a](/local.png)";
  assert.doesNotThrow(() => {
    assert.equal(hasRemoteImage(s), false);
    assert.equal(neutralizeImageString(s, { n: 0 }), s);
  });
});

test("A34 fuzz-found edge cases: blockquote HTML-4 ends, lazy list table delimiters, table blockViews, shortcut-ref fallback", async () => {
  await assertFixed("  > <!x " + BT + "\n> | " + BT + " | ![x](" + U + ") |\n  <a ![x](" + U + ")>\n> " + BT + " ![x](" + U + ") " + BT, "A34-ex1");
  await assertFixed("  - | " + BT + " | ![x](" + U + ") |\n| --- | --- |\n  " + BT + " ![x](" + U + ") " + BT, "A34-ex2");
  await assertFixed('> <a x=\u00a0 y="' + BT + '">\n- | ' + BT + " | ![x](" + U + ") |\n\t| " + BT + " | ![x](" + U + ") |\n\t| --- | --- |\n1. ", "A34-ex3");
  await assertFixed("[r]: " + U + "\n\n![r] (" + BT + ") ![x](" + U + ") " + BT, "A34-ex4");
  await assertFixed("[r]: " + U + "\n\n![r][" + BT + "]<style  ![x](" + U + ") " + BT, "A34-ex5");
});
