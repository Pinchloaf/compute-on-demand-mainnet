// Public-RPC rate limits (sepolia.base.org answers HTTP 200 + JSON-RPC -32007 "25/second request
// limit reached"): retried with backoff, never mistaken for a getLogs block-range limit.
import test from "node:test";
import assert from "node:assert";
import http from "node:http";
import { ethers } from "ethers";
import { RetryingJsonRpcProvider, isRateLimited, logs } from "../src/chain.js";

const LIMIT = { code: -32007, message: "25/second request limit reached" };
function fakeRpc(handler) {
  const seen = [];
  const srv = http.createServer(async (req, res) => {
    let b = ""; for await (const c of req) b += c;
    const j = JSON.parse(b); seen.push(j);
    const one = (m) => handler(m, seen);
    const out = Array.isArray(j) ? j.map(one) : one(j);
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(out));
  });
  return new Promise((r) => srv.listen(0, "127.0.0.1", () => r({ srv, seen, url: `http://127.0.0.1:${srv.address().port}` })));
}

test("isRateLimited: -32007 / 429 / messages; not block-range errors", () => {
  assert.ok(isRateLimited(LIMIT));
  assert.ok(isRateLimited({ code: 429 }));
  assert.ok(isRateLimited(new Error('could not coalesce error (error={ "code": -32007, "message": "25/second request limit reached" })')));
  assert.ok(!isRateLimited({ code: -32600, message: "eth_getLogs is limited to a 10000 range" }));
  assert.ok(!isRateLimited({ code: -32000, message: "block range too large" }));
});

test("RetryingJsonRpcProvider retries only rate-limited calls and succeeds", async () => {
  let n = 0;
  const { srv, seen, url } = await fakeRpc((m) => {
    if (m.method === "eth_blockNumber") return ++n <= 2 ? { jsonrpc: "2.0", id: m.id, error: LIMIT } : { jsonrpc: "2.0", id: m.id, result: "0x10" };
    return { jsonrpc: "2.0", id: m.id, result: "0x14a34" };
  });
  try {
    const p = new RetryingJsonRpcProvider(url, 84532, { staticNetwork: true, batchMaxCount: 1 });
    assert.strictEqual(await p.getBlockNumber(), 16);
    assert.strictEqual(p.rateLimited, 2);
    const plain = new ethers.JsonRpcProvider(url, 84532, { staticNetwork: true, batchMaxCount: 1 });
    n = 0;
    await assert.rejects(plain.getBlockNumber()); // what every caller saw before
    assert.ok(seen.length >= 4);
    p.destroy(); plain.destroy();
  } finally { srv.close(); }
});

test("a rate-limited sendRawTransaction in a batch is re-sent, a successful one is not", async () => {
  const sends = [];
  let first = true;
  const { srv, url } = await fakeRpc((m) => {
    if (m.method === "eth_sendRawTransaction") { sends.push(m.params[0]); if (first && m.params[0] === "0x02") { first = false; return { jsonrpc: "2.0", id: m.id, error: LIMIT }; } return { jsonrpc: "2.0", id: m.id, result: "0x" + "ab".repeat(32) }; }
    return { jsonrpc: "2.0", id: m.id, result: "0x1" };
  });
  try {
    const p = new RetryingJsonRpcProvider(url, 84532, { staticNetwork: true });
    const res = await p._send([{ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: ["0x01"] }, { jsonrpc: "2.0", id: 2, method: "eth_sendRawTransaction", params: ["0x02"] }]);
    assert.deepStrictEqual(sends, ["0x01", "0x02", "0x02"]);
    assert.ok(res.every((r) => r.result));
    p.destroy();
  } finally { srv.close(); }
});

test("logs(): a rate-limit error waits and keeps the window (no shrink-to-50 retry storm)", async () => {
  let calls = 0, limited = 0;
  const { srv, url } = await fakeRpc((m) => {
    if (m.method === "eth_blockNumber") return { jsonrpc: "2.0", id: m.id, result: ethers.toQuantity(9999) };
    if (m.method === "eth_getLogs") { calls++; if (limited < 3) { limited++; return { jsonrpc: "2.0", id: m.id, error: LIMIT }; } return { jsonrpc: "2.0", id: m.id, result: [] }; }
    return { jsonrpc: "2.0", id: m.id, result: "0x14a34" };
  });
  try {
    const p = new ethers.JsonRpcProvider(url, 84532, { staticNetwork: true, batchMaxCount: 1 }); // plain provider: logs() itself must cope
    const c = new ethers.Contract(ethers.ZeroAddress, ["event X(uint256 indexed a)"], p);
    const out = await logs(c, c.filters.X(), 0, "latest");
    assert.deepStrictEqual(out, []);
    assert.strictEqual(calls, 3 + 2, "two 5000-block windows after 3 rate-limited attempts (was: window shrunk to 50 = 200 calls)");
    p.destroy();
  } finally { srv.close(); }
});

test("logs(): when the chain moved past head during the scan, the 'latest' window is re-bounded (no endless retry)", { timeout: 20000 }, async () => {
  let real = 1000, calls = 0;
  const { srv, url } = await fakeRpc((m) => {
    if (m.method === "eth_blockNumber") return { jsonrpc: "2.0", id: m.id, result: ethers.toQuantity(real) };
    if (m.method === "eth_getLogs") {
      calls++;
      real += calls === 1 ? 1000 : 2; // a slow scan: by the last window the chain is 1000+ blocks past head
      const f = m.params[0];
      const from = Number(f.fromBlock), to = f.toBlock === "latest" ? real : Number(f.toBlock);
      if (to - from >= 200) return { jsonrpc: "2.0", id: m.id, error: { code: -32614, message: "eth_getLogs is limited to a 200 range" } };
      return { jsonrpc: "2.0", id: m.id, result: [] };
    }
    return { jsonrpc: "2.0", id: m.id, result: "0x14a34" };
  });
  try {
    const p = new ethers.JsonRpcProvider(url, 84532, { staticNetwork: true, batchMaxCount: 1, cacheTimeout: -1 });
    const c = new ethers.Contract(ethers.ZeroAddress, ["event X(uint256 indexed a)"], p);
    const out = await logs(c, c.filters.X(), 0, "latest");
    assert.deepStrictEqual(out, []);
    assert.ok(calls < 100, `${calls} calls`);
    p.destroy();
  } finally { srv.close(); }
});
