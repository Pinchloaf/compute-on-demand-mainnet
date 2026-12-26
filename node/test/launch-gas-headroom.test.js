// Launch L-18 (soak, 1,270 jobs): 4 jobs failed with gasUsed == gasLimit (release / createJob out of gas). The gas estimate
// is taken against the state at estimate time; another job touching a shared slot before inclusion made the real run cost
// more. Sends without an explicit gasLimit now get +25% + 30k headroom (unused gas is not charged).
import test from "node:test";
import assert from "node:assert";
import { spawn } from "node:child_process";
import { ethers } from "ethers";
import { SafeNonceManager } from "../src/wallet.js";
import { ANVIL, NEEDS_CHAIN } from "./foundry.js";

test("transactions without an explicit gas limit get headroom over the estimate; an explicit limit is kept", { skip: NEEDS_CHAIN, timeout: 60000 }, async () => {
  const port = 26545 + Math.floor(Math.random() * 1000);
  const anvil = spawn(ANVIL, ["--port", String(port), "--silent", "--chain-id", "31337"], { stdio: "ignore" });
  try {
    const url = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 60; i++) { if (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok, () => false)) break; await new Promise((r) => setTimeout(r, 100)); }
    const p = new ethers.JsonRpcProvider(url, 31337, { staticNetwork: true, pollingInterval: 100 });
    const w = new SafeNonceManager(new ethers.Wallet("0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a", p));
    const tx = { to: ethers.Wallet.createRandom().address, data: "0x" + "ab".repeat(200) };
    const est = await p.estimateGas({ ...tx, from: await w.getAddress() });
    const s1 = await w.sendTransaction(tx);
    assert.equal(s1.gasLimit, est + est / 4n + 30000n);
    await s1.wait();
    const s2 = await w.sendTransaction({ ...tx, gasLimit: est });
    assert.equal(s2.gasLimit, est);
    await s2.wait();
    const s3 = await w.sendTransaction({ to: tx.to, value: 1n }); // plain transfer: exactly 21000, no headroom needed
    assert.equal(s3.gasLimit, 21000n);
  } finally { anvil.kill(); }
});
