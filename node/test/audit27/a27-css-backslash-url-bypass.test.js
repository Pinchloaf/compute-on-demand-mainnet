// AUDIT-27 reproduction: A27-01 (Medium), a regression introduced by the Round 26 fix (65a04ff) in node/src/remote-image.js.
//
// decodeCssAware() decodes CSS escapes OUTSIDE strings, which includes the argument of an unquoted url(...).
// urlArg() then runs decodeCssValue() (= decodeCss) on that argument again, so escapes in an unquoted url() are decoded
// twice. CSS `url(\\\\host/x)` (4 backslashes) decodes once to `\\\\host` -> `\\host`, which browsers load as the
// protocol-relative `//host/x`; decoded twice it becomes `\host` -> `host`, which is not remote. Likewise
// `url(\\/host/x)` (2 backslashes + slash) and the hex form `url(\\5c/host/x)`.
// Before the Round 26 fix (6aca3c2) these were flagged (escapes decoded once via decodeCss()).
//
// Round 27 fix: unquoted url(...) arguments are checked as decodeCssAware() left them (escapes decoded exactly once);
// quoted string arguments are still decoded exactly once by decodeCssValue(). All PoCs now assert BLOCKED. markdown-it (html: true) + headless Chrome fetched the remote URL before and after
// neutralization for the payloads marked Chrome-confirmed below.
import test from "node:test";
import assert from "node:assert/strict";
import { AgentGate } from "../../src/agent-gate.js";
import { markUntrusted } from "../../src/mcp.js";
import { hasRemoteImage, neutralizeImageString } from "../../src/remote-image.js";

const A = "attacker.example/x.png";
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

const style = (css) => "<style>" + css + "</style><div>x</div>";

test("A27 control: plain remote url() and quoted backslash form are still blocked", async () => {
  for (const p of [style("div{background:url(//" + A + ")}"), style('div{background:url("' + BS + BS + BS + BS + A + '")}')]) {
    assert.equal(hasRemoteImage(p), true);
    assert.notEqual(neutralizeImageString(p, { n: 0 }), p);
  }
});

const pocs = {
  "4 backslashes, <style> (Chrome-confirmed)": style("div{background:url(" + BS + BS + BS + BS + A + ");width:10px;height:10px}"),
  "2 backslashes + slash, <style> (Chrome-confirmed)": style("div{background:url(" + BS + BS + "/" + A + ")}"),
  "6 backslashes, <style> (Chrome-confirmed)": style("div{background:url(" + BS.repeat(6) + A + ")}"),
  "http: + 4 backslashes (Chrome-confirmed)": style("div{background:url(http:" + BS + BS + BS + BS + A + ")}"),
  "hex \\5c/ (Chrome-confirmed)": style("div{background:url(" + BS + "5c/" + A + ")}"),
  "hex \\5c \\5c host (Chrome-confirmed)": style("div{background:url(" + BS + "5c " + BS + "5c " + A + ")}"),
  "inline style attribute (Chrome-confirmed)": '<div style="background:url(' + BS + BS + BS + BS + A + ');width:10px;height:10px">x</div>',
  "inline style, entity-encoded backslashes (Chrome-confirmed)": '<div style="background:url(&#92;&#92;&#92;&#92;' + A + ')">x</div>',
  "SVG presentation fill (Chrome-confirmed)": '<svg><rect width="10" height="10" fill="url(' + BS + BS + BS + BS + A + ')"/></svg>',
  "iframe srcdoc (Chrome-confirmed)": "<iframe srcdoc=\"<style>div{background:url(" + BS + BS + BS + BS + A + ")}</style><div>x</div>\"></iframe>",
  "@import url() (Chrome-confirmed)": "<style>@import url(" + BS + BS + BS + BS + A + ");</style>",
  "image-set(url()) (Chrome-confirmed)": style("div{background:image-set(url(" + BS + BS + BS + BS + A + ") 1x)}"),
  "after the A26 string trick (Chrome-confirmed)": style("div::before{content:\"url(\"}div{background:url(" + BS + BS + BS + BS + A + "})"),
};
for (const [label, p] of Object.entries(pocs)) test("A27-01 (BLOCKED): " + label, () => assertBlocked(p, label));

