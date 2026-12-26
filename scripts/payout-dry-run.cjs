#!/usr/bin/env node
"use strict";
// Print what a payout batch WOULD send. Never signs or broadcasts anything.
//   node scripts/payout-dry-run.cjs <batch.json>
// Sending is deliberately not implemented: the operator sends from a treasury wallet
// by hand (testnet first), then calls POST /api/admin/v1/payouts/<id>/paid with tx hashes.
const fs = require("node:fs");
const file = process.argv[2];
if (!file) {
  console.error("usage: node scripts/payout-dry-run.cjs <.cod-state/payouts/batch_....json>");
  process.exit(2);
}
const b = JSON.parse(fs.readFileSync(file, "utf8"));
if (b.network === "eip155:8453") {
  console.error("Refusing: this MVP only prepares testnet (Base Sepolia) payouts.");
  process.exit(1);
}
console.log(`Batch ${b.batchId}  status=${b.status}  network=${b.network}  token=${b.token} (${b.tokenLabel})`);
console.log(`Total ${b.totalUsd} USDC in ${b.transfers.length} transfer(s). DRY RUN: nothing is sent.\n`);
for (const t of b.transfers) console.log(`  -> ${t.to}  ${t.amountUsd} USDC  (USDC.transfer calldata ${t.calldata.slice(0, 18)}…)`);
console.log(`\nTo pay on testnet: send each transfer from the treasury wallet (e.g. MetaMask on Base Sepolia),\nthen record it: POST /api/admin/v1/payouts/${b.batchId}/paid {"txHashes":[...]}`);
