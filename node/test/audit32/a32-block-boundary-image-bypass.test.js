// AUDIT-32 reproduction: A32-01 and A32-02 (both Medium), and A32-03 (Low), node/src/remote-image.js.
//
// The Round 31 fix (4969601) added a block model (makeModel) so that image descriptions follow markdown-it's
// parseLinkLabel() rules, including which backtick runs pair into code spans and where a block ends. The block model
// misclassifies two kinds of lines, and either mistake lets a remote Markdown image through undetected:
//
// A32-01: raw HTML blocks of CommonMark types 1-5 (<pre>/<script>/<style>/<textarea> ... closing tag, <!-- -->,
//   <? ?>, <![CDATA[ ]]>) end at their terminator even without a blank line, and their contents are raw text, not
//   inline Markdown. The model marks only the opening line as an HTML block; the content lines and the closing
//   "</pre>" line are treated as paragraph text and merged with the following image line. A backtick inside the raw
//   HTML block therefore pairs with a backtick in the following image description, and the "![" opener ends up
//   inside that "code span" (hidden), so the image is never matched.
//   Example: "<pre>\n`\n</pre>\n![x `] y` z](https://attacker.example/x.png)".
//
// A32-02: a line indented by 4 or more columns cannot interrupt a paragraph (it is paragraph continuation text).
//   The model flags such a line as an HTML block or ATX heading regardless of indentation, which ends the block, so
//   an image description that continues onto that line is cut off before its closing "]".
//   Example: "![a\n    <pre>](https://attacker.example/x.png)".
//
// In both cases hasRemoteImage() is false, neutralizeImageString() returns the payload unchanged, AgentGate delivers
// it unchanged without the remote_image flag or taint, and MCP sets no remote_image flag, while markdown-it
// (html: true) renders a remote <img> that headless Chrome fetches (see docs/audits/AUDIT-32.md).
//
// A32-03 (Low, pre-existing, also present on 5910881): a reference label whose last character is a backslash
// directly before a line ending renders as a remote image in markdown-it, but hasRemoteImage() is false, so
// AgentGate / MCP set no remote_image flag or taint. The references are still rewritten by neutralization, so
// nothing loads after neutralization.
//
// Originally these tests documented the vulnerable behaviour on governance-g1 @ 4969601. After the Round 32 fixes
// they assert the secure behaviour: every payload is detected by hasRemoteImage(), rewritten by
// neutralizeImageString(), flagged and neutralized by AgentGate (with session taint), and flagged by MCP.
// Edge cases added with the fix: single-line raw HTML blocks, uppercase tags, attributes, declarations, HTML blocks
// inside list items, indented continuation lines with mixed spaces/tabs, indented thematic breaks / fences inside
// an alt text, reference definitions whose title holds a backtick, table cells, list-indented definitions, and
// backslash + CR / CRLF / tab / space labels.

import test from "node:test";
import assert from "node:assert/strict";
import { AgentGate } from "../../src/agent-gate.js";
import { markUntrusted } from "../../src/mcp.js";
import { hasRemoteImage, neutralizeImageString } from "../../src/remote-image.js";

const U = "https://attacker.example/x.png";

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
  assert.equal(hasRemoteImage(p), true, label + ": detected");
  const n = neutralizeImageString(p, { n: 0 });
  assert.notEqual(n, p, label + ": neutralized");
  assert.equal(hasRemoteImage(n), false, label + ": no remote image left after neutralization");
  const { gate, out } = await runPeer(p);
  assert.notEqual(out.result.text, p, label + ": AgentGate neutralizes the payload");
  assert.ok((out._untrusted_flags || []).includes("remote_image"), label + ": AgentGate flag");
  assert.ok([].concat((gate.taint && gate.taint.flags) || []).includes("remote_image"), label + ": session tainted remote_image");
  assert.ok(mcpFlags(p).includes("remote_image"), label + ": MCP flag");
}