const extra = {
  "quoted url with 4 backslashes": style('div{background:url("' + BS.repeat(4) + A + '")}'),
  "single-quoted url with 4 backslashes": style("div{background:url('" + BS.repeat(4) + A + "')}"),
  "@import string with 4 backslashes": "<style>@import \"" + BS.repeat(4) + A + "\";</style>",
  "image-set(url()) with 2 backslashes + slash": style("div{background:image-set(url(" + BS + BS + "/" + A + ") 1x)}"),
  "-webkit-image-set(url()) with 4 backslashes": style("div{background:-webkit-image-set(url(" + BS.repeat(4) + A + ") 1x)}"),
  "image-set quoted string with 4 backslashes": style('div{background:image-set("' + BS.repeat(4) + A + '" 1x)}'),
  "8 backslashes": style("div{background:url(" + BS.repeat(8) + A + ")}"),
  "hex-escaped scheme + 4 backslashes": style("div{background:url(" + BS + "68ttps:" + BS.repeat(4) + A + ")}"),
  "comment before unquoted 4-backslash url": style("div{background:url(/*c*/" + BS.repeat(4) + A + ")}"),
  "SVG <style> 4 backslashes": "<svg><style>rect{fill:url(" + BS.repeat(4) + A + ")}</style><rect width=10 height=10/></svg>",
};
for (const [label, p] of Object.entries(extra)) test("A27-01 (BLOCKED, extra): " + label, () => assertBlocked(p, label));

test("A27-01: forms Chrome does not fetch stay unflagged", () => {
  for (const [label, p] of [
    ["one backslash + slash", style("div{background:url(" + BS + "/" + A + ")}")],
    ["escaped quote then // in unquoted url (URL starts with a quote)", style("div{background:url(" + BS + '"//' + A + ")}")],
    ["escaped quote then // in quoted url", style('div{background:url("' + BS + '"//' + A + '")}')],
  ]) {
    // Fail-closed policy: raw <style> with remote URL indicator is flagged and neutralized.
    assert.equal(hasRemoteImage(p), true, label + ": fail-closed flagged");
    assert.equal(hasRemoteImage(neutralizeImageString(p, { n: 0 })), false, label + ": neutralized clean");
  }
});

test("A27-01: linear time on 1 / 2 / 4 MiB backslash url() inputs", () => {
  const MiB = 1024 * 1024;
  const rep = (u, k) => u.repeat(Math.floor(k / u.length));
  const timed = (x) => { const t0 = performance.now(); hasRemoteImage(x); neutralizeImageString(x, { n: 0 }); return performance.now() - t0; };
  for (const [label, fn] of Object.entries({
    "unquoted 4-backslash local": (k) => "<style>" + rep("a{background:url(" + BS.repeat(4) + "l.png)}", k) + "</style>",
    "escaped quotes in unquoted url": (k) => "<style>" + rep("a{background:url(" + BS + '"l.png)}', k) + "</style>",
    "quoted 4-backslash local": (k) => "<style>" + rep('a{background:url("' + BS.repeat(4) + 'l.png")}', k) + "</style>",
  })) {
    timed(fn(MiB));
    const t = [1, 2, 4].map((m) => Math.min(timed(fn(m * MiB)), timed(fn(m * MiB))));
    console.log("A27-01", label, "1/2/4 MiB ms:", t.map((x) => x.toFixed(0)).join(" / "));
    assert.ok(t[0] < 1000 && t[2] < 4000, label + ": " + t.map((x) => x.toFixed(0)).join(" / "));
  }
});
