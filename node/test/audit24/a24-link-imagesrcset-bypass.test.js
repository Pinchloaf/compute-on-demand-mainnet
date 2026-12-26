// AUDIT-24 regression tests: Round 24 fix for A24-01 in node/src/remote-image.js.
// A24-01: <link rel=preload as=image imagesrcset="..."> loads a remote image, but tagRemote() only checked href on <link>,
// so the scanner missed imagesrcset. Fixed: <link> now also checks imagesrcset as a srcset (regardless of rel/as,
// fail-closed). All PoCs are flipped to assert BLOCKED: flagged, neutralized, AgentGate remote_image flag + session
// taint, MCP markUntrusted remote_image flag. See docs/audits/AUDIT-24-FIXES.md.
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

const payloads = {
  "plain": '<link rel=preload as=image imagesrcset="' + A + ' 1x">',
  "upper case": '<LINK REL=PRELOAD AS=IMAGE IMAGESRCSET="' + A + ' 2x">',
  "single quotes, inline": "foo <link rel='preload' as='image' imagesrcset='" + A + " 1x'> bar",
  "unquoted": "<link rel=preload as=image imagesrcset=" + A + ">",
  "type + media": '<link rel=preload as=image type=image/png media=all imagesrcset="' + A + ' 1x">',
  "rel list": '<link rel="preload prefetch" as=image imagesrcset="' + A + ' 1x">',
  "local href + remote imagesrcset": '<link rel=preload as=image href="local.png" imagesrcset="' + A + ' 1x">',
  "entity-encoded scheme": '<link rel=preload as=image imagesrcset="&#104;ttps://attacker.example/x.png 1x">',
  "protocol-relative": '<link rel=preload as=image imagesrcset="//attacker.example/x.png 1x">',
  "blockquote": '> <link rel=preload as=image imagesrcset="' + A + ' 1x">',
  "inside iframe srcdoc": "<iframe srcdoc=\"&lt;link rel=preload as=image imagesrcset='" + A + " 1x'&gt;\"></iframe>",
  "after non-remote style": 'foo <style>a{}</style> <link rel=preload as=image imagesrcset="' + A + ' 1x">',
  // extra variants
  "behind A22 bogus prefix": "<a b=\"<link rel=preload as=image imagesrcset='" + A + " 1x'>",
  "local first candidate, remote second": '<link rel=preload as=image imagesrcset="local.png 1x, ' + A + ' 2x">',
  "width descriptors": '<link rel=preload as=image imagesrcset="' + A + ' 480w, local.png 800w">',
  "entity-encoded tab": '<link rel=preload as=image imagesrcset="ht&#9;tps://attacker.example/x.png 1x">',
  "numeric entity leading zeros": '<link rel=preload as=image imagesrcset="&#x00000068;ttps://attacker.example/x.png 1x">',
  "self-closing": '<link rel=preload as=image imagesrcset="' + A + ' 1x" />',
  "newline between attributes": '<link\nrel=preload\nas=image\nimagesrcset="' + A + ' 1x">',
  "imagesrcset without rel": '<link imagesrcset="' + A + '">',
};

test("A24-01 control: <link rel=preload as=image href=remote> is flagged and neutralized", async () => {
  const p = '<link rel=preload as=image href="' + A + '">';
  assert.equal(hasRemoteImage(p), true);
  assert.equal(hasRemoteImage(neutralizeImageString(p)), false);
});

for (const [label, p] of Object.entries(payloads)) {
  test("A24-01 (BLOCKED): " + label, async () => {
    await assertBlocked(p, label);
  });
}

test("A24-01: benign <link> controls are not over-flagged", () => {
  for (const [label, p] of [
    ["local imagesrcset", '<link rel=preload as=image imagesrcset="local.png 1x, /b.png 2x">'],
    ["local stylesheet", '<link rel=stylesheet href="/style.css">'],
    ["local icon", '<link rel="icon" href="favicon.ico">'],
    ["relative imagesrcset + imagesizes", '<link rel=preload as=image imagesrcset="./a.png 480w, ../b.png 800w" imagesizes="100vw">'],
    ["data imagesrcset", '<link rel=preload as=image imagesrcset="data:image/png;base64,AAAA 1x">'],
    ["plain text", "imagesrcset is an attribute name, see https://example.com"],
  ]) {
    assert.equal(hasRemoteImage(p), false, label + ": not flagged");
    assert.equal(neutralizeImageString(p, { n: 0 }), p, label + ": unchanged");
  }
});

test("A24-01: existing <link href> behaviour is preserved", () => {
  // Any remote <link href> was already flagged before this fix (including rel=canonical); unchanged.
  assert.equal(hasRemoteImage('<link rel=canonical href="' + A + '">'), true);
  assert.equal(hasRemoteImage('<link rel=stylesheet href="' + A + '">'), true);
});

test("A24-01: linear time on 1 / 2 / 4 MiB repeated <link imagesrcset>", () => {
  const MiB = 1024 * 1024;
  const rep = (u, k) => u.repeat(Math.floor(k / u.length));
  for (const [label, fn] of Object.entries({
    "local": (k) => rep('<link rel=preload as=image imagesrcset="a.png 1x, b.png 2x">', k),
    "remote": (k) => rep('<link rel=preload as=image imagesrcset="' + A + ' 1x">', k),
    "unclosed": (k) => rep('<link imagesrcset="a.png 1x, ', k),
  })) {
    const t = [1, 2, 4].map((m) => { const s = fn(m * MiB); const t0 = performance.now(); hasRemoteImage(s); neutralizeImageString(s, { n: 0 }); return performance.now() - t0; });
    console.log("A24-01", label, "1/2/4 MiB ms:", t.map((x) => x.toFixed(0)).join(" / "));
    assert.ok(t[0] < 2000 && t[2] < 5000, label + ": " + t.map((x) => x.toFixed(0)).join(" / "));
  }
});
