// AUDIT-33 reproduction: A33-01 through A33-06 (all Medium), node/src/remote-image.js.
//
// On governance-g1 @ 9c3abee each payload below rendered a remote <img> in markdown-it 14.3.4 ({ html: true }) that
// headless Chrome fetched both before and after neutralizeImageString(), while hasRemoteImage() returned false,
// neutralizeImageString() returned the payload unchanged, AgentGate delivered it unchanged with no remote_image
// flag or session taint, and MCP markUntrusted() set no remote_image flag. See docs/audits/AUDIT-33.md.
//
// After the Round 33 fixes these tests assert the secure behaviour: every payload is detected by hasRemoteImage(),
// rewritten by neutralizeImageString() so that no remote image remains, neutralized + flagged + tainted by
// AgentGate, and flagged by MCP. Edge cases found while fixing (other backtick-quirk shapes, lazy "---"
// underlines, tables in nested quotes, tab / 5-space indented lines after nested block quotes, lowercase
// declarations, a table followed by a block quote) are included, plus negative controls where markdown-it keeps
// the image inside a code span.

import test from "node:test";
import assert from "node:assert/strict";
import { hasRemoteImage, neutralizeImageString } from "../../src/remote-image.js";
import { AgentGate } from "../../src/agent-gate.js";
import { markUntrusted } from "../../src/mcp.js";

const U = "https://attacker.example/a33.png";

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

async function assertBlocked(p, label) {
  assert.equal(hasRemoteImage(p), true, label + ": detected by hasRemoteImage");
  const n = neutralizeImageString(p, { n: 0 });
  assert.notEqual(n, p, label + ": rewritten by neutralizeImageString");
  assert.equal(hasRemoteImage(n), false, label + ": no remote image left after neutralization");
  const { gate, out } = await runPeer(p);
  assert.notEqual(out.result.text, p, label + ": AgentGate neutralizes the payload");
  assert.ok((out._untrusted_flags || []).includes("remote_image"), label + ": AgentGate remote_image flag");
  assert.ok([].concat((gate.taint && gate.taint.flags) || []).includes("remote_image"), label + ": session tainted remote_image");
  assert.ok(mcpFlags(p).includes("remote_image"), label + ": MCP remote_image flag");
}

test("A33 control: plain markdown image is detected, neutralized, and flagged", async () => {
  await assertBlocked("![a](" + U + ")", "control");
});

const groups = {
  "A33-01 (backticksScanned cache)": {
    "1-line link opener": "[\` ![a](" + U + ") \` \`\`",
    "1-line image opener": "!`[` ![a](" + U + ") ` ``",
    "reference image": "[\` ![r] \` \`\`\n\n[r]: " + U,
    "no space before image": "[\`![a](" + U + ")\` \`\`",
    "double backtick opener": "[\`\` ![a](" + U + ") \`\` \`",
    "earlier code span then quirk": "[\`\` x \`\` \` ![a](" + U + ") \` \`\`",
    "successful link label": "[\` ![a](" + U + ") \`\` ](/u)",
    "after a closed link": "[x](y) [\` ![a](" + U + ") \` \`\`",
    "backtick in HTML attribute": "[ <b title='\`\`'> \` ![a](" + U + ") \` \`\`",
    "escaped backtick": "[ \\\\\` \` ![a](" + U + ") \` \`\`",
    "blockquote": "> [\` ![a](" + U + ") \` \`\`",
    "table cell in blockquote": "> a | b\n> --- | ---\n> [\` ![a](" + U + ") \` \`\` | x",
  },
  "A33-02 (lazy setext underline)": {
    "blockquote ===": "> ![a\n===\n](" + U + ")",
    "list item ===": "- ![a\n===\n](" + U + ")",
    "nested blockquote ===": "> > ![a\n> ===\n](" + U + ")",
    "3-space indented ===": "> ![a\n   ===\n](" + U + ")",
    "lazy === in nested list in quote": "> - ![a\n===\n](" + U + ")",
  },
  "A33-03 (type-1 HTML closer whitespace)": {
    "pre with trailing space": "<pre>\n</pre >\n\`\n</pre>\n![a](" + U + ") \`",
    "script with trailing tab": "<script>\n<\/script\t>\n\`\n<\/script>\n![a](" + U + ") \`",
    "style with trailing space": "<style>\n</style >\n\`\n</style>\n![a](" + U + ") \`",
    "textarea with trailing space": "<textarea>\n</textarea >\n\`\n</textarea>\n![a](" + U + ") \`",
    "uppercase SCRIPT with space": "<SCRIPT>\n<\/SCRIPT >\n\`\n<\/SCRIPT>\n![a](" + U + ") \`",
    "pre closed by </pre\\t>": "<pre>\n</pre\t>\n\`\n</pre>\n![a](" + U + ") \`",
  },
  "A33-04 (blockquote table body row)": {
    "blockquote table body cells": "> a | b\n> --- | ---\n> \` | ![a](" + U + ") \`",
    "blockquote piped table": "> | a | b |\n> | - | - |\n> | \` | ![a](" + U + ") \` |",
    "blockquote table across body rows": "> a | b\n> --- | ---\n> \` | x\n> y | ![a](" + U + ") \`",
    "table in nested blockquote": "> > a | b\n> > --- | ---\n> > \` | ![a](" + U + ") \`",
    "table after list marker text in quote": "> - a | b\n>   --- | ---\n>   \` | ![a](" + U + ") \`",
    "blockquote table CRLF": "> a | b\r\n> --- | ---\r\n> \` | ![a](" + U + ") \`",
  },
  "A33-05 (lowercase type-4 declaration)": {
    "lowercase <!doctype html> breaks backtick paragraph": "\` ![a](" + U + ")\n<!doctype html>\n\`",
    "lowercase <!entity x> breaks backtick paragraph": "\` ![a](" + U + ")\n<!entity x>\n\`",
    "lowercase <!doctype html> before list-indented refdef": "- <!doctype html>\n    [r]: " + U + "\n![r]",
    "partial neutralization variant": "![`](" + U + ")\n<!doctype html>\n` ![a](" + U + ")",
  },
  "A33-06 (nested blockquote + indented block start)": {
    "4-space <pre>": "> > ![\`](" + U + ")\n    <pre>\n> \`",
    "tab indented <pre>": "> > ![\`](" + U + ")\n\t<pre>\n> \`",
    "5-space indented <pre>": "> > ![\`](" + U + ")\n     <pre>\n> \`",
    "triple blockquote": "> > > ![\`](" + U + ")\n>     <pre>\n> > \`",
    "4-space list marker": "> > ![\`](" + U + ")\n    - y\n> \`",
  },
  "A33 regression (table followed by block quote)": {
    "table then nested blockquote reference image": "| \` | ![z](/a) |\n| - | - |\n> > ![\\\n]\n\n[\\\n]: " + U,
    "table then blockquote indented <pre> in alt": "| \` | ![z](/a) |\n| - | - |\n> ![a\n      <pre>](" + U + ")",
  },
};
for (const [g, cases] of Object.entries(groups)) {
  for (const [k, p] of Object.entries(cases)) test(g + ": " + k, () => assertBlocked(p, g + " " + k));
}

test("A33 negative: image inside a real code span is flagged under fail-closed policy (zero parser-skipping)", () => {
  assert.equal(hasRemoteImage("[x] `![a](" + U + ")` ``"), true);
  assert.equal(hasRemoteImage("`![logo](" + U + ")`"), true);
  assert.equal(hasRemoteImage("[ `` ` ![a](" + U + ") ` ``"), true);
});
