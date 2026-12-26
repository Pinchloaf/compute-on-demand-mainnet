#!/usr/bin/env node
"use strict";
// Pay for one hub job with a REAL x402 v2 "exact" payment on Base Sepolia (testnet USDC).
// Needs: `npm i ethers` (not a runtime dependency of the hub), a throwaway testnet wallet
// with Base Sepolia USDC from a faucet, and a hub running with COD_X402_FACILITATOR_URL
// pointing at a testnet facilitator (default https://x402.org/facilitator).
//   COD_TEST_PRIVATE_KEY=0x... node scripts/x402-testnet-client.cjs http://127.0.0.1:8790 run_cpu_task '{"task":"sha256","input":"hi"}'
// Refuses any network other than Base Sepolia. --sign-only prints the payload without calling the hub twice.
const { ethers } = require("ethers");

async function main() {
  const [hub, tool, argsJson] = process.argv.slice(2);
  if (!hub || !tool) throw Error("usage: x402-testnet-client.cjs <hubUrl> <tool> '<json args>' [--sign-only]");
  const pk = process.env.COD_TEST_PRIVATE_KEY;
  if (!pk) throw Error("Set COD_TEST_PRIVATE_KEY to a throwaway TESTNET key");
  const wallet = new ethers.Wallet(pk);
  const args = JSON.parse(argsJson || "{}");
  const url = `${hub.replace(/\/$/, "")}/api/v1/jobs/${tool}`;
  const first = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args) });
  if (first.status !== 402) throw Error(`Expected 402, got ${first.status}: ${await first.text()}`);
  const pr = JSON.parse(Buffer.from(first.headers.get("payment-required"), "base64").toString());
  const acc = pr.accepts[0];
  if (acc.network !== "eip155:84532") throw Error("Refusing: not Base Sepolia (" + acc.network + ")");
  const now = Math.floor(Date.now() / 1000);
  const authorization = { from: wallet.address, to: acc.payTo, value: acc.amount, validAfter: String(now - 60), validBefore: String(now + acc.maxTimeoutSeconds), nonce: ethers.hexlify(ethers.randomBytes(32)) };
  const signature = await wallet.signTypedData(
    { name: acc.extra.name, version: acc.extra.version, chainId: 84532, verifyingContract: acc.asset },
    { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
    authorization,
  );
  const payload = { x402Version: 2, resource: pr.resource, accepted: acc, payload: { signature, authorization } };
  if (process.argv.includes("--sign-only")) return console.log(JSON.stringify(payload, null, 2));
  const paid = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "payment-signature": Buffer.from(JSON.stringify(payload)).toString("base64") }, body: JSON.stringify(args) });
  console.log(paid.status, paid.headers.get("payment-response") ? JSON.parse(Buffer.from(paid.headers.get("payment-response"), "base64").toString()) : "", JSON.stringify(await paid.json(), null, 2).slice(0, 2000));
}
main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
