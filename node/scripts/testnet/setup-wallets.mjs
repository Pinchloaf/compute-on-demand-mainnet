// Create the dedicated TESTNET wallets under COD_TESTNET_DIR (default /workspace/cod-testnet):
//   deployer/  keystore v3 (scrypt) + password file (0600): deploys contracts AND runs the gas relayer
//   provider/, buyer/  AgentWallet homes (COD_NODE_HOME for each role); the fresh agent makes its own wallet
// Idempotent. Never prints private keys. Testnet use only (the node refuses mainnets anyway).
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { ethers } from "ethers";
import { AgentWallet } from "../../src/wallet.js";

const DIR = process.env.COD_TESTNET_DIR || "/workspace/cod-testnet";
fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
const out = {};

const dep = path.join(DIR, "deployer");
fs.mkdirSync(dep, { recursive: true, mode: 0o700 });
if (!fs.existsSync(path.join(dep, "keystore.json"))) {
  const w = ethers.Wallet.createRandom();
  const pw = crypto.randomBytes(32).toString("base64url");
  fs.writeFileSync(path.join(dep, "keystore.json"), await ethers.encryptKeystoreJson({ address: w.address, privateKey: w.privateKey }, pw), { mode: 0o600 });
  fs.writeFileSync(path.join(dep, "password"), pw, { mode: 0o600 });
  out.deployerCreated = true;
}
out.deployer = ethers.getAddress("0x" + JSON.parse(fs.readFileSync(path.join(dep, "keystore.json"), "utf8")).address);

// the "fresh" agent is NOT pre-created: start_earning creates its wallet (zero -> earning)
for (const role of ["provider", "buyer"]) {
  const home = path.join(DIR, role);
  const w = new AgentWallet({ home: path.join(home, "wallet"), env: process.env });
  const r = await w.create({ ownerPassphrase: crypto.randomBytes(12).toString("base64url") });
  out[role] = r.address;
}
fs.writeFileSync(path.join(DIR, "addresses.json"), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
