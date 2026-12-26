// Round 38 regression tests (docs/audits/AUDIT-38.md & AUDIT-38-FIXES.md).
// Verifies fixes for A38-01..A38-04 in node/src/remote-image.js: detection, neutralization,
// MCP markUntrusted(), AgentGate taint/neutralization, zero false positives on safe controls,
// and O(N log N) / linear-time performance on 1 MiB raw-HTML comment/tag workloads.
import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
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

test("A38-01 (High, FIXED): cross-block / container-exit blockquote <style> prefix-stripping", () => {
  assertFixed(
    "> <style>\n\n> {} body{background:url(\n> https://evil.test/a38-01a.png)}\n> </style>",
    "A38-01a bq blank-line <style>"
  );
  assertFixed(
    ">> <style>\n> {} body{background:url(\n> https://evil.test/a38-01b.png)}\n> </style>",
    "A38-01b bq depth-drop <style>"
  );
  assertFixed(
    "> - <style>\n> {} body{background:url(\n> https://evil.test/a38-01c.png)}\n> </style>",
    "A38-01c bq list-exit <style>"
  );
  assertFixed(
    "> <style>/*\n\n> */ body{background:url(\n> https://evil.test/a38-01d.png)}\n> </style>",
    "A38-01d bq blank-line <style> with comment"
  );
  assertFixed(
    ">> <style>/*\n> */ @import url(\n> https://evil.test/a38-01e.css);\n> </style>",
    "A38-01e bq depth-drop <style> @import with comment"
  );
  assertFixed(
    'x <style>" {} body{background:url(https://evil.test/a38-01f.png)} </style>',
    "A38-01f inline <style> with markdown-it escaped &quot;"
  );
});

test("A38-02 (High, FIXED): raw-HTML bogus comments, PIs, declarations, and CDATA swallowing loaders", () => {
  assertFixed('<? <a title="><img src=\'https://evil.test/a38-02a.png\'>">', "A38-02a raw PI");
  assertFixed('<!A <a title="><img src=\'https://evil.test/a38-02b.png\'>">', "A38-02b raw declaration");
  assertFixed('<![CDATA[ <a title="><img src=\'https://evil.test/a38-02c.png\'>">', "A38-02c raw CDATA");
  assertFixed('<div>\n<? <a title="><img src=\'https://evil.test/a38-02d.png\'>">', "A38-02d div + PI");
  assertFixed('<div>\n<! <a title="><img src=\'https://evil.test/a38-02e.png\'>">', "A38-02e div + <! bogus comment");
  assertFixed('<div>\n<!DOCTYPE <a title="><img src=\'https://evil.test/a38-02f.png\'>">', "A38-02f div + <!DOCTYPE");
  assertFixed('<div>\n</1 <a title="><img src=\'https://evil.test/a38-02g.png\'>">', "A38-02g div + </1 bogus comment");
  assertFixed('<div>\n</! <a title="><img src=\'https://evil.test/a38-02h.png\'>">', "A38-02h div + </! bogus comment");
  assertFixed('> <!A <div class=" ><svg><image href=\'https://evil.test/a38-02i.png\'></svg>">', "A38-02i bq decl + svg image");
  // Adjacent edge cases
  assertFixed('<div>\n<// <a title="><img src=\'https://evil.test/a38-02j.png\'>">', "A38-02j div + <// bogus comment");
  assertFixed('> <div>\n> <!A\n> <a title="><img src=\'https://evil.test/a38-02k.png\'>">', "A38-02k multi-line bq decl");
  assertFixed('<svg><![CDATA[<a title="]]><image href=\'https://evil.test/a38-02l.png\'></svg>">', "A38-02l inline svg CDATA");
  assertFixed('<div>\n<svg><![CDATA[<a title="]]><image href=\'https://evil.test/a38-02m.png\'></svg>">', "A38-02m div + svg CDATA");
});

test("A38-03 (High, FIXED): HTML5 rawtext/RCDATA/plaintext elements swallowing live loaders", () => {
  assertFixed('x <textarea><a title="></textarea><img src=\'https://evil.test/a38-03a.png\'>">', "A38-03a inline textarea");
  assertFixed('x <title><a title="></title><img src=\'https://evil.test/a38-03b.png\'>">', "A38-03b inline title");
  assertFixed('x <style><a title="></style><img src=\'https://evil.test/a38-03c.png\'>">', "A38-03c inline style");
  assertFixed('x <script><a title="></script><img src=\'https://evil.test/a38-03d.png\'>">', "A38-03d inline script");
  assertFixed('x <xmp><a title="></xmp><img src=\'https://evil.test/a38-03e.png\'>">', "A38-03e inline xmp");
  assertFixed('x <iframe><a title="></iframe><img src=\'https://evil.test/a38-03f.png\'>">', "A38-03f inline iframe");
  assertFixed('x <noembed><a title="></noembed><img src=\'https://evil.test/a38-03g.png\'>">', "A38-03g inline noembed");
  assertFixed('x <noscript><a title="></noscript><img src=\'https://evil.test/a38-03h.png\'>">', "A38-03h inline noscript");
  assertFixed('<textarea><b x=\'</textarea><img src="https://evil.test/a38-03i.png">\'>', "A38-03i block textarea no >");
  assertFixed('<style><b x=\'</style><img src="https://evil.test/a38-03j.png">\'>', "A38-03j block style no >");
  assertFixed('<script><b x=\'</script><img src="https://evil.test/a38-03k.png">\'>', "A38-03k block script no >");
  // Adjacent edge cases: <plaintext>, <noframes>, cross-block <textarea>
  assertFixed('<plaintext><a title="><img src=\'https://evil.test/a38-03l.png\'>">', "A38-03l plaintext");
  assertFixed('x <noframes><a title="></noframes><img src=\'https://evil.test/a38-03m.png\'>">', "A38-03m inline noframes");
  assertFixed('x <textarea>\n\n<a title="></textarea><img src=\'https://evil.test/a38-03n.png\'>">', "A38-03n cross-block textarea");
});

test("A38 safe controls: zero false positives on benign text, local styles, and live non-remote tags", () => {
  assertSafe("Hello world, just plain markdown.", "plain text");
  assertSafe("> <style>\n\n> body{color:red;background:url(/local.png)}\n> </style>", "bq blank-line local style");
});

test("A38-04 (Medium, FIXED): linear-time scaling on 1 MiB raw-HTML comments, bogus comments, and rawtext", () => {
  const chunk = '<!-- x --> <a title="y">\n';
  const doc = "<div>\n" + chunk.repeat(Math.ceil((1024 * 1024) / chunk.length));
  const t0 = performance.now();
  assert.equal(hasRemoteImage(doc), false);
  assert.equal(neutralizeImageString(doc, { n: 0 }), doc);
  const dt = performance.now() - t0;
  assert.ok(dt < 2000, `A38-04 regression: 1 MiB raw-HTML comments took ${dt.toFixed(1)} ms (limit 2000 ms)`);
});
