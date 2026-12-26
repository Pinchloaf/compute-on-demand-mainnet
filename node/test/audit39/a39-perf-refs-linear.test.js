// A39 perf regression: neutralizeExplicitRefsOnly / trySimpleInlineRewrite must not rescan forward
// from every "![" (was O(N^2) on "(![)*]"-style inputs: ~3.1 s at 1 MiB, ~13.6 s at 2 MiB through AgentGate.finish).
import test from "node:test";
import assert from "node:assert/strict";
import { AgentGate } from "../../src/agent-gate.js";
import { hasRemoteImage, neutralizeImageString } from "../../src/remote-image.js";

const MiB = 1024 * 1024;
const makeGate = () => new AgentGate({ env: {}, wallet: { exists: () => false } }, {});

const shapes = {
  "'![' x N + ']'": (n) => "![".repeat(Math.floor(n / 2) - 1) + "]",
  "'![' x N + ']['": (n) => "![".repeat(Math.floor(n / 2) - 1) + "][",
  "'![' x N + '][]'": (n) => "![".repeat(Math.floor(n / 2) - 2) + "][]",
  "'![' x N + '][b]'": (n) => "![".repeat(Math.floor(n / 2) - 3) + "][b]",
  "'![' x N + '](https://x)'": (n) => "![".repeat(Math.floor(n / 2) - 7) + "](https://x)",
  "'![' x N + '](https://x/y.png)'": (n) => "![".repeat(Math.floor(n / 2) - 11) + "](https://x/y.png)",
  "'![' x N + ']('": (n) => "![".repeat(Math.floor(n / 2) - 1) + "](",
  "'![a][' x N + ']'": (n) => "![a][".repeat(Math.floor(n / 5) - 1) + "]",
  "'![][' x N": (n) => "![][".repeat(Math.floor(n / 4)),
  "'![a][b] ' x N + '![\\n][c]'": (n) => "![a][b] ".repeat(Math.floor(n / 8) - 2) + "![\n][c]",
  "'![a](https://x/y.png) ' x N": (n) => "![a](https://x/y.png) ".repeat(Math.floor(n / 22)),
  "'![a](' x N + ')'": (n) => "![a](".repeat(Math.floor(n / 5) - 1) + ")",
  "'![a][b]\\n' x N + '[b]: https://x/y'": (n) => "![a][b]\n".repeat(Math.floor(n / 8) - 3) + "[b]: https://x/y\n",
};

// Generous limits: the fixed code runs these in well under 1 s; the old quadratic code needed ~3 s (1 MiB) / ~13.6 s (2 MiB).
const LIMIT = { 1: 2500, 2: 5000 };

for (const mb of [1, 2]) {
  test("A39 perf: '![' forward-rescan shapes are linear at " + mb + " MiB (direct)", () => {
    for (const [label, f] of Object.entries(shapes)) {
      const s = f(mb * MiB);
      const t0 = performance.now();
      hasRemoteImage(s);
      const out = neutralizeImageString(s, { n: 0 });
      const dt = performance.now() - t0;
      assert.equal(typeof out, "string", label);
      assert.ok(dt < LIMIT[mb], mb + " MiB " + label + ": took " + dt.toFixed(1) + " ms (limit " + LIMIT[mb] + " ms)");
    }
  });

  test("A39 perf: '![' forward-rescan shapes are linear at " + mb + " MiB (AgentGate.finish job_result)", () => {
    const gate = makeGate();
    for (const [label, f] of Object.entries(shapes)) {
      const s = f(mb * MiB);
      const t0 = performance.now();
      const out = gate.finish("job_result", { result: s });
      const dt = performance.now() - t0;
      assert.ok(out && typeof out.result === "string", label);
      assert.ok(dt < LIMIT[mb], mb + " MiB gate " + label + ": took " + dt.toFixed(1) + " ms (limit " + LIMIT[mb] + " ms)");
    }
  });
}

test("A39 perf: explicit-reference and simple-inline output formats are unchanged", () => {
  assert.equal(neutralizeImageString("![a][b]"), "[remote image removed: a][b]");
  assert.equal(neutralizeImageString("x ![![][b] y"), "x ![[remote image removed: ][b] y");
  assert.equal(neutralizeImageString("![a](https://evil.test/x.png)"), "[remote image removed: a] (hxxps://evil.test/x.png)");
  assert.equal(neutralizeImageString("![a](<HTTPS://evil.test/x> \"t\")"), "[remote image removed: a] (HxxPS://evil.test/x)");
  assert.equal(neutralizeImageString("![".repeat(50) + "]"), "![".repeat(50) + "]");
  assert.equal(neutralizeImageString("![".repeat(50) + "][b]"), "![".repeat(48) + "![[remote image removed: ][b]");
});
