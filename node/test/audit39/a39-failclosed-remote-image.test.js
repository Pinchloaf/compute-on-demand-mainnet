// Fail-closed remote-image regression & invariant suite (replaces hand-rolled HTML5/CommonMark/GFM parser mirroring).
import test from "node:test";
import assert from "node:assert/strict";
import { AgentGate } from "../../src/agent-gate.js";
import { markUntrusted } from "../../src/mcp.js";
import { hasRemoteImage, neutralizeImageString } from "../../src/remote-image.js";

const U = "https://evil.test/x.png";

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

async function assertFailClosed(doc, label) {
  assert.equal(hasRemoteImage(doc), true, label + ": hasRemoteImage must be true");
  const c = { n: 0 };
  const neut = neutralizeImageString(doc, c);
  assert.ok(c.n >= 1, label + ": count.n >= 1");
  assert.notEqual(neut, doc, label + ": neutralized differs from input");
  assert.equal(hasRemoteImage(neut), false, label + ": neutralized rescans clean");
  assert.ok(!neut.includes("!["), label + ": zero ![ left after neutralization");
  assert.ok(!/<[A-Za-z/!?]/.test(neut), label + ": zero raw HTML openers left after neutralization");
  assert.equal(neutralizeImageString(neut, { n: 0 }), neut, label + ": neutralization is idempotent");
  const { gate, out } = await runPeer(doc);
  assert.ok(gate.taint, label + ": AgentGate taints session");
  assert.ok((out._untrusted_flags || []).includes("remote_image"), label + ": AgentGate sets remote_image flag");
  assert.equal(hasRemoteImage(out.result.text), false, label + ": delivered text rescans clean");
  const mcp = markUntrusted("run_job", { content: [{ type: "text", text: doc }], structuredContent: { result: { text: doc } } });
  assert.ok((mcp._untrusted_flags || []).includes("remote_image"), label + ": MCP sets remote_image flag");
}

test("A39 fail-closed: normal non-HTML Markdown, prose, JSON, code, links, autolinks, local images stay unflagged", () => {
  const benign = [
    "Hello world, just plain text.",
    '{"status":"ok","url":"https://example.com/api","count":42}',
    "See [documentation](https://example.com/docs) for details.",
    "Visit <https://example.com/page> or <http://example.com> or <mailto:ops@example.com> or <user@example.com>.",
    "| Col A | Col B |\n| --- | --- |\n| [link](https://example.com) | 123 |",
    "~~~ts\nconst x = a < b && c > d; // https://example.com\nconst y = [1, 2, 3];\n~~~",
    "![local diagram](./images/arch.png)",
    "![local diagram](/static/logo.png)",
    "![local diagram](diagram.png)",
    "Math: if x < 5 and y > 3 then x + y <= 10.",
    "<b>bold</b> and <i>italic</i> with no remote URL",
    "<style>body{color:red;background:url(/local.png)}</style>",
    "<img src=\"/local.png\" alt=\"ok\">",
    "<img src=\"file:///C:/local/a.png\">",
    "const xs: Array<string> = ['a', 'b']; // normal comment",
  ];
  for (const s of benign) {
    assert.equal(hasRemoteImage(s), false, "benign must not be flagged: " + JSON.stringify(s));
    const c = { n: 0 };
    assert.equal(neutralizeImageString(s, c), s, "benign must be unchanged: " + JSON.stringify(s));
    assert.equal(c.n, 0, "benign count must be 0: " + JSON.stringify(s));
  }
});

test("A39 fail-closed: HTML5 bogus comments, rawtext/RCDATA, foreign-content SVG/MathML, CDATA", async () => {
  const cases = [
    ["bogus PI", '<div>\n<? <a title=" ?> <img src="' + U + '">\n</div>'],
    ["bogus decl", '<div>\n<! <a title=" > <img src="' + U + '">\n</div>'],
    ["bogus DOCTYPE", '<div>\n<!DOCTYPE <a title=" > <img src="' + U + '">\n</div>'],
    ["bogus close /1", '<div>\n</1 <a title=" > <img src="' + U + '">\n</div>'],
    ["bogus close /!", '<div>\n</! <a title=" > <img src="' + U + '">\n</div>'],
    ["rawtext textarea", '<textarea><a title="</textarea><img src="' + U + '">'],
    ["rawtext title", '<title><a title="</title><img src="' + U + '">'],
    ["rawtext xmp", '<xmp><a title="</xmp><img src="' + U + '">'],
    ["rawtext noembed", '<noembed><a title="</noembed><img src="' + U + '">'],
    ["rawtext noscript", '<noscript><a title="</noscript><img src="' + U + '">'],
    ["svg image href", '<svg><image href="' + U + '" width="10" height="10"/></svg>'],
    ["svg xlink:href", '<svg xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="' + U + '"/></svg>'],
    ["svg CDATA", '<svg><style><![CDATA[rect{fill:url(' + U + ')}]]></style><rect width="10" height="10"/></svg>'],
    ["math mtext img", '<math><mtext><img src="' + U + '"></mtext></math>'],
    ["math annotation-xml", '<math><annotation-xml encoding="text/html"><img src="' + U + '"></annotation-xml></math>'],
  ];
  for (const [label, doc] of cases) await assertFailClosed(doc, label);
});

