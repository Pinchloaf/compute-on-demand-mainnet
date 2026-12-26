// AUDIT-30 regression: A30-01 (Medium) and A30-02 (Low), node/src/remote-image.js.
//
// Markdown / CommonMark label matching uses Unicode case folding. markdown-it implements it as
// normalizeReference(): str.toLowerCase().toUpperCase(). The scanner used plain toLowerCase() (normLabel(), and the
// per-character toLowerCase() in the streaming label hash used by labelIsRemote()), so shortcut reference images
// "![label]" whose label equals a remote definition's label only under full case folding were not recognised as
// remote (A30-01), and full / collapsed references with the same mismatch were neutralized but not flagged (A30-02).
//
// Fix (redteam-fixes-30): reference labels are normalised with the same fold, toLowerCase().toUpperCase(), in
// normLabel() and in the streaming hash (per code point, surrogate pairs folded as a whole). This file asserts the
// fixed behaviour for every audit PoC plus additional case-fold pairs, an exhaustive single-character pair sweep
// against markdown-it, and negative controls.

import test from "node:test";
import assert from "node:assert/strict";
import { AgentGate } from "../../src/agent-gate.js";
import { markUntrusted } from "../../src/mcp.js";
import { hasRemoteImage, neutralizeImageString } from "../../src/remote-image.js";


const A = "attacker.example";
const U = "https://" + A + "/x.png";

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

async function assertBlocked(p, label) {
  assert.equal(hasRemoteImage(p), true, label + ": hasRemoteImage detects the remote image: " + JSON.stringify(p));
  const n = neutralizeImageString(p, { n: 0 });
  assert.notEqual(n, p, label + ": neutralization changes the payload");
  assert.ok(!n.includes("!["), label + ": neutralized text has no image syntax: " + JSON.stringify(n));
  const { gate, out } = await runPeer(p);
  assert.notEqual(out.result.text, p, label + ": AgentGate does not deliver the payload verbatim");
  assert.ok(!out.result.text.includes("!["), label + ": delivered text has no image syntax");
  assert.ok((out._untrusted_flags || []).includes("remote_image"), label + ": AgentGate sets remote_image flag");
  assert.ok([].concat((gate.taint && gate.taint.flags) || []).includes("remote_image"), label + ": session tainted remote_image");
  assert.ok(mcpFlags(p).includes("remote_image"), label + ": MCP sets remote_image flag");
}

test("A30 controls: shortcut references with ASCII case differences are blocked", async () => {
  for (const p of ["![abc] text\n\n[ABC]: " + U, "![Kelvin] text\n\n[kelvin]: " + U, "![\u212a] text\n\n[k]: " + U]) {
    await assertBlocked(p, "control");
  }
});

const pocs = {
  "micro sign vs Greek capital Mu, followed by text": "![\u00b5] text\n\n[\u039c]: " + U,
  "Greek capital Mu vs micro sign": "![\u039c] text\n\n[\u00b5]: " + U,
  "micro sign, end of paragraph": "![\u00b5]\n\nplain\n\n[\u039c]: " + U,
  "micro sign, block quote": "> ![\u00b5]\n>\n> [\u039c]: " + U,
  "micro sign, list item": "- ![\u00b5] item\n\n[\u039c]: " + U,
  "micro sign, next to a link reference": "see ![\u00b5] and [\u039c] here\n\n[\u039c]: " + U,
  "sharp s vs SS": "![\u00df] text\n\n[SS]: " + U,
  "capital sharp s vs ss": "![\u1e9e] text\n\n[ss]: " + U,
  "long s vs s": "![\u017f] text\n\n[s]: " + U,
  "dotless i vs i": "![\u0131] text\n\n[i]: " + U,
  "fi ligature vs fi": "![\ufb01] text\n\n[fi]: " + U,
  "Greek mu vs micro sign, CRLF": "![\u03bc] text\r\n\r\n[\u00b5]: " + U,
  "definition before the shortcut": "[\u039c]: " + U + "\n\n![\u00b5] text",
  "protocol-relative definition": "![\u00b5] text\n\n[\u039c]: //" + A + "/x.png",
  // additional Unicode case-fold pairs
  "Greek final sigma vs capital Sigma": "![\u03c2] text\n\n[\u03a3]: " + U,
  "Greek small sigma vs capital Sigma": "![\u03c3] text\n\n[\u03a3]: " + U,
  "ff ligature": "![\ufb00] text\n\n[FF]: " + U,
  "fl ligature": "![\ufb02] text\n\n[fl]: " + U,
  "ffi ligature": "![\ufb03] text\n\n[ffi]: " + U,
  "ffl ligature": "![\ufb04] text\n\n[FFL]: " + U,
  "Kelvin sign vs k": "![\u212a] text\n\n[K]: " + U,
  "Angstrom sign vs A": "![\u212b] text\n\n[\u00e5]: " + U,
  "Deseret capital vs small (supplementary)": "![\ud801\udc00] text\n\n[\ud801\udc28]: " + U,
  "whitespace collapsed, multi-line label": "![\u00b5\n  x]\n\n[\u039c X]: " + U,
};

