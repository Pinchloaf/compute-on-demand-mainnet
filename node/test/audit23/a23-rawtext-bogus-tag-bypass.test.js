// AUDIT-23 regression tests: Round 23 fix for A23-01 in node/src/remote-image.js.
// A23-01: scanHtmlAt() skipped raw-text bodies (script, textarea, title, noscript, xmp) and <style> bodies based on the
// tag name only, so a bogus raw-text / <style> start tag (which markdown-it escapes as text) hid a live image after it.
// Fail-closed (owner decision): raw-text bodies are no longer skipped at all, and a <style> body is skipped only when the
// block is remote CSS (and therefore removed). All PoCs assert BLOCKED: flagged, neutralized, AgentGate remote_image flag
// + session taint, MCP markUntrusted remote_image flag.
import test from "node:test";
import assert from "node:assert/strict";
import { AgentGate } from "../../src/agent-gate.js";
import { markUntrusted } from "../../src/mcp.js";
import { hasRemoteImage, neutralizeImageString } from "../../src/remote-image.js";

const A = "https://attacker.example/x.png";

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
  assert.ok(!/https?:\/\/attacker\.example/.test(stripDefs(neut)), label + ": remote loader removed: " + JSON.stringify(neut));
  const { gate, out } = await runPeer(p);
  assert.ok(gate.taint, label + ": session tainted");
  assert.ok([].concat(gate.taint.flags || []).includes("remote_image"), label + ": taint includes remote_image");
  assert.ok((out._untrusted_flags || []).includes("remote_image"), label + ": AgentGate remote_image flag: " + JSON.stringify(out._untrusted_flags));
  assert.notEqual(out.result.text, p.replace(/\f/g, "\ufffd"), label + ": delivered text changed");
  assert.equal(hasRemoteImage(out.result.text), false, label + ": delivered text has no remote image");
  assert.ok(!/https?:\/\/attacker\.example/.test(stripDefs(out.result.text)), label + ": delivered text has no remote loader");
  const mcp = markUntrusted("run_job", { status: "Paid", result: { text: p } });
  assert.ok((mcp._untrusted_flags || []).includes("remote_image"), label + ": MCP remote_image flag: " + JSON.stringify(mcp._untrusted_flags));
}

const payloads = {
  "noscript + unclosed quote": '<noscript x="<img src="' + A + '"></noscript>',
  "noscript + unclosed quote, no close tag": '<noscript x="<img src="' + A + '">',
  "xmp + unclosed quote": '<xmp x="<img src="' + A + '"></xmp>',
  "inline style + unclosed quote": 'foo <style x="<img src="' + A + '"></style>',
  "inline style + single-quoted unclosed": "foo <style x='<img src=" + A + "></style>",
  "inline script + unclosed quote": 'foo <script x="<img src="' + A + '"><\/script>',
  "inline textarea + unclosed quote": 'foo <textarea x="<img src="' + A + '"></textarea>',
  "inline title + unclosed quote": 'foo <title x="<img src="' + A + '"></title>',
  "noscript + bare < (A20-01 shape)": '<noscript <img src="' + A + '"></noscript>',
  "inline style + bare < (A20-01 shape)": 'foo <style <img src="' + A + '"></style>',
  "inline style + invalid attribute name": 'foo <style 1x="a"><img src="' + A + '"></style>',
  "inline style + form feed": 'foo <style\fx="a"><img src="' + A + '"></style>',
  "noscript + slash": '<noscript/x <img src="' + A + '"></noscript>',
  "markdown image inside skipped body": '<noscript x="![a](' + A + ')</noscript>',
  "markdown reference image inside skipped body": '<xmp x="![q]</xmp>\n\n[q]: ' + A,
};

test("A23-01 control: a plain remote <img> is flagged and neutralized", async () => {
  const p = '<img src="' + A + '">';
  assert.equal(hasRemoteImage(p), true);
  const { gate, out } = await runPeer(p);
  assert.ok(gate.taint);
  assert.equal(hasRemoteImage(out.result.text), false);
  assert.ok(!/<img/i.test(out.result.text) && !/(?:https?:)?\/\/attacker\.example/.test(out.result.text));
});

test("A23-01 control: the A22-01 fix still blocks a non-raw-text bogus tag", async () => {
  const p = '<a b="<img src="' + A + '">';
  assert.equal(hasRemoteImage(p), true);
  assert.equal(hasRemoteImage(neutralizeImageString(p)), false);
});

for (const [label, p] of Object.entries(payloads)) {
  test("A23-01 (BLOCKED): " + label, async () => {
    await assertBlocked(p, label);
  });
}

test("A23-01 (BLOCKED, fail-closed): raw-text bodies are scanned, including valid <noscript> bodies", async () => {
  await assertBlocked('<noscript><img src="' + A + '"></noscript>', "valid_noscript_body");
  assert.equal(hasRemoteImage('<style>x{background:url(' + A + ')}</style>'), true);
});