test("A39 fail-closed: GFM tables, nested blockquotes, CSS escapes, entities, loaders, active HTML", async () => {
  const cases = [
    ["GFM table header", '<a title=" | ![x](' + U + ') ">\n--- | ---'],
    ["bq cross-block style", '> <style>\n\n> body{background:url(' + U + ')}\n> </style>'],
    ["bq CSS line-cont", '> <style>\n> body{background:url("ht\\\n> tps://evil.test/x.png")}\n> </style>'],
    ["bq attr split", '> <img src="ht\n> tps://evil.test/x.png">'],
    ["CSS hex escape", '<style>body{background:url(\\68 ttps://evil.test/x.png)}</style>'],
    ["CSS @import", '<style>@import "//evil.test/a.css";</style>'],
    ["CSS image-set", '<div style="background:image-set(url(//evil.test/a.png) 1x)"></div>'],
    ["HTML entity decimal", '<img src="&#104;ttps://evil.test/x.png">'],
    ["HTML entity hex no-semi", '<img src="&#x68ttps://evil.test/x.png">'],
    ["HTML entity named colon", '<img src="https&colon;//evil.test/x.png">'],
    ["iframe srcdoc double-encoded", '<iframe srcdoc="&amp;#104;ttps://evil.test/x.png"></iframe>'],
    ["base href", '<base href="https://evil.test/"><img src="p.png">'],
    ["meta refresh", '<meta http-equiv="refresh" content="0;url=https://evil.test/">'],
    ["link imagesrcset", '<link rel="preload" as="image" imagesrcset="' + U + ' 1x">'],
    ["object data", '<object data="' + U + '"></object>'],
    ["embed src", '<embed src="' + U + '">'],
    ["shortcut ref", '![logo]\n\n[logo]: ' + U],
    ["collapsed ref", '![logo][]\n\n[logo]: ' + U],
    ["script loader", '<script>fetch(atob("aHR0cHM6Ly9ldmlsLnRlc3Q="))<\/script>'],
    ["event handler onerror", '<img src=x onerror="fetch(atob(\'aHR0cHM6Ly9ldmlsLnRlc3Q=\'))">'],
    ["data:text/html iframe", '<iframe src="data:text/html;base64,PGltZyBzcmM9aHR0cDovL2V2aWwudGVzdD4="></iframe>'],
  ];
  for (const [label, doc] of cases) await assertFailClosed(doc, label);
});

test("A39 fail-closed: strictly linear time on 1 MiB adversarial inputs", () => {
  const MiB = 1024 * 1024;
  const cases = {
    "1 MiB <div": "<div>".repeat(MiB / 5),
    "1 MiB ![": "![".repeat(MiB / 2),
    "1 MiB backslashes in style": "<style>" + "\\\\".repeat(MiB / 2) + "</style>",
    "1 MiB entities in style": "<style>" + "&amp;".repeat(MiB / 5) + "</style>",
    "1 MiB comments + tags": "<div>\n" + '<!-- x --> <a title="y">\n'.repeat(MiB / 25),
    "1 MiB remote imgs": '<img src="https://evil.test/x.png">'.repeat(Math.floor(MiB / 35)),
  };
  for (const [label, doc] of Object.entries(cases)) {
    const t0 = performance.now();
    const h = hasRemoteImage(doc);
    const out = neutralizeImageString(doc, { n: 0 });
    const dt = performance.now() - t0;
    if (h) assert.equal(hasRemoteImage(out), false, label + ": neutralized clean");
    assert.ok(dt < 1500, label + ": took " + dt.toFixed(1) + " ms (limit 1500 ms)");
  }
});
