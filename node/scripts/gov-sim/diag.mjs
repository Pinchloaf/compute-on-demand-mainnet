
import fs from "node:fs";
import { ethers } from "ethers";
import { artifact } from "../../src/chain.js";
const S = JSON.parse(fs.readFileSync("/workspace/cod-testnet/gov-live/state.json","utf8"));
const W = JSON.parse(fs.readFileSync("/workspace/cod-testnet/gov-live/wallets.json","utf8"));
const p = new ethers.JsonRpcProvider("https://sepolia.base.org", 84532, { staticNetwork: true });
const reg = new ethers.Contract(S.cfg.registry, artifact("ProviderRegistry").abi, p);
console.log("verifierStake", String(await reg.verifierStake()), "minAge", String(await reg.verifierMinAge()));
for (const n of ["d0","d1","d2","d3","prov"]) { const a = new ethers.Wallet(W[n]).address; console.log(n, a.slice(0,8), "stake", String(await reg.stakeOf(a)), "free", String(await reg.freeStake(a)), "judge cpu2", await reg.isVerifierFor(a, 2, Math.floor(Date.now()/1000)).catch(e=>"?")); }
console.log("steps", ["dc05.cleanup","dc05b.pause","dc05b.paused"].map(k=>k+"="+JSON.stringify(S.steps[k])).join(" "));
