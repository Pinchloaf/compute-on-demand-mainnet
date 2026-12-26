"use strict";
// R7-1: backend error text (which proxies such as LiteLLM fill with the buyer's own input) is redacted with regexes before
// it goes back to the buyer. The key=value pattern backtracked polynomially: 10 KB took ~30 s with the event loop blocked.
const test = require("node:test");
const assert = require("node:assert");
const { redactBackendDetail } = require("../worker/lib/jobs.cjs");

test("R7-1 redactBackendDetail stays fast on hostile backend error text and still redacts secrets", () => {
  for (const s of ["api_key".repeat(700) + " ", "a".repeat(200000), "token_".repeat(5000) + "=", "x" + " ".repeat(100000) + "=1"]) {
    const t0 = Date.now();
    redactBackendDetail(s, {}, {});
    const ms = Date.now() - t0;
    assert.ok(ms < 500, `EXPLOIT: ${s.length} chars of backend error text took ${ms} ms to redact (event loop blocked)`);
  }
  const out = redactBackendDetail('boom OPENAI_API_KEY=sk-abcdefgh12345 "password": "hunter22" Bearer abcdefghijk 0x' + "ab".repeat(32), { apiKey: "canary-key-123456" }, { MY_TOKEN: "canary-token-xyz" });
  for (const leak of ["sk-abcdefgh12345", "hunter22", "abcdefghijk", "ab".repeat(32)]) assert.ok(!out.includes(leak), `leaked ${leak}: ${out}`);
  assert.ok(!redactBackendDetail("x canary-key-123456 y", { apiKey: "canary-key-123456" }, {}).includes("canary-key-123456"));
});
