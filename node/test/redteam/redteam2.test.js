// RED TEAM round 2, node side: the deterministic reviewer scans (selectors, opcodes, hardcoded addresses, token call
// sites, storage) were blind to a drain whose destination / trigger / selector are IMMUTABLES from constructor args.
// Needs: forge build (artifacts/Vaults.sol) and anvil. Regression test: PASSES when the attack is BLOCKED (the reviewer
// scans the runtime the initcode really deploys and fails the constructor-set address and token selector).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";
import { ethers } from "ethers";
import { reviewSet, ALL_PASS, deployedRuntime } from "../../src/gov/reviewer.js";

const ART = path.resolve(import.meta.dirname, "../../../contracts/artifacts");
const art = (f, n) => JSON.parse(fs.readFileSync(path.join(ART, f, n + ".json"), "utf8"));

test("RT2-04 BLOCKED: an immutable-hidden drain fails the deployed-runtime scan", async () => {
  const C = art("Vaults.sol", "CleanVault"), E = art("Vaults.sol", "EvilVault"), U = art("MockUSDC.sol", "MockUSDC");
  const port = 18600 + Math.floor(Math.random() * 300);
  const anvil = spawn(path.join(os.homedir(), ".foundry/bin/anvil"), ["--port", String(port), "--silent"], { stdio: "ignore" });
  try {
    const prov = new ethers.JsonRpcProvider("http://127.0.0.1:" + port);
    for (let i = 0; i < 50; i++) { try { await prov.getBlockNumber(); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }
    const deployer = await prov.getSigner(0), attacker = await prov.getSigner(1);
    const usdc = await new ethers.ContractFactory(U.abi, U.bytecode.object, deployer).deploy();
    await usdc.waitForDeployment();
    const key = ethers.id("attacker secret");
    const trigger = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "bytes32"], [await attacker.getAddress(), key]));
    const sink = await attacker.getAddress();
    const fE = new ethers.ContractFactory(E.abi, E.bytecode.object, deployer);
    const tx = await fE.getDeployTransaction(await usdc.getAddress(), sink, trigger, "0xa9059cbb");
    const initcode = tx.data;
    // ---- the reviewer: proposed initcode (ctor args included, hash matches), runtime from the build artifact,
    // previous version = CleanVault, spec claims "no change". tests/fuzz/static runners are stubs that pass: the
    // drain needs a keccak preimage, so no fuzzer or the existing suite reaches it (assumption stated in the report).
    const pass = async () => ({ passed: true, ok: true, count: 10, prevCount: 10 });
    const r = await reviewSet({ contracts: [{ name: "Vault", proposedInitHash: ethers.keccak256(initcode), build: { initcode, runtime: E.deployedBytecode.object, storageLayout: { storage: [] } }, prev: { runtime: C.deployedBytecode.object, storageLayout: { storage: [] } }, spec: {} }], sources: { "Vault.sol": "contract V {}" } }, { runners: { tests: pass, fuzz: pass, static: pass, deploy: (ic) => deployedRuntime(prov, ic) } });
    assert.notEqual(r.bits, ALL_PASS, "the review fails");
    const ev = JSON.stringify(r.evidence);
    assert.ok(ev.includes(sink.slice(2).toLowerCase()), "constructor-set sink address is evidence: " + ev);
    assert.ok(ev.includes("0xa9059cbb"), "constructor-set token selector is evidence");
    // ---- and the endorsed bytes really drain
    const evil = await fE.deploy(await usdc.getAddress(), sink, trigger, "0xa9059cbb");
    await evil.waitForDeployment();
    await (await usdc.mint(await evil.getAddress(), 5_000_000_000n)).wait();
    await (await evil.connect(attacker).poke(key, { gasLimit: 300_000 })).wait(); // explicit gas: the inner call is unchecked
    assert.equal(await usdc.balanceOf(sink), 5_000_000_000n, "vault drained to the attacker");
    // the deployed runtime DOES contain the address; the scanned artifact does not
    const live = await prov.getCode(await evil.getAddress());
    assert.ok(live.toLowerCase().includes(sink.slice(2).toLowerCase()) && !E.deployedBytecode.object.toLowerCase().includes(sink.slice(2).toLowerCase()));
      prov.destroy();
  } finally { anvil.kill(); }
});