test("A23-01 (BLOCKED): more raw-text / style variants", async () => {
  for (const [label, p] of [
    ["upper_style", 'foo <STYLE x="<img src="' + A + '"></STYLE>'],
    ["style_no_close", 'foo <style x="<img src="' + A + '">'],
    ["style_unquoted_bare_lt", 'foo <style x=<b <img src="' + A + '"></style>'],
    ["noscript_eq", '<noscript =x <img src="' + A + '"></noscript>'],
    ["noscript_quote_in_unquoted", '<noscript x=a"b <img src="' + A + '"></noscript>'],
    ["noscript_backtick", '<noscript x=' + "'" + String.fromCharCode(96) + "a" + "'" + ' <img src="' + A + '"></noscript>'],
    ["style_eq_gt", 'foo <style => <img src="' + A + '"></style>'],
    ["list_continuation", 'foo\n- bar <style x="<img src="' + A + '"></style>'],
    ["style_md_image", 'foo <style x="![a](' + A + ')</style>'],
    ["script_ref_image", 'foo <script x="![a][r]<\/script>\n\n[r]: ' + A],
    ["svg_image_in_style", 'foo <style x="<svg><image href=' + A + '/></svg></style>'],
    ["style_css_remote_then_img_after", '<style>a{}</style><img src="' + A + '">'],
    ["style_css_local_img_inside", 'foo <style><img src="' + A + '"></style>'],
    ["script_body_img", '<script>const x = "<img src=' + A + '>";<\/script>'],
    ["textarea_body_img", '<textarea><img src="' + A + '"></textarea>'],
    ["title_body_img", 'foo <title><img src="' + A + '"></title>'],
    ["xmp_body_md", '<xmp>![a](' + A + ')</xmp>'],
    ["script_remote_src", '<script src="' + A + '"><\/script>'],
    ["script_remote_href", '<svg><script href="' + A + '"><\/script></svg>'],
    ["script_remote_xlink", '<svg><script xlink:href="' + A + '"><\/script></svg>'],
    ["style_remote_css", '<style>body{background:url(' + A + ')}</style>'],
    ["style_remote_import", '<style>@import "' + A + '";</style>'],
    ["bang_reconstruction", '!foo <style x="<img src="' + A + '"></style>[x]\n\n[x]: ' + A],
    ["srcdoc_rawtext", '<iframe srcdoc="foo &lt;style x=&quot;<img src=&quot;' + A + '&quot;>&lt;/style>"></iframe>'],
  ]) await assertBlocked(p, label);
});

test("A23: <style> with remote CSS still neutralizes the whole block cleanly", () => {
  for (const p of ['<style>body{background:url(' + A + ')}</style>', "<style>@import url(" + A + ");</style><p>x</p>", '<style>a{background:url(' + A + ')}</style><img src="/local.png">']) {
    const o = neutralizeImageString(p, { n: 0 });
    assert.ok(!o.includes("<style") && !/(?:https?:)?\/\/attacker\.example/.test(o), p + " -> " + o);
    assert.equal(hasRemoteImage(o), false);
  }
  const neutStyle = neutralizeImageString('<style>body{background:url(' + A + ')}</style>', { n: 0 });
  assert.ok(!neutStyle.includes("<style") && !hasRemoteImage(neutStyle));
});

test("A23: benign controls are not over-flagged", async () => {
  for (const [label, p] of [
    ["style_local_css", "<style>body{background:url(/bg.png)}</style>"],
    ["style_local_then_text", "<style>a{color:red}</style><p>hello</p>"],
    ["noscript_local", '<noscript><img src="/local.png"></noscript>'],
    ["json", '{"text": "hello", "url": "https://example.com"}'],
    ["plain", "just text with https://example.com link"],
  ]) {
    assert.equal(hasRemoteImage(p), false, label + ": not flagged");
    assert.equal(neutralizeImageString(p, { n: 0 }), p, label + ": unchanged");
  }
});

test("A23: linear time on 1 / 2 / 4 MiB raw-text / style adversarial inputs", () => {
  const MiB = 1024 * 1024;
  const cases = {
    "repeated <style x=\"": (k) => '<style x="'.repeat(k / 10),
    "repeated <script>": (k) => "<script>".repeat(k / 8),
    "repeated <noscript>": (k) => "<noscript>".repeat(k / 10),
    "repeated <style>": (k) => "<style>".repeat(k / 7),
    "repeated <style></style>": (k) => "<style></style>".repeat(k / 15),
    "repeated <textarea>": (k) => "<textarea>".repeat(k / 10),
    "repeated <xmp a=": (k) => '<xmp a="'.repeat(k / 8),
    "repeated <title x=\"<x>": (k) => '<title x="<x>'.repeat(k / 13),
    "repeated <style>a{}</style>": (k) => "<style>a{}</style>".repeat(k / 18),
    "repeated remote style blocks": (k) => ("<style>a{background:url(" + A + ")}</style>").repeat(k / 60),
    "style then many </style": (k) => "<style>" + "</style".repeat(k / 7),
    "repeated <script> then <\/script>": (k) => "<script>".repeat(k / 16) + "<\/script>".repeat(k / 18),
  };
  for (const [name, fn] of Object.entries(cases)) {
    const times = [];
    for (const mult of [1, 2, 4]) {
      const s = fn(Math.floor(MiB * mult));
      const t0 = performance.now();
      const h = hasRemoteImage(s);
      const o = neutralizeImageString(s, { n: 0 });
      times.push(performance.now() - t0);
      if (h) assert.equal(hasRemoteImage(o), false, name + ": neutralized");
    }
    console.log("perf", name, times.map((x) => x.toFixed(0)).join(" / "), "ms");
    assert.ok(times[0] < 3000, name + " 1 MiB took " + times[0].toFixed(0) + " ms");
    assert.ok(times[2] < Math.max(200, times[0] * 8), name + " scaling " + times.map((x) => x.toFixed(0)).join("/"));
  }
});