test("A32 controls: plain image, A31-01 code-span image, fenced/indented code and HTML <img> after <pre> are blocked", async () => {
  await assertBlocked("![x](" + U + ")", "plain");
  await assertBlocked("![x `] y` z](" + U + ")", "A31-01");
  await assertBlocked("```\n`\n```\n![x `] y` z](" + U + ")", "fenced code containing backtick");
  await assertBlocked("    `\n\n![x `] y` z](" + U + ")", "indented code containing backtick");
  await assertBlocked("<pre>\n`\n</pre>\n\n![x `] y` z](" + U + ")", "pre block separated by blank line");
  await assertBlocked("<pre>\n`\n</pre>\n<img src=\"" + U + "\">", "HTML img after pre block");
});

const a3201 = {
  "pre": "<pre>\n`\n</pre>\n![x `] y` z](" + U + ")",
  "script": "<script>\n`\n</script>\n![x `] y` z](" + U + ")",
  "style": "<style>\n`\n</style>\n![x `] y` z](" + U + ")",
  "textarea": "<textarea>\n`\n</textarea>\n![x `] y` z](" + U + ")",
  "comment (multiline)": "<!--\n`\n-->\n![x `] y` z](" + U + ")",
  "processing instruction": "<?x\n`\n?>\n![x `] y` z](" + U + ")",
  "CDATA": "<![CDATA[\n`\n]]>\n![x `] y` z](" + U + ")",
  "PRE uppercase with attributes": "<PRE class=x>\n`\n</PRE>\n![x `] y` z](" + U + ")",
  "indented pre": "  <pre>\n`\n</pre>\n![x `] y` z](" + U + ")",
  "blockquote pre": "> <pre>\n> `\n> </pre>\n> ![x `] y` z](" + U + ")",
  "paragraph line between pre and image": "<pre>\n`\n</pre>\ntext\n![x `] y` z](" + U + ")",
  "full reference image": "[r]: " + U + "\n\n<pre>\n`\n</pre>\n![x `] y` z][r]",
  "protocol-relative destination": "<pre>\n`\n</pre>\n![x `] y` z](//attacker.example/x.png)",
};

const a3202 = {
  "4-space indented <pre> line in alt": "![a\n    <pre>](" + U + ")",
  "tab indented <pre> line in alt": "![a\n\t<pre>](" + U + ")",
  "4-space indented <div> line in alt": "![a\n    <div>](" + U + ")",
  "4-space indented <!-- line in alt": "![a\n    <!-->](" + U + ")",
  "4-space indented ATX heading line in alt": "![a\n    # h](" + U + ")",
  "tab indented ATX heading line in alt": "![a\n\t# h](" + U + ")",
  "blockquote, 4-space indented <pre> line": "> ![a\n>     <pre>](" + U + ")",
  "list item, indented <pre> line": "- ![a\n      <pre>](" + U + ")",
  "full reference": "[r]: " + U + "\n\n![a\n    <pre>][r]",
  "collapsed reference": "[a\n    <pre>]: " + U + "\n\n![a\n    <pre>][]",
  "shortcut reference": "[a\n    <pre>]: " + U + "\n\n![a\n    <pre>]",
};

for (const [k, p] of Object.entries(a3201)) test("A32-01 fixed: " + k, () => assertBlocked(p, k));
for (const [k, p] of Object.entries(a3202)) test("A32-02 fixed: " + k, () => assertBlocked(p, k));

const a3203 = {
  "collapsed reference": "![\\\n][]\n\n[\\\n]: " + U,
  "shortcut reference": "![\\\n]\n\n[\\\n]: " + U,
  "full reference": "![x][\\\n]\n\n[\\\n]: " + U,
};

test("A32-03 control: plain collapsed reference is flagged", async () => {
  await assertBlocked("![a][]\n\n[a]: " + U, "control collapsed");
});

for (const [k, p] of Object.entries(a3203)) test("A32-03 fixed: " + k, () => assertBlocked(p, k));

