// SafeNonceManager against anvil: a reverting estimate burns no nonce; two processes on one wallet recover.
import test from "node:test";
import assert from "node:assert";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { ethers } from "ethers";
import { SafeNonceManager } from "../src/wallet.js";

import { ANVIL, NEEDS_ANVIL } from "./foundry.js";
const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // anvil's public test account #0

test("SafeNonceManager: reverted estimate keeps the nonce; a second process on the same wallet doesn't wedge it", { timeout: 60000, skip: NEEDS_ANVIL }, async () => {
  const port = 23545 + Math.floor(Math.random() * 1000);
  const anvil = spawn(ANVIL, ["--port", String(port), "--silent"], { stdio: "ignore" });
  const url = `http://127.0.0.1:${port}`;
  let chain;
  try {
    for (let i = 0; i < 50; i++) {
      if (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok).catch(() => false)) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    chain = new ethers.JsonRpcProvider(url, undefined, { staticNetwork: false });
    const a = new SafeNonceManager(new ethers.Wallet(KEY, chain));
    const b = new SafeNonceManager(new ethers.Wallet(KEY, chain)); // "the other process"
    const to = ethers.Wallet.createRandom().address;
    await (await a.sendTransaction({ to, value: 1n })).wait();
    // a call that reverts at estimateGas (deploy code that always reverts)
    await assert.rejects(a.sendTransaction({ data: "0x60006000fd" }));
    const r1 = await a.sendTransaction({ to, value: 2n });
    assert.equal(r1.nonce, 1); // the reverted one did not burn nonce 1
    await r1.wait();
    await (await b.sendTransaction({ to, value: 3n })).wait(); // b used nonce 2 behind a's back
    await (await b.sendTransaction({ to, value: 4n })).wait();
    const r2 = await a.sendTransaction({ to, value: 5n }); // a still thinks 2 -> nonce too low -> resync -> 4
    assert.equal(r2.nonce, 4);
    await r2.wait();
    // parallel sends from one manager get distinct nonces
    const many = await Promise.all([6n, 7n, 8n].map((v) => a.sendTransaction({ to, value: v })));
    assert.deepEqual(many.map((t) => t.nonce).sort(), [5, 6, 7]);
    await Promise.all(many.map((t) => t.wait()));
    assert.equal(await chain.getBalance(to), 1n + 2n + 3n + 4n + 5n + 6n + 7n + 8n);
  } finally {
    try { chain && chain.destroy(); } catch {}
    anvil.kill();
  }
});
