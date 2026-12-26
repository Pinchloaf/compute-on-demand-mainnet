// Send the deployer's leftover test USDC back to an address (default: Darren's wallet, the tip address).
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
const DIR = process.env.COD_TESTNET_DIR || "/workspace/cod-testnet";
const TO = ethers.getAddress(process.argv[2] || "0x90503aa561aAFb274Bf59bDc5b014A406Bf375b3");
const keep = ethers.parseUnits(process.argv[3] || "0", 6);
const chain = new ethers.JsonRpcProvider(process.env.LIVE_RPC || "https://sepolia.base.org", 84532, { staticNetwork: true });
const w = (await ethers.Wallet.fromEncryptedJson(fs.readFileSync(path.join(DIR, "deployer", "keystore.json"), "utf8"), fs.readFileSync(path.join(DIR, "deployer", "password"), "utf8"))).connect(chain);
const usdc = new ethers.Contract("0x036CbD53842c5426634e7929541eC2318f3dCF7e", ["function balanceOf(address) view returns (uint256)", "function transfer(address,uint256) returns (bool)"], w);
const b = await usdc.balanceOf(w.address);
if (b <= keep) { console.log("nothing to return"); process.exit(0); }
const r = await (await usdc.transfer(TO, b - keep)).wait();
console.log(`returned ${ethers.formatUnits(b - keep, 6)} USDC to ${TO}: https://sepolia.basescan.org/tx/${r.hash}`);
