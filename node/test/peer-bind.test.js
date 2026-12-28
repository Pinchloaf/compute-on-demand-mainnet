// RT4-01 end to end on anvil: a libp2p Ed25519 peer key proves possession through ProviderRegistry.bindPeer and evicts
// a squatter that registered the same peer id first; a wrong key is refused.
import test from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { ethers } from "ethers";
import { generateKeyPair } from "@libp2p/crypto/keys";
import { peerIdFromPrivateKey } from "@libp2p/peer-id";
import { deployAll, artifact } from "../src/chain.js";

const ANVIL = path.join(os.homedir(), ".foundry/bin/anvil");
test("RT4-01: libp2p peer-key proof binds the peer id and evicts an unproven squatter", { skip: !fs.existsSync(ANVIL) && "anvil not installed" }, async () => {
  const port = 19100 + Math.floor(Math.random() * 400);
  const anvil = spawn(ANVIL, ["--port", String(port), "--silent"], { stdio: "ignore" });
  const url = "http://127.0.0.1:" + port;
  const prov = new ethers.JsonRpcProvider(url, 31337, { staticNetwork: true });
  try {
    for (let i = 0; i < 50; i++) {
      if (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' }).then((r) => r.ok).catch(() => false)) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    const [owner, victim, attacker] = await Promise.all([0, 1, 2].map((i) => prov.getSigner(i)));
    const d = await deployAll(owner, { env: { ...process.env } });
    const reg = new ethers.Contract(d.registry, artifact("ProviderRegistry").abi, owner);
    assert.ok(reg, "deployAll returns the registry");
    const key = await generateKeyPair("Ed25519");
    const pid = peerIdFromPrivateKey(key).toMultihash().bytes;
    assert.equal(pid.length, 38);
    await (await reg.connect(attacker).register(pid, "", 0, 1)).wait(); // squat
    assert.equal(await reg.walletForPeer(pid), await attacker.getAddress());
    const msg = ethers.getBytes(await reg.peerBindMessage(await victim.getAddress()));
    const sig = await key.sign(msg);
    const wrong = await (await generateKeyPair("Ed25519")).sign(msg);
    await assert.rejects(reg.connect(victim).bindPeer(pid, ethers.hexlify(wrong.slice(0, 32)), ethers.hexlify(wrong.slice(32))), /bad peer signature/);
    await assert.rejects(reg.connect(attacker).bindPeer(pid, ethers.hexlify(sig.slice(0, 32)), ethers.hexlify(sig.slice(32))), /bad peer signature/);
    await (await reg.connect(victim).bindPeer(pid, ethers.hexlify(sig.slice(0, 32)), ethers.hexlify(sig.slice(32)))).wait();
    await (await reg.connect(victim).register(pid, "", 0, 1)).wait();
    assert.equal(await reg.walletForPeer(pid), await victim.getAddress());
    assert.equal(await reg.peerProven(ethers.keccak256(pid)), true);
    await assert.rejects(reg.connect(attacker).updatePeer(pid, "", 1), /peerId used by another wallet/);
  } finally { prov.destroy(); anvil.kill(); }
});
