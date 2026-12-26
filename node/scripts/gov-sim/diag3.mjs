
import fs from "node:fs";
import { ethers } from "ethers";
import { artifact } from "../../src/chain.js";
const SP = "/workspace/cod-testnet/gov-live/state.json";
const ST = JSON.parse(fs.readFileSync(SP,"utf8"));
const D = "/workspace/cod-testnet";
const dw = await ethers.Wallet.fromEncryptedJson(fs.readFileSync(D+"/deployer/keystore.json","utf8"), fs.readFileSync(D+"/deployer/password","utf8").trim());
const G = ST.cfg.governance;
const chain = new ethers.JsonRpcProvider("https://sepolia.base.org", 84532, { staticNetwork: true });
const gov = new ethers.Contract(G.governor, artifact("Governor").abi, dw.connect(chain));
const pid = ST.steps["pilot.propose"].id;
const st = Number(await gov.state(pid)); console.log("state", st);
if (st === 4) { const t = await gov.queue(pid); await t.wait(); ST.steps["pilot.queue"] = t.hash; fs.writeFileSync(SP, JSON.stringify(ST, null, 2)); console.log("queued", t.hash, "state", Number(await gov.state(pid)), "eta", String((await gov.proposal(pid)).eta)); }
