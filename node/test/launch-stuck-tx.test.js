// Launch L-2: a transaction priced below a sudden base-fee spike stayed pending forever: tx.wait() never returned and
// every later transaction of the wallet queued behind the stuck nonce (commit after the deadline = unpaid job).
// SafeNonceManager now re-sends the same nonce with higher fees, capped.
import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { ethers } from "ethers";
import { SafeNonceManager } from "../src/wallet.js";
import { CONTRACTS_DIR } from "../src/chain.js";
import { ANVIL, NEEDS_ANVIL } from "./foundry.js";

const KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"; // anvil's public test account #0
const gwei = (n) => ethers.parseUnits(String(n), "gwei");

async function anvil(extra = []) {
  const port = 24545 + Math.floor(Math.random() * 1000);
  const p = spawn(ANVIL, ["--port", String(port), "--silent", "--block-time", "1", ...extra], { stdio: "ignore" });
  const chain = new ethers.JsonRpcProvider(`http://127.0.0.1:${port}`, 31337, { staticNetwork: true, pollingInterval: 100 });
  for (let i = 0; i < 60; i++) { try { await chain.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 150)); } }
  return { p, chain };
}

test("a transaction stuck under a base-fee spike is re-sent with a higher fee and confirms (plain + contract call)", { timeout: 60000, skip: NEEDS_ANVIL }, async () => {
  const { p, chain } = await anvil();
  try {
    const nm = new SafeNonceManager(new ethers.Wallet(KEY, chain));
    nm.stuckMs = 1500;
    const logs = [];
    nm.log = (m) => logs.push(m);
    const to = ethers.Wallet.createRandom().address;
    const base = (await chain.getBlock("latest")).baseFeePerGas;
    // priced exactly at today's base fee, then the base fee jumps 20x
    const t = await nm.sendTransaction({ to, value: 1n, maxFeePerGas: base + 1n, maxPriorityFeePerGas: 1n });
    await chain.send("anvil_setNextBlockBaseFeePerGas", ["0x" + (base * 20n).toString(16)]);
    const rc = await t.wait();
    assert.equal(rc.status, 1);
    assert.notEqual(rc.hash, t.hash, "confirmed as the fee-bumped replacement");
    assert.ok(logs.some((l) => /re-sent with fee/.test(l)), logs.join("\n"));
    assert.equal(await chain.getBalance(to), 1n);
    // the next transaction of the wallet is not blocked
    const t2 = await nm.sendTransaction({ to, value: 2n });
    assert.equal((await t2.wait()).status, 1);
    // contract calls (ethers re-wraps the response) get the same watchdog
    const art = JSON.parse(fs.readFileSync(path.join(CONTRACTS_DIR, "artifacts", "MockUSDC.sol", "MockUSDC.json"), "utf8"));
    const usdc = await (await new ethers.ContractFactory(art.abi, art.bytecode.object || art.bytecode, nm).deploy()).waitForDeployment();
    const b2 = (await chain.getBlock("latest")).baseFeePerGas;
    const call = await usdc.mint(to, 5n, { maxFeePerGas: b2 + 1n, maxPriorityFeePerGas: 1n });
    await chain.send("anvil_setNextBlockBaseFeePerGas", ["0x" + (b2 * 20n).toString(16)]);
    const crc = await call.wait();
    assert.equal(crc.status, 1);
    assert.equal(await usdc.balanceOf(to), 5n);
    assert.ok(Array.isArray(crc.logs) && crc.logs.length === 1, "contract receipt with logs");
  } finally { p.kill(); }
});

test("fee bumps stop at the cap (COD_MAX_FEE_GWEI) and a reverted transaction still throws CALL_EXCEPTION", { timeout: 60000, skip: NEEDS_ANVIL }, async () => {
  const { p, chain } = await anvil();
  const old = process.env.COD_MAX_FEE_GWEI;
  try {
    const nm = new SafeNonceManager(new ethers.Wallet(KEY, chain));
    nm.stuckMs = 800;
    const logs = [];
    nm.log = (m) => logs.push(m);
    const base = (await chain.getBlock("latest")).baseFeePerGas;
    process.env.COD_MAX_FEE_GWEI = ethers.formatUnits(base * 2n, "gwei");
    const t = await nm.sendTransaction({ to: ethers.ZeroAddress, value: 1n, maxFeePerGas: base + 1n, maxPriorityFeePerGas: 1n });
    await chain.send("anvil_setNextBlockBaseFeePerGas", ["0x" + (base * 1000n).toString(16)]);
    nm.maxWaitMs = 6000;
    await assert.rejects(t.wait(), (e) => e.code === "TX_TIMEOUT", "gives up with TX_TIMEOUT instead of hanging forever");
    const fees = logs.map((l) => l.match(/(?:re-sent with fee|to) ([\d.]+) gwei/)).filter(Boolean).map((m) => Number(m[1]));
    assert.ok(fees.length >= 1, logs.join("\n"));
    assert.ok(fees.every((f) => f <= Number(process.env.COD_MAX_FEE_GWEI) + 1e-9), `fees ${fees} above cap ${process.env.COD_MAX_FEE_GWEI}`);
    // a mined-but-reverted transaction still throws CALL_EXCEPTION (explicit gas: the estimate would refuse it)
    const nm2 = new SafeNonceManager(new ethers.Wallet("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d", chain)); // anvil public test account #1
    const bad = await nm2.sendTransaction({ data: "0x60006000fd", gasLimit: 100000n });
    await assert.rejects(bad.wait(), (e) => e.code === "CALL_EXCEPTION" && e.receipt && e.receipt.status === 0);
  } finally { if (old === undefined) delete process.env.COD_MAX_FEE_GWEI; else process.env.COD_MAX_FEE_GWEI = old; p.kill(); }
});
