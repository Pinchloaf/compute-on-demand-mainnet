// Bridge Ethereum Sepolia (L1) test ETH from the deployer to the same address on Base Sepolia.
// A plain ETH transfer to the Base Sepolia L1StandardBridge proxy calls depositETH (docs.base.org: base-contracts).
// Testnet only: refuses any L1 that is not Sepolia (11155111). usage: node bridge.mjs [amountEth]   (default: balance - 0.004)
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
const DIR = process.env.COD_TESTNET_DIR || "/workspace/cod-testnet";
const L1_RPC = process.env.L1_RPC || "https://ethereum-sepolia-rpc.publicnode.com";
const L2_RPC = process.env.LIVE_RPC || "https://sepolia.base.org";
const BRIDGE = "0xfd0Bf71F60660E2f608ed56e1659C450eB113120"; // L1StandardBridge (Base Sepolia), per Base docs
const l1 = new ethers.JsonRpcProvider(L1_RPC, 11155111, { staticNetwork: true });
const l2 = new ethers.JsonRpcProvider(L2_RPC, 84532, { staticNetwork: true });
if (Number((await l1.getNetwork()).chainId) !== 11155111) throw new Error("L1 must be Ethereum Sepolia");
const w = (await ethers.Wallet.fromEncryptedJson(fs.readFileSync(path.join(DIR, "deployer", "keystore.json"), "utf8"), fs.readFileSync(path.join(DIR, "deployer", "password"), "utf8"))).connect(l1);
const bal = await l1.getBalance(w.address);
console.log(`L1 Sepolia balance ${ethers.formatEther(bal)} ETH`);
const value = process.argv[2] ? ethers.parseEther(process.argv[2]) : bal - ethers.parseEther("0.004");
if (value <= 0n || value > bal) throw new Error("nothing to bridge");
const l2Before = await l2.getBalance(w.address);
const gas = ((await l1.estimateGas({ from: w.address, to: BRIDGE, value })) * 13n) / 10n; // the bridge + portal path needs ~0.7M gas
const tx = await w.sendTransaction({ to: BRIDGE, value, gasLimit: gas });
console.log(`bridge deposit tx ${tx.hash} (${ethers.formatEther(value)} ETH) https://sepolia.etherscan.io/tx/${tx.hash}`);
await tx.wait();
console.log("L1 confirmed; waiting for the deposit to show up on Base Sepolia (usually 1-3 min)...");
for (let i = 0; i < 90; i++) {
  const b = await l2.getBalance(w.address);
  if (b > l2Before + value / 2n) { console.log(`Base Sepolia balance ${ethers.formatEther(b)} ETH`); process.exit(0); }
  await new Promise((r) => setTimeout(r, 10000));
}
console.log("deposit not visible on L2 yet; check again later"); process.exit(2);
