// Launch L-10 (chaos C8): a transaction reorged out (or dropped from the mempool) after its sender stopped waiting left a
// nonce gap; every later transaction of the wallet sat queued until TX_TIMEOUT (30 min) - the buyer hung. The watchdog now
// fills the gap with a 0-ETH self-transfer (it does not re-run the dropped action).
import test from "node:test";
import assert from "node:assert";
import { spawn } from "node:child_process";
import { ethers } from "ethers";
import { SafeNonceManager } from "../src/wallet.js";
import { ANVIL, NEEDS_CHAIN } from "./foundry.js";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("after a tx of ours is dropped (mempool / reorg), the next tx of the same wallet still confirms (gap filled, dropped action not re-run)", { skip: NEEDS_CHAIN, timeout: 60000 }, async () => {
  const port = 25545 + Math.floor(Math.random() * 1000);
  const anvil = spawn(ANVIL, ["--port", String(port), "--silent", "--chain-id", "31337"], { stdio: "ignore" });
  try {
    const url = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 60; i++) { if (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok).catch(() => false)) break; await sleep(250); }
    const p = new ethers.JsonRpcProvider(url, 31337, { staticNetwork: true, pollingInterval: 100 });
    const w = new ethers.Wallet("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", p); // anvil public account #2
    const logs = [];
    const s = new SafeNonceManager(w);
    s.stuckMs = 1500;
    s.log = (l) => logs.push(l);
    const a = ethers.Wallet.createRandom().address, b = ethers.Wallet.createRandom().address;
    const n0 = await p.getTransactionCount(w.address, "latest");
    await p.send("evm_setAutomine", [false]);
    const t1 = await s.sendTransaction({ to: a, value: 111n }); // fire-and-forget (nobody waits on it)...
    await p.send("anvil_dropTransaction", [t1.hash]); // ...and the mempool drops it (eviction / node restart / reorg)
    await p.send("evm_setIntervalMining", [1]);
    const t0 = Date.now();
    await (await s.sendTransaction({ to: b, value: 222n })).wait();
    assert.equal(await p.getBalance(b), 222n, "the next transaction confirmed");
    assert.ok(Date.now() - t0 < 20000, "within seconds, not after TX_TIMEOUT");
    assert.equal(await p.getBalance(a), 0n, "the dropped action was not re-run");
    assert.equal(await p.getTransactionCount(w.address, "latest"), n0 + 2, "gap filler + the new tx");
    assert.ok(logs.some((l) => /was missing .*filled with a 0-ETH self-transfer/.test(l)), logs.join("\n"));
  } finally { anvil.kill(); }
});
