// AUDIT-24 regression tests: Round 24 fix for A24-02 in node/src/remote-image.js.
// A24-02: since the A23-01 fail-closed change, every non-remote <style> start tag calls findCloseTag() to get the CSS
// range, and findCloseTag() cached only misses (noneFrom), not hits. With many <style> tags and one </style> near the
// end, each call rescanned the suffix -> quadratic (16 / 32 / 64 KiB: about 0.4 / 1.4 / 5.2 s).
// Fixed: findCloseTag() caches found close tags (the close found from q is the first close for every position in
// [q, close.start]); cssHasRemote() uses forward-only needle cursors; the <style> body is only copied when checked.
// These tests now assert fast linear scaling at 1 / 2 / 4 MiB.
import test from "node:test";
import assert from "node:assert/strict";
import { hasRemoteImage, neutralizeImageString } from "../../src/remote-image.js";

const MiB = 1024 * 1024;
function timed(s) {
  const t0 = performance.now();
  hasRemoteImage(s);
  neutralizeImageString(s, { n: 0 });
  return performance.now() - t0;
}
const rep = (u, k) => u.repeat(Math.floor(k / u.length));
const A = "https://attacker.example/x.png";

const linear = (k) => rep("<style>", k); // no close tag: miss cache makes it linear (control)
const cases = {
  "repeated <style> + </style> at end": (k) => rep("<style>", k - 8) + "</style>",
  "repeated <style> + </STYLE> at end": (k) => rep("<style>", k - 8) + "</STYLE>",
  "repeated <style></style": (k) => rep("<style></style", k),
  "srcdoc: repeated &lt;style&gt; + &lt;/style&gt; at end": (k) => '<iframe srcdoc="' + rep("&lt;style&gt;", k - 40) + '&lt;/style&gt;">',
  "repeated <style>a{x:url(/l)} + </style> at end": (k) => rep("<style>a{x:url(/l)}", k - 8) + "</style>",
  "repeated <style>url(\" + </style> at end": (k) => rep('<style>url("', k - 8) + "</style>",
  "repeated <style>@import \" + </style> at end": (k) => rep('<style>@import "', k - 8) + "</style>",
  "repeated <style>image-set( + </style> at end": (k) => rep("<style>image-set(", k - 8) + "</style>",
  "srcdoc with local url() style bodies + </style>": (k) => '<iframe srcdoc="' + rep("&lt;style&gt;a{x:url(/l)}", k - 60) + '&lt;/style&gt;">',
  "repeated <style> + </style> then remote style": (k) => rep("<style>", k - 60) + "</style><style>x{background:url(" + A + ")}</style>",
  "outer styles around srcdocs with style + close": (k) => rep('<style><iframe srcdoc="&lt;style&gt;a{}&lt;/style&gt;">', k),
  "repeated <style> then many </style>": (k) => rep("<style>", k / 2) + rep("</style>", k / 2),
};

test("A24-02 control: repeated <style> without a close tag stays linear", () => {
  const t = [1, 2, 4].map((m) => timed(linear(m * MiB)));
  console.log("A24-02 control 1/2/4 MiB ms:", t.map((x) => x.toFixed(0)).join(" / "));
  assert.ok(t[0] < 1000 && t[2] < 4000, "control linear: " + t.map((x) => x.toFixed(0)).join(" / "));
});

for (const [label, fn] of Object.entries(cases)) {
  test("A24-02 (fixed, linear): " + label, () => {
    timed(fn(MiB)); // warm-up
    const t = [1, 2, 4].map((m) => Math.min(timed(fn(m * MiB)), timed(fn(m * MiB))));
    console.log("A24-02", label, "1/2/4 MiB ms:", t.map((x) => x.toFixed(0)).join(" / "));
    assert.ok(t[0] < 1000, label + ": 1 MiB took " + t[0].toFixed(0) + " ms (limit 1000)");
    assert.ok(t[2] < 4000, label + ": 4 MiB took " + t[2].toFixed(0) + " ms (limit 4000)");
    assert.ok(t[2] < 3.2 * Math.max(t[1], 20) + 50, label + ": 2->4 MiB ratio " + (t[2] / t[1]).toFixed(2) + " (linear ~2)");
  });
}

test("A24-02: close-tag caching keeps detection correct across srcdoc nesting", () => {
  // outer non-remote style, srcdoc with styles sharing one close, then a remote style after the srcdoc
  const p = '<style>a{}</style><iframe srcdoc="&lt;style&gt;b{}&lt;style&gt;c{}&lt;/style&gt;"></iframe><style>x{}</style><style>y{background:url(' + A + ')}</style>';
  assert.equal(hasRemoteImage(p), true);
  assert.equal(hasRemoteImage(neutralizeImageString(p, { n: 0 })), false);
  const q = '<style>a{}</style><iframe srcdoc="&lt;style&gt;b{}&lt;style&gt;c{background:url(' + A + ')}&lt;/style&gt;"></iframe><style>x{}</style>';
  assert.equal(hasRemoteImage(q), true);
  assert.equal(hasRemoteImage(neutralizeImageString(q, { n: 0 })), false);
  const r = '<style>a{}</style><iframe srcdoc="&lt;style&gt;b{}&lt;style&gt;c{}&lt;/style&gt;"></iframe><style>x{background:url(/l)}</style>';
  assert.equal(hasRemoteImage(r), false);
  // several close tags: the cached hit must not be reused past its own close tag
  assert.equal(hasRemoteImage('<style>a{}</style><style>b{}</style><style>c{background:url(' + A + ')}</style>'), true);
  assert.equal(hasRemoteImage('<style>a{}</style ><style >b{}</STYLE foo><style>c{}</style>'), false);
});
