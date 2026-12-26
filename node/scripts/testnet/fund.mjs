// TESTNET ONLY. Fund a Base Sepolia test wallet: ETH from the deployer, test USDC from the test buyer wallet
// (EIP-3009 transferWithAuthorization signed by the buyer, submitted by the deployer, so the buyer needs no ETH).
//   node fund.mjs <to> [eth=0.001] [usdc=0]
// Keys are read from $COD_TESTNET_DIR and never printed.
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import { AgentWallet } from "../../src/wallet.js";
const DIR = process.env.COD_TESTNET_DIR || "/workspace/cod-testnet";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const [toArg, ethArg = "0.001", usdcArg = "0"] = process.argv.slice(2);
const to = ethers.getAddress(toArg);
const chain = new ethers.JsonRpcProvider(process.env.LIVE_RPC || "https://sepolia.base.org", 84532, { staticNetwork: true });
if (Number((await chain.getNetwork()).chainId) !== 84532) throw new Error("not Base Sepolia");
const dep = (await ethers.Wallet.fromEncryptedJson(fs.readFileSync(path.join(DIR, "deployer", "keystore.json"), "utf8"), fs.readFileSync(path.join(DIR, "deployer", "password"), "utf8").trim())).connect(chain);
const out = { to };
if (Number(ethArg) > 0) {
  const r = await (await dep.sendTransaction({ to, value: ethers.parseEther(ethArg) })).wait();
  out.eth = { amount: ethArg, tx: `https://sepolia.basescan.org/tx/${r.hash}` };
}
if (Number(usdcArg) > 0) {
  const buyer = await new AgentWallet({ home: path.join(DIR, "buyer", "wallet"), env: process.env }).signer(chain);
  const usdc = new ethers.Contract(USDC, ["function name() view returns (string)", "function version() view returns (string)", "function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)"], dep);
  const value = ethers.parseUnits(usdcArg, 6), nonce = ethers.hexlify(ethers.randomBytes(32)), before = Math.floor(Date.now() / 1000) + 3600;
  const domain = { name: await usdc.name(), version: await usdc.version(), chainId: 84532, verifyingContract: USDC };
  const types = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] };
  const sig = ethers.Signature.from(await buyer.signTypedData(domain, types, { from: buyer.address, to, value, validAfter: 0, validBefore: before, nonce }));
  const r = await (await usdc.transferWithAuthorization(buyer.address, to, value, 0, before, nonce, sig.v, sig.r, sig.s)).wait();
  out.usdc = { amount: usdcArg, from: buyer.address, tx: `https://sepolia.basescan.org/tx/${r.hash}` };
}
console.log(JSON.stringify(out, null, 2));
