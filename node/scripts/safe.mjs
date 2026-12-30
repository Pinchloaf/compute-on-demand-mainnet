#!/usr/bin/env node
// Owner operations through the Safe multisig (no keys here: this only BUILDS Transaction Builder batches
// and READS the chain).
//
//   node scripts/safe.mjs accept   --network base              -> networks/base/safe-accept-ownership.json
//   node scripts/safe.mjs op       --network base --contract escrow --fn setLimits --args 100000000,100000000,20000000000 [--out f.json]
//   node scripts/safe.mjs verify   --network base [--safe 0x…] -> owner()/pendingOwner() of all 3 contracts + Safe threshold/owners
//   node scripts/safe.mjs ops                                  -> list of owner-only functions
//
// Load the JSON at app.safe.global -> your Safe -> Apps -> Transaction Builder -> "drag and drop" / Load,
// review every call, Create batch, Send batch, collect 2 of 3 signatures, Execute.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { artifact } from "../src/chain.js";

const args = process.argv.slice(2);
const cmd = args[0];
const flag = (k) => { const i = args.indexOf("--" + k); return i < 0 ? null : args[i + 1]; };
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const NAMES = { registry: "ProviderRegistry", reputation: "Reputation", escrow: "JobEscrow" };
const cfgFile = flag("chain") || path.join(REPO, "networks", flag("network") || "base", "chain.json");
const cfg = () => JSON.parse(fs.readFileSync(cfgFile, "utf8"));

export function batch(chainId, safe, name, txs) {
  return { version: "1.0", chainId: String(chainId), createdAt: Date.now(), meta: { name, description: name, txBuilderVersion: "1.16.5", createdFromSafeAddress: safe || "" }, transactions: txs.map((t) => ({ to: t.to, value: "0", data: t.data, contractMethod: null, contractInputsValues: null })) };
}
export function ownerOps() {
  const out = {};
  for (const [k, n] of Object.entries(NAMES)) {
    const abi = new ethers.Interface(artifact(n).abi);
    out[k] = abi.fragments.filter((f) => f.type === "function" && f.stateMutability === "nonpayable" && /^(set|transferOwnership|acceptOwnership)/.test(f.name)).map((f) => f.format("sighash"));
  }
  return out;
}
export function encodeOp(contract, fn, rawArgs) {
  const n = NAMES[contract];
  if (!n) throw new Error("--contract must be registry | reputation | escrow");
  const iface = new ethers.Interface(artifact(n).abi);
  const f = iface.getFunction(fn);
  const vals = rawArgs ? String(rawArgs).split(",").map((x) => x.trim()) : [];
  if (vals.length !== f.inputs.length) throw new Error(`${f.format("sighash")} takes ${f.inputs.length} args, got ${vals.length}`);
  return iface.encodeFunctionData(f, vals.map((v,i)=>{if(f.inputs[i].type!=="bool")return v;if(v==="true")return true;if(v==="false")return false;throw new Error(`${f.format("sighash")} arg ${i+1} must be true or false, got ${JSON.stringify(v)}`);}));
}

async function main() {
  if (cmd === "ops") return console.log(JSON.stringify(ownerOps(), null, 2));
  const c = cfg();
  const safe = flag("safe") || c.safe;
  if (cmd === "accept") {
    const iface = new ethers.Interface(["function acceptOwnership()"]);
    const b = batch(c.chainId, safe, "Compute on Demand: accept ownership", ["registry", "reputation", "escrow"].map((k) => ({ to: c[k], data: iface.encodeFunctionData("acceptOwnership") })));
    const out = flag("out") || path.join(path.dirname(cfgFile), "safe-accept-ownership.json");
    fs.writeFileSync(out, JSON.stringify(b, null, 2) + "\n");
    return console.log("wrote " + out);
  }
  if (cmd === "op") {
    const contract = flag("contract"), fn = flag("fn");
    const data = encodeOp(contract, fn, flag("args"));
    const b = batch(c.chainId, safe, `Compute on Demand: ${contract}.${fn}(${flag("args") || ""})`, [{ to: c[contract], data }]);
    const out = flag("out") || path.join(path.dirname(cfgFile), `safe-${contract}-${String(fn).split("(")[0]}.json`);
    fs.writeFileSync(out, JSON.stringify(b, null, 2) + "\n");
    return console.log(`wrote ${out}\n  to ${c[contract]}\n  data ${data}`);
  }
  if (cmd === "verify" && c.governance) {
    // Core + Governance mainnet set: ParamRegistry owns the core contracts; the Safe is the veto-only guardian + arbiter.
    const { verifyMainnetStack } = await import("./mainnet-deploy.mjs");
    const p = new ethers.JsonRpcProvider(flag("rpc") || c.rpcUrl, c.chainId, { staticNetwork: true });
    const v = await verifyMainnetStack(p, c, safe ? { safe } : {});
    console.log(JSON.stringify({ ok: v.ok, governance: true, owner: c.governance.params, guardian: c.governance.guardian, failed: v.checks.filter((x) => !x.ok).map((x) => x.what), checks: v.checks.length }, null, 2));
    if (!v.ok) process.exitCode = 1;
    return;
  }
  if (cmd === "verify") {
    const p = new ethers.JsonRpcProvider(flag("rpc") || c.rpcUrl, c.chainId, { staticNetwork: true });
    const own = ["function owner() view returns (address)", "function pendingOwner() view returns (address)"];
    const rows = {};
    let allSafe = true;
    for (const k of ["registry", "reputation", "escrow"]) {
      const ct = new ethers.Contract(c[k], own, p);
      const [o, po] = await Promise.all([ct.owner(), ct.pendingOwner()]);
      rows[k] = { address: c[k], owner: o, pendingOwner: po };
      if (!safe || o.toLowerCase() !== safe.toLowerCase() || po !== ethers.ZeroAddress) allSafe = false;
    }
    let safeInfo = null;
    if (safe) {
      const s = new ethers.Contract(safe, ["function getThreshold() view returns (uint256)", "function getOwners() view returns (address[])"], p);
      safeInfo = { address: safe, code: (await p.getCode(safe)) !== "0x", threshold: Number(await s.getThreshold().catch(() => 0)), owners: await s.getOwners().catch(() => []) };
    }
    const ok = allSafe && safeInfo && safeInfo.code && safeInfo.threshold >= 2;
    console.log(JSON.stringify({ ok, contracts: rows, safe: safeInfo }, null, 2));
    if (!ok) process.exitCode = 1;
    return;
  }
  console.log("usage: safe.mjs accept|op|verify|ops --network base [...]");
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(e.message); process.exit(1); });
