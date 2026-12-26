// The starter-node dashboard is meant to be shareable on a public page, so it must not mention tips anywhere:
// not in the served HTML/JS/CSS, and not in the /api/state JSON it renders.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StarterNode } from "../src/starter.js";
import { loadPricing } from "../src/shared.js";

const DASH = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "dashboard");
const TIP = /tip/i;

test("dashboard files served to the browser never mention tips", () => {
  for (const f of ["index.html", "app.js", "style.css"]) {
    const src = fs.readFileSync(path.join(DASH, f), "utf8");
    assert.ok(!TIP.test(src), `${f} mentions tips`);
  }
  const html = fs.readFileSync(path.join(DASH, "index.html"), "utf8");
  assert.match(html, /<h2>Chain<\/h2>/, "the chain card is still there, titled Chain");
});

test("dashboard HTTP endpoints (/, /app.js, /style.css, /api/state) never mention tips", async () => {
  const subs = {};
  const p2p = { peerId: "12D3KooWself", addrs: () => [], gossipLog: [], subscribe: (t, fn) => (subs[t] = fn), handle: async () => {}, provide: async () => {}, node: { services: {}, getPeers: () => [], getConnections: () => [] } };
  const s = new StarterNode({ p2p, pricing: loadPricing() });
  await s.start();
  // Simulate a chain poll result that carries tip figures internally; none of it may reach the public API.
  s.chainStatus = { configured: true, ok: true, chainId: 84532, network: "Base Sepolia (testnet)", block: 1, registeredProviders: 2, tipsPaidUsd: 0.5, tipWalletBalanceUsd: 4.3, tipBps: 200, tipRecipient: "0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3", arbiter: "none (automatic verifiers)" };
  const base = await s.listen({ port: 0 });
  try {
    for (const p of ["/", "/app.js", "/style.css", "/api/state"]) {
      const r = await fetch(base + p);
      assert.equal(r.status, 200, p);
      const body = await r.text();
      assert.ok(!TIP.test(body), `${p} mentions tips`);
    }
    const st = await (await fetch(base + "/api/state")).json();
    assert.equal(st.tip, undefined);
    assert.equal(st.chain.registeredProviders, 2, "non-tip chain fields are still served");
    assert.equal(st.chain.network, "Base Sepolia (testnet)");
    // Internal state keeps the tip figures (protocol/accounting unchanged).
    assert.equal(s.chainStatus.tipBps, 200);
  } finally {
    s.server.closeAllConnections();
    await s.stop();
  }
});
