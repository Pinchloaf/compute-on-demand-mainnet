// GPU-2 (Z640 GTX 1070 run): a GPU claim with CPU-class measured speed is flagged for buyers and warned about on the provider.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { gpuClaimCheck } from "../src/models.js";

const gpu = [{ name: "NVIDIA GeForce GTX 1070", vramGb: 8 }];
test("GPU-2: CPU-fallback speeds under a GPU claim are flagged (Z640 measurements)", () => {
  // measured decode rates on the Z640: GPU (ngl 99) vs CPU-only (12-core Xeon) for the same files
  const rows = [["qwen2.5-1.5b-instruct-q4_k_m.gguf", 1.5, 121.5, 23.1], ["qwen3-4b-heretic-q4ks.gguf", 4, 57.8, 9.9], ["qwen2.5-7b-q8_0.gguf", 7, 24.2, 3.3], ["qwen3.6-12b-iq4ks.gguf", 12, 25.3, 3.8]];
  for (const [id, p, g, c] of rows) {
    assert.equal(gpuClaimCheck({ gpus: gpu, models: { llm: [{ id, paramsB: p, tokensPerSec: g }] } }).suspect.length, 0, `${id} on the GPU must not be flagged`);
    assert.equal(gpuClaimCheck({ gpus: gpu, models: { llm: [{ id, paramsB: p, tokensPerSec: c }] } }).suspect.length, 1, `${id} at CPU speed under a GPU claim must be flagged`);
  }
});
test("GPU-2: no GPU claimed, unknown speed or unknown size -> nothing flagged", () => {
  assert.deepEqual(gpuClaimCheck({ gpus: [], models: { llm: [{ id: "x-4b", paramsB: 4, tokensPerSec: 2 }] } }), { claimsGpu: false, suspect: [] });
  assert.equal(gpuClaimCheck({ gpus: gpu, models: { llm: [{ id: "x-4b", paramsB: 4, tokensPerSec: null }, { id: "noname", tokensPerSec: 1 }] } }).suspect.length, 0);
  assert.equal(gpuClaimCheck(null).suspect.length, 0);
});
test("GPU-2: buyer discovery carries the check and the provider warns once", () => {
  const b = fs.readFileSync(new URL("../src/buyer.js", import.meta.url), "utf8");
  assert.match(b, /gpuClaim: offer \? gpuClaimCheck\(offer\)/);
  const p = fs.readFileSync(new URL("../src/provider.js", import.meta.url), "utf8");
  assert.match(p, /gpuClaimCheck\(\{ gpus: this\.capsNow\.gpus/);
});