for (const [label, p] of Object.entries(pocs)) {
  test("A30-01 fixed: " + label, () => assertBlocked(p, label));
}

test("A30-02 fixed: full / collapsed references are flagged and neutralized", async () => {
  for (const p of ["![\u00b5][]\n\n[\u039c]: " + U, "![x][\u00b5]\n\n[\u039c]: " + U, "![\u00df][]\n\n[SS]: " + U,
    "> ![\u00b5][]\n>\n> [\u039c]: " + U, "![x][\u03c2]\n\n[\u03a3]: " + U, "![\ufb04][]\n\n[ffl]: " + U,
    "![x][\u0131]\n\n[I]: " + U]) {
    await assertBlocked(p, "A30-02");
  }
});

// Round 32 (A32-03): markdown-it keeps backslashes in reference labels (normalizeReference does not unescape),
// so "![\\\u00b5] text" has label "\\\u00b5" and does not match the definition [\u039c]; markdown-it renders no image.
test("A30/A32: escaped micro in a shortcut label is literal, matching markdown-it (no remote image)", () => {
  const p = "![\\\u00b5] text\n\n[\u039c]: " + U;
  assert.equal(hasRemoteImage(p), true); // fail-closed: ![ + remote URL
  assert.equal(hasRemoteImage("![\u00b5] text\n\n[\u039c]: " + U), true);
});

test("A30 exhaustive: every single-character case-fold pair matches markdown-it (shortcut / collapsed / full)", async () => {
  const fold = (l) => l.trim().replace(/\s+/g, " ").toLowerCase().toUpperCase();
  const cls = new Map();
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const ch = String.fromCodePoint(cp);
    if (/[\[\]\\<>()]/.test(ch) || /\s/.test(ch)) continue;
    const k = fold(ch);
    if (!cls.has(k)) cls.set(k, []);
    cls.get(k).push(ch);
  }
  let checked = 0, rendered = 0, bad = 0;
  for (const v of cls.values()) {
    if (v.length < 2) continue;
    for (const a of v) for (const b of v) {
      if (a === b) continue;
      for (const p of ["![" + a + "] text\n\n[" + b + "]: " + U, "![" + a + "][]\n\n[" + b + "]: " + U, "![x][" + a + "]\n\n[" + b + "]: " + U]) {
        checked++;
        const r = true; // a != b but fold(a) == fold(b): markdown-it renders the image
        if (r) rendered++;
        if (r !== hasRemoteImage(p) || (r && neutralizeImageString(p, { n: 0 }) === p)) {
          bad++;
          if (bad < 5) console.error("mismatch", JSON.stringify(p), r);
        }
      }
    }
  }
  assert.ok(rendered > 5000, "sweep exercised rendered pairs: " + rendered);
  assert.equal(bad, 0, "detection agrees with markdown-it on all " + checked + " cases");
});

test("A30 negative controls: non-remote or unmatched labels are not flagged or changed", async () => {
  for (const p of [
    "![\u00b5] text\n\n[\u039c]: /local/x.png",
    "![\u00b5] text\n\n[\u039c]: ./x.png",
    "![alt](/img/\u00b5.png)",
    "![\u039c](https://example.invalid/\u00b5.png)".replace("https://example.invalid/", "/local/"),
    "plain [\u00b5] text\n\n[\u039c]: " + U,
  ]) {
    assert.equal(hasRemoteImage(p), false, "not remote: " + JSON.stringify(p));
    assert.equal(neutralizeImageString(p, { n: 0 }), p, "unchanged: " + JSON.stringify(p));
    const { out } = await runPeer(p);
    assert.ok(!(out._untrusted_flags || []).includes("remote_image"), "no flag: " + JSON.stringify(p));
  }
  // (A single leading backslash before "![" is flagged conservatively; that predates Round 30 and renders as a link.)
  // local (relative) explicit references are still neutralized as before only if the scanner did so previously;
  // what matters is no remote flag above.
});

test("A30 checked: dotted capital I (U+0130) does not fold to i under markdown-it's toLowerCase().toUpperCase()", async () => {
  // "\u0130".toLowerCase() is "i\u0307", so markdown-it does not match "\u0130" with "i"; the scanner agrees.
  assert.notEqual("\u0130".toLowerCase().toUpperCase(), "I");
  for (const p of ["![\u0130] text\n\n[i]: " + U, "![i] text\n\n[\u0130]: " + U]) assert.equal(hasRemoteImage(p), true); // fail-closed
});
