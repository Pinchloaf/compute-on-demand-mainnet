import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { modelCatalog } from "../src/models.js";
import { openclawConfigSnippet } from "../src/easy/proxy.js";
import { loadPricing, S } from "../src/shared.js";

const src = fs.readFileSync(fileURLToPath(new URL("../src/easy/proxy.js", import.meta.url)), "utf8");
const body = src.slice(src.indexOf("async function discoverCatalog"), src.indexOf("function resolveModelSpec"));

function row(peerId, meta, ids = ["local-demo"]) {
  const entry = { ok: true, models: ids, details: Object.fromEntries(ids.map((id) => [id, meta])) };
  return { peerId, llmProto: "1.1", llmStream: true, models: modelCatalog({ lmstudio: entry }) };
}

async function catalog(rows) {
  const buyer = { discover: async () => rows };
  const cat = await vm.runInNewContext(body + ";discoverCatalog({force:true})", { buyer, modelsCache: {}, allowedModelSet: null, S, pricing: loadPricing() });
  return cat.entries[0].cod;
}

test("OpenClaw snippet brackets raw IPv6 hosts and keeps IPv4 URLs valid", () => {
  for (const [host, want] of [["::1", "http://[::1]:4141/v1"], ["[::1]", "http://[::1]:4141/v1"], ["127.0.0.1", "http://127.0.0.1:4141/v1"], ["localhost", "http://localhost:4141/v1"]]) {
    const snip = openclawConfigSnippet({ host, port: 4141 });
    assert.equal(snip.baseUrl, want, host);
    assert.equal(URL.canParse(snip.baseUrl), true, host);
    assert.equal(snip.config.models.providers["compute-on-demand"].baseUrl, want);
    assert.equal(snip.onboardCmd.includes('"' + want + '"'), true);
  }
});

test("model metadata merge does not depend on row order", async () => {
  const a = row("A", {});
  const b = row("B", { arch: "qwen3", parameterSize: "8B", quant: "Q4_K_M", supportsTools: false });
  const ab = await catalog([a, b]);
  const ba = await catalog([b, a]);
  for (const x of [ab, ba]) {
    assert.equal(x.family, "qwen");
    assert.equal(x.paramsB, 8);
    assert.equal(x.quant, "Q4_K_M");
    assert.equal(x.supportsTools, false);
  }
  assert.deepEqual([ab.family, ab.paramsB, ab.quant, ab.supportsTools], [ba.family, ba.paramsB, ba.quant, ba.supportsTools]);
});

test("one provider listing the same model twice is counted once", async () => {
  const c = row("C", { supportsTools: true }, ["local-demo", "local-demo"]);
  const x = await catalog([c]);
  assert.deepEqual([x.providers, x.v11Providers, x.streamProviders, x.toolProviders], [1, 1, 1, 1]);
});
