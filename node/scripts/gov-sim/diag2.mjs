
import fs from "node:fs";
import { ethers } from "ethers";
import { artifact } from "../../src/chain.js";
const ST = JSON.parse(fs.readFileSync("/workspace/cod-testnet/gov-live/state.json","utf8"));
const WK = JSON.parse(fs.readFileSync("/workspace/cod-testnet/gov-live/wallets.json","utf8"));
const G = ST.cfg.governance;
const chain = new ethers.JsonRpcProvider("https://sepolia.base.org", 84532, { staticNetwork: true });
const gov = new ethers.Contract(G.governor, artifact("Governor").abi, chain);
const STATE = ["None","Review","Voting","Defeated","Succeeded","Queued","Executed","Failed","Expired","Vetoed","Canceled","Flagged"];
const pid = ST.steps["pilot.propose"]?.id; console.log("pilot", pid?.slice(0,12), STATE[Number(await gov.state(pid))], "steps", Object.keys(ST.steps).filter(k=>k.startsWith("pilot")).length);
const blk = await chain.getBlock("latest"); console.log("chain time", blk.timestamp, new Date(blk.timestamp*1000).toISOString());
const p = await gov.proposal(pid); console.log("voteEnd", String(p.voteEnd), "for", String(p.forV), "voters", String(p.voters));
for (const n of ["v4","v6"]) { const a = new ethers.Wallet(WK[n]).address; const id = await gov.openOf(a, 2); if (id !== ethers.ZeroHash) { const q = await gov.proposal(id); console.log(n, "R open", id, STATE[Number(await gov.state(id))], "reviewEnd", String(q.reviewEnd), "voteEnd", String(q.voteEnd)); } }
