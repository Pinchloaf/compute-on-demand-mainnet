// Steering 2026-12-12: the worker advertises FREE VRAM (not the card total) in the capabilities it registers / polls with.
const test = require("node:test");
const assert = require("node:assert/strict");
const HW = require("../worker/lib/hardware.cjs");

test("advertisedGpus: vramGb is the free VRAM, vramTotalGb keeps the card size", () => {
  const g = HW.advertisedGpus([{ vendor: "nvidia", name: "RTX 5070", vramGb: 12, vramFreeGb: 2.04 }, { vendor: "amd", name: "RX", vramGb: 16, vramFreeGb: 0 }]);
  assert.deepEqual(g, [{ name: "RTX 5070", vramGb: 2, vramTotalGb: 12 }, { name: "RX", vramGb: 0, vramTotalGb: 16 }]);
});

test("advertisedGpus: no free reading falls back to the total", () => {
  assert.deepEqual(HW.advertisedGpus([{ name: "old", vramGb: 8 }]), [{ name: "old", vramGb: 8, vramTotalGb: 8 }]);
  assert.equal(HW.advertisedVramGb({ name: "x", vramGb: 8, vramFreeGb: null }), 8);
});

test("the hub's VRAM match (max of caps.gpus[].vramGb) now sees free VRAM", () => {
  const caps = { gpus: HW.advertisedGpus([{ name: "RTX 3060", vramGb: 12, vramFreeGb: 3 }]) };
  const vram = Math.max(0, ...caps.gpus.map((g) => Number(g.vramGb) || 0)); // same expression as hub/lib/market.cjs
  assert.equal(vram, 3);
});

test("daemon and register use advertisedGpus", () => {
  const fs = require("node:fs");
  const d = fs.readFileSync(require.resolve("../worker/lib/daemon.cjs"), "utf8");
  const o = fs.readFileSync(require.resolve("../worker/lib/ops.cjs"), "utf8");
  assert.match(d, /capabilities: \{ gpus: require\("\.\/hardware\.cjs"\)\.advertisedGpus\(/);
  assert.match(o, /gpus: require\("\.\/hardware\.cjs"\)\.advertisedGpus\(d\.hardware\.gpus\)/);
});
