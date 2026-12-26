// Launch L-4: a single RPC endpoint was a single point of failure (sepolia.base.org / mainnet.base.org down = every node
// down). chain.json rpcUrls / COD_RPC_URLS are now fallbacks.
import test from "node:test";
import assert from "node:assert";
import http from "node:http";
import { ethers } from "ethers";
import { FailoverJsonRpcProvider, rpcUrlsOf } from "../src/chain.js";

function rpcServer(handler) {
  const calls = [];
  const s = http.createServer((req, res) => {
    let b = "";
    req.on("data", (d) => (b += d));
    req.on("end", () => {
      const p = JSON.parse(b);
      const one = (m) => { calls.push(m.method); return handler(m, res); };
      const out = Array.isArray(p) ? p.map(one) : one(p);
      if (out === "503") { res.writeHead(503); return res.end("down"); }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    });
  });
  return new Promise((r) => s.listen(0, "127.0.0.1", () => r({ s, calls, url: `http://127.0.0.1:${s.address().port}` })));
}
const ok = (m, result) => ({ jsonrpc: "2.0", id: m.id, result });

test("reads fail over to the next endpoint on refused connections and HTTP 503, and come back to the primary later", { timeout: 30000 }, async () => {
  const down = await rpcServer(() => "503");
  const good = await rpcServer((m) => ok(m, m.method === "eth_blockNumber" ? "0x2a" : "0x14a34"));
  const p = new FailoverJsonRpcProvider(["http://127.0.0.1:1", down.url, good.url], 84532, { staticNetwork: true, stickMs: 300 });
  try {
    assert.equal(await p.getBlockNumber(), 42);
    assert.equal(p.active, 2);
    assert.ok(p.failovers >= 1);
    assert.equal(await p.getBlockNumber(), 42); // sticks to the working endpoint
    await new Promise((r) => setTimeout(r, 350));
    assert.equal(await p.getBlockNumber(), 42); // primary retried after stickMs, still down -> back to the fallback
  } finally { p.destroy(); down.s.close(); good.s.close(); }
});

test("a JSON-RPC error (revert) is not a failover; a raw tx the fallback already knows counts as sent with its hash", { timeout: 30000 }, async () => {
  const prim = await rpcServer((m) => ({ jsonrpc: "2.0", id: m.id, error: { code: 3, message: "execution reverted", data: "0x" } }));
  const fb = await rpcServer((m) => ok(m, "0x1"));
  const p = new FailoverJsonRpcProvider([prim.url, fb.url], 84532, { staticNetwork: true });
  try {
    await assert.rejects(p.call({ to: ethers.ZeroAddress, data: "0x" }));
    assert.equal(fb.calls.length, 0, "fallback not used for a revert");
  } finally { p.destroy(); prim.s.close(); fb.s.close(); }
  const known = await rpcServer((m) => ({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "already known" } }));
  const p2 = new FailoverJsonRpcProvider(["http://127.0.0.1:1", known.url], 84532, { staticNetwork: true });
  try {
    const raw = await ethers.Wallet.createRandom().signTransaction({ to: ethers.ZeroAddress, value: 1n, nonce: 0, gasLimit: 21000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 1n, chainId: 84532, type: 2 });
    const h = await p2.send("eth_sendRawTransaction", [raw]);
    assert.equal(h, ethers.keccak256(raw));
  } finally { p2.destroy(); known.s.close(); }
});

test("rpcUrlsOf: rpcUrl first, then chain.json rpcUrls, then COD_RPC_URLS", () => {
  assert.deepStrictEqual(rpcUrlsOf({ rpcUrl: "a", rpcUrls: ["b"] }, { COD_RPC_URLS: "c, d" }), ["a", "b", "c", "d"]);
});
