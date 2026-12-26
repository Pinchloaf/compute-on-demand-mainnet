// AUDIT-35 regression suite: A35-01..A35-03 (High), A35-04..A35-06 (Medium), and fuzz-discovered edge cases.
//
// Asserts that every Round 35 payload and variant is detected by hasRemoteImage(), neutralized by
// neutralizeImageString(), flagged and session-tainted by AgentGate, and flagged by MCP markUntrusted(),
// with 0 false positives on benign controls.
// See docs/audits/AUDIT-35.md and docs/audits/AUDIT-35-FIXES.md.

import test from "node:test";
import assert from "node:assert/strict";
import { hasRemoteImage, neutralizeImageString } from "../../src/remote-image.js";
import { AgentGate } from "../../src/agent-gate.js";
import { markUntrusted } from "../../src/mcp.js";

const U = "https://attacker.example/a35.png";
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
  assert.equal(hasRemoteImage(p), true, label + ": must be detected by hasRemoteImage()");
  const cnt = { n: 0 };
  const neut = neutralizeImageString(p, cnt);
  assert.notEqual(neut, p, label + ": must be modified by neutralizeImageString()");
  assert.ok(cnt.n >= 1, label + ": neutralize count >= 1");
  assert.equal(hasRemoteImage(neut), false, label + ": neutralized output must have no remaining remote image");
  const { gate, out } = await runPeer(p);
  assert.notEqual(out.result.text, p, label + ": AgentGate must neutralize payload");
  assert.ok((out._untrusted_flags || []).includes("remote_image"), label + ": AgentGate must set remote_image flag");
  assert.ok([].concat((gate.taint && gate.taint.flags) || []).includes("remote_image"), label + ": session must be tainted");
  assert.ok(mcpFlags(p).includes("remote_image"), label + ": MCP markUntrusted must set remote_image flag");
}

function assertBenign(p, label) {
  assert.equal(hasRemoteImage(p), false, label + ": benign input must not trigger hasRemoteImage()");
  const cnt = { n: 0 };
  assert.equal(neutralizeImageString(p, cnt), p, label + ": benign input must remain unchanged");
  assert.equal(cnt.n, 0, label + ": benign neutralize count must be 0");
  assert.ok(!mcpFlags(p).includes("remote_image"), label + ": benign input must not set MCP remote_image flag");
}

test("A35 control: plain markdown image and HTML <img> controls are detected and neutralized", async () => {
  await assertFixed("![a](" + U + ")", "control_md");
  await assertFixed('<img src="' + U + '">', "control_html");
});

test("A35-01 (High): multi-line HTML loader tags inside blockquotes are detected and neutralized", async () => {
  await assertFixed('> <img\n> src="' + U + '">', "A35-01a_bq_html_img");
  await assertFixed('> <div\n> style="background:url(' + U + ')">x</div>', "A35-01b_bq_div_style");
  await assertFixed('> <svg><image\n> href="' + U + '"/></svg>', "A35-01c_bq_svg_image");
  await assertFixed('> <video\n> poster="' + U + '"></video>', "A35-01d_bq_video_poster");
  await assertFixed('- > <img\n  > src="' + U + '">', "A35-01e_list_bq_html_img");
  await assertFixed('> <picture><source\n> srcset="' + U + ' 1x"><img src="local.png"></picture>', "A35-01f_bq_picture_source");
  await assertFixed('> <iframe\n> src="' + U + '"></iframe>', "A35-01g_bq_iframe");
  await assertFixed('> > <img\n> > src="' + U + '">', "A35-01h_nested_bq_html_img");
  await assertFixed('> <img\r\n> src="' + U + '">', "A35-01i_crlf_bq_html_img");
  await assertFixed('> <div style="background:\n> url(' + U + ')">x</div>', "A35-01j_quoted_attr_nl_bq");
  await assertFixed('> > <img\n\t>     >src="' + U + '">', "A35-01k_indented_nested_bq_html");
});