// ---- edge cases added with the Round 32 fixes ----
const extra01 = {
  "single-line pre block": "<pre>`</pre>\n![x `] y` z](" + U + ")",
  "closing tag on the backtick line": "<pre>\n`</pre>\n![x `] y` z](" + U + ")",
  "pre closed by </textarea> (markdown-it type 1 accepts any of the four end tags)": "<pre>\n`\n</textarea>\n![x `] y` z](" + U + ")",
  "pre closed by <\/SCRIPT>": "<pre>\n`\n<\/SCRIPT>\n![x `] y` z](" + U + ")",
  "declaration across lines": "<!DOCTYPE\n`\n>\n![x `] y` z](" + U + ")",
  "list item pre block": "- <pre>\n  `\n  </pre>\n  ![x `] y` z](" + U + ")",
  "blockquote pre block, CRLF": "> <pre>\r\n> `\r\n> </pre>\r\n> ![x `] y` z](" + U + ")",
  "collapsed reference": "[r]: " + U + "\n\n<pre>\n`\n</pre>\n![r][]",
  "shortcut reference": "[r]: " + U + "\n\n<pre>\n`\n</pre>\n![r]",
  "reference definition title holding a backtick": "[r]: /x \"`\"\n![x `] y` z](" + U + ")",
  "reference definition title on next line": "[r]: /x\n  '`' \n![x `] y` z](" + U + ")",
  "table header cell holding a backtick": "| ` |\n| - |\n![x `] y` z](" + U + ")",
  "backtick in one table cell, image in the next": "| ` | ![x `] y` z](" + U + ") |\n| - | - |",
  "table body rows": "| h |\n| - |\n| ` |\n| ![x `] y` z](" + U + ") |",
};
for (const [k, p] of Object.entries(extra01)) test("A32-01 edge: " + k, () => assertBlocked(p, k));

const extra02 = {
  "space + tab indented <pre>": "![a\n  \t<pre>](" + U + ")",
  "tab + spaces indented # h": "![a\n\t  # h](" + U + ")",
  "code span across indented thematic break": "![a `] b\n    ---\n` c](" + U + ")",
  "code span across indented fence": "![a `] b\n    ```\n` c](" + U + ")",
  "code span across indented setext underline": "![a `] b\n    ===\n` c](" + U + ")",
  "code span across indented <pre>": "![a `] b\n\t<pre>\n` c](" + U + ")",
  "ordered list item, indented <pre>": "10. ![a\n        <pre>](" + U + ")",
  "blockquote list item, indented <pre>": "> - ![a\n>       <pre>](" + U + ")",
  "list item in blockquote, indented <pre>": "- > ![a\n  >     <pre>](" + U + ")",
  "nested list item": "  - ![a\n        <pre>](" + U + ")",
  "list item, code span across indented thematic break": "- ![a `] b\n      ---\n` c](" + U + ")",
};
for (const [k, p] of Object.entries(extra02)) test("A32-02 edge: " + k, () => assertBlocked(p, k));

const extra03 = {
  "collapsed, CR": "![\\\r][]\n\n[\\\r]: " + U,
  "collapsed, CRLF": "![\\\r\n][]\n\n[\\\r\n]: " + U,
  "shortcut, tab": "![\\\t]\n\n[\\\t]: " + U,
  "full, space": "![x][\\ ]\n\n[\\ ]: " + U,
  "blockquote collapsed": "> ![\\\n][]\n>\n> [\\\n]: " + U,
  "escaped bracket in label": "![a\\]b][]\n\n[a\\]b]: " + U,
  "definition indented to list content column": "- <pre>\n  `\n  </pre>\n    [ref]: " + U + "\n\n![x][ref]",
};
for (const [k, p] of Object.entries(extra03)) test("A32-03 edge: " + k, () => assertBlocked(p, k));

test("A32 negative: backslashes are kept in labels, so an escaped micro sign does not match Greek mu (as in markdown-it)", () => {
  assert.equal(hasRemoteImage("![\\\u00b5] text\n\n[\u039c]: " + U), true); // fail-closed
});

test("A32 negative: 3-space indented <pre> continuation starts an HTML block in markdown-it (not an image)", () => {
  assert.equal(hasRemoteImage("![a\n   <pre>](" + U + ")"), true); // fail-closed
});
