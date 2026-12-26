// AUDIT-22 regression tests: Round 22 fix for A22-01 in node/src/remote-image.js.
// A22-01: an unclosed quoted attribute value in a tag swallowed a following live image. markdown-it only passes a tag
// through as raw HTML when it matches the CommonMark tag grammar; otherwise the "<" is escaped as text and the inner
// <img> / markdown image is live. parseTag() now ends such a bogus tag right after its "<" so the content is rescanned.
// All PoCs assert BLOCKED (flagged, neutralized, AgentGate remote_image flag + session taint, delivered text inert).
import test from "node:test";
import assert from "node:assert/strict";
import { AgentGate } from "../../src/agent-gate.js";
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
  const flags = out._untrusted_flags || (out.result && out.result._untrusted_flags) || [];
  assert.ok(flags.includes("remote_image"), label + ": remote_image flag set: " + JSON.stringify(flags));
  assert.notEqual(out.result.text, p, label + ": delivered text changed");
  assert.equal(hasRemoteImage(out.result.text), false, label + ": delivered text has no remote image");
  assert.ok(!/https?:\/\/attacker\.example/.test(stripDefs(out.result.text)), label + ": delivered text has no remote loader: " + JSON.stringify(out.result.text));
}

const payloads = {
  "double-quoted unclosed attr before <img>": '<a b="<img src="' + A + '">',
  "single-quoted unclosed attr before <img>": "<a b='<img src=" + A + ">",
  "end tag with unclosed attr": '</a b="<img src=' + A + '>',
  "newline between unclosed attr and <img>": '<a b="\n<img src=' + A + '>',
  "code span closes nothing": "`<a b=\"`<img src=" + A + ">",
  "markdown image after unclosed attr": 'text <span x="![a](' + A + ') y',
};

test("A22-01 control: a plain remote <img> is flagged and neutralized", async () => {
  const p = '<img src="' + A + '">';
  assert.equal(hasRemoteImage(p), true);
  const { gate, out } = await runPeer(p);
  assert.ok(gate.taint);
  assert.equal(hasRemoteImage(out.result.text), false);
  assert.ok(!/<img/i.test(out.result.text) && !/(?:https?:)?\/\/attacker\.example/.test(out.result.text));
});

for (const [label, p] of Object.entries(payloads)) {
  test("A22-01 (BLOCKED): " + label, async () => {
    await assertBlocked(p, label);
  });
}

test("A22-01 negative: when the quote closes before the <img>, the image is still caught", async () => {
  const p = '<a b="x"><img src="' + A + '">';
  assert.equal(hasRemoteImage(p), true);
  assert.equal(hasRemoteImage(neutralizeImageString(p)), false);
});

test("A22-01 (BLOCKED): more unclosed-quote variants", async () => {
  for (const [label, p] of [
    ["style_url_dq_interaction", '<a b="<div style="background:url(' + A + ')">'],
    ["style_attr_unclosed", '<a b="<div style=\'background:url(' + A + ')\'>'],
    ["svg_image_href", '<a b="<svg><image href=' + A + '></svg>'],
    ["svg_image_xlink", '<span t=\'<image xlink:href="' + A + '"/>'],
    ["quote_mismatch", '<a b="<img src=\'' + A + '\'>'],
    ["gt_before_img", '<a b="x> <img src=' + A + '>'],
    ["bogus_comment_prefix", '<a b="<!-- <img src=' + A + '>'],
    ["later_quote_after_img", '<a b="<img src=' + A + '> and "quoted"'],
    ["md_reference", '<a b="![a][r] y\n\n[r]: ' + A],
    ["md_collapsed_reference", '<a b="![r][] y\n\n[r]: ' + A],
    ["md_shortcut_reference", '<a b="![r] y\n\n[r]: ' + A],
    ["md_image_single_quote", 'text <span x=\'![a](' + A + ') y'],
    ["crlf_newline", '<a b="\r\n<img src=' + A + '>'],
    ["attr_without_value_chain", '<a b="<c d="<img src=' + A + '>'],
    ["self_closing_bogus", '<a b="<img src=' + A + ' />'],
    ["iframe_srcdoc", '<a b="<iframe srcdoc=\'<img src=' + A + '>\'>'],
    ["base_href", '<a b="<base href=https://attacker.example/><img src=p.png>'],
    ["link_stylesheet", '<a b="<link rel=stylesheet href=' + A + '>'],
    ["bang_reconstruction", '!<a b="<img src=' + A + '>[x]\n\n[x]: ' + A],
    ["picture_source", '<a b="<picture><source srcset="' + A + '"><img src=x.png></picture>'],
    ["video_poster", '<a b="<video poster=' + A + '>'],
    ["input_image", '<a b="<input type=image src=' + A + '>'],
    ["declaration_like", '<a b="<!x <img src=' + A + '>'],
    ["unclosed_quote_at_eof_no_gt", '<a b="<img src="' + A + '"'],
  ]) await assertBlocked(p, label);
});

test("A22-01 negative: benign non-remote HTML tags remain unflagged (fail-closed on raw HTML + remote URL)", async () => {
  for (const [label, p] of [
    ["valid_self_closing", '<br/>'],
    ["valid_close_tag", '</a >'],
  ]) {
    assert.equal(hasRemoteImage(p), false, label + ": not flagged");
    assert.equal(neutralizeImageString(p), p, label + ": unchanged");
    const { gate } = await runPeer(p);
    assert.ok(!gate.taint, label + ": not tainted");
  }
  // still caught: closed quote before the image
  await assertBlocked('<a b=\'x\'><img src=\'' + A + '\'>', "sq_closed_before");
  await assertBlocked('<a b="x"/> <img src="' + A + '">', "selfclosed_before");
});

test("A22: linear time on 1 / 2 / 4 MiB unclosed-quote adversarial inputs", () => {
  const MiB = 1024 * 1024;
  const cases = {
    "repeated <a b=\"": (k) => '<a b="'.repeat(k / 6),
    "repeated <a b=\"<x>": (k) => '<a b="<x>'.repeat(k / 9),
    "repeated <a b=\"<img ": (k) => '<a b="<img '.repeat(k / 11),
    "repeated <a b=\"<x>\">": (k) => '<a b="<x>">'.repeat(k / 11),
    "repeated <a b='<a b='": (k) => "<a b='<a b='".repeat(k / 12),
    "repeated <a b=\"x": (k) => '<a b="x'.repeat(k / 7),
    "nested open then one close": (k) => '<a b="'.repeat(k / 6) + '">',
    "repeated <a b=\"![a](": (k) => '<a b="![a]('.repeat(k / 11),
    "many unclosed before remote img": (k) => '<a b="'.repeat(k / 6) + '<img src="' + A + '">',
    "repeated </a b=\"": (k) => '</a b="'.repeat(k / 7),
    "repeated <a  b = \"": (k) => '<a  b = "'.repeat(k / 9),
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
    // linear: 4 MiB should take well under 8x the 1 MiB time (quadratic would be ~16x)
    assert.ok(times[2] < Math.max(200, times[0] * 8), name + " scaling " + times.map((x) => x.toFixed(0)).join("/"));
  }
});