test("A35-02 (High): multi-line Markdown inline image destinations and titles inside blockquotes are detected and neutralized", async () => {
  await assertFixed("> ![a](\n> " + U + ")", "A35-02a_bq_md_dest");
  await assertFixed("> ![a](\n> <" + U + ">)", "A35-02b_bq_md_angle_dest");
  await assertFixed('> ![a](' + U + '\n> "t")', "A35-02c_bq_md_title");
  await assertFixed("> ![a](" + U + "\n> )", "A35-02d_bq_md_close");
  await assertFixed("> > ![a](\n> > " + U + ")", "A35-02e_nested_bq_md_dest");
  await assertFixed("- > ![a](\n  > " + U + ")", "A35-02f_list_bq_md_dest");
  await assertFixed("> ![a](\r\n> " + U + ")", "A35-02g_crlf_bq_md_dest");
});

test("A35-03 (High): markdown-it skipHtmlSpecial quirk after failed label scan is handled", async () => {
  await assertFixed("[<!--![x](" + U + ")--><!--]", "A35-03a_comment");
  await assertFixed("[<?![x](" + U + ")?><!--]", "A35-03b_pi");
  await assertFixed("[<!A ![x](" + U + ")><!--]", "A35-03c_decl");
  await assertFixed("[<![CDATA[![x](" + U + ")]]><!--]", "A35-03d_cdata");
  await assertFixed("![<!--![x](" + U + ")--><!--]", "A35-03e_img_comment");
  await assertFixed("![<!-- ] -->](" + U + ") <!--", "A35-03f_valid_img_before_unclosed");
});

test("A35-04 (Medium): boolean HTML attribute before another attribute in htmlTagEndStr() is handled", async () => {
  await assertFixed('<a b c="' + BT + '"> ![img](' + U + ") " + BT, "A35-04a_inline");
  await assertFixed('> <a b\n> c="' + BT + '"> ![img](' + U + ") " + BT, "A35-04b_blockquote");
  await assertFixed('<span disabled data-x="' + BT + '"> ![img](' + U + ") " + BT, "A35-04c_disabled_attr");
});

test("A35-05 (Medium): HTML5 whitespace entities and >8-digit numeric entities are decoded in unescapeMdUrl()", async () => {
  for (const ent of ["emsp13", "emsp14", "numsp", "puncsp", "hairsp"]) {
    await assertFixed("[a](&" + ent + ";javascript:" + BT + ") " + BT + " ![img](" + U + ") " + BT, "A35-05_" + ent);
  }
  await assertFixed("[r]: &hairsp;javascript:x\n\n[r][r](" + BT + ") ![img](" + U + ") " + BT, "A35-05_hairsp_refdef");
  await assertFixed("[a](&#x00000006a;avascript:" + BT + ") " + BT + " ![img](" + U + ") " + BT, "A35-05_9digit_hex");
  await assertFixed("[a](&#000000106;avascript:" + BT + ") " + BT + " ![img](" + U + ") " + BT, "A35-05_9digit_dec");
  await assertFixed("[a](&#000000011;javascript:" + BT + ") " + BT + " ![img](" + U + ") " + BT, "A35-05_9digit_vt");
});

test("A35-06 (Medium): indented code block after GFM table is split from following paragraph", async () => {
  await assertFixed("> a | b\n> --- | ---\n    x " + BT + "\n![x](" + U + ") " + BT, "A35-06a_spaces");
  await assertFixed(">\ta | b\n> --- | ---\n\tx " + BT + "\n![x](" + U + ") " + BT, "A35-06b_tab");
  await assertFixed("a | b\n--- | ---\n    x " + BT + "\n![x](" + U + ") " + BT, "A35-06c_top_level_table");
  await assertFixed("> a | b\n> --- | ---\n>     x " + BT + "\n> ![x](" + U + ") " + BT, "A35-06d_inside_bq_table");
});

test("A35 fuzz-discovered edge cases: cross-block link tail and indented open-blockquote continuation", async () => {
  await assertFixed('[](![](' + U + ')\n>"")', "A35-fuzz01_link_cross_bq");
  await assertFixed("  > a " + BT + " ![x](" + U + ")\n        > <pre>\n  > " + BT, "A35-fuzz02_open_bq_indented");
});

test("A35 benign controls: safe markdown/HTML produces zero false positives", () => {
  assertBenign('> <img\n> src="local.png" alt="ok">', "benign_bq_local_img");
  assertBenign("> ![a](\n> ./local.png\n> \"title\")", "benign_bq_local_md");
  assertBenign('<a b c="safe">hello</a>', "benign_bool_attr");
  assertBenign("> a | b\n> --- | ---\n    code\nplain text", "benign_bq_table_code");
});
