// Launch L-9 (chaos C6): with a single RPC endpoint (the default) one HTTP 503 or dropped answer failed the call (a provider
// crashed at start, a commit was lost). Transport failures are retried now, and a transaction whose answer was lost is
// recognised on the re-send (same hash, sent once) instead of failing with "nonce too low".
import test from "node:test";
import assert from "node:assert";
import http from "node:http";
import { spawn } from "node:child_process";
import { ethers } from "ethers";
import { FailoverJsonRpcProvider } from "../src/chain.js";
import { SafeNonceManager } from "../src/wallet.js";
import { ANVIL, NEEDS_CHAIN } from "./foundry.js";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("single endpoint: 503s and lost answers are retried; a tx whose answer was lost is sent exactly once", { skip: NEEDS_CHAIN, timeout: 60000 }, async () => {
  const port = 24545 + Math.floor(Math.random() * 1000);
  const anvil = spawn(ANVIL, ["--port", String(port), "--silent", "--chain-id", "31337"], { stdio: "ignore" });
  const upstream = `http://127.0.0.1:${port}`;
  let n = 0, dropSend = 1, dropped = 0, e503 = 0;
  const proxy = http.createServer((req, res) => {
    let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => {
      n++;
      if (n % 2 === 0) { e503++; res.writeHead(503); return res.end("busy"); } // every other request
      const isSend = b.includes("eth_sendRawTransaction");
      const up = http.request(upstream, { method: "POST", headers: { "content-type": "application/json" } }, (r) => {
        let out = ""; r.on("data", (d) => (out += d)); r.on("end", () => {
          if (isSend && dropSend > 0) { dropSend--; dropped++; return req.socket.destroy(); } // the tx went in; its answer is lost
          res.writeHead(r.statusCode, { "content-type": "application/json" }); res.end(out);
        });
      });
      up.on("error", () => res.destroy()); up.end(b);
    });
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  try {
    for (let i = 0; i < 60; i++) { if (await fetch(upstream, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok).catch(() => false)) break; await sleep(250); }
    const p = new FailoverJsonRpcProvider([`http://127.0.0.1:${proxy.address().port}`], 31337, { staticNetwork: true, pollingInterval: 100 });
    for (let i = 0; i < 10; i++) assert.ok(/^0x/.test(await p.send("eth_blockNumber", [])));
    assert.ok(e503 >= 5, "the proxy really failed half the calls");
    const w = new ethers.Wallet("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"); // anvil public account #1
    const signer = new SafeNonceManager(w.connect(p));
    const nonce0 = await p.getTransactionCount(w.address, "latest");
    const to = ethers.Wallet.createRandom().address;
    const tx = await signer.sendTransaction({ to, value: 12345n });
    await tx.wait();
    assert.equal(dropped, 1, "the answer to the send was dropped once");
    assert.equal(await p.getTransactionCount(w.address, "latest"), nonce0 + 1, `exactly one transaction (balance ${await p.getBalance(to)})`);
    assert.equal(await p.getBalance(to), 12345n, "sent once, not twice");
    const tx2 = await signer.sendTransaction({ to, value: 1n }); // the nonce manager is still in step
    await tx2.wait();
    assert.equal(await p.getBalance(to), 12346n);
  } finally { proxy.close(); anvil.kill(); }
});
